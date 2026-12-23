//! End to end over loopback HTTP, for each provider on the shared stream dispatch: the
//! request its builder produces reaches the server byte for byte with every header, and a
//! recorded Node stream comes back as the same events.
use omk_providers::{
    auth::{KeySources, Snapshot},
    catalog::Catalog,
    google,
    google_stream::GoogleStream,
    openai_completions,
    openai_completions_stream::CompletionsStream,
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

const KEY: &str = "faux-key";

fn fixture(name: &str) -> Vec<Value> {
    let path = format!("{}/tests/fixtures/{name}.json", env!("CARGO_MANIFEST_DIR"));
    let text = std::fs::read_to_string(path).unwrap();
    serde_json::from_str::<Value>(&text).unwrap()["cases"]
        .as_array()
        .unwrap()
        .clone()
}

fn case(name: &str, id: &str) -> Value {
    fixture(name).into_iter().find(|c| c["id"] == id).unwrap()
}

/// One provider on the shared boundary: its request corpus, base path, request preparer and
/// parser, plus a recorded stream whose `input` names the parser's provider and model.
struct Provider {
    requests: &'static str,
    base_path: &'static str,
    prepare: fn(&str, Value) -> Prepared,
    parser: fn(&Value) -> Box<dyn FnOnce() -> Parser>,
    streams: &'static str,
}

fn synthetic_catalog(api: &str, base_url: &str, model: &str) -> Catalog {
    let overlay = json!({
        "providers": {
            "synthetic": {
                "api": api,
                "baseUrl": base_url,
                "apiKey": KEY,
                "models": [{"id": model, "reasoning": false, "input": ["text"]}],
            }
        }
    })
    .to_string();
    Catalog::load(Some(&overlay))
}

fn default_sources() -> KeySources<'static> {
    KeySources {
        runtime: None,
        environment: None,
        fallback: None,
        include_fallback: true,
    }
}

/// The parsers behind one type, so a test can pick either.
enum Parser {
    Google(GoogleStream),
    Completions(CompletionsStream),
}

impl ResponseStream for Parser {
    fn feed(&mut self, bytes: &[u8]) -> Vec<Value> {
        match self {
            Self::Google(p) => p.feed(bytes),
            Self::Completions(p) => p.feed(bytes),
        }
    }
    fn finish(self, error: Option<String>, aborted: bool) -> Vec<Value> {
        match self {
            Self::Google(p) => ResponseStream::finish(p, error, aborted),
            Self::Completions(p) => ResponseStream::finish(p, error, aborted),
        }
    }
}

const GOOGLE: Provider = Provider {
    requests: "google",
    base_path: "/v1beta",
    prepare: |base_url, input| {
        let model = input["model"].as_str().unwrap().to_owned();
        let catalog = synthetic_catalog("google-generative-ai", base_url, &model);
        let input: google::Input = serde_json::from_value(input).unwrap();
        let snapshot = Snapshot::from_json(Ok(None));
        Prepared::google(
            &catalog,
            "synthetic",
            &input,
            &snapshot,
            default_sources(),
            |_| None,
        )
        .unwrap()
    },
    parser: |input| {
        let (provider, model) = names(input);
        Box::new(move || Parser::Google(GoogleStream::new(&provider, &model, 0)))
    },
    streams: "google-stream",
};

const COMPLETIONS: Provider = Provider {
    requests: "openai-completions",
    base_path: "/v1",
    prepare: |base_url, input| {
        let model = input["model"].as_str().unwrap().to_owned();
        let catalog = synthetic_catalog("openai-completions", base_url, &model);
        let input: openai_completions::Input = serde_json::from_value(input).unwrap();
        let snapshot = Snapshot::from_json(Ok(None));
        Prepared::completions(
            &catalog,
            "synthetic",
            &input,
            &snapshot,
            default_sources(),
            |_| None,
        )
        .unwrap()
    },
    parser: |input| {
        let (provider, model) = names(input);
        let base = input["baseUrl"].as_str().unwrap().to_owned();
        Box::new(move || Parser::Completions(CompletionsStream::new(&provider, &model, &base)))
    },
    streams: "openai-completions-stream",
};

fn names(input: &Value) -> (String, String) {
    let text = |key: &str| input[key].as_str().unwrap().to_owned();
    (text("provider"), text("model"))
}

/// What the server saw, and what the client returned.
struct Exchange {
    head: String,
    body: Vec<u8>,
    events: Vec<Value>,
    message: Value,
}

