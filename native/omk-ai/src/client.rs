use crate::effort::{
    AdaptiveEffortConfig, AnthropicEffortStyle, EffortLevel, LocalThinkingStyle,
    reconcile_anthropic_max_tokens,
};
use crate::morph::EpochToolBinding;
use crate::sse::{
    DEFAULT_MAX_SSE_BUFFER_BYTES, ProviderStreamAssembler, SseDecodeError, SseFrameDecoder,
    StreamDeltaEvent,
};
use reqwest::header::{ACCEPT, AUTHORIZATION, CONTENT_TYPE, HeaderMap, HeaderName, HeaderValue};
use serde::{Deserialize, Serialize};
use serde_json::{Value, json, value::RawValue};
use std::future::Future;
use std::sync::OnceLock;
use std::time::Duration;
use thiserror::Error;

pub const DEFAULT_CONNECT_TIMEOUT_MS: u64 = 15_000;
const ANTHROPIC_VERSION_HEADER: &str = "2023-06-01";
const ANTHROPIC_OAUTH_DEFAULT_BETA: &str = "oauth-2025-04-20";
const ERROR_BODY_PREVIEW_BYTES: usize = 4_096;

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "kebab-case")]
pub enum ProviderWireFormat {
    AnthropicMessages,
    OpenAiChatCompletions,
}

/// Which output-limit field an OpenAI-compatible endpoint understands.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum OpenAiMaxTokensField {
    MaxCompletionTokens,
    /// llama-server and older OpenAI-compatible servers.
    MaxTokens,
}

#[derive(Clone, PartialEq, Eq)]
pub enum ProviderAuth {
    AnthropicApiKey(String),
    AnthropicOAuth {
        access_token: String,
        extra_betas: Vec<String>,
    },
    Bearer(String),
    NoAuth,
}

impl std::fmt::Debug for ProviderAuth {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        match self {
            Self::AnthropicApiKey(_) => f
                .debug_tuple("AnthropicApiKey")
                .field(&"[REDACTED]")
                .finish(),
            Self::AnthropicOAuth { extra_betas, .. } => f
                .debug_struct("AnthropicOAuth")
                .field("access_token", &"[REDACTED]")
                .field("extra_betas", extra_betas)
                .finish(),
            Self::Bearer(_) => f.debug_tuple("Bearer").field(&"[REDACTED]").finish(),
            Self::NoAuth => f.write_str("NoAuth"),
        }
    }
}

fn redact_endpoint_url(raw: &str) -> String {
    let Ok(mut url) = reqwest::Url::parse(raw) else {
        return "[REDACTED_INVALID_URL]".to_owned();
    };
    if !url.username().is_empty() && url.set_username("REDACTED").is_err() {
        return "[REDACTED_URL]".to_owned();
    }
    if url.password().is_some() && url.set_password(Some("REDACTED")).is_err() {
        return "[REDACTED_URL]".to_owned();
    }
    if url.query().is_some() {
        url.set_query(Some("REDACTED"));
    }
    if url.fragment().is_some() {
        url.set_fragment(Some("REDACTED"));
    }
    url.to_string()
}

#[derive(Clone)]
pub struct AiEndpointConfig {
    pub wire_format: ProviderWireFormat,
    pub endpoint_url: String,
    pub auth: ProviderAuth,
    pub model: String,
    pub max_tokens: u32,
    pub openai_max_tokens_field: OpenAiMaxTokensField,
    /// Bounds only the TCP/TLS connect.
    pub connect_timeout_ms: u64,
    /// Longest silence allowed while waiting for response headers and between body chunks.
    /// `0` waits forever, so a long local prefill or a silent reasoning phase never
    /// disconnects. Any received bytes, including `: ping` comments, re-arm the timer.
    pub http_idle_timeout_ms: u64,
    pub max_sse_buffer_bytes: usize,
    pub adaptive_effort: AdaptiveEffortConfig,
    pub anthropic_effort_style: AnthropicEffortStyle,
    pub local_thinking_style: LocalThinkingStyle,
    pub enable_openai_reasoning_effort: bool,
}

