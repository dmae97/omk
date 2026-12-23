use omk_providers::google::{Input, build_request};
use serde_json::{Value, value::RawValue};
use std::{
    io::Write,
    process::{Command, Stdio},
};

#[derive(serde::Deserialize)]
struct Case {
    id: String,
    input: Box<RawValue>,
    request: Value,
}
#[derive(serde::Deserialize)]
struct Corpus {
    cases: Vec<Case>,
}

fn corpus() -> Vec<Case> {
    serde_json::from_str::<Corpus>(include_str!("fixtures/google-signature.json"))
        .unwrap()
        .cases
}
fn executable(input: &str) -> std::process::Output {
    let mut child = Command::new(env!("CARGO_BIN_EXE_request-google"))
        .env_clear()
        .env("GEMINI_API_KEY", "ambient-must-not-win")
        .stdin(Stdio::piped())
        .stdout(Stdio::piped())
        .stderr(Stdio::piped())
        .spawn()
        .unwrap();
    child
        .stdin
        .take()
        .unwrap()
        .write_all(input.as_bytes())
        .unwrap();
    child.wait_with_output().unwrap()
}

#[test]
fn thought_signature_history_matches_sdk_bytes_through_library_and_executable() {
    let cases = corpus();
    assert_eq!(cases.len(), 25);
    for case in cases {
        let input: Input = serde_json::from_str(case.input.get())
            .unwrap_or_else(|e| panic!("library refused {}: {e}", case.id));
        assert_eq!(
            build_request(&input, "faux-key").unwrap(),
            case.request,
            "library {}",
            case.id
        );
        let out = executable(case.input.get());
        assert!(
            out.status.success(),
            "{}: {}",
            case.id,
            String::from_utf8_lossy(&out.stderr)
        );
        let produced: Value = serde_json::from_slice(&out.stdout).unwrap();
        assert_eq!(produced, case.request, "executable {}", case.id);
    }
}

#[test]
fn cross_origin_thinking_drops_redacted_and_signatures_but_preserves_unredacted_text() {
    let sig = "AAAA";
    for (label, origin) in [
        (
            "provider",
            serde_json::json!({"provider": "other-provider"}),
        ),
        ("model", serde_json::json!({"model": "other-model"})),
        ("api", serde_json::json!({"api": "anthropic-messages"})),
    ] {
        let mut assistant = serde_json::json!({
            "role": "assistant",
            "content": [
                {"type": "thinking", "thinking": "opaque", "redacted": true, "thinkingSignature": sig},
                {"type": "thinking", "thinking": "plan text", "thinkingSignature": sig},
                {"type": "thinking", "thinking": "", "thinkingSignature": sig},
                {"type": "text", "text": "answer", "textSignature": sig},
            ],
        });
        for (k, v) in origin.as_object().unwrap() {
            assistant[k] = v.clone();
        }
        let raw = serde_json::json!({
            "baseUrl": "https://synthetic.invalid/v1beta",
            "provider": "google",
            "model": "gemini-2.5-flash",
            "reasoning": true,
            "system": "",
            "messages": [
                {"role": "user", "content": "hi"},
                assistant,
            ],
        });
        let input: Input = serde_json::from_value(raw).unwrap();
        let req = build_request(&input, "faux-key").unwrap();
        let body: Value = serde_json::from_str(req["body"].as_str().unwrap()).unwrap();
        let parts = body["contents"][1]["parts"].as_array().unwrap();
        assert_eq!(
            parts,
            &vec![
                serde_json::json!({"text": "plan text"}),
                serde_json::json!({"text": "answer"}),
            ],
            "{label}"
        );
    }
}

#[test]
fn omitted_origin_fields_default_to_target_while_orphan_assistant_provider_is_refused() {
    let sig = "AAAA";
    let same = serde_json::json!({
        "baseUrl": "https://synthetic.invalid/v1beta",
        "model": "gemini-2.5-flash",
        "reasoning": true,
        "system": "",
        "messages": [
            {"role": "user", "content": "hi"},
            {
                "role": "assistant",
                "content": [
                    {"type": "thinking", "thinking": "kept", "thinkingSignature": sig},
                    {"type": "text", "text": "reply", "textSignature": sig},
                ],
            },
        ],
    });
    let input: Input = serde_json::from_value(same).unwrap();
    let req = build_request(&input, "faux-key").unwrap();
    let body: Value = serde_json::from_str(req["body"].as_str().unwrap()).unwrap();
    let parts = body["contents"][1]["parts"].as_array().unwrap();
    assert_eq!(
        parts,
        &vec![
            serde_json::json!({"text": "kept", "thought": true, "thoughtSignature": sig}),
            serde_json::json!({"text": "reply", "thoughtSignature": sig}),
        ]
    );

    let orphan_provider = serde_json::json!({
        "baseUrl": "https://synthetic.invalid/v1beta",
        "model": "gemini-2.5-flash",
        "reasoning": true,
        "system": "",
        "messages": [
            {"role": "user", "content": "hi"},
            {
                "role": "assistant",
                "provider": "other-provider",
                "content": [{"type": "text", "text": "reply"}],
            },
        ],
    });
    let orphan: Input = serde_json::from_value(orphan_provider).unwrap();
    assert!(build_request(&orphan, "faux-key").is_err());
}
