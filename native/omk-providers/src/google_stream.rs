//! Google Generative AI SSE response parser: the events and final message
//! packages/ai/src/providers/google.ts `streamGoogle` builds from a
//! `streamGenerateContent?alt=sse` body, with @google/genai `processStreamResponse` framing
//! and `TextDecoder` byte decoding. Values only: `partial`, `timestamp` and `usage.cost` are
//! not produced (clock, pricing table). A non-2xx body is the caller's: the SDK turns it
//! into an `ApiError` before any of this runs.
use crate::{request_history::blank, tool_schema::js_reparse};
use serde::Deserialize;
use serde_json::{Map, Value, json, value::RawValue};

const DELIMITERS: [&str; 3] = ["\n\n", "\r\r", "\r\n\r\n"];
const MAX_BUFFER_BYTES: usize = 1024 * 1024;

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
struct Chunk {
    candidates: Option<Vec<Candidate>>,
    usage_metadata: Option<Value>,
    response_id: Option<String>,
}
#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
struct Candidate {
    content: Option<Content>,
    finish_reason: Option<String>,
}
#[derive(Deserialize)]
struct Content {
    parts: Option<Vec<Part>>,
}
#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
struct Part {
    text: Option<String>,
    thought: Option<Value>,
    thought_signature: Option<String>,
    function_call: Option<Call>,
}
#[derive(Deserialize)]
struct Call {
    id: Option<String>,
    name: Option<String>,
    args: Option<Box<RawValue>>,
}

enum Block {
    Text {
        text: String,
        signature: Option<String>,
    },
    Thinking {
        text: String,
        signature: Option<String>,
    },
    Call {
        id: String,
        value: Value,
    },
}
impl Block {
    fn value(&self) -> Value {
        match self {
            Self::Text { text, signature } => {
                let mut v = json!({"type": "text", "text": text});
                if let Some(s) = signature {
                    v["textSignature"] = json!(s);
                }
                v
            }
            Self::Thinking { text, signature } => {
                let mut v = json!({"type": "thinking", "thinking": text});
                if let Some(s) = signature {
                    v["thinkingSignature"] = json!(s);
                }
                v
            }
            Self::Call { value, .. } => value.clone(),
        }
    }
}

/// One streamed Google response, fed incrementally.
pub struct GoogleStream {
    api: &'static str,
    provider: String,
    model: String,
    /// `Date.now()` used for generated tool-call ids.
    now_ms: u64,
    counter: u64,
    /// Decoded text not yet split into SSE segments.
    buffer: String,
    /// Bytes of an incomplete UTF-8 sequence at the end of the last read.
    pending: Vec<u8>,
    blocks: Vec<Block>,
    open: bool,
    stop: &'static str,
    usage: [f64; 5],
    response_id: Option<String>,
    error: Option<String>,
    done: bool,
    events: Vec<Value>,
}

impl GoogleStream {
    pub fn new(provider: &str, model: &str, now_ms: u64) -> Self {
        Self {
            api: "google-generative-ai",
            provider: provider.into(),
            model: model.into(),
            now_ms,
            counter: 0,
            buffer: String::new(),
            pending: Vec::new(),
            blocks: Vec::new(),
            open: false,
            stop: "stop",
            usage: [0.0; 5],
            response_id: None,
            error: None,
            done: false,
            events: vec![json!({"type": "start"})],
        }
    }

    /// The same response from Vertex: google-vertex.ts differs from google.ts only in the `api`
    /// it stamps on the message.
    pub fn vertex(self) -> Self {
        Self {
            api: "google-vertex",
            ..self
        }
    }

    /// Feeds raw body bytes as they arrive; returns the events they complete.
    pub fn feed(&mut self, bytes: &[u8]) -> Vec<Value> {
        if !self.done {
            if self
                .buffer
                .len()
                .saturating_add(self.pending.len())
                .saturating_add(bytes.len())
                > MAX_BUFFER_BYTES
            {
                self.buffer.clear();
                self.pending.clear();
                self.fail("SSE buffer exceeds 1 MiB".into(), false);
                return std::mem::take(&mut self.events);
            }
            let text = self.decode(bytes);
            if self.buffer.len().saturating_add(text.len()) > MAX_BUFFER_BYTES {
                self.buffer.clear();
                self.pending.clear();
                self.fail("SSE buffer exceeds 1 MiB".into(), false);
                return std::mem::take(&mut self.events);
            }
            self.buffer.push_str(&text);
            while let Some((at, len)) = DELIMITERS
                .iter()
                .filter_map(|d| self.buffer.find(d).map(|i| (i, d.len())))
                .min_by_key(|&(i, _)| i)
            {
                let segment: String = self.buffer.drain(..at + len).collect();
                let segment = segment[..at].trim_matches(blank);
                if let Some(data) = segment.strip_prefix("data:") {
                    let result = serde_json::from_str::<Chunk>(data.trim_matches(blank))
                        .map_err(|e| e.to_string())
                        .and_then(|chunk| self.chunk(chunk));
                    if let Err(message) = result {
                        self.fail(message, false);
                        break;
                    }
                }
            }
        }
        std::mem::take(&mut self.events)
    }

