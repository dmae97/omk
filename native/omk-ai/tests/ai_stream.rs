use omk_ai::{
    AdaptiveEffortConfig, AiEndpointConfig, AiError, AtomicMutationBatch, CanonicalFileMutation,
    CanonicalToolAction, EffortLevel, EpochToolBinding, LocalThinkingStyle, MorphProfile,
    ProviderAuth, SealedMessage, SseFrameDecoder, StreamDeltaEvent, StreamRequest,
    StreamingAiClient, ToolMorphCodec, TurnEffortSignals, V4aError, canonical_to_v4a,
    v4a_to_canonical_resolved, validate_safe_rel_path,
};
use serde_json::{Value, json};
use std::time::Duration;
use tokio::io::{AsyncReadExt, AsyncWriteExt};
use tokio::net::{TcpListener, TcpStream};
use tokio::task::JoinHandle;

type TestResult = Result<(), Box<dyn std::error::Error>>;
type NoReader = fn(&str) -> Option<String>;

const SSE_HEADERS: &str =
    "HTTP/1.1 200 OK\r\nContent-Type: text/event-stream\r\nConnection: close\r\n\r\n";

async fn read_request(sock: &mut TcpStream) -> String {
    let mut buf = Vec::new();
    let mut tmp = [0_u8; 4096];
    let mut total: Option<usize> = None;
    while let Ok(n) = sock.read(&mut tmp).await {
        if n == 0 {
            break;
        }
        buf.extend_from_slice(&tmp[..n]);
        if total.is_none()
            && let Some(end) = buf.windows(4).position(|w| w == b"\r\n\r\n")
        {
            let head = String::from_utf8_lossy(&buf[..end]).to_ascii_lowercase();
            let len = head
                .lines()
                .find_map(|l| l.strip_prefix("content-length:"))
                .and_then(|v| v.trim().parse::<usize>().ok())
                .unwrap_or(0);
            total = Some(end + 4 + len);
        }
        if total.is_some_and(|t| buf.len() >= t) {
            break;
        }
    }
    String::from_utf8_lossy(&buf).into_owned()
}

/// One-shot server: reads the request, then writes each `(delay_ms, bytes)` step in order.
async fn serve(steps: Vec<(u64, Vec<u8>)>) -> Result<(String, JoinHandle<String>), std::io::Error> {
    let listener = TcpListener::bind("127.0.0.1:0").await?;
    let addr = listener.local_addr()?;
    let task = tokio::spawn(async move {
        let Ok((mut sock, _)) = listener.accept().await else {
            return String::new();
        };
        let request = read_request(&mut sock).await;
        for (delay, bytes) in steps {
            if delay > 0 {
                tokio::time::sleep(Duration::from_millis(delay)).await;
            }
            if sock.write_all(&bytes).await.is_err() {
                break;
            }
            let _ = sock.flush().await;
        }
        let _ = sock.shutdown().await;
        request
    });
    Ok((format!("http://{addr}/v1"), task))
}

fn step(delay: u64, s: &str) -> (u64, Vec<u8>) {
    (delay, s.as_bytes().to_vec())
}

fn user(text: &str) -> Result<Vec<SealedMessage>, serde_json::Error> {
    Ok(vec![SealedMessage::seal(
        &json!({ "role": "user", "content": text }),
    )?])
}

fn request_body(raw: &str) -> Result<Value, Box<dyn std::error::Error>> {
    let body = raw
        .split_once("\r\n\r\n")
        .map(|(_, b)| b)
        .ok_or("no body")?;
    Ok(serde_json::from_str(body)?)
}

const ANTHROPIC_DONE: &str = "event: message_stop\ndata: {\"type\":\"message_stop\"}\n\n";

