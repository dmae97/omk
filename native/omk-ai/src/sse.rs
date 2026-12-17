use crate::client::{
    AiError, CompletedStreamResponse, CompletedToolCall, ProviderWireFormat, TokenUsage,
};
use crate::effort::EffortLevel;
use serde::{Deserialize, Serialize};
use serde_json::Value;
use std::collections::HashMap;
use thiserror::Error;

pub const DEFAULT_MAX_SSE_BUFFER_BYTES: usize = 16 * 1024 * 1024;

#[derive(Debug, Error, Clone, PartialEq, Eq)]
pub enum SseDecodeError {
    #[error("SSE frame buffer exceeded {limit} bytes limit")]
    FrameTooLarge { limit: usize },
    #[error("invalid UTF-8 sequence in SSE line: {0}")]
    InvalidUtf8(String),
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub struct SseFrame {
    pub event: Option<String>,
    pub data: String,
    pub id: Option<String>,
}

/// Line-based SSE decoder. Bytes are buffered until `\n`, so a multi-byte UTF-8 character
/// split across TCP chunks is decoded only once complete. The unfinished line plus the
/// pending frame's data are capped at `max_buffer_bytes`.
#[derive(Debug, Clone)]
pub struct SseFrameDecoder {
    max_buffer_bytes: usize,
    raw_buf: Vec<u8>,
    pending_data_bytes: usize,
    cur_event: Option<String>,
    cur_data_lines: Vec<String>,
    cur_id: Option<String>,
    keepalive_comments_seen: u64,
}

impl Default for SseFrameDecoder {
    fn default() -> Self {
        Self::with_max_bytes(DEFAULT_MAX_SSE_BUFFER_BYTES)
    }
}

impl SseFrameDecoder {
    pub fn with_max_bytes(max_buffer_bytes: usize) -> Self {
        Self {
            max_buffer_bytes: max_buffer_bytes.max(1024),
            raw_buf: Vec::with_capacity(8192),
            pending_data_bytes: 0,
            cur_event: None,
            cur_data_lines: Vec::new(),
            cur_id: None,
            keepalive_comments_seen: 0,
        }
    }

    pub const fn keepalive_comments_seen(&self) -> u64 {
        self.keepalive_comments_seen
    }

    pub fn push_chunk(&mut self, chunk: &[u8]) -> Result<Vec<SseFrame>, SseDecodeError> {
        let mut frames = Vec::new();
        let mut rest = chunk;
        while let Some(nl) = rest.iter().position(|&b| b == b'\n') {
            self.extend_raw(&rest[..nl])?;
            rest = &rest[nl + 1..];
            let mut line = std::mem::take(&mut self.raw_buf);
            if line.last() == Some(&b'\r') {
                line.pop();
            }
            let text =
                String::from_utf8(line).map_err(|e| SseDecodeError::InvalidUtf8(e.to_string()))?;
            if let Some(frame) = self.process_line(&text)? {
                frames.push(frame);
            }
        }
        self.extend_raw(rest)?;
        Ok(frames)
    }

    pub fn finish(&mut self) -> Result<Option<SseFrame>, SseDecodeError> {
        if !self.raw_buf.is_empty() {
            let mut line = std::mem::take(&mut self.raw_buf);
            if line.last() == Some(&b'\r') {
                line.pop();
            }
            let text =
                String::from_utf8(line).map_err(|e| SseDecodeError::InvalidUtf8(e.to_string()))?;
            if let Some(frame) = self.process_line(&text)? {
                return Ok(Some(frame));
            }
        }
        Ok(self.flush_pending_frame())
    }

    fn extend_raw(&mut self, bytes: &[u8]) -> Result<(), SseDecodeError> {
        if self
            .raw_buf
            .len()
            .saturating_add(bytes.len())
            .saturating_add(self.pending_data_bytes)
            > self.max_buffer_bytes
        {
            self.raw_buf.clear();
            return Err(SseDecodeError::FrameTooLarge {
                limit: self.max_buffer_bytes,
            });
        }
        self.raw_buf.extend_from_slice(bytes);
        Ok(())
    }

