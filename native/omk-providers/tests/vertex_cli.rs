//! The real `provider` executable calling a Vertex model. One loopback server stands in for the
//! metadata server and for Vertex, so Application Default Credentials run end to end.
use serde_json::{Value, json};
use std::{
    io::{Read, Write},
    net::{TcpListener, TcpStream},
    process::{Command, Output, Stdio},
    time::Duration,
};

const TOKEN: &str = r#"{"access_token":"synthetic-token","expires_in":3599,"token_type":"Bearer"}"#;
const TOKEN_LINE: &str = "get /computemetadata/v1/instance/service-accounts/default/token?scopes=https%3a%2f%2fwww.googleapis.com%2fauth%2fcloud-platform http/1.1\r\n";
const MODEL_LINE: &str =
    "post /v1/publishers/google/models/gemini-2.5-flash:streamgeneratecontent?alt=sse http/1.1\r\n";

fn corpus() -> Value {
    serde_json::from_str(include_str!("fixtures/google-vertex-adc.json")).unwrap()
}

fn read_request(socket: &mut TcpStream) -> (String, String) {
    socket
        .set_read_timeout(Some(Duration::from_secs(5)))
        .unwrap();
    let mut head = Vec::new();
    let mut byte = [0];
    while !head.ends_with(b"\r\n\r\n") {
        socket.read_exact(&mut byte).unwrap();
        head.push(byte[0]);
    }
    let head = String::from_utf8(head).unwrap().to_ascii_lowercase();
    let length = head
        .lines()
        .find_map(|line| line.strip_prefix("content-length: ")?.parse().ok())
        .unwrap_or(0);
    let mut body = vec![0; length];
    socket.read_exact(&mut body).unwrap();
    (head, String::from_utf8(body).unwrap())
}

