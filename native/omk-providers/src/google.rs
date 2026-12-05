//! Bounded port of packages/ai/src/providers/google.ts buildParams and the text-only part of
//! google-shared.ts convertMessages with the transform-messages.ts tool-result repair (MIT; root
//! LICENSE/NOTICE). Request bytes only: no client, response parser, images, thought signatures,
//! thinking replay, cross-model id normalization or Vertex.
use crate::{
    openai_completions::endpoint,
    request::{Tool, compact_raw},
    request_history::{blank, nonblank},
    tool_schema,
};
use serde::{Deserialize, Serialize};
use serde_json::{Value, json, value::RawValue};
use std::collections::HashSet;

#[derive(Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct Input {
    base_url: String,
    model: String,
    reasoning: bool,
    system: String,
    messages: Vec<Message>,
    #[serde(default)]
    tools: Vec<Tool>,
    max_tokens: Option<u32>,
    temperature: Option<serde_json::Number>,
    tool_choice: Option<Mode>,
    thinking: Option<Thinking>,
}
/// Flat wire shape, so raw tool arguments are never buffered by a tagged enum.
#[derive(Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
struct RawMessage {
    role: Role,
    content: Box<RawValue>,
    stop_reason: Option<Finish>,
    tool_call_id: Option<String>,
    tool_name: Option<String>,
    is_error: Option<bool>,
}
#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
enum Role {
    User,
    Assistant,
    ToolResult,
}
#[derive(Deserialize, Clone, Copy, PartialEq)]
#[serde(rename_all = "camelCase")]
enum Finish {
    Stop,
    Length,
    ToolUse,
    Error,
    Aborted,
}
#[derive(Deserialize)]
#[serde(try_from = "RawMessage")]
enum Message {
    User(UserContent),
    /// Errored and aborted turns are dropped with their tool results, as transform-messages.ts does.
    Assistant {
        blocks: Vec<AssistantBlock>,
        dropped: bool,
    },
    ToolResult {
        id: String,
        name: String,
        text: String,
        is_error: bool,
    },
}
impl TryFrom<RawMessage> for Message {
    type Error = String;
    fn try_from(m: RawMessage) -> Result<Self, String> {
        let content = m.content.get();
        let json = |e: serde_json::Error| e.to_string();
        let tool_fields = m.tool_call_id.is_some() || m.tool_name.is_some() || m.is_error.is_some();
        match m.role {
            Role::User if m.stop_reason.is_none() && !tool_fields => {
                Ok(Self::User(serde_json::from_str(content).map_err(json)?))
            }
            Role::Assistant if !tool_fields => Ok(Self::Assistant {
                blocks: serde_json::from_str(content).map_err(json)?,
                dropped: matches!(m.stop_reason, Some(Finish::Error | Finish::Aborted)),
            }),
            Role::ToolResult if m.stop_reason.is_none() => {
                let (Some(id), Some(name), Some(is_error)) =
                    (m.tool_call_id, m.tool_name, m.is_error)
                else {
                    return Err("tool result needs toolCallId, toolName and isError".into());
                };
                let blocks: Vec<Block> = serde_json::from_str(content).map_err(json)?;
                let text = blocks
                    .iter()
                    .map(Block::text)
                    .collect::<Vec<_>>()
                    .join("\n");
                Ok(Self::ToolResult {
                    id,
                    name,
                    text,
                    is_error,
                })
            }
            _ => Err("field not valid for this role".into()),
        }
    }
}
#[derive(Deserialize)]
#[serde(untagged)]
enum UserContent {
    String(String),
    Blocks(Vec<Block>),
}
#[derive(Deserialize)]
#[serde(tag = "type", rename_all = "lowercase", deny_unknown_fields)]
enum Block {
    Text { text: String },
}
impl Block {
    fn text(&self) -> &str {
        match self {
            Self::Text { text } => text,
        }
    }
}
#[derive(Deserialize)]
#[serde(deny_unknown_fields)]
struct RawBlock {
    r#type: Kind,
    text: Option<String>,
    id: Option<String>,
    name: Option<String>,
    arguments: Option<Box<RawValue>>,
}
#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
enum Kind {
    Text,
    ToolCall,
}
#[derive(Deserialize)]
#[serde(try_from = "RawBlock")]
enum AssistantBlock {
    Text(String),
    Call {
        id: String,
        name: String,
        args: Box<RawValue>,
    },
}
impl TryFrom<RawBlock> for AssistantBlock {
    type Error = String;
    fn try_from(b: RawBlock) -> Result<Self, String> {
        match (b.r#type, b.text, b.id, b.name, b.arguments) {
            (Kind::Text, Some(text), None, None, None) => Ok(Self::Text(text)),
            (Kind::ToolCall, None, Some(id), Some(name), Some(raw)) => {
                // Validates the whole value (including lone surrogates) before the order-preserving re-emit.
                let value: Value = serde_json::from_str(raw.get()).map_err(|e| e.to_string())?;
                if !value.is_object() {
                    return Err("tool call arguments must be a JSON object".into());
                }
                let args = RawValue::from_string(tool_schema::js_reparse(&raw)?)
                    .map_err(|e| e.to_string())?;
                Ok(Self::Call { id, name, args })
            }
            _ => Err("unsupported assistant block".into()),
        }
    }
}
#[derive(Deserialize, Serialize, Clone, Copy)]
enum Mode {
    #[serde(rename(deserialize = "auto", serialize = "AUTO"))]
    Auto,
    #[serde(rename(deserialize = "none", serialize = "NONE"))]
    None,
    #[serde(rename(deserialize = "any", serialize = "ANY"))]
    Any,
}
#[derive(Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
struct Thinking {
    enabled: bool,
    budget_tokens: Option<i64>,
    level: Option<Level>,
}
#[derive(Deserialize, Serialize, Clone, Copy)]
#[serde(rename_all = "UPPERCASE")]
enum Level {
    Minimal,
    Low,
    Medium,
    High,
}

