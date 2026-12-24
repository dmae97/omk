//! Bounded port of packages/ai/src/providers/google.ts buildParams and the text-only part of
//! google-shared.ts convertMessages with the transform-messages.ts tool-result repair (MIT; root
//! LICENSE/NOTICE). Request bytes only: no client or response parser. `api: "google-vertex"`
//! selects the Vertex URL (google-vertex.ts buildHttpOptions). Thinking
//! replay, thought signatures and cross-model id normalization follow transform-messages.ts.
use crate::request_content::{InputContent, TOOL_IMAGE, USER_IMAGE, texts};
use crate::{
    openai_completions::endpoint,
    request::{Tool, compact_raw},
    request_history::{blank, nonblank},
    tool_schema,
};
use serde::{Deserialize, Serialize};
use serde_json::{Value, json, value::RawValue};
use std::{borrow::Cow, collections::HashSet};

#[derive(Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct Input {
    /// Target API; absent means `google-generative-ai`.
    api: Option<TargetApi>,
    base_url: String,
    /// Target provider; assistant turns that name a provider are compared against it.
    provider: Option<String>,
    model: String,
    /// `model.input` includes "image"; required once the history carries an image.
    vision: Option<bool>,
    reasoning: bool,
    system: String,
    messages: Vec<Message>,
    #[serde(default)]
    tools: Vec<Tool>,
    max_tokens: Option<u32>,
    temperature: Option<serde_json::Number>,
    tool_choice: Option<Mode>,
    thinking: Option<Thinking>,
    /// Vertex with Application Default Credentials only; the environment fills in what is absent.
    pub(crate) project: Option<String>,
    pub(crate) location: Option<String>,
}
/// Flat wire shape, so raw tool arguments are never buffered by a tagged enum.
#[derive(Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
struct RawMessage {
    role: Role,
    content: Box<RawValue>,
    stop_reason: Option<Finish>,
    provider: Option<String>,
    model: Option<String>,
    api: Option<String>,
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
        /// Absent means the target's own provider/model.
        provider: Option<String>,
        model: Option<String>,
        /// Absent means the target's own API.
        api: Option<String>,
    },
    ToolResult {
        id: String,
        name: String,
        content: Vec<InputContent>,
        is_error: bool,
    },
}
impl TryFrom<RawMessage> for Message {
    type Error = String;
    fn try_from(m: RawMessage) -> Result<Self, String> {
        let content = m.content.get();
        let json = |e: serde_json::Error| e.to_string();
        let tool_fields = m.tool_call_id.is_some() || m.tool_name.is_some() || m.is_error.is_some();
        let origin = m.provider.is_some() || m.model.is_some() || m.api.is_some();
        match m.role {
            Role::User if m.stop_reason.is_none() && !tool_fields && !origin => {
                Ok(Self::User(serde_json::from_str(content).map_err(json)?))
            }
            Role::Assistant if !tool_fields => Ok(Self::Assistant {
                blocks: serde_json::from_str(content).map_err(json)?,
                dropped: matches!(m.stop_reason, Some(Finish::Error | Finish::Aborted)),
                provider: m.provider,
                model: m.model,
                api: m.api,
            }),
            Role::ToolResult if m.stop_reason.is_none() && !origin => {
                let (Some(id), Some(name), Some(is_error)) =
                    (m.tool_call_id, m.tool_name, m.is_error)
                else {
                    return Err("tool result needs toolCallId, toolName and isError".into());
                };
                Ok(Self::ToolResult {
                    id,
                    name,
                    content: serde_json::from_str(content).map_err(json)?,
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
    Blocks(Vec<InputContent>),
}
impl Message {
    fn has_images(&self) -> bool {
        let blocks = match self {
            Self::User(UserContent::Blocks(blocks))
            | Self::ToolResult {
                content: blocks, ..
            } => blocks,
            _ => return false,
        };
        blocks
            .iter()
            .any(|b| matches!(b, InputContent::Image { .. }))
    }
}
#[derive(Deserialize)]
#[serde(deny_unknown_fields)]
#[serde(rename_all = "camelCase")]
struct RawBlock {
    r#type: Kind,
    text: Option<String>,
    text_signature: Option<String>,
    thinking: Option<String>,
    thinking_signature: Option<String>,
    redacted: Option<bool>,
    id: Option<String>,
    name: Option<String>,
    arguments: Option<Box<RawValue>>,
    thought_signature: Option<String>,
}
#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
enum Kind {
    Text,
    Thinking,
    ToolCall,
}
#[derive(Deserialize)]
#[serde(try_from = "RawBlock")]
enum AssistantBlock {
    Text {
        text: String,
        signature: Option<String>,
    },
    Thinking {
        text: String,
        signature: Option<String>,
        redacted: bool,
    },
    Call {
        id: String,
        name: String,
        args: Box<RawValue>,
        signature: Option<String>,
    },
}
impl TryFrom<RawBlock> for AssistantBlock {
    type Error = String;
    fn try_from(b: RawBlock) -> Result<Self, String> {
        let text_only = b.text_signature.is_none();
        let thinking_only =
            b.thinking.is_none() && b.thinking_signature.is_none() && b.redacted.is_none();
        let call_only = b.thought_signature.is_none();
        match (b.r#type, b.text, b.id, b.name, b.arguments) {
            (Kind::Text, Some(text), None, None, None) if thinking_only && call_only => {
                Ok(Self::Text {
                    text,
                    signature: b.text_signature,
                })
            }
            (Kind::Thinking, None, None, None, None) if text_only && call_only => {
                Ok(Self::Thinking {
                    text: b.thinking.ok_or("thinking block needs thinking")?,
                    signature: b.thinking_signature,
                    redacted: b.redacted.unwrap_or(false),
                })
            }
            (Kind::ToolCall, None, Some(id), Some(name), Some(raw))
                if text_only && thinking_only =>
            {
                // Validates the whole value (including lone surrogates) before the order-preserving re-emit.
                let value: Value = serde_json::from_str(raw.get()).map_err(|e| e.to_string())?;
                if !value.is_object() {
                    return Err("tool call arguments must be a JSON object".into());
                }
                let args = RawValue::from_string(tool_schema::js_reparse(&raw)?)
                    .map_err(|e| e.to_string())?;
                Ok(Self::Call {
                    id,
                    name,
                    args,
                    signature: b.thought_signature,
                })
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
        #[serde(skip_serializing_if = "Option::is_none")]
        thought: Option<bool>,
        #[serde(rename = "thoughtSignature", skip_serializing_if = "Option::is_none")]
        signature: Option<&'a str>,
    },
    Call {
        #[serde(rename = "functionCall")]
        call: Call<'a>,
        #[serde(rename = "thoughtSignature", skip_serializing_if = "Option::is_none")]
        signature: Option<&'a str>,
    },
    Response {
        #[serde(rename = "functionResponse")]
        response: Response<'a>,
    },
    /// The SDK rebuilds top-level parts, so `data` comes first here.
    Inline {
        #[serde(rename = "inlineData")]
        inline: Inline<'a>,
    },
}
#[derive(Serialize)]
struct Inline<'a> {
    data: &'a str,
    #[serde(rename = "mimeType")]
    mime_type: &'a str,
}
/// Parts nested in a function response pass through the SDK untouched (google-shared.ts order).
#[derive(Serialize)]
struct NestedPart<'a> {
    #[serde(rename = "inlineData")]
    inline: NestedInline<'a>,
}
#[derive(Serialize)]
struct NestedInline<'a> {
    #[serde(rename = "mimeType")]
    mime_type: &'a str,
    data: &'a str,
}
impl<'a> Part<'a> {
    fn text(text: &'a str) -> Self {
        Self::Text {
            text,
            thought: None,
            signature: None,
        }
    }
}
/// The Gemini API path rebuilds `functionCall` (id, args, name); Vertex copies the
/// google-shared.ts object (name, args, id).
#[derive(Serialize)]
#[serde(untagged)]
enum Call<'a> {
    Gemini {
        #[serde(skip_serializing_if = "Option::is_none")]
        id: Option<Cow<'a, str>>,
        args: &'a RawValue,
        name: &'a str,
    },
    Vertex {
        name: &'a str,
        args: &'a RawValue,
        #[serde(skip_serializing_if = "Option::is_none")]
        id: Option<Cow<'a, str>>,
    },
}
#[derive(Serialize)]
struct Response<'a> {
    name: &'a str,
    response: Outcome<'a>,
    #[serde(skip_serializing_if = "Vec::is_empty")]
    parts: Vec<NestedPart<'a>>,
    #[serde(skip_serializing_if = "Option::is_none")]
    id: Option<Cow<'a, str>>,
}
#[derive(Serialize)]
#[serde(rename_all = "lowercase")]
enum Outcome<'a> {
    Output(Cow<'a, str>),
    Error(Cow<'a, str>),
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
    Model {
        blocks: &'a [AssistantBlock],
        same: bool,
    },
    Result {
        id: Cow<'a, str>,
        name: &'a str,
        /// None is the synthetic "No result provided" for an unanswered call.
        content: Option<&'a [InputContent]>,
        is_error: bool,
    },
}

/// The `api` the Node providers stamp on their own assistant turns.
#[derive(Deserialize, Clone, Copy, Default, PartialEq)]
#[serde(rename_all = "kebab-case")]
pub enum TargetApi {
    #[default]
    GoogleGenerativeAi,
    GoogleVertex,
}
impl TargetApi {
    fn name(self) -> &'static str {
        match self {
            Self::GoogleGenerativeAi => "google-generative-ai",
            Self::GoogleVertex => "google-vertex",
        }
    }
}

/// Who the history is being replayed to.
struct Target<'a> {
    api: TargetApi,
    provider: Option<&'a str>,
    model: &'a str,
    with_id: bool,
}
impl Target<'_> {
    /// transform-messages.ts isSameModel; an absent origin field is the target's own.
    fn same(&self, provider: Option<&str>, model: Option<&str>) -> Result<bool, String> {
        let provider = match (provider, self.provider) {
            (None, _) => true,
            (Some(p), Some(q)) => p == q,
            (Some(_), None) => return Err("assistant provider needs an input provider".into()),
        };
        Ok(provider && model.is_none_or(|m| m == self.model))
    }
    /// The id a call keeps; cross-model ids are rewritten only for models that send them.
    fn call_id<'a>(&self, id: &'a str, same: bool) -> Cow<'a, str> {
        if same || !self.with_id {
            return Cow::Borrowed(id);
        }
        normalize_id(id)
    }
}

