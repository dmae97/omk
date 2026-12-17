//! Provider streaming with separate connect and stream-idle timeouts, per-epoch bound
//! adaptive effort and tool morphing, and byte-sealed messages and tool schemas.
//!
//! Effort is bound per epoch, not per turn: Anthropic documents that changing thinking
//! parameters (enabled/disabled or budget) invalidates cached message blocks. A new effort
//! level or tool profile therefore means a new `EpochToolBinding`.

pub mod client;
pub mod effort;
pub mod handoff;
pub mod morph;
pub mod sse;
pub mod v4a;

pub use client::{
    AiEndpointConfig, AiError, CompletedStreamResponse, CompletedToolCall,
    DEFAULT_CONNECT_TIMEOUT_MS, OpenAiMaxTokensField, ProviderAuth, ProviderWireFormat,
    SealedMessage, StreamRequest, StreamingAiClient, TokenUsage,
};
pub use effort::{
    AdaptiveEffortConfig, AnthropicEffortStyle, EffortLevel, LocalThinkingStyle, TurnEffortSignals,
    reconcile_anthropic_max_tokens,
};
pub use handoff::{
    CrossProviderHandoffPacket, CrossProviderHandoffSynthesizer, EpochHandoffBundle,
    FailureDiagnostics, FileChangeKind, FileDiffStat, HANDOFF_LATENCY_BUDGET_US, HANDOFF_MAX_BYTES,
    HANDOFF_MAX_TOKENS, HandoffError, HandoffPolicy, HandoffSlotId, HandoffStateInput,
    LockIntegritySummary, OpenCircuitSummary, OscillationSummary, ProviderCacheDomain,
    ReceiptStatusSummary, SwitchStrategy, VendorFamily, evaluate_model_switch,
    sanitize_untrusted_text,
};
pub use morph::{
    AtomicMutationBatch, CanonicalFileMutation, CanonicalToolAction, EpochToolBinding, MorphError,
    MorphProfile, ProviderToolCallWire, ToolMorphCodec,
};
pub use sse::{
    DEFAULT_MAX_SSE_BUFFER_BYTES, SseDecodeError, SseFrame, SseFrameDecoder, StreamDeltaEvent,
};
pub use v4a::{
    MatchStage, UpdateHunk, V4aError, V4aFileOp, V4aPatch, canonical_to_v4a, parse_v4a_patch,
    v4a_to_canonical_resolved, v4a_to_canonical_syntactic, validate_safe_rel_path,
};
