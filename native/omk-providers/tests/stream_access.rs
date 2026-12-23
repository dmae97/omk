//! Catalog and credential resolution for the shared stream dispatch: the key reaches only the
//! catalog model's own endpoint, and every refusal has its own error.
use omk_providers::{
    auth::{KeySources, Snapshot},
    catalog::Catalog,
    dispatch::Error,
    google, openai_completions,
    stream_dispatch::Prepared,
};
use serde_json::{Value, json};

const BASE: &str = "https://synthetic.invalid/v1";

fn overlay(api: &str, provider: &str, extra: Value) -> String {
    let mut config = json!({
        "api": api,
        "baseUrl": BASE,
        "apiKey": "faux-config",
        "models": [{"id": "synthetic", "reasoning": false, "input": ["text"]}],
    });
    for (key, value) in extra.as_object().unwrap() {
        config[key] = value.clone();
    }
    json!({"providers": {provider: config}}).to_string()
}

fn sources(runtime: Option<&'static str>) -> KeySources<'static> {
    KeySources {
        runtime,
        environment: None,
        fallback: None,
        include_fallback: true,
    }
}

/// A Google input aimed at the overlay model, with one field replaced.
fn google_raw(key: &str, value: Value) -> google::Input {
    let mut input = json!({
        "baseUrl": BASE,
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
    let catalog = Catalog::load(Some(&overlay(
        "google-generative-ai",
        "synthetic",
        json!({}),
    )));
    let prepared = google(&catalog, &google_input(None), Some("faux-runtime")).unwrap();
    assert_eq!(prepared.header("x-goog-api-key"), Some("faux-runtime"));
    let prepared = google(&catalog, &google_input(None), None).unwrap();
    assert_eq!(prepared.header("x-goog-api-key"), Some("faux-config"));
    assert_eq!(
        prepared.endpoint(),
        format!("{BASE}/models/synthetic:streamGenerateContent?alt=sse")
    );
}

#[test]
fn completions_key_is_a_bearer_token() {
    let catalog = Catalog::load(Some(&overlay("openai-completions", "synthetic", json!({}))));
    let prepared = completions(&catalog, &completions_input(BASE), Some("faux-runtime")).unwrap();
    assert_eq!(
        prepared.header("authorization"),
        Some("Bearer faux-runtime")
    );
    assert_eq!(prepared.endpoint(), format!("{BASE}/chat/completions"));
}

#[test]
fn catalog_headers_override_and_resolve_environment() {
    let extra = json!({"headers": {"x-team": "$TEAM", "user-agent": "catalog"}});
    let catalog = Catalog::load(Some(&overlay("openai-completions", "synthetic", extra)));
    let snapshot = Snapshot::from_json(Ok(None));
    let env = |name: &str| (name == "TEAM").then(|| "omk".to_owned());
    let input = completions_input(BASE);
    let prepared = Prepared::completions(
        &catalog,
        "synthetic",
        &input,
        &snapshot,
        sources(Some("k")),
        env,
    )
    .unwrap();
    assert_eq!(prepared.header("x-team"), Some("omk"));
    assert_eq!(prepared.header("user-agent"), Some("catalog"));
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