/// google-shared.ts normalizeToolCallId: per UTF-16 unit replace, then the first 64 units.
fn normalize_id(id: &str) -> Cow<'_, str> {
    let ok = |c: char| c.is_ascii_alphanumeric() || matches!(c, '_' | '-');
    if id.len() <= 64 && id.chars().all(ok) {
        return Cow::Borrowed(id);
    }
    let mut out = String::new();
    for c in id.chars() {
        if ok(c) {
            out.push(c);
        } else {
            out.extend(std::iter::repeat_n('_', c.len_utf16()));
        }
    }
    out.truncate(64);
    Cow::Owned(out)
}

fn repair<'a>(messages: &'a [Message], target: &Target<'_>) -> Result<Vec<Turn<'a>>, String> {
    let mut out = Vec::new();
    let mut pending: Vec<(Cow<'a, str>, &'a str)> = Vec::new();
    let mut answered: HashSet<Cow<'a, str>> = HashSet::new();
    let mut live: HashSet<Cow<'a, str>> = HashSet::new();
    // Raw ids rewritten so far; later tool results follow them (transform-messages.ts toolCallIdMap).
    let mut renamed: HashSet<&'a str> = HashSet::new();
    fn flush<'a>(
        out: &mut Vec<Turn<'a>>,
        pending: &mut Vec<(Cow<'a, str>, &'a str)>,
        answered: &mut HashSet<Cow<'a, str>>,
    ) {
        for (id, name) in pending.drain(..) {
            if !answered.contains(&id) {
                out.push(Turn::Result {
                    id,
                    name,
                    content: None,
                    is_error: true,
                });
            }
        }
        answered.clear();
    }
    for message in messages {
        match message {
            Message::Assistant {
                blocks,
                dropped,
                provider,
                model,
                api,
            } => {
                let same = api.as_deref().is_none_or(|a| a == target.api.name())
                    && target.same(provider.as_deref(), model.as_deref())?;
                // The id map is filled before errored turns are dropped.
                for block in blocks {
                    if let AssistantBlock::Call { id, .. } = block
                        && let Cow::Owned(_) = target.call_id(id, same)
                    {
                        renamed.insert(id);
                    }
                }
                flush(&mut out, &mut pending, &mut answered);
                if *dropped {
                    continue;
                }
                for block in blocks {
                    if let AssistantBlock::Call { id, name, .. } = block {
                        let id = target.call_id(id, same);
                        if !id.is_empty() {
                            live.insert(id.clone());
                        }
                        pending.push((id, name));
                    }
                }
                out.push(Turn::Model { blocks, same });
            }
            Message::ToolResult {
                id,
                name,
                content,
                is_error,
            } => {
                let id = if renamed.contains(id.as_str()) {
                    normalize_id(id)
                } else {
                    Cow::Borrowed(id.trim_matches(blank))
                };
                if id.is_empty() || !live.contains(&id) {
                    continue;
                }
                answered.insert(id.clone());
                out.push(Turn::Result {
                    id,
                    name,
                    content: Some(content),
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
    Ok(out)
}

/// google-shared.ts requiresToolCallId: ids only for models served through Google that need them.
fn requires_tool_call_id(model: &str) -> bool {
    model.starts_with("claude-") || model.starts_with("gpt-oss-")
}

/// google-shared.ts isValidThoughtSignature.
fn valid_signature(signature: &str) -> bool {
    let body = signature.trim_end_matches('=');
    signature.len().is_multiple_of(4)
        && !body.is_empty()
        && signature.len() - body.len() <= 2
        && body
            .bytes()
            .all(|b| b.is_ascii_alphanumeric() || matches!(b, b'+' | b'/'))
}

/// One assistant block as google-shared.ts sees it after transform-messages.ts.
fn model_part<'a>(block: &'a AssistantBlock, same: bool, target: &Target<'_>) -> Option<Part<'a>> {
    let signature = |s: &'a Option<String>| s.as_deref().filter(|s| same && valid_signature(s));
    match block {
        AssistantBlock::Text { text, signature: s } => {
            let signature = signature(s);
            (nonblank(text) || signature.is_some()).then_some(Part::Text {
                text,
                thought: None,
                signature,
            })
        }
        AssistantBlock::Thinking { redacted: true, .. } if !same => None,
        AssistantBlock::Thinking {
            text, signature: s, ..
        } => {
            let signature = signature(s);
            (nonblank(text) || signature.is_some()).then_some(Part::Text {
                text,
                thought: same.then_some(true),
                signature,
            })
        }
        AssistantBlock::Call {
            id,
            name,
            args,
            signature: s,
        } => Some(Part::Call {
            call: {
                let id = target.with_id.then(|| target.call_id(id, same));
                match target.api {
                    TargetApi::GoogleGenerativeAi => Call::Gemini { id, args, name },
                    TargetApi::GoogleVertex => Call::Vertex { name, args, id },
                }
            },
            signature: signature(s),
        }),
    }
}

/// google-shared.ts getGeminiMajorVersion >= 3, or any model that is not Gemini.
fn multimodal_response(model: &str) -> bool {
    let lower = model.to_ascii_lowercase();
    let Some(rest) = lower.strip_prefix("gemini-") else {
        return true;
    };
    let rest = rest.strip_prefix("live-").unwrap_or(rest);
    let digits = rest.bytes().take_while(u8::is_ascii_digit).count();
    if digits == 0 {
        return true;
    }
    let major = rest[..digits].trim_start_matches('0');
    major.len() > 1 || major.parse::<u8>().is_ok_and(|n| n >= 3)
}

/// `(data, mimeType)` of one image block.
type Image<'a> = (&'a str, &'a str);

fn inline(block: &InputContent) -> Option<Image<'_>> {
    match block {
        InputContent::Image { data, mime_type } => Some((data, mime_type)),
        InputContent::Text { .. } => None,
    }
}

fn check_len(blocks: &[InputContent]) -> Result<(), String> {
    if blocks.len() > 4096 {
        return Err("history content exceeds 4096 blocks".into());
    }
    Ok(())
}

fn user_parts<'a>(blocks: &'a [InputContent], vision: bool) -> Result<Vec<Part<'a>>, String> {
    if !vision {
        return Ok(texts(blocks, USER_IMAGE)?
            .into_iter()
            .map(Part::text)
            .collect());
    }
    check_len(blocks)?;
    Ok(blocks
        .iter()
        .map(|block| match block {
            InputContent::Text { text } => Part::text(text),
            InputContent::Image { data, mime_type } => Part::Inline {
                inline: Inline { data, mime_type },
            },
        })
        .collect())
}

/// The response text and the images google-shared.ts attaches to one tool result.
fn result_body<'a>(
    content: Option<&'a [InputContent]>,
    vision: bool,
) -> Result<(Cow<'a, str>, Vec<Image<'a>>), String> {
    let Some(blocks) = content else {
        return Ok((Cow::Borrowed("No result provided"), Vec::new()));
    };
    if !vision {
        return Ok((
            Cow::Owned(texts(blocks, TOOL_IMAGE)?.join("\n")),
            Vec::new(),
        ));
    }
    check_len(blocks)?;
    let text = blocks
        .iter()
        .filter_map(|b| match b {
            InputContent::Text { text } => Some(text.as_str()),
            InputContent::Image { .. } => None,
        })
        .collect::<Vec<_>>()
        .join("\n");
    let images: Vec<_> = blocks.iter().filter_map(inline).collect();
    let text = if text.is_empty() && !images.is_empty() {
        Cow::Borrowed("(see attached image)")
    } else {
        Cow::Owned(text)
    };
    Ok((text, images))
}

