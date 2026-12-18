//! OpenAI-compatible Chat Completions SSE response parser: the events and final message
//! packages/ai/src/providers/openai-completions.ts `streamOpenAICompletions` builds from a
//! streamed body, framed by the openai SDK `Stream.fromSSEResponse` (the shared `sse` decoder:
//! the openai and Anthropic SDK decoders are identical). Values only: `partial`, `timestamp`
//! and `usage.cost` are not produced. A non-2xx body never reaches this parser.
use crate::{json_parse::parse_streaming_json, sse::Decoder, tool_schema::js_reparse};
use serde::Deserialize;
use serde_json::{Map, Value, json, value::RawValue};

/// Delta fields that carry reasoning, in the order openai-completions.ts checks them; the
/// first non-empty one names the thinking block's replay field (its signature).
const REASONING_FIELDS: [&str; 3] = ["reasoning_content", "reasoning", "reasoning_text"];

enum Block {
    Text(String),
    Thinking { text: String, signature: String },
    Call(Call),
}

struct Call {
    id: String,
    name: String,
    /// Raw argument text as streamed; parsed with the partial-JSON repair rules at the end.
    arguments: String,
    /// The first stream `index` this call was seen with.
    stream_index: Option<u64>,
    signature: Option<String>,
}

impl Block {
    fn value(&self) -> Value {
        match self {
            Self::Text(text) => json!({"type": "text", "text": text}),
            Self::Thinking { text, signature } => {
                json!({"type": "thinking", "thinking": text, "thinkingSignature": signature})
            }
            Self::Call(call) => {
                let mut value = json!({
                    "type": "toolCall",
                    "id": call.id,
                    "name": call.name,
                    "arguments": arguments(&call.arguments),
                });
                if let Some(signature) = &call.signature {
                    value["thoughtSignature"] = json!(signature);
                }
                value
            }
        }
    }

    fn end_event(&self, index: usize) -> Value {
        match self {
            Self::Text(text) => json!({"type": "text_end", "contentIndex": index, "content": text}),
            Self::Thinking { text, .. } => {
                json!({"type": "thinking_end", "contentIndex": index, "content": text})
            }
            Self::Call(_) => {
                json!({"type": "toolcall_end", "contentIndex": index, "toolCall": self.value()})
            }
        }
    }
}

/// json-parse.ts parseStreamingJson: never fails; anything unparseable is `{}`.
fn arguments(text: &str) -> Value {
    parse_streaming_json(text)
        .ok()
        .filter(Value::is_object)
        .unwrap_or_else(|| json!({}))
}

/// Only to keep `JSON.stringify` key order for encrypted reasoning details: serde_json's
/// `Value` sorts keys, so the original text of each detail is kept.
#[derive(Deserialize)]
struct RawChunk<'a> {
    #[serde(borrow, default)]
    choices: Option<Vec<RawChoice<'a>>>,
}
#[derive(Deserialize)]
struct RawChoice<'a> {
    #[serde(borrow, default)]
    delta: Option<RawDelta<'a>>,
}
#[derive(Deserialize)]
struct RawDelta<'a> {
    #[serde(borrow, default)]
    reasoning_details: Option<Vec<&'a RawValue>>,
}

/// One streamed Chat Completions response, fed incrementally.
pub struct CompletionsStream {
    provider: String,
    model: String,
    /// xAI counts reasoning tokens outside `completion_tokens`.
    xai: bool,
    decoder: Decoder,
    /// Every block stays open until the body ends; then all close in creation order.
    blocks: Vec<Block>,
    /// The one text block and the one thinking block deltas append to.
    text: Option<usize>,
    thinking: Option<usize>,
    /// Every id a call was seen with and its block (openai-completions.ts toolCallBlocksById).
    ids: Vec<(String, usize)>,
    finish_seen: bool,
    stop: &'static str,
    error: Option<String>,
    /// `[input, output, cacheRead, cacheWrite]`.
    usage: [f64; 4],
    response_id: Option<String>,
    response_model: Option<String>,
    provider_error: Option<ProviderError>,
    /// `[DONE]` stops the SDK from yielding; later frames are read and ignored.
    done: bool,
    failed: bool,
    events: Vec<Value>,
}

/// provider-error-metadata.ts fields of an in-stream `error` object.
struct ProviderError {
    code: Option<String>,
    kind: Option<String>,
}

impl CompletionsStream {
    /// `base_url` only selects the xAI usage rule.
    pub fn new(provider: &str, model: &str, base_url: &str) -> Self {
        Self {
            provider: provider.into(),
            model: model.into(),
            xai: provider == "xai" || base_url.contains("api.x.ai"),
            decoder: Decoder::default(),
            blocks: Vec::new(),
            text: None,
            thinking: None,
            ids: Vec::new(),
            finish_seen: false,
            stop: "stop",
            error: None,
            usage: [0.0; 4],
            response_id: None,
            response_model: None,
            provider_error: None,
            done: false,
            failed: false,
            events: vec![json!({"type": "start"})],
        }
    }

