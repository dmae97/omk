//! The HTTP boundary shared by the streaming providers whose request builders return a
//! `{url, method, headers, body}` value (Google, OpenAI-compatible Chat Completions): validate
//! it, send it through the shared transport and parse the body with a `ResponseStream`.
//! `google` and `completions` resolve the catalog model, key and catalog headers first. Like the Anthropic dispatch, the
//! provider's error text is never exposed: a rejected body can echo secrets.
use crate::{
    access::{Access, Route, insert},
    auth::{KeySources, Snapshot},
    catalog::Catalog,
    dispatch::Error,
    google,
    google_stream::GoogleStream,
    openai_completions,
    openai_completions_stream::CompletionsStream,
    transport::{self, Cancellation, Limits, Transport},
};
use reqwest::header::HeaderMap;
use serde_json::Value;

/// Largest request body sent; matches the other dispatch paths.
const MAX_BODY_BYTES: usize = 8 * 1024 * 1024;
/// Headers the transport owns; a request that sets them is refused.
const RESERVED_HEADERS: [&str; 3] = ["host", "content-length", "transfer-encoding"];
/// What the caller sees for a non-2xx status or a failed read.
const FAILED: &str = "provider response failed";
const ABORTED: &str = "Request was aborted";

/// An incremental response parser: raw reads in, OMK stream events out.
pub trait ResponseStream {
    fn feed(&mut self, bytes: &[u8]) -> Vec<Value>;
    /// The last event is `done` or `error`.
    fn finish(self, error: Option<String>, aborted: bool) -> Vec<Value>;
}

impl ResponseStream for GoogleStream {
    fn feed(&mut self, bytes: &[u8]) -> Vec<Value> {
        GoogleStream::feed(self, bytes)
    }
    fn finish(self, error: Option<String>, aborted: bool) -> Vec<Value> {
        GoogleStream::finish(self, error, aborted)
    }
}

impl ResponseStream for CompletionsStream {
    fn feed(&mut self, bytes: &[u8]) -> Vec<Value> {
        CompletionsStream::feed(self, bytes)
    }
    fn finish(self, error: Option<String>, aborted: bool) -> Vec<Value> {
        CompletionsStream::finish(self, error, aborted)
    }
}

/// A validated request, ready to send.
#[derive(Clone)]
pub struct Prepared {
    endpoint: String,
    headers: HeaderMap,
    body: Vec<u8>,
}