fn contents<'a>(
    messages: &'a [Message],
    target: &Target<'_>,
    vision: bool,
) -> Result<Vec<Content<'a>>, String> {
    let mut out: Vec<Content<'a>> = Vec::new();
    let nested = multimodal_response(target.model);
    for turn in repair(messages, target)? {
        let (parts, role): (Vec<Part<'a>>, _) = match turn {
            Turn::User(UserContent::String(text)) => (vec![Part::text(text)], "user"),
            Turn::User(UserContent::Blocks(blocks)) => (user_parts(blocks, vision)?, "user"),
            Turn::Model { blocks, same } => (
                blocks
                    .iter()
                    .filter_map(|block| model_part(block, same, target))
                    .collect(),
                "model",
            ),
            Turn::Result {
                id,
                name,
                content,
                is_error,
            } => {
                let (text, images) = result_body(content, vision)?;
                let part = Part::Response {
                    response: Response {
                        name,
                        response: if is_error {
                            Outcome::Error(text)
                        } else {
                            Outcome::Output(text)
                        },
                        parts: if nested {
                            images
                                .iter()
                                .map(|&(data, mime_type)| NestedPart {
                                    inline: NestedInline { mime_type, data },
                                })
                                .collect()
                        } else {
                            Vec::new()
                        },
                        id: target.with_id.then_some(id),
                    },
                };
                // Consecutive function responses share one user turn.
                match out.last_mut().filter(|c| {
                    c.role == "user" && c.parts.iter().any(|p| matches!(p, Part::Response { .. }))
                }) {
                    Some(last) => last.parts.push(part),
                    None => out.push(Content {
                        parts: vec![part],
                        role: "user",
                    }),
                }
                // Gemini < 3 takes the images in a separate user turn after the response.
                if !nested && !images.is_empty() {
                    let mut parts = vec![Part::text("Tool result image:")];
                    parts.extend(images.into_iter().map(|(data, mime_type)| Part::Inline {
                        inline: Inline { data, mime_type },
                    }));
                    out.push(Content {
                        parts,
                        role: "user",
                    });
                }
                continue;
            }
        };
        if !parts.is_empty() {
            out.push(Content { parts, role });
        }
    }
    Ok(out)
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