    /// Ends the body. `error` is a transport failure and `aborted` a caller cancellation.
    /// Returns the remaining events, the last being `done` or `error`.
    pub fn finish(mut self, error: Option<String>, aborted: bool) -> Vec<Value> {
        if self.done {
            return self.events;
        }
        // streamGoogle's order: a failed read or the SDK's end-of-body check throw inside the
        // loop (the open block stays open); after the loop the block closes, then the abort
        // check, then a finish reason that only reports an error once the body has ended.
        let incomplete = !self.buffer.trim_matches(blank).is_empty();
        match error.or_else(|| incomplete.then(|| "Incomplete JSON segment at the end".into())) {
            Some(message) => self.fail(message, aborted),
            None => {
                self.close();
                if aborted {
                    self.fail("Request was aborted".into(), true);
                } else if self.stop == "error" {
                    self.fail("An unknown error occurred".into(), false);
                } else {
                    let message = self.message();
                    self.events
                        .push(json!({"type": "done", "reason": self.stop, "message": message}));
                }
            }
        }
        self.events
    }

    /// `TextDecoder` with `{stream: true}` and no final flush: each maximal invalid subpart
    /// becomes U+FFFD, and a sequence cut off at the end of a read waits for the next one.
    fn decode(&mut self, bytes: &[u8]) -> String {
        self.pending.extend_from_slice(bytes);
        let pending = std::mem::take(&mut self.pending);
        let mut text = String::with_capacity(pending.len());
        let mut chunks = pending.utf8_chunks().peekable();
        while let Some(chunk) = chunks.next() {
            text.push_str(chunk.valid());
            let invalid = chunk.invalid();
            let truncated = chunks.peek().is_none()
                && std::str::from_utf8(invalid).is_err_and(|e| e.error_len().is_none());
            if truncated {
                self.pending = invalid.to_vec();
            } else if !invalid.is_empty() {
                text.push(char::REPLACEMENT_CHARACTER);
            }
        }
        text
    }

    fn chunk(&mut self, chunk: Chunk) -> Result<(), String> {
        if self.response_id.as_deref().is_none_or(str::is_empty) {
            self.response_id = chunk.response_id;
        }
        let candidate = chunk.candidates.and_then(|c| c.into_iter().next());
        let (parts, finish) = match candidate {
            Some(c) => (
                c.content.and_then(|c| c.parts).unwrap_or_default(),
                c.finish_reason,
            ),
            None => (Vec::new(), None),
        };
        for part in parts {
            if let Some(text) = part.text {
                self.text(
                    text,
                    part.thought == Some(Value::Bool(true)),
                    part.thought_signature.clone(),
                );
            }
            if let Some(call) = part.function_call {
                self.call(call, part.thought_signature)?;
            }
        }
        if let Some(reason) = finish.filter(|r| !r.is_empty()) {
            self.stop = stop_reason(&reason)?;
            if self.blocks.iter().any(|b| matches!(b, Block::Call { .. })) {
                self.stop = "toolUse";
            }
        }
        if let Some(usage) = chunk.usage_metadata.filter(|u| !u.is_null()) {
            self.usage = parse_usage(&usage);
        }
        Ok(())
    }

    fn text(&mut self, text: String, thinking: bool, signature: Option<String>) {
        let same = self.open
            && matches!(
                (self.blocks.last(), thinking),
                (Some(Block::Thinking { .. }), true) | (Some(Block::Text { .. }), false)
            );
        if !same {
            self.close();
            self.blocks.push(if thinking {
                Block::Thinking {
                    text: String::new(),
                    signature: None,
                }
            } else {
                Block::Text {
                    text: String::new(),
                    signature: None,
                }
            });
            self.open = true;
            let kind = if thinking {
                "thinking_start"
            } else {
                "text_start"
            };
            self.events
                .push(json!({"type": kind, "contentIndex": self.index()}));
        }
        let Some(
            Block::Text {
                text: t,
                signature: s,
            }
            | Block::Thinking {
                text: t,
                signature: s,
            },
        ) = self.blocks.last_mut()
        else {
            unreachable!("an open block is text or thinking");
        };
        t.push_str(&text);
        if let Some(incoming) = signature.filter(|s| !s.is_empty()) {
            *s = Some(incoming);
        }
        let kind = if thinking {
            "thinking_delta"
        } else {
            "text_delta"
        };
        self.events
            .push(json!({"type": kind, "contentIndex": self.index(), "delta": text}));
    }