impl std::fmt::Debug for AiEndpointConfig {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        f.debug_struct("AiEndpointConfig")
            .field("wire_format", &self.wire_format)
            .field("endpoint_url", &redact_endpoint_url(&self.endpoint_url))
            .field("auth", &self.auth)
            .field("model", &self.model)
            .field("max_tokens", &self.max_tokens)
            .field("openai_max_tokens_field", &self.openai_max_tokens_field)
            .field("connect_timeout_ms", &self.connect_timeout_ms)
            .field("http_idle_timeout_ms", &self.http_idle_timeout_ms)
            .field("max_sse_buffer_bytes", &self.max_sse_buffer_bytes)
            .field("adaptive_effort", &self.adaptive_effort)
            .field("anthropic_effort_style", &self.anthropic_effort_style)
            .field("local_thinking_style", &self.local_thinking_style)
            .field(
                "enable_openai_reasoning_effort",
                &self.enable_openai_reasoning_effort,
            )
            .finish()
    }
}

impl AiEndpointConfig {
    fn base(
        wire_format: ProviderWireFormat,
        endpoint_url: String,
        auth: ProviderAuth,
        model: String,
    ) -> Self {
        Self {
            wire_format,
            endpoint_url,
            auth,
            model,
            max_tokens: 8_192,
            openai_max_tokens_field: OpenAiMaxTokensField::MaxCompletionTokens,
            connect_timeout_ms: DEFAULT_CONNECT_TIMEOUT_MS,
            http_idle_timeout_ms: 0,
            max_sse_buffer_bytes: DEFAULT_MAX_SSE_BUFFER_BYTES,
            adaptive_effort: AdaptiveEffortConfig::default(),
            anthropic_effort_style: AnthropicEffortStyle::Disabled,
            local_thinking_style: LocalThinkingStyle::Disabled,
            enable_openai_reasoning_effort: false,
        }
    }

    pub fn anthropic_default(
        endpoint_url: impl Into<String>,
        auth: ProviderAuth,
        model: impl Into<String>,
    ) -> Self {
        Self {
            anthropic_effort_style: AnthropicEffortStyle::ThinkingBudget,
            ..Self::base(
                ProviderWireFormat::AnthropicMessages,
                endpoint_url.into(),
                auth,
                model.into(),
            )
        }
    }

    pub fn openai_default(
        endpoint_url: impl Into<String>,
        api_key: impl Into<String>,
        model: impl Into<String>,
    ) -> Self {
        Self {
            enable_openai_reasoning_effort: true,
            ..Self::base(
                ProviderWireFormat::OpenAiChatCompletions,
                endpoint_url.into(),
                ProviderAuth::Bearer(api_key.into()),
                model.into(),
            )
        }
    }

    pub fn local_llama_server(endpoint_url: impl Into<String>, model: impl Into<String>) -> Self {
        Self {
            max_tokens: 4_096,
            openai_max_tokens_field: OpenAiMaxTokensField::MaxTokens,
            ..Self::base(
                ProviderWireFormat::OpenAiChatCompletions,
                endpoint_url.into(),
                ProviderAuth::NoAuth,
                model.into(),
            )
        }
    }
}