    fn process_line(&mut self, line: &str) -> Result<Option<SseFrame>, SseDecodeError> {
        if line.is_empty() {
            return Ok(self.flush_pending_frame());
        }
        if line.starts_with(':') {
            self.keepalive_comments_seen = self.keepalive_comments_seen.saturating_add(1);
            return Ok(None);
        }
        let (field, value) = match line.split_once(':') {
            Some((f, v)) => (f, v.strip_prefix(' ').unwrap_or(v)),
            None => (line, ""),
        };
        match field {
            "event" => self.cur_event = Some(value.to_string()),
            "data" => {
                // Counted into every later `extend_raw` check, which bounds the whole frame.
                self.pending_data_bytes = self.pending_data_bytes.saturating_add(value.len() + 1);
                self.cur_data_lines.push(value.to_string());
            }
            "id" if !value.contains('\0') => self.cur_id = Some(value.to_string()),
            _ => {}
        }
        Ok(None)
    }

    fn flush_pending_frame(&mut self) -> Option<SseFrame> {
        let event = self.cur_event.take();
        let id = self.cur_id.take();
        self.pending_data_bytes = 0;
        if self.cur_data_lines.is_empty() {
            return None;
        }
        let data = self.cur_data_lines.join("\n");
        self.cur_data_lines.clear();
        Some(SseFrame { event, data, id })
    }
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub enum StreamDeltaEvent {
    MessageStart {
        model: Option<String>,
    },
    TextDelta(String),
    ThinkingDelta(String),
    ToolCallStart {
        index: usize,
        id: String,
        name: String,
    },
    ToolCallArgsDelta {
        index: usize,
        partial_json: String,
    },
    Usage(TokenUsage),
    Done {
        stop_reason: Option<String>,
    },
}

#[derive(Debug, Default)]
struct PartialToolSlot {
    id: String,
    name: String,
    arguments_json: String,
    announced: bool,
}

/// Folds Anthropic Messages and OpenAI-compatible (incl. llama-server) SSE frames into one
/// event stream and a completed response.
#[derive(Debug)]
pub(crate) struct ProviderStreamAssembler {
    format: ProviderWireFormat,
    model: Option<String>,
    text_acc: String,
    thinking_acc: String,
    tool_slots: HashMap<usize, PartialToolSlot>,
    tool_order: Vec<usize>,
    usage: TokenUsage,
    stop_reason: Option<String>,
    completed: bool,
}

fn index_of(val: &Value) -> usize {
    val.get("index")
        .and_then(Value::as_u64)
        .and_then(|n| usize::try_from(n).ok())
        .unwrap_or(0)
}

fn non_empty_str<'v>(val: &'v Value, pointer: &str) -> Option<&'v str> {
    val.pointer(pointer)
        .and_then(Value::as_str)
        .filter(|s| !s.is_empty())
}

impl ProviderStreamAssembler {
    pub(crate) fn new(format: ProviderWireFormat) -> Self {
        Self {
            format,
            model: None,
            text_acc: String::new(),
            thinking_acc: String::new(),
            tool_slots: HashMap::new(),
            tool_order: Vec::new(),
            usage: TokenUsage::default(),
            stop_reason: None,
            completed: false,
        }
    }

    pub(crate) fn ingest_frame(
        &mut self,
        frame: &SseFrame,
    ) -> Result<Vec<StreamDeltaEvent>, AiError> {
        if self.completed {
            return Ok(Vec::new());
        }
        match self.format {
            ProviderWireFormat::AnthropicMessages => self.ingest_anthropic(frame),
            ProviderWireFormat::OpenAiChatCompletions => self.ingest_openai(frame),
        }
    }

    fn push_text(&mut self, text: &str, events: &mut Vec<StreamDeltaEvent>) {
        self.text_acc.push_str(text);
        events.push(StreamDeltaEvent::TextDelta(text.to_string()));
    }

    fn push_thinking(&mut self, text: &str, events: &mut Vec<StreamDeltaEvent>) {
        self.thinking_acc.push_str(text);
        events.push(StreamDeltaEvent::ThinkingDelta(text.to_string()));
    }