    /// Feeds raw body bytes as they arrive; returns the events they complete.
    pub fn feed(&mut self, bytes: &[u8]) -> Vec<Value> {
        self.decode(bytes, false);
        std::mem::take(&mut self.events)
    }

    /// Ends the body. `error` is a transport failure and `aborted` a caller cancellation.
    /// Returns the remaining events, the last being `done` or `error`.
    pub fn finish(mut self, error: Option<String>, aborted: bool) -> Vec<Value> {
        if self.failed {
            return self.events;
        }
        // streamOpenAICompletions: a failed read throws with every block still open; a clean
        // end closes all blocks, then checks abort, an error stop reason, a missing finish.
        if let Some(message) = error {
            self.fail(message, aborted);
            return self.events;
        }
        self.decode(&[], true);
        if self.failed {
            return self.events;
        }
        for (index, block) in self.blocks.iter().enumerate() {
            self.events.push(block.end_event(index));
        }
        if aborted {
            self.fail("Request was aborted".into(), true);
        } else if self.stop == "error" {
            let message = self.error.clone();
            self.fail(
                message.unwrap_or_else(|| "Provider returned an error stop reason".into()),
                false,
            );
        } else if !self.finish_seen {
            self.fail("Stream ended without finish_reason".into(), false);
        } else {
            let message = self.message();
            self.events
                .push(json!({"type": "done", "reason": self.stop, "message": message}));
        }
        self.events
    }

    fn decode(&mut self, bytes: &[u8], eof: bool) {
        if self.failed {
            return;
        }
        let frames = match self.decoder.feed(bytes, eof) {
            Ok(frames) => frames,
            Err(message) => return self.fail(message, false),
        };
        for frame in frames {
            if let Err(message) = self.frame(&frame.event, &frame.data) {
                return self.fail(message, false);
            }
        }
    }

    /// openai `Stream.fromSSEResponse`: `[DONE]` stops yielding. Other frames are chat chunks
    /// that throw an `APIError` on a truthy `error`, except `thread.*` events, which the SDK
    /// yields as `{event, data}` wrappers OMK never reads as a chunk.
    fn frame(&mut self, event: &str, data: &str) -> Result<(), String> {
        if self.done {
            return Ok(());
        }
        if data.starts_with("[DONE]") {
            self.done = true;
            return Ok(());
        }
        let value: Value = serde_json::from_str(data).map_err(|e| e.to_string())?;
        if event.starts_with("thread.") {
            return Ok(());
        }
        if let Some(error) = value.get("error").filter(|e| truthy(e)) {
            self.provider_error = Some(provider_error(error));
            return Err(api_error(error));
        }
        self.chunk(&value, data);
        Ok(())
    }

    fn chunk(&mut self, chunk: &Value, data: &str) {
        if !chunk.is_object() {
            return;
        }
        if self.response_id.is_none() {
            self.response_id = chunk["id"]
                .as_str()
                .filter(|id| !id.is_empty())
                .map(Into::into);
        }
        if self.response_model.is_none() {
            let model = chunk["model"].as_str();
            self.response_model = model
                .filter(|m| !m.is_empty() && *m != self.model)
                .map(Into::into);
        }
        let choice = chunk["choices"]
            .as_array()
            .and_then(|choices| choices.first());
        let usage = Some(&chunk["usage"])
            .filter(|u| truthy(u))
            .or_else(|| choice.map(|c| &c["usage"]).filter(|u| truthy(u)));
        if let Some(usage) = usage {
            self.usage = parse_usage(usage, self.xai);
        }
        let Some(choice) = choice else { return };
        if let Some(reason) = choice["finish_reason"].as_str().filter(|r| !r.is_empty()) {
            self.finish_seen = true;
            let (stop, error) = stop_reason(reason);
            self.stop = stop;
            // A later non-error finish reason keeps an earlier error message.
            if error.is_some() {
                self.error = error;
            }
        }
        let delta = &choice["delta"];
        if !truthy(delta) {
            return;
        }
        if let Some(text) = delta["content"].as_str().filter(|t| !t.is_empty()) {
            self.text(text);
        }
        let reasoning = REASONING_FIELDS
            .iter()
            .find_map(|field| Some((*field, delta[*field].as_str().filter(|t| !t.is_empty())?)));
        if let Some((field, text)) = reasoning {
            let field = if self.provider == "opencode-go" && field == "reasoning" {
                "reasoning_content"
            } else {
                field
            };
            self.thinking(field, text);
        }
        for call in delta["tool_calls"].as_array().into_iter().flatten() {
            self.call(call);
        }
        if delta["reasoning_details"].is_array() {
            self.reasoning_details(data);
        }
    }