#[derive(Debug, Error)]
pub enum AiError {
    #[error("invalid AI client configuration: {0}")]
    InvalidConfig(String),
    #[error("HTTP transport failure: {0}")]
    Transport(String),
    #[error("HTTP {status} from provider: {body}")]
    HttpStatus { status: u16, body: String },
    #[error("SSE stream idle timeout exceeded ({idle_ms} ms without bytes)")]
    StreamIdleTimeout { idle_ms: u64 },
    #[error("stream closed before the provider's end-of-message event")]
    StreamEndedEarly,
    #[error("SSE frame decode failure: {0}")]
    SseDecode(#[from] SseDecodeError),
    #[error("wire protocol parse error: {0}")]
    ProtocolParse(String),
    #[error("provider stream error event: {0}")]
    ProviderStreamError(String),
}

#[derive(Debug, Clone, Copy, Default, PartialEq, Eq, Serialize, Deserialize)]
pub struct TokenUsage {
    pub input_tokens: u64,
    pub output_tokens: u64,
    pub cache_read_input_tokens: u64,
    pub cache_creation_input_tokens: u64,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct CompletedToolCall {
    pub id: String,
    pub name: String,
    pub arguments_json: String,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct CompletedStreamResponse {
    pub model: Option<String>,
    pub text: String,
    pub thinking: String,
    pub tool_calls: Vec<CompletedToolCall>,
    pub usage: TokenUsage,
    pub stop_reason: Option<String>,
    pub selected_effort: EffortLevel,
}

/// A settled message as raw JSON bytes that are never re-serialized.
#[derive(Debug, Clone, Serialize)]
#[serde(transparent)]
pub struct SealedMessage(Box<RawValue>);

impl SealedMessage {
    pub fn seal<T: Serialize>(msg: &T) -> Result<Self, serde_json::Error> {
        RawValue::from_string(serde_json::to_string(msg)?).map(Self)
    }

    pub fn as_str(&self) -> &str {
        self.0.get()
    }
}

pub struct StreamRequest<'a> {
    pub sealed_system: Option<&'a RawValue>,
    pub sealed_messages: &'a [SealedMessage],
    /// Fixes the tool profile, tool schema bytes and reasoning effort for the epoch.
    pub epoch: &'a EpochToolBinding,
    pub include_tools: bool,
}

pub struct StreamingAiClient {
    config: AiEndpointConfig,
    endpoint: reqwest::Url,
    http: reqwest::Client,
}

fn install_crypto_provider() -> Result<(), AiError> {
    static CRYPTO: OnceLock<Result<(), &'static str>> = OnceLock::new();
    CRYPTO
        .get_or_init(|| {
            // Ok when a provider is already installed: either way ring-based rustls is used.
            let _ = rustls::crypto::ring::default_provider().install_default();
            rustls::crypto::CryptoProvider::get_default()
                .map(|_| ())
                .ok_or("no process TLS crypto provider available")
        })
        .as_ref()
        .map(|_| ())
        .map_err(|e| AiError::InvalidConfig((*e).to_string()))
}

async fn within_idle<T>(idle_ms: u64, fut: impl Future<Output = T>) -> Result<T, AiError> {
    if idle_ms == 0 {
        return Ok(fut.await);
    }
    tokio::time::timeout(Duration::from_millis(idle_ms), fut)
        .await
        .map_err(|_| AiError::StreamIdleTimeout { idle_ms })
}

impl StreamingAiClient {
    pub fn new(config: AiEndpointConfig) -> Result<Self, AiError> {
        let endpoint = reqwest::Url::parse(&config.endpoint_url)
            .map_err(|e| AiError::InvalidConfig(format!("invalid endpoint URL: {e}")))?;
        if !matches!(endpoint.scheme(), "http" | "https") {
            return Err(AiError::InvalidConfig(format!(
                "unsupported URL scheme '{}'",
                endpoint.scheme()
            )));
        }
        reject_crlf("model", &config.model)?;
        install_crypto_provider()?;
        // No total or read timeout: only connect is bounded here; silence is policed by
        // `http_idle_timeout_ms`. No redirects (auth headers must not follow), no retries,
        // no inherited proxies.
        let http = reqwest::Client::builder()
            .connect_timeout(Duration::from_millis(config.connect_timeout_ms.max(1)))
            .redirect(reqwest::redirect::Policy::none())
            .retry(reqwest::retry::never())
            .no_proxy()
            .build()
            .map_err(|e| AiError::InvalidConfig(e.to_string()))?;
        Ok(Self {
            config,
            endpoint,
            http,
        })
    }

    pub const fn config(&self) -> &AiEndpointConfig {
        &self.config
    }