    fn ingest_anthropic(&mut self, frame: &SseFrame) -> Result<Vec<StreamDeltaEvent>, AiError> {
        let val: Value = serde_json::from_str(&frame.data)
            .map_err(|e| AiError::ProtocolParse(format!("Anthropic SSE JSON error: {e}")))?;
        let event_type = frame
            .event
            .as_deref()
            .or_else(|| val.get("type").and_then(Value::as_str))
            .unwrap_or("");
        let mut events = Vec::new();

        match event_type {
            "error" => {
                let msg = val
                    .pointer("/error/message")
                    .and_then(Value::as_str)
                    .unwrap_or(&frame.data);
                return Err(AiError::ProviderStreamError(msg.to_string()));
            }
            "message_start" => {
                if let Some(m) = val.pointer("/message/model").and_then(Value::as_str) {
                    self.model = Some(m.to_string());
                }
                if let Some(u) = val.pointer("/message/usage") {
                    self.update_anthropic_usage(u);
                }
                events.push(StreamDeltaEvent::MessageStart {
                    model: self.model.clone(),
                });
            }
            "content_block_start" => {
                let index = index_of(&val);
                match val.pointer("/content_block/type").and_then(Value::as_str) {
                    Some("tool_use") => {
                        let id = non_empty_str(&val, "/content_block/id")
                            .unwrap_or("")
                            .to_string();
                        let name = non_empty_str(&val, "/content_block/name")
                            .unwrap_or("")
                            .to_string();
                        let seed = val
                            .pointer("/content_block/input")
                            .filter(|v| v.as_object().is_some_and(|o| !o.is_empty()))
                            .and_then(|v| serde_json::to_string(v).ok())
                            .unwrap_or_default();
                        if !self.tool_slots.contains_key(&index) {
                            self.tool_order.push(index);
                        }
                        self.tool_slots.insert(
                            index,
                            PartialToolSlot {
                                id: id.clone(),
                                name: name.clone(),
                                arguments_json: seed,
                                announced: true,
                            },
                        );
                        events.push(StreamDeltaEvent::ToolCallStart { index, id, name });
                    }
                    Some("text") => {
                        if let Some(t) = non_empty_str(&val, "/content_block/text") {
                            self.push_text(t, &mut events);
                        }
                    }
                    Some("thinking") => {
                        if let Some(t) = non_empty_str(&val, "/content_block/thinking") {
                            self.push_thinking(t, &mut events);
                        }
                    }
                    _ => {}
                }
            }
            "content_block_delta" => {
                let index = index_of(&val);
                match val.pointer("/delta/type").and_then(Value::as_str) {
                    Some("text_delta") => {
                        if let Some(t) = non_empty_str(&val, "/delta/text") {
                            self.push_text(t, &mut events);
                        }
                    }
                    Some("thinking_delta") => {
                        if let Some(t) = non_empty_str(&val, "/delta/thinking") {
                            self.push_thinking(t, &mut events);
                        }
                    }
                    Some("input_json_delta") => {
                        if let Some(pj) = non_empty_str(&val, "/delta/partial_json") {
                            if let Some(slot) = self.tool_slots.get_mut(&index) {
                                slot.arguments_json.push_str(pj);
                            }
                            events.push(StreamDeltaEvent::ToolCallArgsDelta {
                                index,
                                partial_json: pj.to_string(),
                            });
                        }
                    }
                    _ => {}
                }
            }
            "message_delta" => {
                if let Some(sr) = val.pointer("/delta/stop_reason").and_then(Value::as_str) {
                    self.stop_reason = Some(sr.to_string());
                }
                if let Some(u) = val.get("usage") {
                    self.update_anthropic_usage(u);
                    events.push(StreamDeltaEvent::Usage(self.usage));
                }
            }
            "message_stop" => {
                self.completed = true;
                events.push(StreamDeltaEvent::Done {
                    stop_reason: self.stop_reason.clone(),
                });
            }
            _ => {}
        }
        Ok(events)
    }

