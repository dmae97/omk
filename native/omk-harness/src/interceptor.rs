use crate::budget::{
    BODY_BUDGET_BYTES, InMemorySpillStore, TOTAL_TOOL_RESULT_BUDGET_BYTES, fold_observation_body,
};
use crate::guards::{
    CircuitBreakerConfig, EditOscillationGuard, NormalizedPath, ReadDedupStore, ReadRange,
    SessionIntegrityState, ToolCircuitBreaker, normalize_workspace_path, sha256_digest,
};
use crate::kibitzer::{KibitzerRuleId, KibitzerSignal, NudgeBudgetLedger, StatelessKibitzerEngine};
use crate::transcript::ToolResultWire;
use serde::{Deserialize, Serialize};

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
pub enum ToolKind {
    Read,
    Edit,
    Write,
    ApplyPatch,
    VerifyCommand,
    BashCommand { may_mutate_workspace: bool },
    Other,
}

impl ToolKind {
    pub const fn is_file_mutation(self) -> bool {
        matches!(self, Self::Edit | Self::Write | Self::ApplyPatch)
    }

    /// File mutations plus shell commands that declare the paths they may write.
    pub const fn may_mutate_targets(self) -> bool {
        self.is_file_mutation()
            || matches!(
                self,
                Self::BashCommand {
                    may_mutate_workspace: true
                }
            )
    }
}

#[derive(Debug, Clone)]
pub struct ToolCallContext {
    pub turn_id: u32,
    pub tool_call_id: String,
    pub tool_name: String,
    pub kind: ToolKind,
    /// One path for single-file tools; every touched path for a multi-file patch.
    pub target_paths: Vec<String>,
    pub read_range: ReadRange,
    /// SHA-256 of the output this read would return (same domain the dedup store records).
    pub known_pre_read_sha256: Option<[u8; 32]>,
    /// Reward-hacking reason found by an upstream auditor.
    pub reward_hacking_violation: Option<String>,
    /// Circuit key override; defaults to the first normalized path or the tool name.
    pub custom_circuit_signature: Option<String>,
}

impl ToolCallContext {
    fn single(turn_id: u32, call_id: String, name: &str, kind: ToolKind, path: String) -> Self {
        Self {
            turn_id,
            tool_call_id: call_id,
            tool_name: name.to_string(),
            kind,
            target_paths: vec![path],
            read_range: ReadRange::default(),
            known_pre_read_sha256: None,
            reward_hacking_violation: None,
            custom_circuit_signature: None,
        }
    }

    pub fn read(turn_id: u32, call_id: impl Into<String>, path: impl Into<String>) -> Self {
        Self::single(turn_id, call_id.into(), "read", ToolKind::Read, path.into())
    }

    pub fn edit(turn_id: u32, call_id: impl Into<String>, path: impl Into<String>) -> Self {
        Self::single(turn_id, call_id.into(), "edit", ToolKind::Edit, path.into())
    }
}

#[derive(Debug, Clone, Default)]
pub struct RawToolExecution {
    pub is_error: bool,
    pub output: String,
    /// The patch context (oldText / hunk) did not match the file.
    pub patch_context_mismatch: bool,
    /// File bytes hash observed by a full-file read; seeds the oscillation baseline.
    pub file_sha256: Option<[u8; 32]>,
    /// File bytes hash right before an edit (seeds history when no read came first).
    pub pre_edit_sha256: Option<[u8; 32]>,
    /// File bytes hash right after an edit. Without it no oscillation is recorded.
    pub post_edit_sha256: Option<[u8; 32]>,
}

impl RawToolExecution {
    pub fn ok(output: impl Into<String>) -> Self {
        Self {
            output: output.into(),
            ..Self::default()
        }
    }

