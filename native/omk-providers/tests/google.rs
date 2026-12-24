use omk_providers::google::{Input, build_request};
use serde_json::{Value, json, value::RawValue};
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
    serde_json::from_str::<Corpus>(include_str!("fixtures/google.json"))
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
fn requests_match_sdk_bytes_through_library_and_executable() {
    let cases = corpus();
    assert_eq!(cases.len(), 25);
    for case in cases {
        let input: Input = serde_json::from_str(case.input.get()).unwrap();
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
fn unsupported_inputs_fail_without_partial_output() {
    let base = json!({
        "baseUrl": "https://synthetic.invalid/v1beta",
        "model": "synthetic-gemini",
        "reasoning": false,
        "system": "s",
        "messages": [{"role": "user", "content": "hi"}],
        "tools": [],
    });
    let variant = |key: &str, value: Value| {
        let mut input = base.clone();
        input[key] = value;
        input.to_string()
    };
    for (label, input) in [
        ("oracle field", variant("request", json!({}))),
        ("model path", variant("model", json!("models/x"))),
        ("model query", variant("model", json!("x?alt=json"))),
        (
            "non-canonical base",
            variant("baseUrl", json!("https://Synthetic.invalid/v1beta")),
        ),
        (
            "image content",
            variant(
                "messages",
                json!([{"role":"user","content":[{"type":"image","data":"AA==","mimeType":"image/png"}]}]),
            ),
        ),
        (
            "tool result",
            variant("messages", json!([{"role":"toolResult","content":[]}])),
        ),
        (
            "origin on user turn",
            variant(
                "messages",
                json!([{"role":"user","content":"hi","model":"x"}]),
            ),
        ),
        (
            "image without vision",
            variant(
                "messages",
                json!([{"role":"user","content":[{"type":"image","data":"aW1n","mimeType":"image/png"}]}]),
            ),
        ),
        (
            "unknown user block",
            variant(
                "messages",
                json!([{"role":"user","content":[{"type":"audio","data":"aW1n"}]}]),
            ),
        ),
        (
            "api on tool result",
            variant(
                "messages",
                json!([{"role":"toolResult","toolCallId":"c","toolName":"r","content":[],"isError":false,"api":"x"}]),
            ),
        ),
        (
            "assistant provider without input provider",
            variant(
                "messages",
                json!([{"role":"assistant","content":[{"type":"text","text":"x"}],"provider":"p"}]),
            ),
        ),
        (
            "thinking signature on text",
            variant(
                "messages",
                json!([{"role":"assistant","content":[{"type":"text","text":"x","thinkingSignature":"c2ln"}]}]),
            ),
        ),
        (
            "thinking without thinking",
            variant(
                "messages",
                json!([{"role":"assistant","content":[{"type":"thinking","thinkingSignature":"c2ln"}]}]),
            ),
        ),
        ("unknown choice", variant("toolChoice", json!("required"))),
        (
            "unknown level",
            variant("thinking", json!({"enabled": true, "level": "ULTRA"})),
        ),
        ("negative tokens", variant("maxTokens", json!(-1))),
        ("project without vertex", variant("project", json!("p"))),
        (
            "location without vertex",
            variant("location", json!("global")),
        ),
        (
            "lone surrogate",
            base.to_string().replace("\"s\"", "\"\\ud800\""),
        ),
    ] {
        assert!(
            serde_json::from_str::<Input>(&input).is_err() || {
                let parsed: Input = serde_json::from_str(&input).unwrap();
                build_request(&parsed, "faux-key").is_err()
            },
            "library accepted {label}"
        );
        let out = executable(&input);
        assert!(!out.status.success(), "executable accepted {label}");
        assert!(out.stdout.is_empty(), "partial stdout for {label}");
    }
}
