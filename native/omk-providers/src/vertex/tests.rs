//! Every case google-auth-library and the real Node provider recorded: the same files and
//! environment must give the same credential requests, the same Vertex request and the same verdict.
use super::*;
use crate::{
    access::insert,
    adc::{Answer, BACKOFF_MS, Fetch, Request},
    retry::is_retryable_assistant_error,
    transport::Error as Transport,
    transport_send::plain_get,
};
use reqwest::{Url, header::HeaderMap};
use serde_json::json;
use std::{
    collections::{BTreeMap, BTreeSet},
    path::PathBuf,
    sync::Mutex,
    time::{Duration, Instant, SystemTime},
};

#[derive(serde::Deserialize)]
struct Corpus {
    now: u64,
    sse: String,
    pkcs8: Vec<String>,
    cases: Vec<Case>,
}
#[derive(serde::Deserialize)]
#[serde(rename_all = "camelCase")]
struct Case {
    id: String,
    env: BTreeMap<String, String>,
    files: BTreeMap<String, String>,
    api_key: Option<String>,
    headers: Option<Value>,
    input: Value,
    answers: Vec<Reply>,
    exchanges: Vec<Exchange>,
    /// Milliseconds that gaxios asked to wait before each new attempt.
    #[serde(default)]
    waits: Vec<u64>,
    request: Option<Exchange>,
    message: Option<Value>,
    error: Option<String>,
}
#[derive(serde::Deserialize)]
struct Reply {
    status: u16,
    headers: BTreeMap<String, String>,
    body: String,
}
#[derive(serde::Deserialize)]
struct Exchange {
    method: String,
    url: String,
    headers: BTreeMap<String, String>,
    body: String,
    #[serde(default)]
    jwt: Vec<String>,
}

fn corpus() -> Corpus {
    serde_json::from_str(include_str!("../../tests/fixtures/google-vertex-adc.json")).unwrap()
}

/// A temporary home directory holding a case's files.
struct Home(PathBuf);
impl Home {
    fn new(case: &Case, pem: &str) -> Self {
        let unique = SystemTime::now()
            .duration_since(SystemTime::UNIX_EPOCH)
            .unwrap()
            .as_nanos();
        let name = format!("omk-adc-{}-{}-{unique}", std::process::id(), case.id);
        let home = Self(std::env::temp_dir().join(name));
        std::fs::create_dir_all(&home.0).unwrap();
        for (path, text) in &case.files {
            let path = home.0.join(path);
            std::fs::create_dir_all(path.parent().unwrap()).unwrap();
            let text = home
                .place(text)
                .replace("\"$PKCS8\"", &json!(pem).to_string());
            std::fs::write(path, text).unwrap();
        }
        home
    }
    fn place(&self, text: &str) -> String {
        text.replace("$HOME", &self.0.to_str().unwrap().replace('\\', "/"))
    }
}
impl Drop for Home {
    fn drop(&mut self) {
        let _ = std::fs::remove_dir_all(&self.0);
    }
}

fn overlay(case: &Case) -> String {
    let mut provider = json!({"baseUrl": case.input["baseUrl"]});
    if let Some(headers) = &case.headers {
        provider["headers"] = headers.clone();
    }
    json!({"providers": {"google-vertex": provider}}).to_string()
}

fn prepare(case: &Case, home: &Home, catalog: &Catalog) -> Result<Vertex, Error> {
    let sources = KeySources {
        runtime: case.api_key.as_deref(),
        environment: None,
        fallback: None,
        include_fallback: true,
    };
    Vertex::prepare(
        catalog,
        "google-vertex",
        &serde_json::from_value(case.input.clone()).unwrap(),
        &Snapshot::from_json(Ok(None)),
        sources,
        |name| case.env.get(name).map(|value| home.place(value)),
    )
}

/// gcp-metadata pings the server before it asks for a token. Rust only asks for the token, so a ping
/// that Node went on from has no counterpart, and one that stopped Node answers the token request.
fn is_ping(exchange: &Exchange) -> bool {
    exchange.url.ends_with("/computeMetadata/v1/instance")
}

fn same(case: &str, recorded: &Exchange, request: &Request) {
    let method = if request.body.is_some() {
        "POST"
    } else {
        "GET"
    };
    let headers = request
        .headers
        .iter()
        .map(|(name, value)| (name.to_ascii_lowercase(), value.expose().to_owned()))
        .collect();
    let body = recorded.body.replace("$JWT", &recorded.jwt.join("."));
    assert_eq!(method, recorded.method, "{case}");
    assert_eq!(request.url, recorded.url, "{case}");
    assert_eq!(recorded.headers, headers, "{case}");
    assert_eq!(request.body.clone().unwrap_or_default(), body, "{case}");
    assert!(
        admitted(request),
        "{case}: the transport refuses {}",
        request.url
    );
}