/// Where a Vertex request goes when its model has no base URL of its own.
#[derive(Default)]
pub(crate) struct Place<'a> {
    /// Absent with an API key, whose requests name no project.
    pub site: Option<Site<'a>>,
    /// `GOOGLE_VERTEX_BASE_URL`, which the SDK uses instead of Google's hosts.
    pub base: Option<&'a str>,
}
/// Both parts go into the URL as they are, so the caller admits only plain names.
#[derive(Clone, Copy)]
pub(crate) struct Site<'a> {
    pub project: &'a str,
    pub location: &'a str,
}

/// google-vertex.ts and the SDK behind it. A model's own base URL is complete: no project path is
/// added, and a segment like `v1`/`v1beta1` means it already names the version.
fn vertex_url(base: &str, suffix: &str, place: &Place<'_>) -> Result<String, String> {
    let base = base.trim_matches(blank);
    if base.is_empty() || base.contains("{location}") {
        let host = match (place.base, place.site) {
            (Some(base), _) => base.strip_suffix('/').unwrap_or(base).to_owned(),
            (None, Some(Site { location, .. })) if location != "global" => match location {
                "us" | "eu" => format!("https://aiplatform.{location}.rep.googleapis.com"),
                _ => format!("https://{location}-aiplatform.googleapis.com"),
            },
            (None, _) => "https://aiplatform.googleapis.com".to_owned(),
        };
        let site = place
            .site
            .map(|Site { project, location }| format!("projects/{project}/locations/{location}/"))
            .unwrap_or_default();
        let path = format!("{site}publishers/google/{suffix}");
        return endpoint(&format!("{host}/v1"), &path);
    }
    let versioned = base
        .split_once("://")
        .map_or("", |(_, rest)| {
            rest.split_once('/').map_or("", |(_, path)| path)
        })
        .split('/')
        .any(is_version);
    let publisher = format!("publishers/google/{suffix}");
    if versioned {
        endpoint(base, &publisher)
    } else {
        let base = base.strip_suffix('/').unwrap_or(base);
        endpoint(&format!("{base}/v1"), &publisher)
    }
}

