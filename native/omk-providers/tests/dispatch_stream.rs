use omk_providers::{
    auth::{KeySources, Snapshot},
    catalog::Catalog,
    dispatch,
    transport::{Cancellation, Limits, Transport},
};
use serde_json::{Value, json};
use std::{
    io::{BufRead, BufReader, Read, Write},
    net::TcpListener,
    process::{Command, Stdio},
    sync::mpsc,
    time::Duration,
};
#[test]
fn executable_flushes_text_delta_before_the_server_releases_eof() {
    let corpus: Value = serde_json::from_str(include_str!("fixtures/dispatch.json")).unwrap();
    let case = &corpus["cases"][0];
    let streams: Value = serde_json::from_str(include_str!("fixtures/anthropic.json")).unwrap();
    let split = streams["cases"]
        .as_array()
        .unwrap()
        .iter()
        .find(|c| c["id"] == "cancel-mid")
        .unwrap();
    let chunks: Vec<Vec<u8>> = serde_json::from_value(split["chunks"].clone()).unwrap();
    let prefix = chunks[0].len();
    let wire: Vec<u8> = chunks.into_iter().flatten().collect();
    let listener = TcpListener::bind("127.0.0.1:0").unwrap();
    let base = format!("http://{}", listener.local_addr().unwrap());
    let overlay = case["overlay"]
        .as_str()
        .unwrap()
        .replace("https://synthetic.invalid/v1/", &base);
    let (sent, received) = mpsc::channel();
    let server = std::thread::spawn(move || {
        let (mut socket, _) = listener.accept().unwrap();
        socket
            .set_read_timeout(Some(Duration::from_secs(3)))
            .unwrap();
        let mut headers = Vec::new();
        let mut byte = [0];
        while !headers.ends_with(b"\r\n\r\n") {
            socket.read_exact(&mut byte).unwrap();
            headers.push(byte[0]);
        }
        let len: usize = String::from_utf8(headers)
            .unwrap()
            .lines()
            .find_map(|s| s.strip_prefix("content-length: "))
            .unwrap()
            .parse()
            .unwrap();
        socket.read_exact(&mut vec![0; len]).unwrap();
        write!(socket,"HTTP/1.1 200 OK\r\nContent-Type: text/event-stream\r\nContent-Length: {}\r\nConnection: close\r\n\r\n",wire.len()).unwrap();
        socket.write_all(&wire[..prefix]).unwrap();
        received
            .recv_timeout(Duration::from_secs(3))
            .expect("CLI must flush text_delta before EOF");
        socket.write_all(&wire[prefix..]).unwrap();
    });
    let mut child = Command::new(env!("CARGO_BIN_EXE_provider"))
        .arg("stream")
        .env_clear()
        .stdin(Stdio::piped())
        .stdout(Stdio::piped())
        .stderr(Stdio::piped())
        .spawn()
        .unwrap();
    child.stdin.take().unwrap().write_all(json!({"overlay":overlay,"provider":"anthropic","input":case["input"],"runtime":"faux-key","timeoutMs":2000}).to_string().as_bytes()).unwrap();
    let mut sent = Some(sent);
    let mut terminal = 0;
    for line in BufReader::new(child.stdout.take().unwrap()).lines() {
        let v: Value = serde_json::from_str(&line.unwrap()).unwrap();
        if v["event"]["type"] == "text_delta"
            && let Some(sender) = sent.take()
        {
            sender.send(()).unwrap();
        }
        if v["event"]["type"] == "done" || v["event"]["type"] == "error" {
            terminal += 1;
        }
    }
    assert!(child.wait().unwrap().success());
    assert_eq!(terminal, 1);
    server.join().unwrap();
}
#[test]
fn cancellation_after_partial_dispatch_retains_text_and_closes_the_socket() {
    use tokio::{
        io::{AsyncReadExt, AsyncWriteExt},
        time::{Instant, timeout},
    };
    tokio::runtime::Builder::new_current_thread().enable_all().build().unwrap().block_on(async {
  let corpus:Value=serde_json::from_str(include_str!("fixtures/dispatch.json")).unwrap(); let case=&corpus["cases"][0];
  let streams:Value=serde_json::from_str(include_str!("fixtures/anthropic.json")).unwrap();
  let split=streams["cases"].as_array().unwrap().iter().find(|c|c["id"]=="cancel-mid").unwrap(); let chunks:Vec<Vec<u8>>=serde_json::from_value(split["chunks"].clone()).unwrap(); let prefix=chunks[0].clone();
  let listener=tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap(); let base=format!("http://{}",listener.local_addr().unwrap());
  let overlay=case["overlay"].as_str().unwrap().replace("https://synthetic.invalid/v1/",&base);
  let server=tokio::spawn(async move {
   let (mut socket,_)=listener.accept().await.unwrap(); let mut headers=Vec::new();
   while !headers.ends_with(b"\r\n\r\n") { headers.push(socket.read_u8().await.unwrap()); }
   let len:usize=String::from_utf8(headers).unwrap().lines().find_map(|s|s.strip_prefix("content-length: ")).unwrap().parse().unwrap(); socket.read_exact(&mut vec![0;len]).await.unwrap();
   socket.write_all(b"HTTP/1.1 200 OK\r\nContent-Type: text/event-stream\r\nConnection: close\r\n\r\n").await.unwrap(); socket.write_all(&prefix).await.unwrap();
   let result=timeout(Duration::from_secs(2),socket.read(&mut [0])).await.unwrap(); assert!(matches!(result,Ok(0)) || result.is_err());
  });
  let prepared=dispatch::prepare(&Catalog::load(Some(&overlay)),"anthropic",&serde_json::from_value(case["input"].clone()).unwrap(),&Snapshot::from_json(Ok(None)),KeySources{runtime:Some("faux-key"),environment:None,fallback:None,include_fallback:false},|_|None).unwrap();
  let cancel=Cancellation::default(); let mut events=Vec::new();
  let result=prepared.send(&Transport::new().unwrap(),Limits{deadline:Instant::now()+Duration::from_secs(3),max_response_bytes:8192},&cancel,|e| { if e["type"]=="text_delta" { cancel.cancel(); } events.push(e); }).await.unwrap();
  assert_eq!(result.result["stopReason"],"aborted"); assert!(!result.result["content"].as_array().unwrap().is_empty()); assert_eq!(events.last().unwrap()["reason"],"aborted"); server.await.unwrap();
 });
}

