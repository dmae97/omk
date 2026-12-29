//! Access tokens over real loopback sockets: one exchange serves a conversation, and keeping the
//! token never fails a call that a fresh one would have served.
use omk_providers::{
    adc::Tokens,
    auth::{KeySources, Snapshot},
    catalog::Catalog,
    transport::{Cancellation, Limits, Transport},
    vertex::Vertex,
};
use serde_json::{Value, json};
use std::{
    collections::BTreeMap,
    sync::{Arc, Mutex},
    time::Duration,
};
use tokio::{
    io::{AsyncReadExt, AsyncWriteExt},
    net::{TcpListener, TcpStream},
    time::Instant,
};

const NOW: u64 = 1_790_000_000_000;
const HOUR: u64 = 3600;

/// What the server saw: `token` for a credential request, else the bearer token of the call.
type Log = Arc<Mutex<Vec<String>>>;
/// `(calls so far, bearer or None for a credential request) -> (status, body)`.
type Script = fn(usize, Option<&str>) -> (u16, String);

struct Server {
    address: String,
    log: Log,
}

fn sse() -> String {
    let corpus: Value =
        serde_json::from_str(include_str!("fixtures/google-vertex-adc.json")).unwrap();
    corpus["sse"].as_str().unwrap().to_owned()
}

fn minted(n: usize, seconds: u64) -> String {
    json!({"access_token": format!("token-{n}"), "expires_in": seconds}).to_string()
}

async fn answer(mut socket: TcpStream, log: Log, script: Script) {
    let mut head = Vec::new();
    while !head.ends_with(b"\r\n\r\n") {
        let Ok(byte) = socket.read_u8().await else {
            return;
        };
        head.push(byte);
    }
    let head = String::from_utf8(head).unwrap();
    let header = |name: &str| {
        head.lines()
            .find_map(|line| line.strip_prefix(name).map(str::to_owned))
    };
    let length = header("content-length: ").map_or(0, |n| n.parse().unwrap());
    socket.read_exact(&mut vec![0; length]).await.unwrap();
    let bearer = header("authorization: Bearer ");
    let count = {
        let mut log = log.lock().unwrap();
        log.push(bearer.clone().unwrap_or_else(|| "token".into()));
        log.len()
    };
    let (status, body) = script(count, bearer.as_deref());
    if status == 0 {
        // Holds the connection open without answering.
        let _ = socket.read_u8().await;
        return;
    }
    // Only Google's metadata server signs its answers, and here that is the one that succeeds.
    let flavor = if status == 200 { "Google" } else { "none" };
    let reply = format!(
        "HTTP/1.1 {status} X\r\nMetadata-Flavor: {flavor}\r\nContent-Length: {}\r\nConnection: close\r\n\r\n{body}",
        body.len()
    );
    let _ = socket.write_all(reply.as_bytes()).await;
}

impl Server {
    async fn start(script: Script) -> Self {
        let listener = TcpListener::bind("127.0.0.1:0").await.unwrap();
        let address = listener.local_addr().unwrap().to_string();
        let log = Log::default();
        let seen = log.clone();
        tokio::spawn(async move {
            while let Ok((socket, _)) = listener.accept().await {
                tokio::spawn(answer(socket, seen.clone(), script));
            }
        });
        Self { address, log }
    }

    fn vertex(&self, extra: &[(&str, &str)]) -> Vertex {
        self.vertex_with(json!({}), extra)
    }