#[derive(Serialize)]
#[serde(untagged)]
enum Part<'a> {
    Text {
        text: &'a str,
    },
    Call {
        #[serde(rename = "functionCall")]
        call: Call<'a>,
    },
    Response {
        #[serde(rename = "functionResponse")]
        response: Response<'a>,
    },
}
#[derive(Serialize)]
struct Call<'a> {
    #[serde(skip_serializing_if = "Option::is_none")]
    id: Option<&'a str>,
    args: &'a RawValue,
    name: &'a str,
}
#[derive(Serialize)]
struct Response<'a> {
    name: &'a str,
    response: Outcome<'a>,
    #[serde(skip_serializing_if = "Option::is_none")]
    id: Option<&'a str>,
}
#[derive(Serialize)]
#[serde(rename_all = "lowercase")]
enum Outcome<'a> {
    Output(&'a str),
    Error(&'a str),
}
#[derive(Serialize)]
struct Content<'a> {
    parts: Vec<Part<'a>>,
    role: &'static str,
}
#[derive(Serialize)]
struct Schema<'a> {
    r#type: &'static str,
    #[serde(serialize_with = "compact_raw")]
    properties: &'a RawValue,
    required: &'a [String],
}
#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
struct Declaration<'a> {
    name: &'a str,
    description: &'a str,
    parameters_json_schema: Schema<'a>,
}
#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
struct Declarations<'a> {
    function_declarations: Vec<Declaration<'a>>,
}
#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
struct ToolConfig {
    function_calling_config: FunctionCallingConfig,
}
#[derive(Serialize)]
struct FunctionCallingConfig {
    mode: Mode,
}
#[derive(Serialize, Default)]
#[serde(rename_all = "camelCase")]
struct ThinkingConfig {
    #[serde(skip_serializing_if = "Option::is_none")]
    include_thoughts: Option<bool>,
    #[serde(skip_serializing_if = "Option::is_none")]
    thinking_level: Option<Level>,
    #[serde(skip_serializing_if = "Option::is_none")]
    thinking_budget: Option<i64>,
}
#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
struct GenerationConfig {
    #[serde(skip_serializing_if = "Option::is_none")]
    temperature: Option<Box<RawValue>>,
    #[serde(skip_serializing_if = "Option::is_none")]
    max_output_tokens: Option<u32>,
    #[serde(skip_serializing_if = "Option::is_none")]
    thinking_config: Option<ThinkingConfig>,
}
#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
struct Body<'a> {
    contents: Vec<Content<'a>>,
    #[serde(skip_serializing_if = "Option::is_none")]
    system_instruction: Option<Content<'a>>,
    #[serde(skip_serializing_if = "Vec::is_empty")]
    tools: Vec<Declarations<'a>>,
    #[serde(skip_serializing_if = "Option::is_none")]
    tool_config: Option<ToolConfig>,
    generation_config: GenerationConfig,
}