    fn call(&mut self, call: Call, signature: Option<String>) -> Result<(), String> {
        self.close();
        let provided = call.id.filter(|id| {
            !id.is_empty()
                && !self
                    .blocks
                    .iter()
                    .any(|b| matches!(b, Block::Call { id: other, .. } if other == id))
        });
        let id = match provided {
            Some(id) => id,
            None => {
                self.counter += 1;
                let name = call.name.as_deref().unwrap_or("undefined");
                format!("{name}_{}_{}", self.now_ms, self.counter)
            }
        };
        let args = match &call.args {
            Some(raw) => js_reparse(raw)?,
            None => "{}".into(),
        };
        let arguments: Value = serde_json::from_str(&args).map_err(|e| e.to_string())?;
        let mut value = json!({
            "type": "toolCall",
            "id": id,
            "name": call.name.unwrap_or_default(),
            "arguments": arguments,
        });
        if let Some(s) = signature.filter(|s| !s.is_empty()) {
            value["thoughtSignature"] = json!(s);
        }
        self.blocks.push(Block::Call {
            id,
            value: value.clone(),
        });
        let index = self.index();
        self.events
            .push(json!({"type": "toolcall_start", "contentIndex": index}));
        self.events
            .push(json!({"type": "toolcall_delta", "contentIndex": index, "delta": args}));
        self.events
            .push(json!({"type": "toolcall_end", "contentIndex": index, "toolCall": value}));
        Ok(())
    }

    fn close(&mut self) {
        if !std::mem::take(&mut self.open) {
            return;
        }
        let (kind, content) = match self.blocks.last() {
            Some(Block::Text { text, .. }) => ("text_end", text.clone()),
            Some(Block::Thinking { text, .. }) => ("thinking_end", text.clone()),
            _ => return,
        };
        self.events
            .push(json!({"type": kind, "contentIndex": self.index(), "content": content}));
    }

    fn index(&self) -> usize {
        self.blocks.len() - 1
    }

    fn fail(&mut self, message: String, aborted: bool) {
        let reason = if aborted { "aborted" } else { "error" };
        self.stop = reason;
        self.error = Some(message);
        self.done = true;
        let error = self.message();
        self.events
            .push(json!({"type": "error", "reason": reason, "error": error}));
    }

    fn message(&self) -> Value {
        let [input, output, cache_read, cache_write, total] = self.usage.map(number);
        let mut m = Map::new();
        m.insert("role".into(), json!("assistant"));
        m.insert(
            "content".into(),
            self.blocks.iter().map(Block::value).collect(),
        );
        m.insert("api".into(), json!(self.api));
        m.insert("provider".into(), json!(self.provider));
        m.insert("model".into(), json!(self.model));
        m.insert(
            "usage".into(),
            json!({"input": input, "output": output, "cacheRead": cache_read,
                   "cacheWrite": cache_write, "totalTokens": total}),
        );
        m.insert("stopReason".into(), json!(self.stop));
        if let Some(id) = &self.response_id {
            m.insert("responseId".into(), json!(id));
        }
        if let Some(e) = &self.error {
            m.insert("errorMessage".into(), json!(e));
        }
        Value::Object(m)
    }
}

/// google-shared.ts mapStopReason; unknown reasons throw like its exhaustive default.
fn stop_reason(reason: &str) -> Result<&'static str, String> {
    Ok(match reason {
        "STOP" => "stop",
        "MAX_TOKENS" => "length",
        "BLOCKLIST"
        | "PROHIBITED_CONTENT"
        | "SPII"
        | "SAFETY"
        | "IMAGE_SAFETY"
        | "IMAGE_PROHIBITED_CONTENT"
        | "IMAGE_RECITATION"
        | "IMAGE_OTHER"
        | "RECITATION"
        | "FINISH_REASON_UNSPECIFIED"
        | "OTHER"
        | "LANGUAGE"
        | "MALFORMED_FUNCTION_CALL"
        | "UNEXPECTED_TOOL_CALL"
        | "NO_IMAGE" => "error",
        other => return Err(format!("Unhandled stop reason: {other}")),
    })
}

/// usage-share.ts parseGoogleUsageMetadata: `[input, output, cacheRead, cacheWrite, total]`.
fn parse_usage(usage: &Value) -> [f64; 5] {
    let count = |key: &str| {
        usage
            .get(key)
            .and_then(Value::as_f64)
            .filter(|n| n.is_finite() && *n > 0.0)
            .unwrap_or(0.0)
    };
    let cache_read = count("cachedContentTokenCount");
    let input = (count("promptTokenCount") - cache_read).max(0.0);
    let output = count("candidatesTokenCount") + count("thoughtsTokenCount");
    let total = match count("totalTokenCount") {
        0.0 => input + output + cache_read,
        total => total,
    };
    [input, output, cache_read, 0.0, total]
}

/// A JS number as JSON: integral values without a fraction.
fn number(n: f64) -> Value {
    if n.fract() == 0.0 && n.abs() < 9_007_199_254_740_992.0 {
        json!(n as i64)
    } else {
        json!(n)
    }
}