/// Serves one response for `provider` and records the request: request case 0, the body of
/// the stream case `stream`, `status`. With `cancel`, half the body is written and the
/// client cancels at its first text delta.
fn exchange_with_options(
    provider: &Provider,
    stream: &str,
    status: u16,
    body: Option<Vec<u8>>,
    cancel: bool,
    max_response_bytes: usize,
    chunked_split: Option<usize>,
) -> Exchange {
    let recorded = case(provider.streams, stream);
    let reply = body.unwrap_or_else(|| recorded["input"]["sse"].as_str().unwrap().into());
    let make_parser = (provider.parser)(&recorded["input"]);
    let runtime = tokio::runtime::Builder::new_current_thread()
        .enable_all()
        .build()
        .unwrap();
    runtime.block_on(async {
        let listener = TcpListener::bind("127.0.0.1:0").await.unwrap();
        let base_url = format!("http://{}{}", listener.local_addr().unwrap(), provider.base_path);
        let mut input = fixture(provider.requests)[0]["input"].clone();
        input["baseUrl"] = json!(base_url);
        let prepared = (provider.prepare)(&base_url, input);
        let (first_event, mut seen) = tokio::sync::mpsc::unbounded_channel::<()>();
        let server = tokio::spawn(async move {
            let (mut socket, _) = listener.accept().await.unwrap();
            let mut head = Vec::new();
            while !head.ends_with(b"\r\n\r\n") {
                head.push(socket.read_u8().await.unwrap());
            }
            let head = String::from_utf8(head).unwrap();
            let length: usize = head
                .lines()
                .find_map(|line| line.to_ascii_lowercase().strip_prefix("content-length: ")?.trim().parse().ok())
                .unwrap();
            let mut body = vec![0; length];
            socket.read_exact(&mut body).await.unwrap();
            let reason = if status == 200 { "OK" } else { "Error" };
            if let Some(split) = chunked_split {
                let status_line = format!(
                    "HTTP/1.1 {status} {reason}\r\ncontent-type: text/event-stream\r\nTransfer-Encoding: chunked\r\nConnection: close\r\n\r\n"
                );
                let _ = socket.write_all(status_line.as_bytes()).await;
                for part in [&reply[..split], &reply[split..]] {
                    if part.is_empty() {
                        continue;
                    }
                    let header = format!("{:x}\r\n", part.len());
                    if socket.write_all(header.as_bytes()).await.is_err()
                        || socket.write_all(part).await.is_err()
                        || socket.write_all(b"\r\n").await.is_err()
                    {
                        break;
                    }
                }
                let _ = socket.write_all(b"0\r\n\r\n").await;
            } else {
                let status_line = format!(
                    "HTTP/1.1 {status} {reason}\r\ncontent-type: text/event-stream\r\nContent-Length: {}\r\nConnection: close\r\n\r\n",
                    reply.len()
                );
                socket.write_all(status_line.as_bytes()).await.unwrap();
                let written = if cancel { reply.len() / 2 } else { reply.len() };
                socket.write_all(&reply[..written]).await.unwrap();
                if cancel {
                    seen.recv().await;
                    let mut byte = [0];
                    let _ = tokio::time::timeout(Duration::from_secs(2), socket.read(&mut byte)).await;
                }
            }
            (head, body)
        });
        let cancellation = Cancellation::default();
        let limits = Limits {
            deadline: Instant::now() + Duration::from_secs(5),
            max_response_bytes,
        };
        let mut events = Vec::new();
        let message = prepared
            .send(make_parser(), &Transport::new().unwrap(), limits, &cancellation, |event| {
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

fn exchange(
    provider: &Provider,
    stream: &str,
    status: u16,
    body: Option<Vec<u8>>,
    cancel: bool,
) -> Exchange {
    exchange_with_options(provider, stream, status, body, cancel, 1 << 20, None)
}

fn request_and_events_round_trip(provider: &Provider, stream: &str, request_line: &str) {
    let exchange = exchange(provider, stream, 200, None, false);
    let expected = &fixture(provider.requests)[0]["request"];
    assert_eq!(exchange.body, expected["body"].as_str().unwrap().as_bytes());
    let head = exchange.head.to_ascii_lowercase();
    assert!(head.starts_with(request_line), "{head}");
    for (name, value) in expected["headers"].as_object().unwrap() {
        let line = format!("{name}: {}", value.as_str().unwrap()).to_ascii_lowercase();
        assert!(head.contains(&line), "missing {line}");
    }
    let recorded = case(provider.streams, stream)["events"].clone();
    assert_eq!(
        &exchange.message,
        &recorded.as_array().unwrap().last().unwrap()["message"]
    );
    assert_eq!(Value::from(exchange.events), recorded);
}

/// SSE-shaped, so a parser that ever saw it would turn the secret into text events.
fn rejected_body_is_never_parsed(provider: &Provider, stream: &str, body: &str) {
    let exchange = exchange(provider, stream, 403, Some(body.into()), false);
    let types: Vec<_> = exchange
        .events
        .iter()
        .map(|e| e["type"].as_str().unwrap())
        .collect();
    assert_eq!(types, ["start", "error"]);
    assert_eq!(exchange.message["stopReason"], "error");
    assert_eq!(exchange.message["errorMessage"], "provider response failed");
    assert!(!Value::from(exchange.events).to_string().contains("secret"));
}

fn cancellation_reports_aborted(provider: &Provider, stream: &str) {
    let exchange = exchange(provider, stream, 200, None, true);
    assert_eq!(exchange.events.last().unwrap()["reason"], "aborted");
    assert_eq!(exchange.message["stopReason"], "aborted");
    assert_eq!(exchange.message["errorMessage"], "Request was aborted");
}

#[test]
fn google_request_and_events_round_trip() {
    let line = "post /v1beta/models/";
    request_and_events_round_trip(&GOOGLE, "tool-call", line);
}

#[test]
fn completions_request_and_events_round_trip() {
    request_and_events_round_trip(
        &COMPLETIONS,
        "tool-call-streamed-args",
        "post /v1/chat/completions http/1.1",
    );
}

#[test]
fn google_rejected_body_is_never_parsed() {
    let body = "data: {\"candidates\":[{\"content\":{\"parts\":[{\"text\":\"secret\"}]}}]}\n\n";
    rejected_body_is_never_parsed(&GOOGLE, "text-one-chunk", body);
}

#[test]
fn completions_rejected_body_is_never_parsed() {
    let body = "data: {\"choices\":[{\"index\":0,\"delta\":{\"content\":\"secret\"}}]}\n\n";
    rejected_body_is_never_parsed(&COMPLETIONS, "text", body);
}

#[test]
fn google_cancellation_reports_aborted() {
    cancellation_reports_aborted(&GOOGLE, "text-many-chunks");
}

#[test]
fn completions_cancellation_reports_aborted() {
    cancellation_reports_aborted(&COMPLETIONS, "text");
}

fn response_exceeding_byte_limit_ends_with_error(provider: &Provider, stream: &str, first: &str) {
    let second = format!("{first}{first}");
    let oversized_body = format!("{first}{second}").into_bytes();
    let content_length_exchange = exchange_with_options(
        provider,
        stream,
        200,
        Some(oversized_body.clone()),
        false,
        first.len() + 4,
        None,
    );
    assert_eq!(
        content_length_exchange.events.last().unwrap()["type"],
        "error"
    );
    assert_eq!(content_length_exchange.message["stopReason"], "error");
    assert_eq!(
        content_length_exchange.message["errorMessage"],
        "provider response failed"
    );
    assert!(
        !content_length_exchange
            .events
            .iter()
            .any(|e| e["type"] == "done")
    );

    let chunked_exchange = exchange_with_options(
        provider,
        stream,
        200,
        Some(oversized_body),
        false,
        first.len() + 4,
        Some(first.len()),
    );
    assert_eq!(chunked_exchange.events.last().unwrap()["type"], "error");
    assert_eq!(chunked_exchange.message["stopReason"], "error");
    assert_eq!(
        chunked_exchange.message["errorMessage"],
        "provider response failed"
    );
    assert!(!chunked_exchange.events.iter().any(|e| e["type"] == "done"));
}

#[test]
fn google_response_exceeding_byte_limit_ends_with_error() {
    let frame = "data: {\"candidates\":[{\"content\":{\"parts\":[{\"text\":\"hi\"}]}}]}\n\n";
    response_exceeding_byte_limit_ends_with_error(&GOOGLE, "text-one-chunk", frame);
}

#[test]
fn completions_response_exceeding_byte_limit_ends_with_error() {
    let frame = "data: {\"choices\":[{\"index\":0,\"delta\":{\"content\":\"hi\"}}]}\n\n";
    response_exceeding_byte_limit_ends_with_error(&COMPLETIONS, "text", frame);
}