    fn ingest_openai(&mut self, frame: &SseFrame) -> Result<Vec<StreamDeltaEvent>, AiError> {
        let trimmed = frame.data.trim();
        if trimmed == "[DONE]" {
            self.completed = true;
            return Ok(vec![StreamDeltaEvent::Done {
                stop_reason: self.stop_reason.clone(),
            }]);
        }
        let val: Value = serde_json::from_str(trimmed)
            .map_err(|e| AiError::ProtocolParse(format!("OpenAI/Local SSE JSON error: {e}")))?;
        if let Some(err) = val.get("error") {
            let msg = err
                .get("message")
                .and_then(Value::as_str)
                .unwrap_or(trimmed);
            return Err(AiError::ProviderStreamError(msg.to_string()));
        }

        let mut events = Vec::new();
        if self.model.is_none()
            && let Some(m) = val.get("model").and_then(Value::as_str)
        {
            self.model = Some(m.to_string());
            events.push(StreamDeltaEvent::MessageStart {
                model: self.model.clone(),
            });
        }
        if let Some(u) = val.get("usage").filter(|v| v.is_object()) {
            if let Some(n) = u.get("prompt_tokens").and_then(Value::as_u64) {
                self.usage.input_tokens = n;
            }
            if let Some(n) = u.get("completion_tokens").and_then(Value::as_u64) {
                self.usage.output_tokens = n;
            }
            if let Some(n) = u
                .pointer("/prompt_tokens_details/cached_tokens")
                .and_then(Value::as_u64)
            {
                self.usage.cache_read_input_tokens = n;
            }
            events.push(StreamDeltaEvent::Usage(self.usage));
        }

        for choice in val
            .get("choices")
            .and_then(Value::as_array)
            .into_iter()
            .flatten()
        {
            if let Some(fr) = choice.get("finish_reason").and_then(Value::as_str) {
                self.stop_reason = Some(fr.to_string());
            }
            let Some(delta) = choice.get("delta") else {
                continue;
            };
            // DeepSeek / Qwen / llama-server reasoning streams.
            if let Some(rc) = non_empty_str(delta, "/reasoning_content")
                .or_else(|| non_empty_str(delta, "/reasoning"))
            {
                self.push_thinking(rc, &mut events);
            }
            if let Some(content) = non_empty_str(delta, "/content") {
                self.push_text(content, &mut events);
            }
            for tc in delta
                .get("tool_calls")
                .and_then(Value::as_array)
                .into_iter()
                .flatten()
            {
                let index = index_of(tc);
                if !self.tool_slots.contains_key(&index) {
                    self.tool_order.push(index);
                }
                let slot = self.tool_slots.entry(index).or_default();
                if let Some(id) = non_empty_str(tc, "/id") {
                    slot.id = id.to_string();
                }
                if let Some(name) = non_empty_str(tc, "/function/name") {
                    slot.name.push_str(name);
                }
                if !slot.announced && !slot.name.is_empty() {
                    slot.announced = true;
                    events.push(StreamDeltaEvent::ToolCallStart {
                        index,
                        id: slot.id.clone(),
                        name: slot.name.clone(),
                    });
                }
                if let Some(args) = non_empty_str(tc, "/function/arguments") {
                    slot.arguments_json.push_str(args);
                    events.push(StreamDeltaEvent::ToolCallArgsDelta {
                        index,
                        partial_json: args.to_string(),
                    });
                }
            }
        }
        Ok(events)
    }

    fn update_anthropic_usage(&mut self, u: &Value) {
        let get = |k: &str| u.get(k).and_then(Value::as_u64);
        if let Some(n) = get("input_tokens") {
            self.usage.input_tokens = n;
        }
        if let Some(n) = get("output_tokens") {
            self.usage.output_tokens = n;
        }
        if let Some(n) = get("cache_read_input_tokens") {
            self.usage.cache_read_input_tokens = n;
        }
        if let Some(n) = get("cache_creation_input_tokens") {
            self.usage.cache_creation_input_tokens = n;
        }
    }

    /// A stream that closed before `message_stop` / `[DONE]` is an error: its text and
    /// tool arguments may be cut mid-way and must not be treated as a finished turn.
    pub(crate) fn finalize(self, effort: EffortLevel) -> Result<CompletedStreamResponse, AiError> {
        if !self.completed {
            return Err(AiError::StreamEndedEarly);
        }
        let tool_calls = self
            .tool_order
            .iter()
            .filter_map(|idx| self.tool_slots.get(idx).map(|slot| (idx, slot)))
            .map(|(idx, slot)| CompletedToolCall {
                id: if slot.id.is_empty() {
                    format!("call_{idx}")
                } else {
                    slot.id.clone()
                },
                name: slot.name.clone(),
                arguments_json: if slot.arguments_json.trim().is_empty() {
                    "{}".to_string()
                } else {
                    slot.arguments_json.clone()
                },
            })
            .collect();
        Ok(CompletedStreamResponse {
            model: self.model,
            text: self.text_acc,
            thinking: self.thinking_acc,
            tool_calls,
            usage: self.usage,
            stop_reason: self.stop_reason,
            selected_effort: effort,
        })
    }
}