#[tokio::test]
async fn idle_zero_survives_long_silent_prefill_and_split_utf8() -> TestResult {
    let text_ev = "event: content_block_delta\ndata: {\"type\":\"content_block_delta\",\"index\":0,\"delta\":{\"type\":\"text_delta\",\"text\":\"한글 완료\"}}\n\n";
    let split = text_ev.find("한").ok_or("no hangul")? + 1;
    let (url, server) = serve(vec![
        // Silent before the response headers (prefill) and before the first byte.
        (600, SSE_HEADERS.as_bytes().to_vec()),
        step(0, "event: message_start\ndata: {\"type\":\"message_start\",\"message\":{\"model\":\"m\",\"usage\":{\"input_tokens\":12,\"cache_read_input_tokens\":10}}}\n\n"),
        (600, text_ev.as_bytes()[..split].to_vec()),
        (50, text_ev.as_bytes()[split..].to_vec()),
        step(0, "event: message_delta\ndata: {\"type\":\"message_delta\",\"delta\":{\"stop_reason\":\"end_turn\"},\"usage\":{\"output_tokens\":5}}\n\n"),
        step(0, ANTHROPIC_DONE),
    ])
    .await?;

    let mut cfg =
        AiEndpointConfig::anthropic_default(url, ProviderAuth::AnthropicApiKey("k".into()), "m");
    cfg.connect_timeout_ms = 200; // shorter than every silence above: connect is all it bounds
    let client = StreamingAiClient::new(cfg)?;
    let epoch = EpochToolBinding::bind(1, MorphProfile::Canonical, EffortLevel::Low)?;
    let messages = user("hi")?;
    let mut streamed = String::new();
    let done = client
        .stream_turn(
            &StreamRequest {
                sealed_system: None,
                sealed_messages: &messages,
                epoch: &epoch,
                include_tools: false,
            },
            |ev| {
                if let StreamDeltaEvent::TextDelta(t) = ev {
                    streamed.push_str(t);
                }
            },
        )
        .await?;
    server.await?;
    assert_eq!(streamed, "한글 완료");
    assert_eq!(done.text, "한글 완료");
    assert_eq!(
        (done.usage.cache_read_input_tokens, done.usage.output_tokens),
        (10, 5)
    );
    Ok(())
}

#[tokio::test]
async fn positive_idle_times_out_silence_but_keepalive_comments_rearm_it() -> TestResult {
    let cfg = |url: String| {
        let mut c = AiEndpointConfig::local_llama_server(url, "local");
        c.http_idle_timeout_ms = 300;
        c
    };
    let epoch = EpochToolBinding::bind(1, MorphProfile::LocalCompact, EffortLevel::Medium)?;
    let messages = user("ping")?;
    let req = StreamRequest {
        sealed_system: None,
        sealed_messages: &messages,
        epoch: &epoch,
        include_tools: false,
    };

    // Headers never arrive: the idle timer also covers the wait for the response.
    let (url, _silent) = serve(vec![(2_000, SSE_HEADERS.as_bytes().to_vec())]).await?;
    let res = StreamingAiClient::new(cfg(url))?
        .stream_turn(&req, |_| {})
        .await;
    assert!(
        matches!(res, Err(AiError::StreamIdleTimeout { idle_ms: 300 })),
        "{res:?}"
    );

    // Total silence 800 ms, but `: ping` every 200 ms keeps a 300 ms idle timer alive.
    let mut steps = vec![step(0, SSE_HEADERS)];
    steps.extend((0..4).map(|_| step(200, ": ping\n\n")));
    steps.push(step(0, "data: {\"model\":\"local\",\"choices\":[{\"delta\":{\"content\":\"ok\"},\"finish_reason\":\"stop\"}]}\n\ndata: [DONE]\n\n"));
    let (url, server) = serve(steps).await?;
    let done = StreamingAiClient::new(cfg(url))?
        .stream_turn(&req, |_| {})
        .await?;
    server.await?;
    assert_eq!(done.text, "ok");
    Ok(())
}

