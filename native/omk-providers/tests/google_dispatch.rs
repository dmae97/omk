//! End to end over loopback HTTP: the request `google::build_request` produces reaches the
//! server byte for byte, and the recorded Node stream comes back as the same events.
use omk_providers::{
    google::{Input, build_request},
    google_dispatch::Prepared,
    transport::{Cancellation, Limits, Transport},
};
use serde_json::{Value, json};
use std::time::Duration;
use tokio::{
    io::{AsyncReadExt, AsyncWriteExt},
    net::TcpListener,
    time::Instant,
};

fn fixture(name: &str) -> Vec<Value> {
    let path = format!("{}/tests/fixtures/{name}.json", env!("CARGO_MANIFEST_DIR"));
    let text = std::fs::read_to_string(path).unwrap();
    serde_json::from_str::<Value>(&text).unwrap()["cases"]
        .as_array()
        .unwrap()
        .clone()
}

/// What the server saw, and what the client returned.
struct Exchange {
    head: String,
    body: Vec<u8>,
    events: Vec<Value>,
    message: Value,
}

/// Serves one response (`status`, `reply`) and records the request. With `cancel`, half the
/// reply is written and the client cancels at its first text delta.
fn exchange(input: &Value, status: u16, reply: Vec<u8>, cancel: bool) -> Exchange {
    let runtime = tokio::runtime::Builder::new_current_thread()
        .enable_all()
        .build()
        .unwrap();
    runtime.block_on(async {
        let listener = TcpListener::bind("127.0.0.1:0").await.unwrap();
        let base = format!("http://{}/v1beta", listener.local_addr().unwrap());
        let mut input = input.clone();
        input["baseUrl"] = json!(base);
        let input: Input = serde_json::from_value(input).unwrap();
        let request = build_request(&input, "faux-key").unwrap();
        let (first_event, mut seen) = tokio::sync::mpsc::unbounded_channel::<()>();
        let server = tokio::spawn(async move {
            let (mut socket, _) = listener.accept().await.unwrap();
            let mut raw = Vec::new();
            let split = loop {
                raw.push(socket.read_u8().await.unwrap());
                if raw.ends_with(b"\r\n\r\n") {
                    break raw.len();
                }
            };
            let head = String::from_utf8(raw.clone()).unwrap();
            let length: usize = head
                .lines()
                .find_map(|l| l.to_ascii_lowercase().strip_prefix("content-length: ").map(|v| v.trim().parse().unwrap()))
                .unwrap();
            let mut body = vec![0; length];
            socket.read_exact(&mut body).await.unwrap();
            let reason = if status == 200 { "OK" } else { "Error" };
            let header = format!(
                "HTTP/1.1 {status} {reason}\r\ncontent-type: text/event-stream\r\nContent-Length: {}\r\nConnection: close\r\n\r\n",
                reply.len()
            );
            socket.write_all(header.as_bytes()).await.unwrap();
            let half = if cancel { reply.len() / 2 } else { reply.len() };
            socket.write_all(&reply[..half]).await.unwrap();
            if cancel {
                seen.recv().await;
                let mut byte = [0];
                let _ = tokio::time::timeout(Duration::from_secs(2), socket.read(&mut byte)).await;
            }
            (head[..split].to_owned(), body)
        });
        let cancellation = Cancellation::default();
        let prepared = Prepared::new(&request, "synthetic", "gemini-synthetic").unwrap();
        let mut events = Vec::new();
        let limits = Limits {
            deadline: Instant::now() + Duration::from_secs(5),
            max_response_bytes: 1 << 20,
        };
        let message = prepared
            .send(&Transport::new().unwrap(), limits, &cancellation, 0, |event| {
                if cancel && event["type"] == "text_delta" {
                    cancellation.cancel();
                    let _ = first_event.send(());
                }
                events.push(event);
            })
            .await;
        let (head, body) = server.await.unwrap();
        Exchange { head, body, events, message }
    })
}

fn basic_input() -> Value {
    fixture("google")[0]["input"].clone()
}

fn stream_case(id: &str) -> Value {
    fixture("google-stream")
        .into_iter()
        .find(|c| c["id"] == id)
        .unwrap()
}

#[test]
fn request_bytes_reach_the_server_and_events_match_node() {
    let case = &fixture("google")[0];
    let reply = stream_case("tool-call");
    let exchange = exchange(
        &case["input"],
        200,
        reply["input"]["sse"].as_str().unwrap().into(),
        false,
    );
    let expected = &case["request"];
    assert_eq!(exchange.body, expected["body"].as_str().unwrap().as_bytes());
    let head = exchange.head.to_ascii_lowercase();
    assert!(head.starts_with("post /v1beta/models/"), "{head}");
    assert!(
        head.contains(":streamgeneratecontent?alt=sse http/1.1"),
        "{head}"
    );
    for (name, value) in expected["headers"].as_object().unwrap() {
        let line = format!(
            "{}: {}",
            name.to_ascii_lowercase(),
            value.as_str().unwrap().to_ascii_lowercase()
        );
        assert!(head.contains(&line), "missing {line}");
    }
    // The recorded stream used provider "synthetic" and the same model id.
    assert_eq!(Value::from(exchange.events), reply["events"]);
    assert_eq!(
        &exchange.message,
        reply["events"]
            .as_array()
            .unwrap()
            .last()
            .unwrap()
            .get("message")
            .unwrap()
    );
}

#[test]
fn rejected_status_fails_without_echoing_the_body() {
    // Shaped like SSE, so a parser that ever saw it would turn the secret into text events.
    let secret =
        br#"data: {"candidates":[{"content":{"parts":[{"text":"AIza-secret"}]}}]}"#.to_vec();
    let secret = [secret, b"\n\n".to_vec()].concat();
    let exchange = exchange(&basic_input(), 403, secret, false);
    let types: Vec<_> = exchange
        .events
        .iter()
        .map(|e| e["type"].as_str().unwrap())
        .collect();
    assert_eq!(types, ["start", "error"]);
    assert_eq!(exchange.message["stopReason"], "error");
    assert_eq!(exchange.message["errorMessage"], "provider response failed");
    assert!(!Value::from(exchange.events).to_string().contains("AIza"));
}

#[test]
fn cancellation_mid_stream_reports_aborted() {
    let reply = stream_case("text-many-chunks");
    let exchange = exchange(
        &basic_input(),
        200,
        reply["input"]["sse"].as_str().unwrap().into(),
        true,
    );
    assert_eq!(exchange.events.last().unwrap()["reason"], "aborted");
    assert_eq!(exchange.message["stopReason"], "aborted");
    assert_eq!(exchange.message["errorMessage"], "Request was aborted");
}

#[test]
fn unsafe_headers_and_methods_are_refused() {
    let request = json!({"url": "https://x.invalid", "method": "POST", "headers": {"host": "evil"}, "body": "{}"});
    assert!(Prepared::new(&request, "p", "m").is_err());
    let request = json!({"url": "https://x.invalid", "method": "GET", "headers": {}, "body": "{}"});
    assert!(Prepared::new(&request, "p", "m").is_err());
}
