//! `!command` config values resolve as Node records them, and only when the caller allows it.
#![cfg(unix)]
use omk_providers::{
    anthropic,
    auth::{Error, KeySources, Snapshot},
    catalog::Catalog,
    dispatch, google,
    stream_dispatch::Prepared,
};
use serde_json::{Value, json};
use std::time::{Duration, Instant};

fn stored(config: &str) -> Snapshot {
    let store = json!({"anthropic": {"type": "api_key", "key": config}}).to_string();
    Snapshot::from_json(Ok(Some(&store)))
}

fn key(snapshot: &Snapshot) -> Result<Option<String>, Error> {
    let sources = KeySources {
        runtime: None,
        environment: Some("environment-key"),
        fallback: Some("fallback-key"),
        include_fallback: true,
    };
    snapshot
        .resolve("anthropic", sources, |_| None)
        .map(|key| key.map(|key| key.expose().to_owned()))
}

#[test]
fn resolves_what_node_resolves() {
    let cases: Vec<Value> =
        serde_json::from_str(include_str!("fixtures/config-command.json")).unwrap();
    assert_eq!(cases.len(), 19);
    for case in &cases {
        let actual = key(&stored(case["config"].as_str().unwrap()).allow_commands());
        assert_eq!(
            actual,
            Ok(case["value"].as_str().map(str::to_owned)),
            "{}",
            case["name"]
        );
    }
}

#[test]
fn refuses_by_default_without_running() {
    let marker = std::env::temp_dir().join(format!("omk-command-{}", std::process::id()));
    let snapshot = stored(&format!("!touch '{}'; echo key", marker.display()));
    assert_eq!(key(&snapshot), Err(Error::CommandRequiresHost));
    assert!(!marker.exists());
}

#[test]
fn gives_up_after_ten_seconds() {
    for command in ["!echo key; sleep 14", "!sleep 14 & echo key"] {
        let start = Instant::now();
        assert_eq!(
            key(&stored(command).allow_commands()),
            Ok(None),
            "{command}"
        );
        let elapsed = start.elapsed();
        assert!(elapsed >= Duration::from_secs(10), "{command} {elapsed:?}");
        assert!(elapsed < Duration::from_secs(13), "{command} {elapsed:?}");
    }
}

/// Whether a models.json header holding `config` lets each request path build its request.
fn header_accepted(config: &str, allow: bool) -> [bool; 2] {
    let base = "https://synthetic.invalid/v1";
    let catalog = |api: &str| {
        let provider = json!({"api": api, "baseUrl": base, "apiKey": "faux-config",
            "headers": {"x-test": config},
            "models": [{"id": "synthetic", "reasoning": false, "input": ["text"]}]});
        Catalog::load(Some(
            &json!({"providers": {"synthetic": provider}}).to_string(),
        ))
    };
    let mut snapshot = Snapshot::from_json(Ok(None));
    if allow {
        snapshot = snapshot.allow_commands();
    }
    let sources = || KeySources {
        runtime: Some("faux-runtime"),
        environment: None,
        fallback: None,
        include_fallback: false,
    };
    let anthropic = json!({"model": "synthetic", "maxTokens": 64, "system": "", "user": "hi",
        "tools": []});
    let google = json!({"baseUrl": base, "model": "synthetic", "reasoning": false, "system": "",
        "messages": [{"role": "user", "content": "hi"}], "maxTokens": 64});
    let anthropic: anthropic::Input = serde_json::from_value(anthropic).unwrap();
    let google: google::Input = serde_json::from_value(google).unwrap();
    [
        dispatch::prepare(
            &catalog("anthropic-messages"),
            "synthetic",
            &anthropic,
            &snapshot,
            sources(),
            |_| None,
        )
        .is_ok(),
        Prepared::google(
            &catalog("google-generative-ai"),
            "synthetic",
            &google,
            &snapshot,
            sources(),
            |_| None,
        )
        .is_ok(),
    ]
}

#[test]
fn header_commands_follow_the_same_permission() {
    assert_eq!(header_accepted("plain", false), [true, true]);
    assert_eq!(header_accepted("!echo value", false), [false, false]);
    assert_eq!(header_accepted("!echo value", true), [true, true]);
    assert_eq!(header_accepted("!exit 1", true), [false, false]);
}

/// Runs the `provider stream` executable with a command as the stored key. Returns the request
/// head the server received, if any, and whether the executable refused the input.
fn executable(allow: Option<bool>) -> (Option<String>, bool) {
    use std::{
        io::{Read, Write},
        net::TcpListener,
        process::{Command, Stdio},
    };
    let corpus: Value = serde_json::from_str(include_str!("fixtures/dispatch.json")).unwrap();
    let case = &corpus["cases"][0];
    let listener = TcpListener::bind("127.0.0.1:0").unwrap();
    let base = format!("http://{}", listener.local_addr().unwrap());
    let overlay = case["overlay"].as_str().unwrap();
    let store = json!({"anthropic": {"type": "api_key", "key": "!echo from-command"}});
    let mut input = json!({"provider": "anthropic", "input": case["input"], "timeoutMs": 5000,
        "overlay": overlay.replace("https://synthetic.invalid/v1/", &base),
        "store": store.to_string()});
    if let Some(allow) = allow {
        input["allowCommands"] = json!(allow);
    }
    let mut child = Command::new(env!("CARGO_BIN_EXE_provider"))
        .arg("stream")
        .env_clear()
        .stdin(Stdio::piped())
        .stdout(Stdio::piped())
        .stderr(Stdio::piped())
        .spawn()
        .unwrap();
    let mut stdin = child.stdin.take().unwrap();
    stdin.write_all(input.to_string().as_bytes()).unwrap();
    drop(stdin);
    listener.set_nonblocking(true).unwrap();
    let deadline = Instant::now() + Duration::from_secs(10);
    let mut head = None;
    while head.is_none() && child.try_wait().unwrap().is_none() && Instant::now() < deadline {
        if let Ok((mut socket, _)) = listener.accept() {
            socket.set_nonblocking(false).unwrap();
            let (mut bytes, mut byte) = (Vec::new(), [0]);
            while !bytes.ends_with(b"\r\n\r\n") {
                socket.read_exact(&mut byte).unwrap();
                bytes.push(byte[0]);
            }
            head = Some(String::from_utf8(bytes).unwrap());
        }
        std::thread::sleep(Duration::from_millis(5));
    }
    drop(listener);
    let output = child.wait_with_output().unwrap();
    let refused = String::from_utf8(output.stderr)
        .unwrap()
        .starts_with("provider refused:");
    (head, refused)
}

#[test]
fn executable_runs_commands_only_when_asked() {
    assert_eq!(executable(None), (None, true));
    assert_eq!(executable(Some(false)), (None, true));
    let (head, _) = executable(Some(true));
    let head = head.expect("the request must be sent");
    assert!(head.contains("x-api-key: from-command\r\n"), "{head}");
}