    fn text(&mut self, delta: &str) {
        let index = match self.text {
            Some(index) => index,
            None => {
                let index = self.start(Block::Text(String::new()), "text_start");
                *self.text.insert(index)
            }
        };
        if let Block::Text(text) = &mut self.blocks[index] {
            text.push_str(delta);
        }
        self.events
            .push(json!({"type": "text_delta", "contentIndex": index, "delta": delta}));
    }

    fn thinking(&mut self, field: &str, delta: &str) {
        let index = match self.thinking {
            Some(index) => index,
            None => {
                let block = Block::Thinking {
                    text: String::new(),
                    signature: field.into(),
                };
                let index = self.start(block, "thinking_start");
                *self.thinking.insert(index)
            }
        };
        if let Block::Thinking { text, .. } = &mut self.blocks[index] {
            text.push_str(delta);
        }
        self.events
            .push(json!({"type": "thinking_delta", "contentIndex": index, "delta": delta}));
    }

    /// openai-completions.ts ensureToolCallBlock: found by stream index, then by any id it
    /// was seen with; otherwise a new call. A late id or name fills in an empty one.
    fn call(&mut self, delta: &Value) {
        let id = delta["id"].as_str().filter(|s| !s.is_empty());
        let stream_index = delta["index"].as_u64();
        let name = delta["function"]["name"].as_str().filter(|s| !s.is_empty());
        let by_index = stream_index.and_then(|wanted| {
            self.calls()
                .find(|(_, call)| call.stream_index == Some(wanted))
                .map(|(i, _)| i)
        });
        let by_id = || {
            id.and_then(|wanted| {
                self.ids
                    .iter()
                    .find(|(known, _)| known == wanted)
                    .map(|(_, i)| *i)
            })
        };
        let index = match by_index.or_else(by_id) {
            Some(index) => index,
            None => {
                let call = Call {
                    id: id.unwrap_or_default().into(),
                    name: name.unwrap_or_default().into(),
                    arguments: String::new(),
                    stream_index,
                    signature: None,
                };
                self.start(Block::Call(call), "toolcall_start")
            }
        };
        if let Some(id) = id {
            self.ids.push((id.into(), index));
        }
        let Block::Call(call) = &mut self.blocks[index] else {
            unreachable!("a found or started call");
        };
        if call.stream_index.is_none() {
            call.stream_index = stream_index;
        }
        if let (true, Some(id)) = (call.id.is_empty(), id) {
            id.clone_into(&mut call.id);
        }
        if let (true, Some(name)) = (call.name.is_empty(), name) {
            name.clone_into(&mut call.name);
        }
        let delta = delta["function"]["arguments"].as_str().unwrap_or_default();
        call.arguments.push_str(delta);
        self.events
            .push(json!({"type": "toolcall_delta", "contentIndex": index, "delta": delta}));
    }

    fn calls(&self) -> impl Iterator<Item = (usize, &Call)> {
        self.blocks
            .iter()
            .enumerate()
            .filter_map(|(i, block)| match block {
                Block::Call(call) => Some((i, call)),
                _ => None,
            })
    }

    /// An encrypted reasoning detail becomes the `thoughtSignature` of the call it names,
    /// serialized as `JSON.stringify(detail)`.
    fn reasoning_details(&mut self, data: &str) {
        let Ok(raw) = serde_json::from_str::<RawChunk>(data) else {
            return;
        };
        let details = raw
            .choices
            .and_then(|choices| choices.into_iter().next())
            .and_then(|choice| choice.delta)
            .and_then(|delta| delta.reasoning_details)
            .unwrap_or_default();
        for raw in details {
            let Ok(detail) = serde_json::from_str::<Value>(raw.get()) else {
                continue;
            };
            let id = detail["id"].as_str().filter(|id| !id.is_empty());
            let encrypted = detail["type"] == "reasoning.encrypted" && truthy(&detail["data"]);
            let Some(id) = id.filter(|_| encrypted) else {
                continue;
            };
            let Ok(text) = js_reparse(raw) else { continue };
            let call = self.blocks.iter_mut().find_map(|block| match block {
                Block::Call(call) if call.id == id => Some(call),
                _ => None,
            });
            if let Some(call) = call {
                call.signature = Some(text);
            }
        }
    }

    fn start(&mut self, block: Block, event: &str) -> usize {
        self.blocks.push(block);
        let index = self.blocks.len() - 1;
        self.events
            .push(json!({"type": event, "contentIndex": index}));
        index
    }

    fn fail(&mut self, message: String, aborted: bool) {
        let reason = if aborted { "aborted" } else { "error" };
        self.stop = reason;
        self.error = Some(message);
        self.failed = true;
        let error = self.message();
        self.events
            .push(json!({"type": "error", "reason": reason, "error": error}));
    }