#[tokio::test]
async fn stream_closed_before_end_event_is_an_error_not_a_truncated_answer() -> TestResult {
    let (url, server) = serve(vec![
        step(0, SSE_HEADERS),
        step(0, "event: content_block_delta\ndata: {\"type\":\"content_block_delta\",\"index\":0,\"delta\":{\"type\":\"text_delta\",\"text\":\"half\"}}\n\n"),
    ])
    .await?;
    let client = StreamingAiClient::new(AiEndpointConfig::anthropic_default(
        url,
        ProviderAuth::NoAuth,
        "m",
    ))?;
    let epoch = EpochToolBinding::bind(1, MorphProfile::Canonical, EffortLevel::Low)?;
    let messages = user("hi")?;
    let res = client
        .stream_turn(
            &StreamRequest {
                sealed_system: None,
                sealed_messages: &messages,
                epoch: &epoch,
                include_tools: false,
            },
            |_| {},
        )
        .await;
    server.await?;
    assert!(matches!(res, Err(AiError::StreamEndedEarly)), "{res:?}");
    Ok(())
}

#[tokio::test]
async fn epoch_effort_and_sealed_bytes_keep_the_prefix_identical_across_turns() -> TestResult {
    let mut cfg = AiEndpointConfig::anthropic_default(
        "http://127.0.0.1:9/v1",
        ProviderAuth::AnthropicOAuth {
            access_token: "tok".into(),
            extra_betas: vec![],
        },
        "m",
    );
    cfg.max_tokens = 4_096;
    let client = StreamingAiClient::new(cfg)?;
    let epoch = EpochToolBinding::bind(3, MorphProfile::Canonical, EffortLevel::Max)?;

    // Odd spacing proves the sealed bytes are written verbatim, not re-serialized.
    let canary: &serde_json::value::RawValue =
        serde_json::from_str(r#"{"role":"user","content":"패치   검증"}"#)?;
    let first = SealedMessage::seal(&canary)?;
    let mut history = vec![first];
    let turn1 = client.wire_body(&StreamRequest {
        sealed_system: None,
        sealed_messages: &history,
        epoch: &epoch,
        include_tools: true,
    })?;
    history.push(SealedMessage::seal(
        &json!({ "role": "assistant", "content": [{ "type": "text", "text": "ok" }] }),
    )?);
    let turn2 = client.wire_body(&StreamRequest {
        sealed_system: None,
        sealed_messages: &history,
        epoch: &epoch,
        include_tools: true,
    })?;

    let (t1, t2) = (String::from_utf8(turn1)?, String::from_utf8(turn2)?);
    assert!(t1.contains(r#"{"role":"user","content":"패치   검증"}"#));
    let cut = t1.find(r#"{"role":"user""#).ok_or("no message")?;
    assert_eq!(
        &t1[..cut],
        &t2[..cut],
        "model, limits, thinking and tools must not drift within an epoch"
    );

    let body = request_body(&format!("\r\n\r\n{t1}"))?;
    assert_eq!(body["thinking"]["budget_tokens"], 24_576);
    assert_eq!(body["max_tokens"], 28_672);
    Ok(())
}

#[tokio::test]
async fn openai_v4a_tool_call_streams_and_decodes_against_the_file() -> TestResult {
    let payload = concat!(
        "data: {\"model\":\"gpt-5-codex\",\"choices\":[{\"delta\":{\"reasoning_content\":\"checking diff\"}}]}\n\n",
        "data: {\"choices\":[{\"delta\":{\"tool_calls\":[{\"index\":0,\"id\":\"call_99\",\"function\":{\"name\":\"apply_patch\",\"arguments\":\"{\\\"patch\\\":\\\"*** Begin Patch\\\\n*** Update File: src/app.rs\\\\n\"}}]}}]}\n\n",
        "data: {\"choices\":[{\"delta\":{\"tool_calls\":[{\"index\":0,\"function\":{\"arguments\":\"@@\\\\n-fn old() {}\\\\n+fn new() {}\\\\n*** End Patch\\\"}\"}}]},\"finish_reason\":\"tool_calls\"}]}\n\n",
        "data: {\"choices\":[],\"usage\":{\"prompt_tokens\":500,\"completion_tokens\":40,\"prompt_tokens_details\":{\"cached_tokens\":384}}}\n\n",
        "data: [DONE]\n\n"
    );
    let (url, server) = serve(vec![step(0, SSE_HEADERS), step(0, payload)]).await?;
    let client = StreamingAiClient::new(AiEndpointConfig::openai_default(
        url,
        "sk-test",
        "gpt-5-codex",
    ))?;
    let epoch = EpochToolBinding::bind(2, MorphProfile::OpenAiV4a, EffortLevel::High)?;
    let messages = user("fix")?;
    let resp = client
        .stream_turn(
            &StreamRequest {
                sealed_system: None,
                sealed_messages: &messages,
                epoch: &epoch,
                include_tools: true,
            },
            |_| {},
        )
        .await?;
    let body = request_body(&server.await?)?;
    assert_eq!(body["reasoning_effort"], "high");
    assert_eq!(body["max_completion_tokens"], 8_192);
    assert_eq!(body["tools"][1]["function"]["name"], "apply_patch");
    assert_eq!(
        (resp.thinking.as_str(), resp.usage.cache_read_input_tokens),
        ("checking diff", 384)
    );

    let decoded = ToolMorphCodec::decode_tool_call(
        &epoch,
        2,
        &resp.tool_calls[0].name,
        &resp.tool_calls[0].arguments_json,
        Some(&|path: &str| {
            (path == "src/app.rs").then(|| "fn keep() {}\nfn old() {}\n".to_string())
        }),
    )?;
    assert_eq!(
        decoded,
        CanonicalToolAction::MutationBatch(AtomicMutationBatch {
            ops: vec![CanonicalFileMutation::Edit {
                path: "src/app.rs".into(),
                old_text: "fn old() {}\n".into(),
                new_text: "fn new() {}\n".into(),
            }],
        })
    );
    Ok(())
}

#[tokio::test]
async fn llama_server_gets_max_tokens_and_chat_template_kwargs() -> TestResult {
    let (url, server) = serve(vec![step(0, SSE_HEADERS), step(0, "data: [DONE]\n\n")]).await?;
    let mut cfg = AiEndpointConfig::local_llama_server(url, "qwen");
    cfg.local_thinking_style = LocalThinkingStyle::ChatTemplateKwargs;
    let epoch = EpochToolBinding::bind(1, MorphProfile::LocalCompact, EffortLevel::Low)?;
    let messages = user("hi")?;
    StreamingAiClient::new(cfg)?
        .stream_turn(
            &StreamRequest {
                sealed_system: None,
                sealed_messages: &messages,
                epoch: &epoch,
                include_tools: false,
            },
            |_| {},
        )
        .await?;
    let body = request_body(&server.await?)?;
    assert_eq!(body["max_tokens"], 4_096);
    assert!(body.get("max_completion_tokens").is_none());
    assert_eq!(body["chat_template_kwargs"]["enable_thinking"], false);
    Ok(())
}

#[test]
fn adaptive_effort_env_and_selection() {
    assert!(!AdaptiveEffortConfig::from_env_value(Some(" OFF ")).enabled);
    assert!(AdaptiveEffortConfig::from_env_value(None).enabled);
    let cfg = AdaptiveEffortConfig::default();
    let pick = |s: TurnEffortSignals| cfg.select_effort(&s);
    assert_eq!(
        pick(TurnEffortSignals {
            has_oscillation_or_verify_fail: true,
            ..Default::default()
        }),
        EffortLevel::Max
    );
    assert_eq!(
        pick(TurnEffortSignals {
            touched_file_count: 3,
            ..Default::default()
        }),
        EffortLevel::High
    );
    assert_eq!(
        pick(TurnEffortSignals {
            is_read_only_probe: true,
            turn_index: 2,
            ..Default::default()
        }),
        EffortLevel::Low
    );
    assert_eq!(
        AdaptiveEffortConfig::from_env_value(Some("0")).select_effort(&TurnEffortSignals {
            dag_depth: 9,
            ..Default::default()
        }),
        EffortLevel::Medium
    );
}

#[test]
fn sse_decoder_caps_a_frame_built_from_many_small_data_lines() {
    let mut decoder = SseFrameDecoder::with_max_bytes(1_024);
    let mut result = Ok(Vec::new());
    for _ in 0..200 {
        result = decoder.push_chunk(b"data: xxxxxxxxxx\n");
        if result.is_err() {
            break;
        }
    }
    assert!(
        result.is_err(),
        "unbounded data lines must hit the frame cap"
    );
}

#[test]
fn v4a_roundtrip_fuzzy_resolution_ambiguity_and_path_safety() -> TestResult {
    let epoch = EpochToolBinding::bind(1, MorphProfile::OpenAiV4a, EffortLevel::Medium)?;
    let batch = AtomicMutationBatch {
        ops: vec![
            CanonicalFileMutation::Edit {
                path: "src/router.rs".into(),
                old_text: "pub fn route(x: i32) -> i32 {\n    x - 1\n}".into(),
                new_text: "pub fn route(x: i32) -> i32 {\n    x + 1\n}".into(),
            },
            CanonicalFileMutation::Write {
                path: "src/constants.rs".into(),
                content: "pub const V: u32 = 4;\n".into(),
            },
        ],
    };
    let wire = ToolMorphCodec::encode_mutation_call(&epoch, "c1", &batch)?;
    assert_eq!(wire.name, "apply_patch");
    let decoded = ToolMorphCodec::decode_tool_call(
        &epoch,
        1,
        &wire.name,
        &wire.arguments_json,
        None::<&NoReader>,
    )?;
    assert_eq!(decoded, CanonicalToolAction::MutationBatch(batch));

    // Indentation drift + smart quotes resolve to the file's real bytes.
    let disk = "pub fn init() {}\n\npub fn greet() -> &'static str {\n    let msg = \"hello-world\";\n    msg\n}\n";
    let drifted = "*** Begin Patch\n*** Update File: src/greet.rs\n@@\n  pub fn greet() -> &'static str {\n-  let msg = \u{201C}hello-world\u{201D};   \n+    let msg = \"hello-omk\";\n  msg\n }\n*** End Patch";
    let resolved =
        v4a_to_canonical_resolved(drifted, |p| (p == "src/greet.rs").then(|| disk.to_string()))?;
    assert_eq!(
        resolved.ops,
        vec![CanonicalFileMutation::Edit {
            path: "src/greet.rs".into(),
            old_text:
                "pub fn greet() -> &'static str {\n    let msg = \"hello-world\";\n    msg\n}\n"
                    .into(),
            new_text:
                "pub fn greet() -> &'static str {\n    let msg = \"hello-omk\";\n    msg\n}\n"
                    .into(),
        }]
    );

    let dup = "fn a() {\n    let v = 1;\n}\nfn b() {\n    let v = 1;\n}\n";
    let ambiguous = "*** Begin Patch\n*** Update File: src/dup.rs\n@@\n-    let v = 1;\n+    let v = 2;\n*** End Patch";
    assert!(matches!(
        v4a_to_canonical_resolved(ambiguous, |_| Some(dup.to_string())),
        Err(V4aError::AmbiguousContext { match_count: 2, .. })
    ));

    let escape = AtomicMutationBatch {
        ops: vec![CanonicalFileMutation::Delete {
            path: "../../etc/passwd".into(),
        }],
    };
    assert!(matches!(
        canonical_to_v4a(&escape),
        Err(V4aError::UnsafePath { .. })
    ));
    for bad in [
        ".GIT/hooks/pre-commit",
        ".git/info/attributes",
        "~/.ssh/id_rsa",
        "C:/x",
        "/etc/passwd",
    ] {
        assert!(
            validate_safe_rel_path(bad).is_err(),
            "{bad} must be rejected"
        );
    }
    Ok(())
}

#[test]
fn resolved_edit_old_text_is_unique_in_the_file() -> TestResult {
    // The patched line's text also occurs earlier in the file; a plain first-occurrence
    // replace of `old_text` would edit the wrong line.
    // No context lines: the `@@` header alone picks the second `x = 1`.
    let disk = "x = 1\nfn target() {\nx = 1\n}\n";
    let patch =
        "*** Begin Patch\n*** Update File: a.py\n@@ fn target() {\n-x = 1\n+x = 2\n*** End Patch";
    let batch = v4a_to_canonical_resolved(patch, |_| Some(disk.to_string()))?;
    let [
        CanonicalFileMutation::Edit {
            old_text, new_text, ..
        },
    ] = batch.ops.as_slice()
    else {
        return Err(format!("unexpected ops {:?}", batch.ops).into());
    };
    assert_eq!(disk.matches(old_text.as_str()).count(), 1);
    assert_eq!(
        disk.replacen(old_text.as_str(), new_text, 1),
        "x = 1\nfn target() {\nx = 2\n}\n"
    );
    Ok(())
}

#[test]
fn local_compact_recovers_fence_trailing_commas_and_aliases() -> TestResult {
    let epoch = EpochToolBinding::bind(7, MorphProfile::LocalCompact, EffortLevel::Low)?;
    let noisy = "```json\n{\n  \"file_path\": \"./src/../src/parser.rs\",\n  \"old_str\": \"json!({\\\"a\\\": 1,})\",\n  \"new_str\": \"json!({\\\"a\\\": 2})\",\n}\n```";
    let action =
        ToolMorphCodec::decode_tool_call(&epoch, 7, "replace_in_file", noisy, None::<&NoReader>)?;
    assert_eq!(
        action,
        CanonicalToolAction::MutationBatch(AtomicMutationBatch {
            ops: vec![CanonicalFileMutation::Edit {
                path: "src/parser.rs".into(),
                old_text: "json!({\"a\": 1,})".into(),
                new_text: "json!({\"a\": 2})".into(),
            }],
        })
    );
    assert!(matches!(
        ToolMorphCodec::decode_tool_call(&epoch, 8, "read", "{\"path\":\"a\"}", None::<&NoReader>),
        Err(omk_ai::MorphError::EpochMismatch { .. })
    ));
    Ok(())
}

#[test]
fn endpoint_config_and_auth_debug_redacts_secrets_and_url_credentials() {
    let cases = [
        (
            ProviderAuth::AnthropicApiKey("dummy-api-key-123".into()),
            "dummy-api-key-123",
            None,
        ),
        (
            ProviderAuth::AnthropicOAuth {
                access_token: "dummy-oauth-token-456".into(),
                extra_betas: vec!["beta-flag".into()],
            },
            "dummy-oauth-token-456",
            Some("beta-flag"),
        ),
        (
            ProviderAuth::Bearer("dummy-bearer-token-789".into()),
            "dummy-bearer-token-789",
            None,
        ),
    ];
    for (auth, secret, expected_meta) in cases {
        let rendered = format!("{auth:?}");
        assert!(
            !rendered.contains(secret),
            "ProviderAuth Debug leaked secret: {rendered}"
        );
        assert!(rendered.contains("REDACTED"), "{rendered}");
        if let Some(meta) = expected_meta {
            assert!(rendered.contains(meta), "{rendered}");
        }
    }
    assert_eq!(format!("{:?}", ProviderAuth::NoAuth), "NoAuth");

    let cfg = AiEndpointConfig::anthropic_default(
        "https://alice:url-pass-secret@example.com:8443/v1/messages?api_key=query-secret-xyz#frag-secret",
        ProviderAuth::AnthropicApiKey("dummy-api-key-123".into()),
        "claude-test-model",
    );
    let rendered = format!("{cfg:?}");
    for leaked in [
        "dummy-api-key-123",
        "alice",
        "url-pass-secret",
        "query-secret-xyz",
        "frag-secret",
    ] {
        assert!(
            !rendered.contains(leaked),
            "AiEndpointConfig Debug leaked {leaked}: {rendered}"
        );
    }
    for kept in [
        "example.com",
        "/v1/messages",
        "claude-test-model",
        "REDACTED",
    ] {
        assert!(rendered.contains(kept), "missing {kept} in {rendered}");
    }

    let invalid = AiEndpointConfig::anthropic_default(
        "not a url with secret-token-raw",
        ProviderAuth::NoAuth,
        "claude-test-model",
    );
    let invalid_rendered = format!("{invalid:?}");
    assert!(
        !invalid_rendered.contains("secret-token-raw"),
        "AiEndpointConfig Debug leaked invalid URL: {invalid_rendered}"
    );
    assert!(invalid_rendered.contains("REDACTED"), "{invalid_rendered}");
}