/// Runs `provider stream` against a server that gives one of `replies` to each connection.
fn stream(
    env: Value,
    runtime: Option<&str>,
    replies: Vec<(u16, &'static str, String)>,
) -> (Output, Vec<(String, String)>) {
    let listener = TcpListener::bind("127.0.0.1:0").unwrap();
    let address = listener.local_addr().unwrap().to_string();
    let base = format!("http://{address}");
    let mut input = corpus()["cases"][0]["input"].clone();
    input["baseUrl"] = json!(base);
    let mut payload = json!({
        "overlay": json!({"providers": {"google-vertex": {"baseUrl": base}}}).to_string(),
        "provider": "google-vertex",
        "input": input,
        "env": {
            "GOOGLE_CLOUD_PROJECT": "synthetic-project",
            "GOOGLE_CLOUD_LOCATION": "us-central1",
            "GCE_METADATA_HOST": address,
        },
        "timeoutMs": 5000,
    });
    for (name, value) in env.as_object().unwrap() {
        payload["env"][name] = value.clone();
    }
    if let Some(key) = runtime {
        payload["runtime"] = json!(key);
    }
    let mut child = Command::new(env!("CARGO_BIN_EXE_provider"))
        .arg("stream")
        .env_clear()
        .stdin(Stdio::piped())
        .stdout(Stdio::piped())
        .stderr(Stdio::piped())
        .spawn()
        .unwrap();
    child
        .stdin
        .take()
        .unwrap()
        .write_all(payload.to_string().as_bytes())
        .unwrap();
    listener.set_nonblocking(true).unwrap();
    let mut seen = Vec::new();
    let mut replies = replies.into_iter();
    // Ends with the child, so a refused request cannot leave the server waiting.
    while child.try_wait().unwrap().is_none() {
        let Ok((mut socket, _)) = listener.accept() else {
            std::thread::sleep(Duration::from_millis(2));
            continue;
        };
        socket.set_nonblocking(false).unwrap();
        seen.push(read_request(&mut socket));
        let (status, headers, body) = replies.next().expect("unexpected request");
        write!(
            socket,
            "HTTP/1.1 {status} X\r\n{headers}Content-Length: {}\r\nConnection: close\r\n\r\n{body}",
            body.len()
        )
        .unwrap();
    }
    assert_eq!(replies.count(), 0, "every reply is used");
    (child.wait_with_output().unwrap(), seen)
}

fn lines(output: &Output) -> Vec<Value> {
    assert!(
        output.status.success(),
        "{}: {}",
        output.status,
        String::from_utf8_lossy(&output.stderr)
    );
    String::from_utf8(output.stdout.clone())
        .unwrap()
        .lines()
        .map(|line| serde_json::from_str(line).unwrap())
        .collect()
}

fn event_types(lines: &[Value]) -> Vec<&str> {
    lines
        .iter()
        .filter_map(|line| line["event"]["type"].as_str())
        .collect()
}

fn answered() -> (u16, &'static str, String) {
    let sse = corpus()["sse"].as_str().unwrap().to_owned();
    (200, "content-type: text/event-stream\r\n", sse)
}

#[test]
fn metadata_credentials_authorize_a_streamed_call() {
    let google = "metadata-flavor: Google\r\n";
    let (output, seen) = stream(
        json!({}),
        None,
        vec![(200, google, TOKEN.into()), answered()],
    );
    let lines = lines(&output);
    assert!(seen[0].0.starts_with(TOKEN_LINE), "{}", seen[0].0);
    assert!(
        seen[0].0.contains("metadata-flavor: google\r\n"),
        "{}",
        seen[0].0
    );
    assert!(seen[1].0.starts_with(MODEL_LINE), "{}", seen[1].0);
    assert!(
        seen[1]
            .0
            .contains("authorization: bearer synthetic-token\r\n"),
        "{}",
        seen[1].0
    );
    assert!(!seen[1].0.contains("x-goog-api-key"), "{}", seen[1].0);
    let recorded = &corpus()["cases"][0];
    assert_eq!(seen[1].1, recorded["request"]["body"].as_str().unwrap());
    assert_eq!(json!(event_types(&lines)), recorded["events"]);
    let result = &lines.last().unwrap()["result"];
    for (name, value) in recorded["message"].as_object().unwrap() {
        assert_eq!(&result[name], value, "{name}");
    }
}

#[test]
fn an_api_key_needs_no_exchange() {
    let (output, seen) = stream(json!({}), Some("faux-key"), vec![answered()]);
    assert_eq!(
        lines(&output).last().unwrap()["result"]["stopReason"],
        "stop"
    );
    assert_eq!(seen.len(), 1);
    assert!(seen[0].0.starts_with(MODEL_LINE), "{}", seen[0].0);
    assert!(seen[0].0.contains("x-goog-api-key: faux-key\r\n"));
    assert!(!seen[0].0.contains("authorization"), "{}", seen[0].0);
}

#[test]
fn a_failed_exchange_is_an_error_event_without_the_server_text() {
    let present = json!({"METADATA_SERVER_DETECTION": "assume-present"});
    let body = r#"{"error":"secret detail"}"#.to_owned();
    let (output, seen) = stream(present, None, vec![(403, "", body)]);
    let lines = lines(&output);
    assert_eq!(seen.len(), 1, "a refused exchange sends no model request");
    assert_eq!(event_types(&lines), ["error"]);
    let result = &lines.last().unwrap()["result"];
    assert_eq!(result["stopReason"], "error");
    assert_eq!(result["api"], "google-vertex");
    assert!(
        result["errorMessage"].as_str().unwrap().contains("403"),
        "{result}"
    );
    assert!(!String::from_utf8_lossy(&output.stdout).contains("secret detail"));
}

#[test]
fn a_missing_project_is_refused_before_any_request() {
    let (output, seen) = stream(json!({"GOOGLE_CLOUD_PROJECT": ""}), None, Vec::new());
    assert!(!output.status.success());
    assert!(output.stdout.is_empty() && seen.is_empty());
    let recorded = corpus();
    let node = recorded["cases"]
        .as_array()
        .unwrap()
        .iter()
        .find(|case| case["id"] == "project-missing")
        .unwrap()["error"]
        .as_str()
        .unwrap();
    let stderr = String::from_utf8(output.stderr).unwrap();
    assert!(stderr.contains(node), "{stderr}");
}
