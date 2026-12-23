//! Catalog and credential resolution for the shared stream dispatch: the key reaches only the
//! catalog model's own endpoint, and every refusal has its own error.
use omk_providers::{
    auth::{KeySources, Snapshot},
    catalog::Catalog,
    dispatch::Error,
    google, openai_completions,
    stream_dispatch::{Prepared, ResponseStream},
    transport::{Cancellation, Limits, Transport},
};
use serde_json::{Value, json};
use std::time::Duration;
use tokio::{
    io::{AsyncReadExt, AsyncWriteExt},
    net::TcpListener,
    time::Instant,
};

const BASE: &str = "https://synthetic.invalid/v1";

struct Drain;
impl ResponseStream for Drain {
    fn feed(&mut self, _bytes: &[u8]) -> Vec<Value> {
        Vec::new()
    }
    fn finish(self, _error: Option<String>, _aborted: bool) -> Vec<Value> {
        Vec::new()
    }
}

fn capture_request_head(build: impl FnOnce(&str) -> Prepared) -> String {
    let runtime = tokio::runtime::Builder::new_current_thread()
        .enable_all()
        .build()
        .unwrap();
    runtime.block_on(async {
        let listener = TcpListener::bind("127.0.0.1:0").await.unwrap();
        let base = format!("http://{}/v1", listener.local_addr().unwrap());
        let prepared = build(&base);
        let server = tokio::spawn(async move {
            let (mut socket, _) = listener.accept().await.unwrap();
            let mut head = Vec::new();
            while !head.ends_with(b"\r\n\r\n") {
                head.push(socket.read_u8().await.unwrap());
            }
            let head = String::from_utf8(head).unwrap();
            let length: usize = head
                .lines()
                .find_map(|line| {
                    line.to_ascii_lowercase()
                        .strip_prefix("content-length: ")?
                        .trim()
                        .parse()
                        .ok()
                })
                .unwrap_or(0);
            let mut body = vec![0; length];
            socket.read_exact(&mut body).await.unwrap();
            socket
                .write_all(b"HTTP/1.1 200 OK\r\nContent-Length: 0\r\nConnection: close\r\n\r\n")
                .await
                .unwrap();
            head.to_ascii_lowercase()
        });
        let limits = Limits {
            deadline: Instant::now() + Duration::from_secs(5),
            max_response_bytes: 1024,
        };
        let _ = prepared
            .send(
                Drain,
                &Transport::new().unwrap(),
                limits,
                &Cancellation::default(),
                |_| {},
            )
            .await;
        server.await.unwrap()
    })
}

fn overlay_at(base: &str, api: &str, provider: &str, extra: Value) -> String {
    let mut config = json!({
        "api": api,
        "baseUrl": base,
        "apiKey": "faux-config",
        "models": [{"id": "synthetic", "reasoning": false, "input": ["text"]}],
    });
    for (key, value) in extra.as_object().unwrap() {
        config[key] = value.clone();
    }
    json!({"providers": {provider: config}}).to_string()
}

fn overlay(api: &str, provider: &str, extra: Value) -> String {
    overlay_at(BASE, api, provider, extra)
}