/// The replay sends nothing, so it asks the transport's own rule whether it would have.
fn admitted(request: &Request) -> bool {
    let mut headers = HeaderMap::new();
    for (name, value) in &request.headers {
        insert(&mut headers, name, value.expose()).unwrap();
    }
    let url = Url::parse(&request.url).unwrap();
    url.scheme() == "https" || request.body.is_none() && plain_get(&url, &headers)
}

/// Answers each request as the recording did, after comparing it.
struct Recording<'a> {
    case: &'a str,
    left: Mutex<std::vec::IntoIter<(&'a Exchange, &'a Reply)>>,
}
impl Fetch for Recording<'_> {
    async fn fetch(&self, request: &Request) -> Result<Answer, Transport> {
        let next = self.left.lock().unwrap().next();
        let (exchange, reply) = next.expect("unrecorded request");
        if !is_ping(exchange) {
            same(self.case, exchange, request);
        }
        let mut headers = HeaderMap::new();
        for (name, value) in &reply.headers {
            insert(&mut headers, name, value).unwrap();
        }
        Ok(Answer {
            status: reply.status,
            headers,
            body: reply.body.clone().into_bytes(),
        })
    }
}

fn exchange(case: &Case, credentials: &Credentials, now: u64) -> Result<Token, adc::Error> {
    let stopped = case.exchanges.len() == 1;
    let recorded: Vec<_> = case
        .exchanges
        .iter()
        .zip(&case.answers)
        .filter(|(exchange, _)| stopped || !is_ping(exchange))
        .collect();
    let recording = Recording {
        case: &case.id,
        left: Mutex::new(recorded.into_iter()),
    };
    let runtime = tokio::runtime::Builder::new_current_thread()
        .enable_all()
        .build()
        .unwrap();
    let started = Instant::now();
    let token = runtime.block_on(credentials.exchange(now, &recording));
    let waited = started.elapsed();
    let left = recording.left.lock().unwrap().len();
    assert_eq!(left, 0, "{}: requests left over", case.id);
    let waits = &case.waits[..];
    assert_eq!(BACKOFF_MS[..waits.len()], *waits, "{}", case.id);
    let asked = Duration::from_millis(waits.iter().sum());
    assert!(waited >= asked, "{}: {waited:?} of {asked:?}", case.id);
    token
}

/// The typed refusal for each case Node fails. `None` means Node's own words are kept.
fn refusal(id: &str) -> adc::Error {
    use adc::Error::*;
    let rejected = |status, code| Rejected { status, code };
    match id {
        "project-missing" => MissingProject,
        "location-missing" => MissingLocation,
        "nothing-found"
        | "metadata-bios-only"
        | "metadata-ping-refused"
        | "metadata-ping-impostor" => NotFound,
        "variable-to-missing-file" | "variable-to-directory" | "workload-subject-file-missing" => {
            Unreadable
        }
        "malformed-json" => Invalid("JSON"),
        "json-is-not-an-object" | "service-account-without-email" => Invalid("client_email"),
        "service-account-without-key" => Invalid("private_key"),
        "user-without-client-id" => Invalid("client_id"),
        "user-without-client-secret" => Invalid("client_secret"),
        "user-with-empty-refresh-token" => Invalid("refresh_token"),
        "impersonate-without-source" => Invalid("source_credentials"),
        "impersonate-bad-url" => Invalid("service_account_impersonation_url"),
        "workload-subject-field-missing" => Invalid("subject token"),
        "workload-without-source" | "workload-with-two-sources" => Invalid("credential_source"),
        "workload-unknown-format" => Invalid("credential_source.format"),
        "workload-json-without-field" => Invalid("subject_token_field_name"),
        "workload-with-workforce-project" => Invalid("workforce_pool_user_project"),
        "metadata-detection-unknown" => Invalid("METADATA_SERVER_DETECTION"),
        "metadata-impostor" => Impostor,
        "metadata-without-account" => rejected(404, None),
        "metadata-refused-after-ping" => rejected(403, None),
        "exchange-rejected" => rejected(400, Some("invalid_grant")),
        "exchange-needs-new-login" => rejected(400, Some("invalid_rapt")),
        "exchange-unauthorized" => rejected(401, Some("invalid_client")),
        "exchange-retries-end" => rejected(503, None),
        _ => panic!("no typed refusal for {id}"),
    }
}