    fn vertex_with(&self, headers: Value, extra: &[(&str, &str)]) -> Vertex {
        let base = format!("http://{}", self.address);
        let overlay = json!({"providers": {"synthetic": {
            "api": "google-vertex",
            "baseUrl": base,
            "apiKey": "<authenticated>",
            "headers": headers,
            "models": [{"id": "m", "reasoning": false, "input": ["text"]}],
        }}});
        let input = json!({
            "api": "google-vertex",
            "baseUrl": base,
            "model": "m",
            "reasoning": false,
            "system": "",
            "messages": [{"role": "user", "content": "hi"}],
        });
        let mut env = BTreeMap::from([
            ("GOOGLE_CLOUD_PROJECT", "p"),
            ("GOOGLE_CLOUD_LOCATION", "us-central1"),
            ("METADATA_SERVER_DETECTION", "assume-present"),
            ("GCE_METADATA_HOST", &self.address),
        ]);
        env.extend(extra.iter().copied());
        let sources = KeySources {
            runtime: None,
            environment: None,
            fallback: None,
            include_fallback: true,
        };
        Vertex::prepare(
            &Catalog::load(Some(&overlay.to_string())),
            "synthetic",
            &serde_json::from_value(input).unwrap(),
            &Snapshot::from_json(Ok(None)),
            sources,
            |name| env.get(name).map(|value| (*value).to_owned()),
        )
        .unwrap()
    }

    fn log(&self) -> Vec<String> {
        self.log.lock().unwrap().clone()
    }
}

async fn call(vertex: Vertex, tokens: &Tokens, now: u64, cancel: &Cancellation) -> Value {
    call_within(Duration::from_secs(5), vertex, tokens, now, cancel).await
}

async fn call_within(
    time: Duration,
    vertex: Vertex,
    tokens: &Tokens,
    now: u64,
    cancel: &Cancellation,
) -> Value {
    let limits = Limits {
        deadline: Instant::now() + time,
        max_response_bytes: 1 << 20,
    };
    let transport = Transport::new().unwrap();
    let mut events = Vec::new();
    let message = vertex
        .send(tokens, &transport, limits, cancel, now, |event| {
            events.push(event["type"].as_str().unwrap().to_owned());
        })
        .await;
    let ends = |event: &String| event == "done" || event == "error";
    assert_eq!(events.iter().position(ends), Some(events.len() - 1));
    message
}

fn run<T>(test: impl Future<Output = T>) -> T {
    tokio::runtime::Builder::new_current_thread()
        .enable_all()
        .build()
        .unwrap()
        .block_on(test)
}

#[test]
fn one_exchange_serves_a_conversation_until_five_minutes_before_expiry() {
    run(async {
        let server = Server::start(|n, bearer| match bearer {
            None => (200, minted(n, HOUR)),
            Some(_) => (200, sse()),
        })
        .await;
        let tokens = Tokens::default();
        let cancel = Cancellation::default();
        let last_reuse = NOW + (HOUR - 5 * 60) * 1000 - 1;
        for now in [NOW, NOW + 1, last_reuse, last_reuse + 1] {
            let message = call(server.vertex(&[]), &tokens, now, &cancel).await;
            assert_eq!(message["stopReason"], "stop");
        }
        assert_eq!(
            server.log(),
            ["token", "token-1", "token-1", "token-1", "token", "token-5"]
        );
    });
}

#[test]
fn concurrent_calls_share_one_exchange() {
    run(async {
        let server = Server::start(|n, bearer| match bearer {
            None => (200, minted(n, HOUR)),
            Some(_) => (200, sse()),
        })
        .await;
        let tokens = Arc::new(Tokens::default());
        let calls: Vec<_> = (0..4)
            .map(|_| {
                let (vertex, tokens) = (server.vertex(&[]), tokens.clone());
                tokio::spawn(
                    async move { call(vertex, &tokens, NOW, &Cancellation::default()).await },
                )
            })
            .collect();
        for call in calls {
            assert_eq!(call.await.unwrap()["stopReason"], "stop");
        }
        let log = server.log();
        assert_eq!(log.iter().filter(|entry| *entry == "token").count(), 1);
        assert_eq!(log.len(), 5);
    });
}