fn sources(runtime: Option<&'static str>) -> KeySources<'static> {
    KeySources {
        runtime,
        environment: None,
        fallback: None,
        include_fallback: true,
    }
}

fn google_raw_at(base: &str, key: &str, value: Value) -> google::Input {
    let mut input = json!({
        "baseUrl": base,
        "model": "synthetic",
        "reasoning": false,
        "system": "",
        "messages": [{"role": "user", "content": "hi"}],
        "maxTokens": 64,
    });
    if !value.is_null() {
        input[key] = value;
    }
    serde_json::from_value(input).unwrap()
}

/// A Google input aimed at the overlay model, with one field replaced.
fn google_raw(key: &str, value: Value) -> google::Input {
    google_raw_at(BASE, key, value)
}

fn google_input(provider: Option<&str>) -> google::Input {
    google_raw("provider", provider.map_or(Value::Null, |p| json!(p)))
}

fn completions_input(base: &str) -> openai_completions::Input {
    let mut input = fixture_input("openai-completions");
    input["baseUrl"] = json!(base);
    input["model"] = json!("synthetic");
    input.as_object_mut().unwrap().remove("provider");
    serde_json::from_value(input).unwrap()
}

fn fixture_input(name: &str) -> Value {
    let path = format!("{}/tests/fixtures/{name}.json", env!("CARGO_MANIFEST_DIR"));
    let text = std::fs::read_to_string(path).unwrap();
    serde_json::from_str::<Value>(&text).unwrap()["cases"][0]["input"].clone()
}

fn google(
    catalog: &Catalog,
    input: &google::Input,
    runtime: Option<&'static str>,
) -> Result<Prepared, Error> {
    let snapshot = Snapshot::from_json(Ok(None));
    Prepared::google(
        catalog,
        "synthetic",
        input,
        &snapshot,
        sources(runtime),
        |_| None,
    )
}

fn completions(
    catalog: &Catalog,
    input: &openai_completions::Input,
    runtime: Option<&'static str>,
) -> Result<Prepared, Error> {
    let snapshot = Snapshot::from_json(Ok(None));
    Prepared::completions(
        catalog,
        "synthetic",
        input,
        &snapshot,
        sources(runtime),
        |_| None,
    )
}

#[test]
fn google_key_comes_from_runtime_then_provider_config() {
    let head = capture_request_head(|base| {
        let catalog = Catalog::load(Some(&overlay_at(
            base,
            "google-generative-ai",
            "synthetic",
            json!({}),
        )));
        let input = google_raw_at(base, "provider", Value::Null);
        google(&catalog, &input, Some("faux-runtime")).unwrap()
    });
    assert!(head.contains("x-goog-api-key: faux-runtime\r\n"), "{head}");
    assert!(
        head.starts_with("post /v1/models/synthetic:streamgeneratecontent?alt=sse http/1.1"),
        "{head}"
    );

    let head = capture_request_head(|base| {
        let catalog = Catalog::load(Some(&overlay_at(
            base,
            "google-generative-ai",
            "synthetic",
            json!({}),
        )));
        let input = google_raw_at(base, "provider", Value::Null);
        google(&catalog, &input, None).unwrap()
    });
    assert!(head.contains("x-goog-api-key: faux-config\r\n"), "{head}");
}

#[test]
fn completions_key_is_a_bearer_token() {
    let head = capture_request_head(|base| {
        let catalog = Catalog::load(Some(&overlay_at(
            base,
            "openai-completions",
            "synthetic",
            json!({}),
        )));
        completions(&catalog, &completions_input(base), Some("faux-runtime")).unwrap()
    });
    assert!(
        head.contains("authorization: bearer faux-runtime\r\n"),
        "{head}"
    );
    assert!(
        head.starts_with("post /v1/chat/completions http/1.1"),
        "{head}"
    );
}

#[test]
fn catalog_headers_override_and_resolve_environment() {
    let extra = json!({"headers": {"x-team": "$TEAM", "user-agent": "catalog"}});
    let head = capture_request_head(|base| {
        let catalog = Catalog::load(Some(&overlay_at(
            base,
            "openai-completions",
            "synthetic",
            extra,
        )));
        let snapshot = Snapshot::from_json(Ok(None));
        let env = |name: &str| (name == "TEAM").then(|| "omk".to_owned());
        let input = completions_input(base);
        Prepared::completions(
            &catalog,
            "synthetic",
            &input,
            &snapshot,
            sources(Some("k")),
            env,
        )
        .unwrap()
    });
    assert!(head.contains("x-team: omk\r\n"), "{head}");
    assert!(head.contains("user-agent: catalog\r\n"), "{head}");
}

#[test]
fn each_refusal_has_its_own_error() {
    let google_catalog = Catalog::load(Some(&overlay(
        "google-generative-ai",
        "synthetic",
        json!({"apiKey": "$UNSET_SYNTHETIC_KEY"}),
    )));
    let input = google_input(None);
    assert_eq!(
        google(&google_catalog, &input, None).err(),
        Some(Error::MissingCredential)
    );
    assert_eq!(
        google(&google_catalog, &input, Some("")).err(),
        Some(Error::MissingCredential)
    );
    // A stored key that is empty is missing, not an empty credential.
    let store = Snapshot::from_json(Ok(Some(r#"{"synthetic":{"type":"api_key","key":""}}"#)));
    let input_empty = google_input(None);
    let result = Prepared::google(
        &google_catalog,
        "synthetic",
        &input_empty,
        &store,
        sources(None),
        |_| None,
    );
    assert_eq!(result.err(), Some(Error::MissingCredential));
    let wrong_api = Catalog::load(Some(&overlay("openai-completions", "synthetic", json!({}))));
    assert_eq!(
        google(&wrong_api, &input, Some("k")).err(),
        Some(Error::UnsupportedProvider)
    );
    let unknown = google_raw("model", json!("nope"));
    assert_eq!(
        google(&google_catalog, &unknown, Some("k")).err(),
        Some(Error::UnknownModel)
    );
    let elsewhere = google_raw("baseUrl", json!("https://attacker.invalid/v1"));
    assert_eq!(
        google(&google_catalog, &elsewhere, Some("k")).err(),
        Some(Error::InvalidRequest)
    );
    let other_provider = google_input(Some("someone-else"));
    assert_eq!(
        google(&google_catalog, &other_provider, Some("k")).err(),
        Some(Error::InvalidRequest)
    );
    let bad_header = json!({"headers": {"x-team": "$MISSING"}});
    let catalog = Catalog::load(Some(&overlay(
        "openai-completions",
        "synthetic",
        bad_header,
    )));
    assert_eq!(
        completions(&catalog, &completions_input(BASE), Some("k")).err(),
        Some(Error::Headers)
    );
    let reserved = json!({"headers": {"host": "evil.invalid"}});
    let catalog = Catalog::load(Some(&overlay("openai-completions", "synthetic", reserved)));
    assert_eq!(
        completions(&catalog, &completions_input(BASE), Some("k")).err(),
        Some(Error::Headers)
    );
}

#[test]
fn providers_needing_unported_state_are_refused() {
    for provider in ["github-copilot", "cloudflare-ai-gateway"] {
        let catalog = Catalog::load(Some(&overlay("openai-completions", provider, json!({}))));
        let snapshot = Snapshot::from_json(Ok(None));
        let input = completions_input(BASE);
        let result = Prepared::completions(
            &catalog,
            provider,
            &input,
            &snapshot,
            sources(Some("k")),
            |_| None,
        );
        assert_eq!(result.err(), Some(Error::UnsupportedProvider), "{provider}");
    }
}
