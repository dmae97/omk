//! Vertex AI dispatch: an API key, or Application Default Credentials with a project and a
//! location, chosen as packages/ai/src/providers/google-vertex.ts does (MIT; root LICENSE/NOTICE).
use crate::{
    access::{Access, Route},
    adc::{self, Credentials, Token, Tokens, Wire},
    auth::{KeySources, Snapshot},
    catalog::Catalog,
    dispatch::Error,
    google::{self, Place, Site},
    google_stream::GoogleStream,
    request_history::blank,
    stream_dispatch::Prepared,
    transport::{self, Cancellation, Limits, Transport, bounded},
};
use serde_json::Value;

/// The key Node stores to mean Application Default Credentials.
const ADC_MARKER: &str = "gcp-vertex-credentials";
const UNAUTHORIZED: u16 = 401;

/// A validated Vertex request and what will authorize it.
pub struct Vertex {
    request: Prepared,
    /// Absent when the request already carries an API key.
    credentials: Option<Credentials>,
    provider: String,
    model: String,
}

impl Vertex {
    /// Refuses in the order of `Prepared::google`, then project, location and credentials. With no
    /// key, or one that only marks ambient credentials, `env` names the credential file.
    pub fn prepare(
        catalog: &Catalog,
        provider: &str,
        input: &google::Input,
        snapshot: &Snapshot,
        sources: KeySources<'_>,
        env: impl Fn(&str) -> Option<String>,
    ) -> Result<Self, Error> {
        let target = input.target();
        let route = Route {
            provider,
            model: target.model,
            api: "google-vertex",
            unsupported: &[],
        };
        let config = catalog.provider_config(provider);
        let configured = sources
            .fallback
            .or_else(|| config["apiKey"].as_str())
            .filter(|_| sources.include_fallback);
        let sources = KeySources {
            fallback: configured.or(Some(ADC_MARKER)),
            include_fallback: true,
            ..sources
        };
        let access = Access::resolve(catalog, route, snapshot, sources, &env)?;
        access.admit(provider, target)?;
        let set = |name: &str| env(name).filter(|value| !value.is_empty());
        let base = env("GOOGLE_VERTEX_BASE_URL").unwrap_or_default();
        let place = Place {
            site: None,
            base: Some(base.trim_matches(blank)).filter(|base| !base.is_empty()),
        };
        let build = |key: Option<&str>, place: &Place<'_>| {
            let request = google::build(input, key, place).map_err(|_| Error::InvalidRequest)?;
            Prepared::parse(&request)?.with(&access)
        };
        let (request, credentials) = match api_key(access.key()) {
            Some(key) => (build(Some(key), &place)?, None),
            // `authHeader` puts the key in `authorization`, and here the key is only a marker.
            None if config["authHeader"] == true => return Err(Error::Headers),
            None => {
                let (project, location) = site(input, set)?;
                let site = Site {
                    project: &project,
                    location: &location,
                };
                let place = Place {
                    site: Some(site),
                    ..place
                };
                let mut request = build(None, &place)?;
                let credentials = Credentials::discover(&env)?;
                if let Some(project) = &credentials.quota_project {
                    request.default_header("x-goog-user-project", project)?;
                }
                (request, Some(credentials))
            }
        };
        Ok(Self {
            request,
            credentials,
            provider: provider.into(),
            model: input.target().model.into(),
        })
    }

    /// Gets a token when one is needed, then streams the response as `Prepared::send` does. A
    /// failed credential request is one `error` event, as in Node: the stream never started.
    /// `now_ms` is the current time: Google checks the assertion of a service account key against
    /// its own clock.
    pub async fn send(
        self,
        tokens: &Tokens,
        transport: &Transport,
        limits: Limits,
        cancellation: &Cancellation,
        now_ms: u64,
        mut on_event: impl FnMut(Value),
    ) -> Value {
        let Self {
            request,
            credentials,
            provider,
            model,
        } = self;
        let parser = || GoogleStream::new(&provider, &model, now_ms).vertex();
        let Some(credentials) = credentials else {
            return request
                .send(parser(), transport, limits, cancellation, on_event)
                .await;
        };
        let wire = Wire {
            transport,
            deadline: limits.deadline,
            cancellation,
        };
        let mut refused = None;
        loop {
            let token = tokens.get(&credentials, now_ms, refused.as_ref(), &wire);
            let ready = bounded(limits.deadline, cancellation, token)
                .await
                .and_then(|(token, fresh)| {
                    let (request, sent) = authorized(&request, &token)?;
                    Ok((request, token, sent && !fresh))
                });
            let (request, token, reused) = match ready {
                Ok(ready) => ready,
                Err(error) => return failed(parser(), error, on_event),
            };
            // A reused token may have been revoked since. Node, which reuses none, would not
            // have failed here, so that 401 gets one fresh token.
            let held = (reused && refused.is_none()).then_some(UNAUTHORIZED);
            let message = request
                .send_unless(
                    held,
                    parser(),
                    transport,
                    limits,
                    cancellation,
                    &mut on_event,
                )
                .await;
            if let Some(message) = message {
                return message;
            }
            refused = Some(token);
        }
    }
}

/// The request with `token`, and whether it is what authorizes it: a configured header stays.
fn authorized(request: &Prepared, token: &Token) -> Result<(Prepared, bool), adc::Error> {
    let mut request = request.clone();
    let bearer = format!("Bearer {}", token.secret.expose());
    let sent = request
        .default_header("authorization", &bearer)
        .map_err(|_| adc::Error::NoToken)?;
    Ok((request, sent))
}

/// google-vertex.ts resolveApiKey: blank, `<…>` and the marker all mean ambient credentials.
fn api_key(key: &str) -> Option<&str> {
    let key = key.trim_matches(blank);
    let placeholder = key
        .strip_prefix('<')
        .and_then(|key| key.strip_suffix('>'))
        .is_some_and(|name| !name.is_empty() && !name.contains('>'));
    (!key.is_empty() && key != ADC_MARKER && !placeholder).then_some(key)
}

/// google-vertex.ts resolveProject and resolveLocation. Both go into the request URL, the location
/// into its host, so anything but a plain name is refused rather than sent a token.
fn site(
    input: &google::Input,
    set: impl Fn(&str) -> Option<String>,
) -> Result<(String, String), adc::Error> {
    let option = |value: &Option<String>| value.clone().filter(|value| !value.is_empty());
    let project = option(&input.project)
        .or_else(|| set("GOOGLE_CLOUD_PROJECT"))
        .or_else(|| set("GCLOUD_PROJECT"))
        .ok_or(adc::Error::MissingProject)?;
    let location = option(&input.location)
        .or_else(|| set("GOOGLE_CLOUD_LOCATION"))
        .ok_or(adc::Error::MissingLocation)?;
    let lower = |b: u8| b.is_ascii_lowercase() || b.is_ascii_digit() || b == b'-';
    if !project.bytes().all(|b| lower(b) || b == b'.' || b == b':') {
        return Err(adc::Error::Invalid("project"));
    }
    if !location.bytes().all(lower) {
        return Err(adc::Error::Invalid("location"));
    }
    Ok((project, location))
}

fn failed(parser: GoogleStream, error: adc::Error, mut on_event: impl FnMut(Value)) -> Value {
    let aborted = error == adc::Error::Transport(transport::Error::Cancelled);
    let mut message = Value::Null;
    for event in parser.finish(Some(error.to_string()), aborted) {
        if event["type"] == "error" {
            message = event["error"].clone();
            on_event(event);
        }
    }
    message
}

#[cfg(test)]
mod tests;
