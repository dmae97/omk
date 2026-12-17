//! Tool-result interception for the native harness: byte-budget folding, deterministic
//! append-only nudges (KIB-01..KIB-08) and prefix-sealed transcripts.

pub mod budget;
pub mod guards;
pub mod interceptor;
pub mod kibitzer;
pub mod transcript;

pub use budget::{
    BODY_BUDGET_BYTES, FoldedObservation, InMemorySpillStore, RESERVED_NUDGE_BYTES,
    SESSION_NUDGE_MAX_TOKENS, SINGLE_NUDGE_MAX_TOKENS, TOTAL_TOOL_RESULT_BUDGET_BYTES,
    TURN_NUDGE_MAX_TOKENS, estimate_tokens_conservative, fold_observation_body,
    tokens_to_max_bytes,
};
pub use guards::{
    CircuitBreakerConfig, EditOscillationGuard, NormalizedPath, OscillationHit, ReadDedupStore,
    ReadRange, SessionIntegrityState, ToolCircuitBreaker, normalize_logical_path,
    normalize_workspace_path, sha256_digest,
};
pub use interceptor::{
    InterceptedToolResult, InterceptorConfig, KibitzerInterceptorAdapter, PreToolDecision,
    RawToolExecution, ToolCallContext, ToolKind,
};
pub use kibitzer::{
    KibitzerDecision, KibitzerPriority, KibitzerRuleId, KibitzerSignal, NudgeBudgetLedger,
    StatelessKibitzerEngine,
};
pub use transcript::{PrefixInvariantTranscript, SealedMessage, ToolResultWire};
