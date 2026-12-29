//! Account selection must match the Node credential store for every recorded shape.
use omk_providers::{
    auth::{Error, KeySources, Snapshot},
    oauth_account::selected_account,
};
use serde_json::{Value, json};

#[test]
fn selects_the_account_node_selects() {
    let cases: Vec<Value> =
        serde_json::from_str(include_str!("fixtures/oauth-account.json")).unwrap();
    assert_eq!(cases.len(), 14);
    let mut mismatches = Vec::new();
    for case in &cases {
        let actual = selected_account(&case["credential"]);
        for field in ["access", "refresh", "expires"] {
            if actual[field] != case["selected"][field] {
                mismatches.push(format!("{} {field}: {}", case["name"], actual[field]));
            }
        }
    }
    assert!(mismatches.is_empty(), "{}", mismatches.join("\n"));
}

const FAR: u64 = 4_102_444_800_000;

fn stored(provider: &str, credential: Value) -> Result<Option<String>, Error> {
    let store = json!({ provider: credential }).to_string();
    let sources = KeySources {
        runtime: None,
        environment: Some("environment-key"),
        fallback: Some("fallback-key"),
        include_fallback: true,
    };
    Snapshot::from_json(Ok(Some(&store)))
        .resolve(provider, sources, |_| None)
        .map(|key| key.map(|key| key.expose().to_owned()))
}

#[test]
fn static_tokens_resolve_from_the_selected_account() {
    for provider in ["opencode-go", "opencode-zen"] {
        let single = json!({"type":"oauth","access":"tok","refresh":"r","expires":FAR});
        assert_eq!(stored(provider, single), Ok(Some("tok".into())));
        let several = json!({"type":"oauth","access":"top","refresh":"r","expires":FAR,
            "accounts":[{"access":"a0","expires":FAR},{"access":"a1","expires":FAR}],
            "activeAccount":1});
        assert_eq!(stored(provider, several), Ok(Some("a1".into())));
    }
}

#[test]
fn everything_else_stays_with_the_host_and_never_falls_back() {
    for account in [
        json!({"type":"oauth","access":"tok","expires":1}),
        json!({"type":"oauth","access":"tok"}),
        json!({"type":"oauth","access":"tok","expires":FAR.to_string()}),
        json!({"type":"oauth","access":"","expires":FAR}),
        json!({"type":"oauth","expires":FAR}),
    ] {
        assert_eq!(
            stored("opencode-go", account),
            Err(Error::OAuthRequiresHost)
        );
    }
    for provider in [
        "anthropic",
        "devin",
        "github-copilot",
        "openai-codex",
        "xai",
    ] {
        let valid = json!({"type":"oauth","access":"tok","expires":FAR});
        assert_eq!(stored(provider, valid), Err(Error::OAuthRequiresHost));
    }
}