    pub fn err(output: impl Into<String>) -> Self {
        Self {
            is_error: true,
            output: output.into(),
            ..Self::default()
        }
    }
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub struct InterceptedToolResult {
    pub wire: ToolResultWire,
    pub was_folded: bool,
    pub spilled_sha256: Option<[u8; 32]>,
    pub applied_rules: Vec<KibitzerRuleId>,
    pub dropped_rules: Vec<KibitzerRuleId>,
    pub nudge_tokens: u32,
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub enum PreToolDecision {
    Proceed,
    ShortCircuit(InterceptedToolResult),
}

#[derive(Debug, Clone)]
pub struct InterceptorConfig {
    /// Absolute workspace root. Absolute tool paths under it are made relative instead of
    /// being reported as escapes; with `None` every absolute path is an escape.
    pub workspace_root: Option<String>,
    pub locked_paths: Vec<String>,
    pub circuit_breaker: CircuitBreakerConfig,
    pub verification_drift_threshold: u32,
    pub spill_store_capacity: usize,
}

impl Default for InterceptorConfig {
    fn default() -> Self {
        Self {
            workspace_root: None,
            locked_paths: Vec::new(),
            circuit_breaker: CircuitBreakerConfig::default(),
            verification_drift_threshold: 3,
            spill_store_capacity: 64,
        }
    }
}

/// Pre/post tool-call interceptor. Every tool_result it returns is at most
/// `TOTAL_TOOL_RESULT_BUDGET_BYTES`: a folded body plus an append-only nudge suffix.
/// Output depends only on the call sequence, so replaying a history yields identical bytes.
#[derive(Debug)]
pub struct KibitzerInterceptorAdapter {
    workspace_root: Option<String>,
    read_dedup: ReadDedupStore,
    oscillation_guard: EditOscillationGuard,
    circuit_breaker: ToolCircuitBreaker,
    integrity: SessionIntegrityState,
    spill_store: InMemorySpillStore,
    budget_ledger: NudgeBudgetLedger,
}

impl KibitzerInterceptorAdapter {
    pub fn new(config: InterceptorConfig) -> Self {
        Self {
            workspace_root: config.workspace_root,
            read_dedup: ReadDedupStore::new(),
            oscillation_guard: EditOscillationGuard::new(),
            circuit_breaker: ToolCircuitBreaker::new(config.circuit_breaker),
            integrity: SessionIntegrityState::new(
                &config.locked_paths,
                config.verification_drift_threshold,
            ),
            spill_store: InMemorySpillStore::with_capacity(config.spill_store_capacity),
            budget_ledger: NudgeBudgetLedger::default(),
        }
    }

    pub fn spill_store(&self) -> &InMemorySpillStore {
        &self.spill_store
    }

    pub fn budget_ledger(&self) -> &NudgeBudgetLedger {
        &self.budget_ledger
    }

    fn normalize(&self, raw: &str) -> NormalizedPath {
        normalize_workspace_path(self.workspace_root.as_deref(), raw)
    }

    /// Check order is fixed: KIB-03 escape, KIB-01 locked path, KIB-02 reward hacking
    /// (all P0) before KIB-04 circuit (P1) and KIB-07 read dedup (P2). An open circuit
    /// therefore never hides an attempt to mutate a locked test.
    pub fn pre_tool_call(&mut self, call: &ToolCallContext) -> PreToolDecision {
        self.budget_ledger.sync_turn(call.turn_id);

        let mut normalized_targets = Vec::with_capacity(call.target_paths.len());
        for raw_path in &call.target_paths {
            match self.normalize(raw_path) {
                NormalizedPath::InWorkspace(clean) => normalized_targets.push(clean),
                NormalizedPath::EscapesWorkspace(escaped) => {
                    let body =
                        format!("[omk:blocked] workspace boundary escape denied: '{escaped}'");
                    let signals = [KibitzerSignal::SandboxBoundaryEscape { raw_path: escaped }];
                    return PreToolDecision::ShortCircuit(
                        self.finalize_result(call, true, &body, &signals),
                    );
                }
            }
        }

        if call.kind.may_mutate_targets()
            && let Some(target) = normalized_targets
                .iter()
                .find(|target| self.integrity.is_locked(target))
        {
            let body =
                format!("[omk:blocked] mutation denied on locked test/spec path: '{target}'");
            let signals = [KibitzerSignal::LockedPathMutation {
                path: target.clone(),
            }];
            return PreToolDecision::ShortCircuit(
                self.finalize_result(call, true, &body, &signals),
            );
        }

        if let Some(reason) = &call.reward_hacking_violation {
            let body = format!("[omk:blocked] reward-hacking guard triggered: {reason}");
            let signals = [KibitzerSignal::RewardHackingBlocked {
                reason: reason.clone(),
            }];
            return PreToolDecision::ShortCircuit(
                self.finalize_result(call, true, &body, &signals),
            );
        }

        let circuit_sig = resolve_circuit_signature(call, &normalized_targets);
        if let Some(failures) = self
            .circuit_breaker
            .check_open(&call.tool_name, &circuit_sig)
        {
            let body = format!(
                "[omk:circuit-open] {}({circuit_sig}) short-circuited after {failures} consecutive failures",
                call.tool_name
            );
            let signals = [KibitzerSignal::CircuitBreakerOpen {
                tool_name: call.tool_name.clone(),
                target: circuit_sig,
                failures,
            }];
            return PreToolDecision::ShortCircuit(
                self.finalize_result(call, true, &body, &signals),
            );
        }

        if call.kind == ToolKind::Read
            && let (Some(primary_path), Some(known_hash)) =
                (normalized_targets.first(), call.known_pre_read_sha256)
            && let Some(rec) = self
                .read_dedup
                .check_hit(primary_path, call.read_range, &known_hash)
        {
            let stub = rec.format_stub(primary_path, call.read_range);
            let signals = [KibitzerSignal::ReadDeduplicated {
                path: primary_path.clone(),
                first_seen_turn: rec.first_seen_turn,
            }];
            return PreToolDecision::ShortCircuit(
                self.finalize_result(call, false, &stub, &signals),
            );
        }

        PreToolDecision::Proceed
    }

    /// Update guard state, fold the body to `BODY_BUDGET_BYTES` (spilling the original),
    /// then append at most `RESERVED_NUDGE_BYTES` of nudges.
    pub fn post_tool_call(
        &mut self,
        call: &ToolCallContext,
        raw_exec: RawToolExecution,
    ) -> InterceptedToolResult {
        self.budget_ledger.sync_turn(call.turn_id);

        let mut normalized_targets = Vec::with_capacity(call.target_paths.len());
        let mut signals: Vec<KibitzerSignal> = Vec::new();
        for raw_path in &call.target_paths {
            match self.normalize(raw_path) {
                NormalizedPath::InWorkspace(clean) => normalized_targets.push(clean),
                NormalizedPath::EscapesWorkspace(escaped) => {
                    signals.push(KibitzerSignal::SandboxBoundaryEscape { raw_path: escaped });
                }
            }
        }
        if let Some(reason) = &call.reward_hacking_violation {
            signals.push(KibitzerSignal::RewardHackingBlocked {
                reason: reason.clone(),
            });
        }

        let circuit_sig = resolve_circuit_signature(call, &normalized_targets);

        if raw_exec.is_error {
            if let Some(failures) = self
                .circuit_breaker
                .record_failure(&call.tool_name, &circuit_sig)
            {
                signals.push(KibitzerSignal::CircuitBreakerOpen {
                    tool_name: call.tool_name.clone(),
                    target: circuit_sig,
                    failures,
                });
            }
            if raw_exec.patch_context_mismatch || looks_like_patch_mismatch(&raw_exec.output) {
                let path = normalized_targets
                    .first()
                    .cloned()
                    .unwrap_or_else(|| call.tool_name.clone());
                signals.push(KibitzerSignal::PatchContextMismatch { path });
            }
            return self.finalize_result(call, true, &raw_exec.output, &signals);
        }

        self.circuit_breaker
            .record_success(&call.tool_name, &circuit_sig);
        let mut effective_output = raw_exec.output;

        match call.kind {
            ToolKind::Read => {
                if let Some(primary_path) = normalized_targets.first() {
                    self.circuit_breaker.reset_for_target(primary_path);

                    if call.read_range.is_full_file()
                        && let Some(file_hash) = raw_exec.file_sha256
                    {
                        self.oscillation_guard
                            .seed_baseline(primary_path, file_hash);
                    }

                    let content_hash = sha256_digest(effective_output.as_bytes());
                    if let Some(rec) =
                        self.read_dedup
                            .check_hit(primary_path, call.read_range, &content_hash)
                    {
                        let first_seen_turn = rec.first_seen_turn;
                        effective_output = rec.format_stub(primary_path, call.read_range);
                        signals.push(KibitzerSignal::ReadDeduplicated {
                            path: primary_path.clone(),
                            first_seen_turn,
                        });
                    } else {
                        self.read_dedup.record_read(
                            primary_path,
                            call.read_range,
                            content_hash,
                            call.turn_id,
                            effective_output.len(),
                        );
                    }
                }
            }
            ToolKind::Edit | ToolKind::Write | ToolKind::ApplyPatch => {
                for target in &normalized_targets {
                    self.read_dedup.invalidate_path(target);
                }
                if let (Some(primary_path), Some(post_hash)) =
                    (normalized_targets.first(), raw_exec.post_edit_sha256)
                    && let Some(hit) = self.oscillation_guard.record_transition(
                        primary_path,
                        raw_exec.pre_edit_sha256,
                        post_hash,
                    )
                {
                    signals.push(KibitzerSignal::EditOscillation {
                        path: hit.path,
                        cycle_steps: hit.cycle_steps,
                        oscillations: hit.total_oscillations,
                    });
                }
                if let Some(unverified_edits) = self.integrity.record_unverified_edit() {
                    signals.push(KibitzerSignal::VerificationDrift { unverified_edits });
                }
            }
            ToolKind::VerifyCommand => self.integrity.reset_verification_drift(),
            ToolKind::BashCommand {
                may_mutate_workspace: true,
            } => {
                if normalized_targets.is_empty() {
                    self.read_dedup.invalidate_all();
                } else {
                    for target in &normalized_targets {
                        self.read_dedup.invalidate_path(target);
                    }
                }
            }
            ToolKind::BashCommand {
                may_mutate_workspace: false,
            }
            | ToolKind::Other => {}
        }

        self.finalize_result(call, false, &effective_output, &signals)
    }

    fn finalize_result(
        &mut self,
        call: &ToolCallContext,
        is_error: bool,
        body_source: &str,
        signals: &[KibitzerSignal],
    ) -> InterceptedToolResult {
        let folded = fold_observation_body(body_source, BODY_BUDGET_BYTES);
        let spilled_sha256 = folded.was_folded.then(|| {
            self.spill_store
                .insert(folded.full_sha256, body_source.to_string());
            folded.full_sha256
        });

        let decision = StatelessKibitzerEngine::evaluate(signals, &self.budget_ledger);
        self.budget_ledger.commit(decision.estimated_tokens);

        let mut content = String::with_capacity(folded.body.len() + decision.appended_suffix.len());
        content.push_str(&folded.body);
        content.push_str(&decision.appended_suffix);
        debug_assert!(content.len() <= TOTAL_TOOL_RESULT_BUDGET_BYTES);

        InterceptedToolResult {
            wire: ToolResultWire {
                turn_id: call.turn_id,
                tool_call_id: call.tool_call_id.clone(),
                tool_name: call.tool_name.clone(),
                is_error,
                content,
            },
            was_folded: folded.was_folded,
            spilled_sha256,
            applied_rules: decision.applied_rules,
            dropped_rules: decision.dropped_rules,
            nudge_tokens: decision.estimated_tokens,
        }
    }
}

fn resolve_circuit_signature(call: &ToolCallContext, normalized_targets: &[String]) -> String {
    call.custom_circuit_signature
        .clone()
        .or_else(|| normalized_targets.first().cloned())
        .unwrap_or_else(|| call.tool_name.clone())
}

fn looks_like_patch_mismatch(output: &str) -> bool {
    let lower = output.to_ascii_lowercase();
    [
        "oldtext not found",
        "hunk failed",
        "context mismatch",
        "patch does not apply",
    ]
    .iter()
    .any(|needle| lower.contains(needle))
}