    pub async fn stream_turn<F>(
        &self,
        req: &StreamRequest<'_>,
        mut on_delta: F,
    ) -> Result<CompletedStreamResponse, AiError>
    where
        F: FnMut(&StreamDeltaEvent),
    {
        let effort = req.epoch.effort();
        let idle_ms = self.config.http_idle_timeout_ms;
        let send = self
            .http
            .post(self.endpoint.clone())
            .headers(self.build_headers()?)
            .body(self.wire_body(req)?)
            .send();
        let mut resp = within_idle(idle_ms, send)
            .await?
            .map_err(|e| AiError::Transport(e.to_string()))?;

        let status = resp.status();
        if !status.is_success() {
            let mut preview = Vec::new();
            while preview.len() < ERROR_BODY_PREVIEW_BYTES {
                match within_idle(idle_ms, resp.chunk()).await? {
                    Ok(Some(chunk)) => preview.extend_from_slice(&chunk),
                    Ok(None) | Err(_) => break,
                }
            }
            preview.truncate(ERROR_BODY_PREVIEW_BYTES);
            return Err(AiError::HttpStatus {
                status: status.as_u16(),
                body: String::from_utf8_lossy(&preview).into_owned(),
            });
        }

        let mut decoder = SseFrameDecoder::with_max_bytes(self.config.max_sse_buffer_bytes);
        let mut assembler = ProviderStreamAssembler::new(self.config.wire_format);
        let mut emit = |frame: &crate::sse::SseFrame,
                        assembler: &mut ProviderStreamAssembler|
         -> Result<(), AiError> {
            for delta in assembler.ingest_frame(frame)? {
                on_delta(&delta);
            }
            Ok(())
        };
        while let Some(chunk) = within_idle(idle_ms, resp.chunk())
            .await?
            .map_err(|e| AiError::Transport(e.to_string()))?
        {
            for frame in decoder.push_chunk(&chunk)? {
                emit(&frame, &mut assembler)?;
            }
        }
        if let Some(frame) = decoder.finish()? {
            emit(&frame, &mut assembler)?;
        }
        assembler.finalize(effort)
    }

    fn build_headers(&self) -> Result<HeaderMap, AiError> {
        let header = |value: &str| {
            HeaderValue::from_str(value).map_err(|e| AiError::InvalidConfig(e.to_string()))
        };
        let mut headers = HeaderMap::new();
        headers.insert(CONTENT_TYPE, HeaderValue::from_static("application/json"));
        headers.insert(ACCEPT, HeaderValue::from_static("text/event-stream"));
        match &self.config.auth {
            ProviderAuth::AnthropicApiKey(key) => {
                reject_crlf("x-api-key", key)?;
                headers.insert(HeaderName::from_static("x-api-key"), header(key)?);
                headers.insert(
                    HeaderName::from_static("anthropic-version"),
                    HeaderValue::from_static(ANTHROPIC_VERSION_HEADER),
                );
            }
            ProviderAuth::AnthropicOAuth {
                access_token,
                extra_betas,
            } => {
                reject_crlf("oauth_token", access_token)?;
                headers.insert(AUTHORIZATION, header(&format!("Bearer {access_token}"))?);
                headers.insert(
                    HeaderName::from_static("anthropic-version"),
                    HeaderValue::from_static(ANTHROPIC_VERSION_HEADER),
                );
                let mut betas = vec![ANTHROPIC_OAUTH_DEFAULT_BETA.to_string()];
                for beta in extra_betas {
                    reject_crlf("anthropic-beta", beta)?;
                    if !betas.contains(beta) {
                        betas.push(beta.clone());
                    }
                }
                headers.insert(
                    HeaderName::from_static("anthropic-beta"),
                    header(&betas.join(","))?,
                );
            }
            ProviderAuth::Bearer(token) => {
                reject_crlf("bearer_token", token)?;
                headers.insert(AUTHORIZATION, header(&format!("Bearer {token}"))?);
            }
            ProviderAuth::NoAuth => {}
        }
        Ok(headers)
    }

