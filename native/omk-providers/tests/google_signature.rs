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