fn fixture_case(name: &str, id: &str) -> Value {
    let path = format!("{}/tests/fixtures/{name}.json", env!("CARGO_MANIFEST_DIR"));
    let text = std::fs::read_to_string(path).unwrap();
    serde_json::from_str::<Value>(&text).unwrap()["cases"]
        .as_array()
        .unwrap()
        .iter()
        .find(|c| c["id"] == id)
        .cloned()
        .unwrap()
}

fn stream_route_flushes_before_eof(
    request_fixture: &str,
    stream_fixture: &str,
    stream_id: &str,
    api: &str,
    base_path: &str,
    extra_fields: Value,
) {
    let request_path = format!(
        "{}/tests/fixtures/{request_fixture}.json",
        env!("CARGO_MANIFEST_DIR")
    );
    let mut input = serde_json::from_str::<Value>(&std::fs::read_to_string(request_path).unwrap())
        .unwrap()["cases"][0]["input"]
        .clone();
    let stream_case = fixture_case(stream_fixture, stream_id);
    let provider = stream_case["input"]["provider"]
        .as_str()
        .unwrap()
        .to_owned();
    let model = stream_case["input"]["model"].as_str().unwrap().to_owned();
    let wire = stream_case["input"]["sse"]
        .as_str()
        .unwrap()
        .as_bytes()
        .to_vec();
    let split_at = wire
        .windows(2)
        .position(|w| w == b"\n\n")
        .map(|i| i + 2)
        .expect("SSE fixture must contain a frame boundary");
    let listener = TcpListener::bind("127.0.0.1:0").unwrap();
    let base = format!("http://{}{}", listener.local_addr().unwrap(), base_path);
    input["baseUrl"] = json!(base);
    input["model"] = json!(model);
    input.as_object_mut().unwrap().remove("provider");
    let overlay = json!({
        "providers": {
            &provider: {
                "api": api,
                "baseUrl": base,
                "apiKey": "faux-key",
                "models": [{"id": &model, "reasoning": false, "input": ["text"]}],
            }
        }
    })
    .to_string();
    let (sent, received) = mpsc::channel();
    let server = std::thread::spawn(move || {
        let (mut socket, _) = listener.accept().unwrap();
        socket
            .set_read_timeout(Some(Duration::from_secs(3)))
            .unwrap();
        let mut headers = Vec::new();
        let mut byte = [0];
        while !headers.ends_with(b"\r\n\r\n") {
            socket.read_exact(&mut byte).unwrap();
            headers.push(byte[0]);
        }
        let len: usize = String::from_utf8(headers)
            .unwrap()
            .lines()
            .find_map(|s| {
                s.to_ascii_lowercase()
                    .strip_prefix("content-length: ")?
                    .trim()
                    .parse()
                    .ok()
            })
            .unwrap();
        socket.read_exact(&mut vec![0; len]).unwrap();
        write!(
            socket,
            "HTTP/1.1 200 OK\r\nContent-Type: text/event-stream\r\nContent-Length: {}\r\nConnection: close\r\n\r\n",
            wire.len()
        )
        .unwrap();
        socket.write_all(&wire[..split_at]).unwrap();
        received
            .recv_timeout(Duration::from_secs(3))
            .expect("CLI must flush text_delta before EOF");
        socket.write_all(&wire[split_at..]).unwrap();
    });
    let mut payload = json!({
        "overlay": overlay,
        "provider": provider,
        "input": input,
        "runtime": "faux-key",
        "timeoutMs": 3000,
    });
    for (k, v) in extra_fields.as_object().unwrap() {
        payload[k] = v.clone();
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
    let mut sent = Some(sent);
    let mut lines = Vec::new();
    let mut terminal = 0;
    for line in BufReader::new(child.stdout.take().unwrap()).lines() {
        let v: Value = serde_json::from_str(&line.unwrap()).unwrap();
        if v.get("event").and_then(|e| e.get("type")) == Some(&json!("text_delta"))
            && let Some(sender) = sent.take()
        {
            sender.send(()).unwrap();
        }
        if matches!(
            v.get("event")
                .and_then(|e| e.get("type"))
                .and_then(Value::as_str),
            Some("done" | "error")
        ) {
            terminal += 1;
        }
        lines.push(v);
    }
    let status = child.wait().unwrap();
    assert!(status.success(), "provider stream exited {status}");
    assert_eq!(terminal, 1);
    let events: Vec<Value> = lines
        .iter()
        .filter_map(|v| v.get("event").cloned())
        .collect();
    let recorded = stream_case["events"].as_array().unwrap();
    assert_eq!(events, *recorded, "{stream_fixture}:{stream_id} events");
    let expected_result = &recorded.last().unwrap()["message"];
    assert_eq!(
        lines.last().unwrap()["result"],
        *expected_result,
        "{stream_fixture}:{stream_id} result"
    );
    server.join().unwrap();
}

#[test]
fn executable_routes_google_stream_and_flushes_before_eof() {
    stream_route_flushes_before_eof(
        "google",
        "google-stream",
        "text-many-chunks",
        "google-generative-ai",
        "/v1beta",
        json!({"nowMs": 0}),
    );
}

#[test]
fn executable_routes_openai_completions_stream_and_flushes_before_eof() {
    stream_route_flushes_before_eof(
        "openai-completions",
        "openai-completions-stream",
        "text",
        "openai-completions",
        "/v1",
        json!({}),
    );
}

#[test]
fn executable_refuses_unsupported_api_route() {
    for api in ["openai-responses", "bedrock-converse-stream"] {
        let overlay = json!({
            "providers": {
                "synthetic": {
                    "api": api,
                    "baseUrl": "https://synthetic.invalid/v1",
                    "apiKey": "faux-config",
                    "models": [{"id": "m1", "reasoning": false, "input": ["text"]}],
                }
            }
        })
        .to_string();
        let payload = json!({
            "overlay": overlay,
            "provider": "synthetic",
            "input": {"model": "m1"},
            "runtime": "secret-marker",
        });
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
        let output = child.wait_with_output().unwrap();
        assert!(!output.status.success(), "{api} must be refused");
        assert!(output.stdout.is_empty(), "{api} must emit no stdout");
        let stderr = String::from_utf8(output.stderr).unwrap();
        assert!(stderr.starts_with("provider refused:"), "{api}: {stderr}");
        assert!(stderr.contains("UnsupportedProvider"), "{api}: {stderr}");
        assert!(!stderr.contains("secret-marker"), "{api}: {stderr}");
    }
}