fn check(case: &Case, corpus: &Corpus, catalog: &Catalog) {
    let id = &case.id;
    let body = corpus.pkcs8.join("\n");
    let kind = "PRIVATE KEY";
    let pem = format!("-----BEGIN {kind}-----\n{body}\n-----END {kind}-----\n");
    let home = Home::new(case, &pem);
    let outcome = prepare(case, &home, catalog).and_then(|vertex| {
        let request = match &vertex.credentials {
            None => vertex.request.clone(),
            Some(credentials) => {
                authorized(&vertex.request, &exchange(case, credentials, corpus.now)?)?.0
            }
        };
        Ok((vertex, request))
    });
    match (outcome, &case.request, &case.error) {
        (Ok((vertex, request)), Some(recorded), None) => {
            let (endpoint, headers, body) = request.parts();
            let headers: BTreeMap<_, _> = headers
                .iter()
                .map(|(name, value)| (name.to_string(), value.to_str().unwrap().to_owned()))
                .collect();
            assert_eq!(endpoint, recorded.url, "{id}");
            assert_eq!(headers, recorded.headers, "{id}");
            assert_eq!(std::str::from_utf8(body).unwrap(), recorded.body, "{id}");
            let mut parser =
                GoogleStream::new(&vertex.provider, &vertex.model, corpus.now).vertex();
            parser.feed(corpus.sse.as_bytes());
            let done = parser.finish(None, false).pop().unwrap();
            for (name, value) in case.message.as_ref().unwrap().as_object().unwrap() {
                assert_eq!(&done["message"][name], value, "{id}: {name}");
            }
        }
        (Err(Error::Google(error)), None, Some(node)) => {
            assert_eq!(error, refusal(id), "{id}");
            // The host retries by reading the message, so both must read the same way.
            let retryable = |text: &str| is_retryable_assistant_error("error", Some(text));
            assert_eq!(retryable(&error.to_string()), retryable(node), "{id}");
        }
        (outcome, ..) => panic!("{id}: verdict differs: {:?}", outcome.err()),
    }
}

#[test]
fn every_recorded_credential_gives_the_same_requests_and_verdict() {
    let corpus = corpus();
    assert_eq!(corpus.cases.len(), 90);
    let catalogs: BTreeMap<_, _> = corpus
        .cases
        .iter()
        .map(overlay)
        .collect::<BTreeSet<_>>()
        .into_iter()
        .map(|overlay| (overlay.clone(), Catalog::load(Some(&overlay))))
        .collect();
    // Retried cases sleep for the real backoff, so the cases run side by side.
    std::thread::scope(|scope| {
        for case in &corpus.cases {
            scope.spawn(|| check(case, &corpus, &catalogs[&overlay(case)]));
        }
    });
}

#[test]
fn a_location_or_project_cannot_move_the_token_to_another_host() {
    let corpus = corpus();
    let case = corpus.cases.iter().find(|c| c.id == "regional").unwrap();
    let catalog = Catalog::load(Some(&overlay(case)));
    for (field, value) in [
        ("location", "attacker.invalid/"),
        ("location", "us-central1.attacker"),
        ("location", "US"),
        ("project", "p/../../q"),
        ("project", "p?x"),
    ] {
        let mut case = Case {
            input: case.input.clone(),
            env: case.env.clone(),
            files: case.files.clone(),
            id: field.into(),
            api_key: None,
            headers: None,
            answers: Vec::new(),
            exchanges: Vec::new(),
            waits: Vec::new(),
            request: None,
            message: None,
            error: None,
        };
        case.input[field] = json!(value);
        let home = Home::new(&case, "");
        let expected = Error::Google(adc::Error::Invalid(field));
        assert_eq!(
            prepare(&case, &home, &catalog).err(),
            Some(expected),
            "{value}"
        );
    }
}

#[test]
fn a_configured_key_replaces_ambient_credentials_when_the_caller_allows_it() {
    let corpus = corpus();
    let case = corpus.cases.iter().find(|c| c.id == "regional").unwrap();
    let home = Home::new(case, "");
    let ambient = |provider: Value, include_fallback| {
        let mut overlay = json!({"providers": {"google-vertex": provider}});
        overlay["providers"]["google-vertex"]["baseUrl"] = case.input["baseUrl"].clone();
        let sources = KeySources {
            runtime: None,
            environment: None,
            fallback: None,
            include_fallback,
        };
        Vertex::prepare(
            &Catalog::load(Some(&overlay.to_string())),
            "google-vertex",
            &serde_json::from_value(case.input.clone()).unwrap(),
            &Snapshot::from_json(Ok(None)),
            sources,
            |name| case.env.get(name).map(|value| home.place(value)),
        )
        .map(|vertex| vertex.credentials.is_some())
    };
    assert_eq!(ambient(json!({}), true), Ok(true));
    assert_eq!(ambient(json!({"apiKey": "faux-key"}), true), Ok(false));
    assert_eq!(ambient(json!({"apiKey": "faux-key"}), false), Ok(true));
    // The marker would otherwise go out as a bearer token.
    let bearer = json!({"apiKey": ADC_MARKER, "authHeader": true});
    assert_eq!(ambient(bearer, true), Err(Error::Headers));
}

#[test]
fn only_network_failures_read_as_retryable() {
    let reads = |error| {
        let text = adc::Error::Transport(error).to_string();
        is_retryable_assistant_error("error", Some(&text))
    };
    assert!(reads(Transport::Network));
    assert!(reads(Transport::Deadline));
    for final_error in [
        Transport::Cancelled,
        Transport::InvalidRequest,
        Transport::ResponseTooLarge,
    ] {
        assert!(!reads(final_error), "{final_error:?}");
    }
}
