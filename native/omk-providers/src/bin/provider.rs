use omk_providers::{
    adc::Tokens,
    anthropic,
    auth::{KeySources, Snapshot},
    catalog::Catalog,
    dispatch, google,
    google_stream::GoogleStream,
    openai_completions,
    openai_completions_stream::CompletionsStream,
    stream_dispatch::Prepared as StreamPrepared,
    transport::{Cancellation, Limits, Transport},
    vertex::Vertex,
};
use serde::Deserialize;
use serde_json::{Value, json};
use std::{
    collections::BTreeMap,
    io::{self, Read, Write},
    time::{Duration, SystemTime, UNIX_EPOCH},
};
#[derive(Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
struct CatalogInput {
    overlay: Option<String>,
    #[serde(default)]
    providers: Vec<String>,
    #[serde(default)]
    authenticated: Vec<String>,
}
#[derive(Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
struct StreamInput {
    overlay: Option<String>,
    provider: String,
    input: Value,
    store: Option<String>,
    runtime: Option<String>,
    environment: Option<String>,
    #[serde(default)]
    env: BTreeMap<String, String>,
    /// Runs `!command` values instead of refusing them.
    #[serde(default)]
    allow_commands: bool,
    timeout_ms: Option<u64>,
    max_response_bytes: Option<usize>,
    now_ms: Option<u64>,
}
fn emit_json(stdout: &mut io::StdoutLock<'_>, payload: Value) -> io::Result<()> {
    writeln!(stdout, "{payload}").and_then(|()| stdout.flush())
}
fn run_stream_route(
    send: impl AsyncFnOnce(&Transport, &Cancellation, &mut dyn FnMut(Value)) -> Value,
) -> Result<(), String> {
    let runtime = tokio::runtime::Builder::new_current_thread()
        .enable_all()
        .build()
        .map_err(|_| "runtime unavailable")?;
    runtime.block_on(async {
        let transport = Transport::new().map_err(|_| "transport unavailable")?;
        let cancellation = Cancellation::default();
        let mut stdout = io::stdout().lock();
        let mut failed = false;
        let result = send(&transport, &cancellation, &mut |event| {
            if emit_json(&mut stdout, json!({"event": event})).is_err() {
                failed = true;
                cancellation.cancel();
            }
        })
        .await;
        if failed {
            return Err("output failed".into());
        }
        emit_json(&mut stdout, json!({"result": result})).map_err(|_| "output failed".into())
    })
}
fn run() -> Result<(), String> {
    let args: Vec<_> = std::env::args().skip(1).collect();
    if args.len() != 1 || !matches!(args[0].as_str(), "catalog" | "stream") {
        return Err("expected catalog or stream command".into());
    }
    let mut raw = String::new();
    io::stdin()
        .take(2 * 1024 * 1024 + 1)
        .read_to_string(&mut raw)
        .map_err(|_| "input read failed")?;
    if raw.len() > 2 * 1024 * 1024 {
        return Err("input exceeds 2 MiB".into());
    }
    if args[0] == "catalog" {
        let input: CatalogInput =
            serde_json::from_str(&raw).map_err(|_| "invalid catalog input")?;
        println!(
            "{}",
            Catalog::load(input.overlay.as_deref()).view(&input.providers, &input.authenticated)
        );
        return Ok(());
    }
    let input: StreamInput = serde_json::from_str(&raw).map_err(|_| "invalid stream input")?;
    let timeout = input.timeout_ms.unwrap_or(30000);
    if timeout == 0 || timeout > 30000 {
        return Err("timeoutMs must be 1 through 30000".into());
    }
    let bound = input.max_response_bytes.unwrap_or(8 * 1024 * 1024);
    if bound > 8 * 1024 * 1024 {
        return Err("response bound exceeds 8 MiB".into());
    }
    let catalog = Catalog::load(input.overlay.as_deref());
    if catalog.is_invalid() {
        return Err(dispatch::Error::InvalidCatalog.to_string());
    }
    let model_id = input
        .input
        .get("model")
        .and_then(Value::as_str)
        .ok_or_else(|| "invalid stream input".to_owned())?
        .to_owned();
    let model = catalog
        .find(&input.provider, &model_id)
        .ok_or_else(|| dispatch::Error::UnknownModel.to_string())?;
    let api = model["api"].as_str().map(str::to_owned);
    let base_url = model["baseUrl"].as_str().map(str::to_owned);
    let mut snapshot = Snapshot::from_json(Ok(input.store.as_deref()));
    if input.allow_commands {
        snapshot = snapshot.allow_commands();
    }
    let sources = KeySources {
        runtime: input.runtime.as_deref(),
        environment: input.environment.as_deref(),
        fallback: None,
        include_fallback: true,
    };
    let env = |key: &str| input.env.get(key).cloned();
    let now_ms = input.now_ms.unwrap_or_else(|| {
        SystemTime::now()
            .duration_since(UNIX_EPOCH)
            .map_or(0, |d| u64::try_from(d.as_millis()).unwrap_or(u64::MAX))
    });
    let limits = Limits {
        deadline: tokio::time::Instant::now() + Duration::from_millis(timeout),
        max_response_bytes: bound,
    };
    match api.as_deref() {
        Some("anthropic-messages") => {
            let payload: anthropic::Input =
                serde_json::from_value(input.input).map_err(|_| "invalid stream input")?;
            let prepared =
                dispatch::prepare(&catalog, &input.provider, &payload, &snapshot, sources, env)
                    .map_err(|e| e.to_string())?;
            let runtime = tokio::runtime::Builder::new_current_thread()
                .enable_all()
                .build()
                .map_err(|_| "runtime unavailable")?;
            runtime.block_on(async {
                let transport = Transport::new().map_err(|_| "transport unavailable")?;
                let cancellation = Cancellation::default();
                let mut stdout = io::stdout().lock();
                let mut failed = false;
                let result = prepared
                    .send(&transport, limits, &cancellation, |event| {
                        if emit_json(&mut stdout, json!({"event": event})).is_err() {
                            failed = true;
                            cancellation.cancel();
                        }
                    })
                    .await
                    .map_err(|e| e.to_string())?;
                if failed {
                    return Err("output failed".into());
                }
                emit_json(&mut stdout, json!({"result": result.result}))
                    .map_err(|_| "output failed".into())
            })
        }
        Some("google-generative-ai") => {
            let payload: google::Input =
                serde_json::from_value(input.input).map_err(|_| "invalid stream input")?;
            let prepared = StreamPrepared::google(
                &catalog,
                &input.provider,
                &payload,
                &snapshot,
                sources,
                env,
            )
            .map_err(|e| e.to_string())?;
            let parser = GoogleStream::new(&input.provider, &model_id, now_ms);
            run_stream_route(async |transport, cancellation, on_event| {
                prepared
                    .send(parser, transport, limits, cancellation, on_event)
                    .await
            })
        }
        Some("google-vertex") => {
            let payload: google::Input =
                serde_json::from_value(input.input).map_err(|_| "invalid stream input")?;
            let prepared =
                Vertex::prepare(&catalog, &input.provider, &payload, &snapshot, sources, env)
                    .map_err(|e| e.to_string())?;
            let tokens = Tokens::default();
            run_stream_route(async |transport, cancellation, on_event| {
                prepared
                    .send(&tokens, transport, limits, cancellation, now_ms, on_event)
                    .await
            })
        }
        Some("openai-completions") => {
            let payload: openai_completions::Input =
                serde_json::from_value(input.input).map_err(|_| "invalid stream input")?;
            let prepared = StreamPrepared::completions(
                &catalog,
                &input.provider,
                &payload,
                &snapshot,
                sources,
                env,
            )
            .map_err(|e| e.to_string())?;
            let base = base_url
                .as_deref()
                .ok_or_else(|| dispatch::Error::InvalidRequest.to_string())?;
            let parser = CompletionsStream::new(&input.provider, &model_id, base);
            run_stream_route(async |transport, cancellation, on_event| {
                prepared
                    .send(parser, transport, limits, cancellation, on_event)
                    .await
            })
        }
        _ => Err(dispatch::Error::UnsupportedProvider.to_string()),
    }
}
fn main() {
    if let Err(error) = run() {
        eprintln!("provider refused: {error}");
        std::process::exit(1);
    }
}
