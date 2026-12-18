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
    serde_json::from_str::<Corpus>(include_str!("fixtures/google-tools.json"))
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
fn tool_history_matches_sdk_bytes_through_library_and_executable() {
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
fn unsupported_tool_history_fails_without_partial_output() {
    let with = |messages: Value| {
        json!({
            "baseUrl": "https://synthetic.invalid/v1beta",
            "model": "synthetic-gemini",
            "reasoning": false,
            "system": "s",
            "messages": messages,
            "tools": [],
        })
        .to_string()
    };
    let call = |extra: Value| {
        let mut block = json!({"type": "toolCall", "id": "c", "name": "read", "arguments": {}});
        for (k, v) in extra.as_object().unwrap() {
            block[k] = v.clone();
        }
        with(json!([{"role": "assistant", "content": [block], "stopReason": "toolUse"}]))
    };
    let result = |content: Value| {
        with(json!([
            {"role": "assistant", "content": [{"type": "toolCall", "id": "c", "name": "read", "arguments": {}}]},
            {"role": "toolResult", "toolCallId": "c", "toolName": "read", "content": content, "isError": false},
        ]))
    };
    for (label, input) in [
        (
            "text signature on call",
            call(json!({"textSignature": "c2ln"})),
        ),
        ("redacted call", call(json!({"redacted": true}))),
        ("array arguments", call(json!({"arguments": [1]}))),
        ("string arguments", call(json!({"arguments": "{}"}))),
        ("null arguments", call(json!({"arguments": null}))),
        (
            "missing name",
            with(
                json!([{"role": "assistant", "content": [{"type": "toolCall", "id": "c", "arguments": {}}]}]),
            ),
        ),
        (
            "unknown stop",
            with(json!([{"role": "assistant", "content": [], "stopReason": "paused"}])),
        ),
        (
            "image result",
            result(json!([{"type": "image", "data": "AA==", "mimeType": "image/png"}])),
        ),
        (
            "malformed result",
            with(json!([{"role": "toolResult", "content": []}])),
        ),
        (
            "call signature on thinking",
            with(
                json!([{"role": "assistant", "content": [{"type": "thinking", "thinking": "x", "thoughtSignature": "c2ln"}]}]),
            ),
        ),
        (
            "thinking without text",
            with(json!([{"role": "assistant", "content": [{"type": "thinking", "text": "x"}]}])),
        ),
        (
            "tool call in user",
            with(
                json!([{"role": "user", "content": [{"type": "toolCall", "id": "c", "name": "r", "arguments": {}}]}]),
            ),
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