/// A replayed turn after transform-messages.ts drops, synthesizes and trims tool results.
enum Turn<'a> {
    User(&'a UserContent),
    Model(&'a [AssistantBlock]),
    Result {
        id: &'a str,
        name: &'a str,
        text: &'a str,
        is_error: bool,
    },
}

fn repair(messages: &[Message]) -> Vec<Turn<'_>> {
    let mut out = Vec::new();
    let mut pending: Vec<(&str, &str)> = Vec::new();
    let mut answered: HashSet<&str> = HashSet::new();
    let mut live: HashSet<&str> = HashSet::new();
    fn flush<'a>(
        out: &mut Vec<Turn<'a>>,
        pending: &mut Vec<(&'a str, &'a str)>,
        answered: &mut HashSet<&'a str>,
    ) {
        for (id, name) in pending.drain(..) {
            if !answered.contains(id) {
                out.push(Turn::Result {
                    id,
                    name,
                    text: "No result provided",
                    is_error: true,
                });
            }
        }
        answered.clear();
    }
    for message in messages {
        match message {
            Message::Assistant { blocks, dropped } => {
                flush(&mut out, &mut pending, &mut answered);
                if *dropped {
                    continue;
                }
                for block in blocks {
                    if let AssistantBlock::Call { id, name, .. } = block {
                        pending.push((id, name));
                        if !id.is_empty() {
                            live.insert(id);
                        }
                    }
                }
                out.push(Turn::Model(blocks));
            }
            Message::ToolResult {
                id,
                name,
                text,
                is_error,
            } => {
                let id = id.trim_matches(blank);
                if id.is_empty() || !live.contains(id) {
                    continue;
                }
                answered.insert(id);
                out.push(Turn::Result {
                    id,
                    name,
                    text,
                    is_error: *is_error,
                });
            }
            Message::User(content) => {
                flush(&mut out, &mut pending, &mut answered);
                out.push(Turn::User(content));
            }
        }
    }
    flush(&mut out, &mut pending, &mut answered);
    out
}

/// google-shared.ts: ids only for models served through Google that require them.
fn requires_tool_call_id(model: &str) -> bool {
    model.starts_with("claude-") || model.starts_with("gpt-oss-")
}

fn contents<'a>(messages: &'a [Message], model: &str) -> Vec<Content<'a>> {
    let with_id = requires_tool_call_id(model);
    let mut out: Vec<Content<'a>> = Vec::new();
    for turn in repair(messages) {
        let (parts, role): (Vec<Part<'a>>, _) = match turn {
            Turn::User(UserContent::String(text)) => (vec![Part::Text { text }], "user"),
            Turn::User(UserContent::Blocks(blocks)) => (
                blocks
                    .iter()
                    .map(|b| Part::Text { text: b.text() })
                    .collect(),
                "user",
            ),
            Turn::Model(blocks) => (
                blocks
                    .iter()
                    .filter_map(|block| match block {
                        AssistantBlock::Text(text) => nonblank(text).then_some(Part::Text { text }),
                        AssistantBlock::Call { id, name, args } => Some(Part::Call {
                            call: Call {
                                id: with_id.then_some(id.as_str()),
                                args,
                                name,
                            },
                        }),
                    })
                    .collect(),
                "model",
            ),
            Turn::Result {
                id,
                name,
                text,
                is_error,
            } => {
                let part = Part::Response {
                    response: Response {
                        name,
                        response: if is_error {
                            Outcome::Error(text)
                        } else {
                            Outcome::Output(text)
                        },
                        id: with_id.then_some(id),
                    },
                };
                // Consecutive function responses share one user turn.
                if let Some(last) = out.last_mut().filter(|c| {
                    c.role == "user" && c.parts.iter().any(|p| matches!(p, Part::Response { .. }))
                }) {
                    last.parts.push(part);
                    continue;
                }
                (vec![part], "user")
            }
        };
        if !parts.is_empty() {
            out.push(Content { parts, role });
        }
    }
    out
}