#[test]
fn concurrent_calls_share_a_failed_exchange_and_the_next_call_tries_again() {
    run(async {
        let server = Server::start(|_, _| (503, "{}".into())).await;
        let tokens = Arc::new(Tokens::default());
        let failed = |vertex: Vertex, tokens: Arc<Tokens>| {
            tokio::spawn(async move {
                let cancel = Cancellation::default();
                call_within(Duration::from_secs(60), vertex, &tokens, NOW, &cancel).await
            })
        };
        let calls: Vec<_> = (0..4)
            .map(|_| failed(server.vertex(&[]), tokens.clone()))
            .collect();
        for call in calls {
            let message = call.await.unwrap();
            let text = message["errorMessage"].as_str().unwrap();
            assert!(text.contains("status code 503"), "{text}");
        }
        assert_eq!(server.log().len(), 4, "one exchange with three retries");
        failed(server.vertex(&[]), tokens).await.unwrap();
        assert_eq!(server.log().len(), 8);
    });
}

#[test]
fn a_configured_authorization_header_is_not_sent_twice() {
    run(async {
        let server = Server::start(|n, bearer| match bearer {
            None => (200, minted(n, HOUR)),
            Some(_) => (401, "{}".into()),
        })
        .await;
        let tokens = Tokens::default();
        let headers = json!({"Authorization": "Bearer gateway"});
        for _ in 0..2 {
            let vertex = server.vertex_with(headers.clone(), &[]);
            call(vertex, &tokens, NOW, &Cancellation::default()).await;
        }
        assert_eq!(server.log(), ["token", "gateway", "gateway"]);
    });
}

#[test]
fn another_credential_never_gets_the_kept_token() {
    run(async {
        let server = Server::start(|n, bearer| match bearer {
            None => (200, minted(n, HOUR)),
            Some(_) => (200, sse()),
        })
        .await;
        let tokens = Tokens::default();
        let cancel = Cancellation::default();
        call(server.vertex(&[]), &tokens, NOW, &cancel).await;
        let billed = server.vertex(&[("GOOGLE_CLOUD_QUOTA_PROJECT", "other")]);
        call(billed, &tokens, NOW, &cancel).await;
        let account = server.address.replace("127.0.0.1", "localhost");
        let account = server.vertex(&[
            ("GOOGLE_CLOUD_QUOTA_PROJECT", "other"),
            ("GCE_METADATA_HOST", &account),
        ]);
        call(account, &tokens, NOW, &cancel).await;
        assert_eq!(
            server.log(),
            ["token", "token-1", "token", "token-3", "token", "token-5"]
        );
    });
}

#[test]
fn a_revoked_kept_token_is_replaced_once_and_the_call_succeeds() {
    run(async {
        let server = Server::start(|n, bearer| match bearer {
            None => (200, minted(n, HOUR)),
            Some("token-1") if n > 2 => (401, "revoked".into()),
            Some(_) => (200, sse()),
        })
        .await;
        let tokens = Tokens::default();
        let cancel = Cancellation::default();
        for _ in 0..2 {
            let message = call(server.vertex(&[]), &tokens, NOW, &cancel).await;
            assert_eq!(message["stopReason"], "stop");
        }
        assert_eq!(
            server.log(),
            ["token", "token-1", "token-1", "token", "token-4"]
        );
    });
}

#[test]
fn a_fresh_token_that_is_refused_is_not_retried() {
    run(async {
        let server = Server::start(|n, bearer| match bearer {
            None => (200, minted(n, HOUR)),
            Some(_) => (401, "secret detail".into()),
        })
        .await;
        let tokens = Tokens::default();
        let cancel = Cancellation::default();
        let message = call(server.vertex(&[]), &tokens, NOW, &cancel).await;
        assert_eq!(message["stopReason"], "error");
        assert_eq!(message["errorMessage"], "provider response failed");
        assert_eq!(server.log(), ["token", "token-1"]);
    });
}