impl Prepared {
    /// A Google Generative AI request for a catalog model, with its resolved key and
    /// catalog headers. Refusal order: catalog, model, API, credential, then the request's own
    /// target (base URL, model, API, provider, vision) before any header is resolved. Unlike
    /// the Anthropic `dispatch::prepare`, a wrong endpoint wins over a bad catalog header.
    pub fn google(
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
            api: "google-generative-ai",
            unsupported: &[],
        };
        let access = Access::resolve(catalog, route, snapshot, sources, env)?;
        access.admit(provider, target)?;
        let request =
            google::build_request(input, access.key()).map_err(|_| Error::InvalidRequest)?;
        Self::parse(&request)?.with(&access)
    }

    /// An OpenAI-compatible Chat Completions request for a catalog model. Providers whose
    /// requests need per-request headers or a templated endpoint are refused.
    pub fn completions(
        catalog: &Catalog,
        provider: &str,
        input: &openai_completions::Input,
        snapshot: &Snapshot,
        sources: KeySources<'_>,
        env: impl Fn(&str) -> Option<String>,
    ) -> Result<Self, Error> {
        const UNSUPPORTED: [&str; 3] = [
            "github-copilot",
            "cloudflare-ai-gateway",
            "cloudflare-workers-ai",
        ];
        let target = input.target();
        let route = Route {
            provider,
            model: target.model,
            api: "openai-completions",
            unsupported: &UNSUPPORTED,
        };
        let access = Access::resolve(catalog, route, snapshot, sources, env)?;
        access.admit(provider, target)?;
        let request = openai_completions::build_request(input, access.key())
            .map_err(|_| Error::InvalidRequest)?;
        Self::parse(&request)?.with(&access)
    }

    pub(crate) fn parse(request: &Value) -> Result<Self, Error> {
        if request.get("method").is_some_and(|method| method != "POST") {
            return Err(Error::InvalidRequest);
        }
        let endpoint = request["url"].as_str().ok_or(Error::InvalidRequest)?;
        let body = request["body"].as_str().ok_or(Error::InvalidRequest)?;
        if body.len() > MAX_BODY_BYTES {
            return Err(Error::InvalidRequest);
        }
        let mut headers = HeaderMap::new();
        for (name, value) in request["headers"].as_object().ok_or(Error::Headers)? {
            insert(&mut headers, name, value.as_str().ok_or(Error::Headers)?)?;
        }
        Ok(Self {
            endpoint: endpoint.into(),
            headers,
            body: body.as_bytes().to_vec(),
        })
    }

    /// Catalog headers override the builder's, as models.json does in Node.
    pub(crate) fn with(mut self, access: &Access<'_>) -> Result<Self, Error> {
        access.apply(&mut self.headers)?;
        self.checked()
    }

    /// Headers the transport owns may come from neither the builder nor the catalog.
    fn checked(self) -> Result<Self, Error> {
        match RESERVED_HEADERS
            .iter()
            .any(|name| self.headers.contains_key(*name))
        {
            true => Err(Error::Headers),
            false => Ok(self),
        }
    }

    pub fn endpoint(&self) -> &str {
        &self.endpoint
    }

    #[cfg(test)]
    pub(crate) fn parts(&self) -> (&str, &HeaderMap, &[u8]) {
        (&self.endpoint, &self.headers, &self.body)
    }

    /// Adds a header unless the catalog configured it, and says whether it did: the Google SDK
    /// keeps a caller's own.
    pub(crate) fn default_header(&mut self, name: &str, value: &str) -> Result<bool, Error> {
        if self.headers.contains_key(name) {
            return Ok(false);
        }
        insert(&mut self.headers, name, value).map(|()| true)
    }

    /// Streams the response through `parser` and `on_event`; returns the final assistant
    /// message (the `done` message or the `error` payload).
    pub async fn send(
        self,
        parser: impl ResponseStream,
        transport: &Transport,
        limits: Limits,
        cancellation: &Cancellation,
        on_event: impl FnMut(Value),
    ) -> Value {
        self.send_unless(None, parser, transport, limits, cancellation, on_event)
            .await
            .unwrap_or_default()
    }

    /// `send`, except that an answer with the status `held` returns `None` before any event, so
    /// the caller can try again.
    pub(crate) async fn send_unless(
        self,
        held: Option<u16>,
        mut parser: impl ResponseStream,
        transport: &Transport,
        limits: Limits,
        cancellation: &Cancellation,
        mut on_event: impl FnMut(Value),
    ) -> Option<Value> {
        let mut last = Value::Null;
        let mut emit = |events: Vec<Value>| -> bool {
            let mut failed = false;
            for event in events {
                if event["type"] == "error" {
                    failed = true;
                }
                if let Some(message) = event.get("message").or_else(|| event.get("error")) {
                    last = message.clone();
                }
                on_event(event);
            }
            failed
        };
        let ok = |status: u16| (200..300).contains(&status);
        let mut rejected = None;
        let response = transport
            .post(
                &self.endpoint,
                self.headers,
                self.body,
                limits,
                cancellation,
                |response, bytes| {
                    // A rejected body is never parsed: stop at its first byte.
                    if !ok(response.status) {
                        rejected = Some(response.status);
                        return Err(());
                    }
                    if emit(parser.feed(bytes)) {
                        Err(())
                    } else {
                        Ok(())
                    }
                },
            )
            .await;
        if let Ok(response) = &response
            && !ok(response.status)
        {
            rejected = Some(response.status);
        }
        if rejected.is_some() && rejected == held {
            return None;
        }
        let aborted = matches!(response, Err(transport::Error::Cancelled));
        let failure = match (aborted, rejected.is_some() || response.is_err()) {
            (true, _) => Some(ABORTED.to_owned()),
            (false, true) => Some(FAILED.to_owned()),
            (false, false) => None,
        };
        emit(parser.finish(failure, aborted));
        Some(last)
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use serde_json::json;

    #[test]
    fn unsafe_headers_and_methods_are_refused() {
        for bad in [
            json!({"url": "https://x.invalid", "method": "POST", "headers": {"host": "evil"}, "body": "{}"}),
            json!({"url": "https://x.invalid", "method": "POST", "headers": {"content-length": "2"}, "body": "{}"}),
            json!({"url": "https://x.invalid", "method": "POST", "headers": {"transfer-encoding": "chunked"}, "body": "{}"}),
            json!({"url": "https://x.invalid", "method": "GET", "headers": {}, "body": "{}"}),
            json!({"url": "https://x.invalid", "method": null, "headers": {}, "body": "{}"}),
        ] {
            assert!(
                Prepared::parse(&bad).and_then(Prepared::checked).is_err(),
                "{bad}"
            );
        }
        let omitted = json!({"url": "https://x.invalid", "headers": {}, "body": "{}"});
        assert!(
            Prepared::parse(&omitted)
                .and_then(Prepared::checked)
                .is_ok(),
            "an omitted method is POST"
        );
    }

    #[test]
    fn catalog_headers_override_and_keys_are_marked_sensitive() {
        let base = "https://synthetic.invalid/v1";
        let overlay = json!({
            "providers": {
                "synthetic": {
                    "api": "openai-completions",
                    "baseUrl": base,
                    "apiKey": "faux-config",
                    "headers": {"x-team": "$TEAM", "user-agent": "catalog"},
                    "models": [{"id": "synthetic", "reasoning": false, "input": ["text"]}],
                }
            }
        })
        .to_string();
        let catalog = Catalog::load(Some(&overlay));
        let snapshot = Snapshot::from_json(Ok(None));
        let input: openai_completions::Input = serde_json::from_value(json!({
            "baseUrl": base,
            "model": "synthetic",
            "reasoning": false,
            "compat": {
                "supportsStore": true,
                "supportsDeveloperRole": true,
                "supportsUsageInStreaming": true,
                "maxTokensField": "max_completion_tokens",
                "supportsStrictMode": true,
                "requiresSystemMessageFirst": false,
            },
            "system": "",
            "messages": [{"role": "user", "content": "hi"}],
            "tools": [],
            "maxTokens": 64,
        }))
        .unwrap();
        let sources = KeySources {
            runtime: Some("faux-runtime"),
            environment: None,
            fallback: None,
            include_fallback: true,
        };
        let prepared =
            Prepared::completions(&catalog, "synthetic", &input, &snapshot, sources, |k| {
                (k == "TEAM").then(|| "omk".to_owned())
            })
            .unwrap();
        assert_eq!(
            prepared
                .headers
                .get("authorization")
                .and_then(|v| v.to_str().ok()),
            Some("Bearer faux-runtime")
        );
        assert!(
            prepared
                .headers
                .get("authorization")
                .unwrap()
                .is_sensitive()
        );
        assert_eq!(
            prepared.headers.get("x-team").and_then(|v| v.to_str().ok()),
            Some("omk")
        );
        assert_eq!(
            prepared
                .headers
                .get("user-agent")
                .and_then(|v| v.to_str().ok()),
            Some("catalog")
        );
    }
}