/// Every index where `prefix` occurs, followed by the rest of `id`.
fn tails<'a>(id: &'a str, prefix: &'a str) -> impl Iterator<Item = &'a str> + 'a {
    id.match_indices(prefix)
        .map(move |(at, _)| &id[at + prefix.len()..])
}
/// Skips an optional `\.\d+` minor version.
fn after_minor(rest: &str) -> &str {
    match rest.strip_prefix('.') {
        Some(digits) if digits.starts_with(|c: char| c.is_ascii_digit()) => {
            digits.trim_start_matches(|c: char| c.is_ascii_digit())
        }
        _ => rest,
    }
}
fn gemini3(id: &str, family: &str) -> bool {
    tails(id, "gemini-3").any(|rest| after_minor(rest).starts_with(family))
}
fn gemma4(id: &str) -> bool {
    tails(id, "gemma").any(|rest| rest.strip_prefix('-').unwrap_or(rest).starts_with('4'))
}

/// google-thinking-disable.ts: the lowest documented level where thinking cannot be disabled.
fn disabled(model: &str) -> ThinkingConfig {
    let id = model.to_lowercase();
    let pinned_low = tails(&id, "gemini-").any(|rest| {
        ["3.7-flash", "3.8-flash", "4-argon"].iter().any(|family| {
            rest.strip_prefix(family)
                .is_some_and(|end| end.is_empty() || end.starts_with('-'))
        })
    });
    let level = if gemini3(&id, "-pro") || pinned_low {
        Some(Level::Low)
    } else if gemini3(&id, "-flash") || gemma4(&id) {
        Some(Level::Minimal)
    } else {
        None
    };
    ThinkingConfig {
        thinking_level: level,
        thinking_budget: level.is_none().then_some(0),
        ..ThinkingConfig::default()
    }
}

fn thinking_config(input: &Input) -> Option<ThinkingConfig> {
    let thinking = input.thinking.as_ref().filter(|_| input.reasoning)?;
    if !thinking.enabled {
        return Some(disabled(&input.model));
    }
    Some(ThinkingConfig {
        include_thoughts: Some(true),
        thinking_level: thinking.level,
        thinking_budget: thinking.budget_tokens.filter(|_| thinking.level.is_none()),
    })
}

/// The SDK interpolates the model into the path; admit only plain identifiers.
fn plain_model(model: &str) -> Result<&str, String> {
    let ok = !model.is_empty()
        && !model.bytes().all(|b| b == b'.')
        && model
            .bytes()
            .all(|b| b.is_ascii_alphanumeric() || matches!(b, b'-' | b'_' | b'.'));
    ok.then_some(model)
        .ok_or_else(|| format!("unsupported model id: {model}"))
}

/// Builds the exact `{url, method, headers, body}` the Node SDK sends for the admitted surface.
pub fn build_request(input: &Input, api_key: &str) -> Result<Value, String> {
    let model = plain_model(&input.model)?;
    let url = endpoint(
        &input.base_url,
        &format!("models/{model}:streamGenerateContent?alt=sse"),
    )?;
    let temperature = input
        .temperature
        .as_ref()
        .map(|n| {
            tool_schema::js_number(&n.to_string())
                .and_then(|s| RawValue::from_string(s).map_err(|e| e.to_string()))
        })
        .transpose()?;
    let tools: Vec<Declarations<'_>> = (!input.tools.is_empty())
        .then(|| Declarations {
            function_declarations: input
                .tools
                .iter()
                .map(|tool| Declaration {
                    name: &tool.name,
                    description: &tool.description,
                    parameters_json_schema: Schema {
                        r#type: "object",
                        properties: &tool.properties,
                        required: &tool.required,
                    },
                })
                .collect(),
        })
        .into_iter()
        .collect();
    let body = Body {
        contents: contents(&input.messages, model),
        system_instruction: (!input.system.is_empty()).then(|| Content {
            parts: vec![Part::Text {
                text: &input.system,
            }],
            role: "user",
        }),
        tool_config: input
            .tool_choice
            .filter(|_| !tools.is_empty())
            .map(|mode| ToolConfig {
                function_calling_config: FunctionCallingConfig { mode },
            }),
        tools,
        generation_config: GenerationConfig {
            temperature,
            max_output_tokens: input.max_tokens,
            thinking_config: thinking_config(input),
        },
    };
    Ok(json!({
        "url": url,
        "method": "POST",
        "headers": {
            "content-type": "application/json",
            "x-goog-api-key": api_key,
        },
        "body": serde_json::to_string(&body).map_err(|e| e.to_string())?,
    }))
}