#[test]
fn a_token_without_a_known_lifetime_is_used_once() {
    run(async {
        let server = Server::start(|n, bearer| match bearer {
            None => (
                200,
                json!({"access_token": format!("token-{n}")}).to_string(),
            ),
            Some(_) => (200, sse()),
        })
        .await;
        let tokens = Tokens::default();
        let cancel = Cancellation::default();
        for _ in 0..2 {
            call(server.vertex(&[]), &tokens, NOW, &cancel).await;
        }
        assert_eq!(server.log(), ["token", "token-1", "token", "token-3"]);
    });
}

#[test]
fn cancelling_during_the_exchange_aborts_and_frees_the_tokens() {
    run(async {
        let server = Server::start(|n, bearer| match (n, bearer) {
            (1, _) => (0, String::new()),
            (n, None) => (200, minted(n, HOUR)),
            (_, Some(_)) => (200, sse()),
        })
        .await;
        let tokens = Tokens::default();
        let cancel = Cancellation::default();
        let (log, stop) = (server.log.clone(), cancel.clone());
        tokio::spawn(async move {
            while log.lock().unwrap().is_empty() {
                tokio::time::sleep(Duration::from_millis(1)).await;
            }
            stop.cancel();
        });
        let message = call(server.vertex(&[]), &tokens, NOW, &cancel).await;
        assert_eq!(message["stopReason"], "aborted");
        assert_eq!(message["errorMessage"], "Request was aborted");
        let next = Cancellation::default();
        let message = call(server.vertex(&[]), &tokens, NOW, &next).await;
        assert_eq!(message["stopReason"], "stop");
    });
}

#[test]
fn a_call_waiting_for_an_exchange_ends_at_its_own_deadline() {
    run(async {
        let server = Server::start(|_, _| (0, String::new())).await;
        let tokens = Arc::new(Tokens::default());
        let (vertex, shared) = (server.vertex(&[]), tokens.clone());
        let slow = tokio::spawn(async move {
            call_within(
                Duration::from_secs(20),
                vertex,
                &shared,
                NOW,
                &Cancellation::default(),
            )
            .await
        });
        while server.log().is_empty() {
            tokio::time::sleep(Duration::from_millis(1)).await;
        }
        let (time, cancel) = (Duration::from_millis(100), Cancellation::default());
        let message = call_within(time, server.vertex(&[]), &tokens, NOW, &cancel).await;
        let text = message["errorMessage"].as_str().unwrap();
        assert!(text.contains("timed out"), "{text}");
        cancel.cancel();
        let message = call(server.vertex(&[]), &tokens, NOW, &cancel).await;
        assert_eq!(message["stopReason"], "aborted");
        assert!(!slow.is_finished(), "waited for the other call");
    });
}

#[test]
fn a_machine_without_a_metadata_server_has_no_credentials() {
    run(async {
        let server = Server::start(|_, _| (404, "nothing here".into())).await;
        let tokens = Tokens::default();
        let vertex = server.vertex(&[("METADATA_SERVER_DETECTION", "")]);
        let message = call(vertex, &tokens, NOW, &Cancellation::default()).await;
        let text = message["errorMessage"].as_str().unwrap();
        assert!(
            text.contains("gcloud auth application-default login"),
            "{text}"
        );
        assert_eq!(server.log(), ["token"], "asked once, not retried");
    });
}

#[test]
fn a_silent_metadata_server_is_given_up_before_the_deadline_of_the_call() {
    run(async {
        let server = Server::start(|_, _| (0, String::new())).await;
        let tokens = Tokens::default();
        let vertex = server.vertex(&[("METADATA_SERVER_DETECTION", "")]);
        let (time, cancel) = (Duration::from_secs(20), Cancellation::default());
        let started = Instant::now();
        let message = call_within(time, vertex, &tokens, NOW, &cancel).await;
        let waited = started.elapsed();
        let text = message["errorMessage"].as_str().unwrap();
        assert!(
            text.contains("Could not load the default credentials"),
            "{text}"
        );
        assert!(waited < Duration::from_secs(15), "{waited:?}");
    });
}