    /// Request body bytes. Sealed system, tools and messages are written verbatim; effort
    /// comes from the epoch binding, so every turn of an epoch shares the same prefix.
    pub fn wire_body(&self, req: &StreamRequest<'_>) -> Result<Vec<u8>, AiError> {
        let effort = req.epoch.effort();
        let body = match self.config.wire_format {
            ProviderWireFormat::AnthropicMessages => {
                let (thinking, output_config, budget) = match self.config.anthropic_effort_style {
                    AnthropicEffortStyle::ThinkingBudget => {
                        let budget = effort.anthropic_thinking_budget();
                        (
                            budget.map(|b| json!({ "type": "enabled", "budget_tokens": b })),
                            None,
                            budget,
                        )
                    }
                    AnthropicEffortStyle::OutputEffort => (
                        None,
                        Some(json!({ "effort": effort.as_anthropic_output_effort() })),
                        None,
                    ),
                    AnthropicEffortStyle::Disabled => (None, None, None),
                };
                serde_json::to_vec(&AnthropicWirePayload {
                    model: &self.config.model,
                    max_tokens: reconcile_anthropic_max_tokens(self.config.max_tokens, budget),
                    stream: true,
                    system: req.sealed_system,
                    tools: req.include_tools.then(|| req.epoch.anthropic_tools_raw()),
                    messages: req.sealed_messages,
                    thinking,
                    output_config,
                })
            }
            ProviderWireFormat::OpenAiChatCompletions => {
                let mut reasoning_effort = None;
                let mut chat_template_kwargs = None;
                if self.config.enable_openai_reasoning_effort {
                    reasoning_effort =
                        Some(effort.as_openai_str(self.config.adaptive_effort.allow_openai_xhigh));
                } else {
                    match self.config.local_thinking_style {
                        LocalThinkingStyle::Disabled => {}
                        LocalThinkingStyle::ReasoningEffort => {
                            reasoning_effort = Some(effort.as_openai_str(false))
                        }
                        LocalThinkingStyle::ChatTemplateKwargs => {
                            chat_template_kwargs =
                                Some(json!({ "enable_thinking": effort >= EffortLevel::Medium }));
                        }
                    }
                }
                let (max_completion_tokens, max_tokens) = match self.config.openai_max_tokens_field
                {
                    OpenAiMaxTokensField::MaxCompletionTokens => {
                        (Some(self.config.max_tokens), None)
                    }
                    OpenAiMaxTokensField::MaxTokens => (None, Some(self.config.max_tokens)),
                };
                serde_json::to_vec(&OpenAiWirePayload {
                    model: &self.config.model,
                    max_completion_tokens,
                    max_tokens,
                    stream: true,
                    stream_options: OpenAiStreamOptions {
                        include_usage: true,
                    },
                    tools: req.include_tools.then(|| req.epoch.openai_tools_raw()),
                    messages: req.sealed_messages,
                    reasoning_effort,
                    chat_template_kwargs,
                })
            }
        };
        body.map_err(|e| AiError::ProtocolParse(e.to_string()))
    }
}

#[derive(Serialize)]
struct AnthropicWirePayload<'a> {
    model: &'a str,
    max_tokens: u32,
    stream: bool,
    #[serde(skip_serializing_if = "Option::is_none")]
    system: Option<&'a RawValue>,
    #[serde(skip_serializing_if = "Option::is_none")]
    tools: Option<&'a RawValue>,
    messages: &'a [SealedMessage],
    #[serde(skip_serializing_if = "Option::is_none")]
    thinking: Option<Value>,
    #[serde(skip_serializing_if = "Option::is_none")]
    output_config: Option<Value>,
}

#[derive(Serialize)]
struct OpenAiStreamOptions {
    include_usage: bool,
}

#[derive(Serialize)]
struct OpenAiWirePayload<'a> {
    model: &'a str,
    #[serde(skip_serializing_if = "Option::is_none")]
    max_completion_tokens: Option<u32>,
    #[serde(skip_serializing_if = "Option::is_none")]
    max_tokens: Option<u32>,
    stream: bool,
    stream_options: OpenAiStreamOptions,
    #[serde(skip_serializing_if = "Option::is_none")]
    tools: Option<&'a RawValue>,
    messages: &'a [SealedMessage],
    #[serde(skip_serializing_if = "Option::is_none")]
    reasoning_effort: Option<&'static str>,
    #[serde(skip_serializing_if = "Option::is_none")]
    chat_template_kwargs: Option<Value>,
}

fn reject_crlf(label: &str, value: &str) -> Result<(), AiError> {
    if value.contains(['\r', '\n', '\0']) {
        return Err(AiError::InvalidConfig(format!(
            "control characters forbidden in '{label}'"
        )));
    }
    Ok(())
}
