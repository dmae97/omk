//! Bounded port of packages/ai/src/providers/google.ts buildParams and the text-only part of
//! google-shared.ts convertMessages (MIT; root LICENSE/NOTICE). Request bytes only: no client,
//! response parser, images, tool calls/results, thinking replay or Vertex.
use crate::{
    openai_completions::endpoint,
    request::{Tool, compact_raw},
    request_history::nonblank,
    tool_schema,
};
use serde::{Deserialize, Serialize};
use serde_json::{Value, json, value::RawValue};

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
#[derive(Deserialize)]
#[serde(tag = "role", rename_all = "lowercase", deny_unknown_fields)]
enum Message {
    User { content: UserContent },
    Assistant { content: Vec<Block> },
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
struct Part<'a> {
    text: &'a str,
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

fn contents(messages: &[Message]) -> Vec<Content<'_>> {
    fn text(block: &Block) -> Part<'_> {
        Part { text: block.text() }
    }
    messages
        .iter()
        .filter_map(|message| {
            let (parts, role): (Vec<Part<'_>>, _) = match message {
                Message::User {
                    content: UserContent::String(text),
                } => (vec![Part { text }], "user"),
                Message::User {
                    content: UserContent::Blocks(blocks),
                } => (blocks.iter().map(text).collect(), "user"),
                Message::Assistant { content } => (
                    content
                        .iter()
                        .filter(|block| nonblank(block.text()))
                        .map(text)
                        .collect(),
                    "model",
                ),
            };
            (!parts.is_empty()).then_some(Content { parts, role })
        })
        .collect()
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
        contents: contents(&input.messages),
        system_instruction: (!input.system.is_empty()).then(|| Content {
            parts: vec![Part {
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