/// `^v\d+(?:beta\d*)?$`
fn is_version(segment: &str) -> bool {
    let Some(rest) = segment.strip_prefix('v') else {
        return false;
    };
    let digits = rest.bytes().take_while(u8::is_ascii_digit).count();
    let tail = &rest[digits..];
    digits > 0
        && (tail.is_empty()
            || tail
                .strip_prefix("beta")
                .is_some_and(|t| t.bytes().all(|b| b.is_ascii_digit())))
}

impl Input {
    pub(crate) fn target(&self) -> crate::access::Target<'_> {
        crate::access::Target {
            base_url: &self.base_url,
            model: &self.model,
            api: Some(self.api.unwrap_or_default().name()),
            provider: self.provider.as_deref(),
            vision: self.vision,
        }
    }
}

/// Builds the exact `{url, method, headers, body}` the Node SDK sends for the admitted surface.
pub fn build_request(input: &Input, api_key: &str) -> Result<Value, String> {
    build(input, Some(api_key), &Place::default())
}

/// `build_request`, or without a key the request Application Default Credentials will authorize.
pub(crate) fn build(
    input: &Input,
    api_key: Option<&str>,
    place: &Place<'_>,
) -> Result<Value, String> {
    let model = plain_model(&input.model)?;
    let suffix = format!("models/{model}:streamGenerateContent?alt=sse");
    let url = match input.api.unwrap_or_default() {
        TargetApi::GoogleGenerativeAi if input.project.is_some() || input.location.is_some() => {
            return Err("project and location need google-vertex".into());
        }
        TargetApi::GoogleGenerativeAi => endpoint(&input.base_url, &suffix)?,
        TargetApi::GoogleVertex => vertex_url(&input.base_url, &suffix, place)?,
    };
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
    // Like the other providers, an image never reaches a model whose vision is unknown.
    let vision = match input.vision {
        Some(vision) => vision,
        None if input.messages.iter().any(Message::has_images) => {
            return Err("history with images needs vision".into());
        }
        None => true,
    };
    let body = Body {
        contents: contents(
            &input.messages,
            &Target {
                api: input.api.unwrap_or_default(),
                provider: input.provider.as_deref(),
                model,
                with_id: requires_tool_call_id(model),
            },
            vision,
        )?,
        system_instruction: (!input.system.is_empty()).then(|| Content {
            parts: vec![Part::text(&input.system)],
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
    let mut headers = json!({ "content-type": "application/json" });
    if let Some(key) = api_key {
        headers["x-goog-api-key"] = json!(key);
    }
    Ok(json!({
        "url": url,
        "method": "POST",
        "headers": headers,
        "body": serde_json::to_string(&body).map_err(|e| e.to_string())?,
    }))
}