    fn message(&self) -> Value {
        let [input, output, cache_read, cache_write] = self.usage;
        let mut m = Map::new();
        m.insert("role".into(), json!("assistant"));
        m.insert(
            "content".into(),
            self.blocks.iter().map(Block::value).collect(),
        );
        m.insert("api".into(), json!("openai-completions"));
        m.insert("provider".into(), json!(self.provider));
        m.insert("model".into(), json!(self.model));
        m.insert(
            "usage".into(),
            json!({
                "input": number(input),
                "output": number(output),
                "cacheRead": number(cache_read),
                "cacheWrite": number(cache_write),
                "totalTokens": number(input + output + cache_read + cache_write),
            }),
        );
        m.insert("stopReason".into(), json!(self.stop));
        if let Some(id) = &self.response_id {
            m.insert("responseId".into(), json!(id));
        }
        if let Some(model) = &self.response_model {
            m.insert("responseModel".into(), json!(model));
        }
        // Also present on a clean end whose earlier finish reason was an error.
        if let Some(error) = &self.error {
            m.insert("errorMessage".into(), json!(error));
        }
        if let Some(ProviderError { code, kind }) = &self.provider_error {
            let mut detail = Map::new();
            if let Some(code) = code {
                m.insert("providerErrorCode".into(), json!(code));
                detail.insert("code".into(), json!(code));
            }
            if let Some(kind) = kind {
                detail.insert("type".into(), json!(kind));
            }
            if !detail.is_empty() {
                m.insert("providerError".into(), Value::Object(detail));
            }
        }
        Value::Object(m)
    }
}

/// provider-stop-reasons.ts openAICompletionStopReason.
fn stop_reason(reason: &str) -> (&'static str, Option<String>) {
    match reason {
        "stop" | "end" => ("stop", None),
        "length" => ("length", None),
        "function_call" | "tool_calls" => ("toolUse", None),
        other => ("error", Some(format!("Provider finish_reason: {other}"))),
    }
}

/// openai-completions-usage.ts parseChunkUsage, without cost.
fn parse_usage(raw: &Value, xai: bool) -> [f64; 4] {
    let count = |value: &Value| {
        value
            .as_f64()
            .filter(|n| n.is_finite() && *n > 0.0)
            .unwrap_or(0.0)
    };
    let details = &raw["prompt_tokens_details"];
    let prompt = count(&raw["prompt_tokens"]);
    let cached = match &details["cached_tokens"] {
        Value::Null => &raw["prompt_cache_hit_tokens"],
        cached => cached,
    };
    let cache_read = count(cached);
    let cache_write = count(&details["cache_write_tokens"]);
    let completion = count(&raw["completion_tokens"]);
    let reasoning = match (xai, &raw["total_tokens"]) {
        (false, _) => 0.0,
        (true, total) => {
            let reasoning = count(&raw["completion_tokens_details"]["reasoning_tokens"]);
            match total.as_f64() {
                Some(_) => reasoning.min((count(total) - prompt - completion).max(0.0)),
                None => reasoning,
            }
        }
    };
    let input = (prompt - cache_read - cache_write).max(0.0);
    [input, completion + reasoning, cache_read, cache_write]
}

/// openai `APIError.makeMessage` for a truthy in-stream `error` and no status, plus
/// openai-completions.ts appending `error.metadata.raw`.
fn api_error(error: &Value) -> String {
    let text = match &error["message"] {
        Value::String(text) if !text.is_empty() => text.clone(),
        message if truthy(message) => message.to_string(),
        _ => error.to_string(),
    };
    match error["metadata"]["raw"]
        .as_str()
        .filter(|raw| !raw.is_empty())
    {
        Some(raw) => format!("{text}\n{raw}"),
        None => text,
    }
}

/// provider-error-metadata.ts for an in-stream `error`: only non-blank strings count.
fn provider_error(error: &Value) -> ProviderError {
    let text = |value: &Value| {
        let text = value.as_str()?.trim();
        (!text.is_empty()).then(|| text.to_owned())
    };
    ProviderError {
        code: text(&error["code"]),
        kind: text(&error["type"]),
    }
}

/// JavaScript truthiness of a JSON value.
fn truthy(value: &Value) -> bool {
    match value {
        Value::Null => false,
        Value::Bool(b) => *b,
        Value::Number(n) => n.as_f64().is_some_and(|n| n != 0.0),
        Value::String(s) => !s.is_empty(),
        Value::Array(_) | Value::Object(_) => true,
    }
}

/// A JS number as JSON: integral values without a fraction.
fn number(n: f64) -> Value {
    if n.fract() == 0.0 && n.abs() < 9_007_199_254_740_992.0 {
        json!(n as i64)
    } else {
        json!(n)
    }
}
