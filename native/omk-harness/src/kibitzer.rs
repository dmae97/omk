use crate::budget::{
    RESERVED_NUDGE_BYTES, SESSION_NUDGE_MAX_TOKENS, SINGLE_NUDGE_MAX_TOKENS, TURN_NUDGE_MAX_TOKENS,
    estimate_tokens_conservative, floor_utf8_boundary, tokens_to_max_bytes,
};
use serde::{Deserialize, Serialize};

const MIN_VIABLE_NUDGE_BYTES: usize = 36;

#[derive(Debug, Clone, Copy, PartialEq, Eq, PartialOrd, Ord, Serialize, Deserialize)]
pub enum KibitzerPriority {
    P0 = 0,
    P1 = 1,
    P2 = 2,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, PartialOrd, Ord, Hash, Serialize, Deserialize)]
pub enum KibitzerRuleId {
    Kib01LockedPathMutation = 1,
    Kib02RewardHackingPattern = 2,
    Kib03SandboxBoundaryEscape = 3,
    Kib04ToolCircuitBreaker = 4,
    Kib05EditOscillation = 5,
    Kib06PatchContextMismatch = 6,
    Kib07ReadDedupHit = 7,
    Kib08VerificationDrift = 8,
}

impl KibitzerRuleId {
    pub const fn code(self) -> &'static str {
        match self {
            Self::Kib01LockedPathMutation => "KIB-01",
            Self::Kib02RewardHackingPattern => "KIB-02",
            Self::Kib03SandboxBoundaryEscape => "KIB-03",
            Self::Kib04ToolCircuitBreaker => "KIB-04",
            Self::Kib05EditOscillation => "KIB-05",
            Self::Kib06PatchContextMismatch => "KIB-06",
            Self::Kib07ReadDedupHit => "KIB-07",
            Self::Kib08VerificationDrift => "KIB-08",
        }
    }

    pub const fn priority(self) -> KibitzerPriority {
        match self {
            Self::Kib01LockedPathMutation
            | Self::Kib02RewardHackingPattern
            | Self::Kib03SandboxBoundaryEscape => KibitzerPriority::P0,
            Self::Kib04ToolCircuitBreaker
            | Self::Kib05EditOscillation
            | Self::Kib06PatchContextMismatch => KibitzerPriority::P1,
            Self::Kib07ReadDedupHit | Self::Kib08VerificationDrift => KibitzerPriority::P2,
        }
    }
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub enum KibitzerSignal {
    LockedPathMutation {
        path: String,
    },
    RewardHackingBlocked {
        reason: String,
    },
    SandboxBoundaryEscape {
        raw_path: String,
    },
    CircuitBreakerOpen {
        tool_name: String,
        target: String,
        failures: u32,
    },
    EditOscillation {
        path: String,
        cycle_steps: usize,
        oscillations: u32,
    },
    PatchContextMismatch {
        path: String,
    },
    ReadDeduplicated {
        path: String,
        first_seen_turn: u32,
    },
    VerificationDrift {
        unverified_edits: u32,
    },
}

impl KibitzerSignal {
    pub const fn rule_id(&self) -> KibitzerRuleId {
        match self {
            Self::LockedPathMutation { .. } => KibitzerRuleId::Kib01LockedPathMutation,
            Self::RewardHackingBlocked { .. } => KibitzerRuleId::Kib02RewardHackingPattern,
            Self::SandboxBoundaryEscape { .. } => KibitzerRuleId::Kib03SandboxBoundaryEscape,
            Self::CircuitBreakerOpen { .. } => KibitzerRuleId::Kib04ToolCircuitBreaker,
            Self::EditOscillation { .. } => KibitzerRuleId::Kib05EditOscillation,
            Self::PatchContextMismatch { .. } => KibitzerRuleId::Kib06PatchContextMismatch,
            Self::ReadDeduplicated { .. } => KibitzerRuleId::Kib07ReadDedupHit,
            Self::VerificationDrift { .. } => KibitzerRuleId::Kib08VerificationDrift,
        }
    }

    pub fn render_line(&self) -> String {
        let code = self.rule_id().code();
        match self {
            Self::LockedPathMutation { path } => format!(
                "[omk:kibitzer {code}] '{path}' is protected by --lock-tests; fix implementation instead of mutating locked specs."
            ),
            Self::RewardHackingBlocked { reason } => format!(
                "[omk:kibitzer {code}] reward-hacking pattern blocked ({reason}); keep assertions and exit codes intact."
            ),
            Self::SandboxBoundaryEscape { raw_path } => format!(
                "[omk:kibitzer {code}] path '{raw_path}' escapes workspace boundary; restrict operations to workspace paths."
            ),
            Self::CircuitBreakerOpen {
                tool_name,
                target,
                failures,
            } => format!(
                "[omk:kibitzer {code}] circuit open for {tool_name}({target}) after {failures} consecutive failures; read target file before retrying."
            ),
            Self::EditOscillation {
                path,
                cycle_steps,
                oscillations,
            } => format!(
                "[omk:kibitzer {code}] edit oscillation #{oscillations} on '{path}' ({cycle_steps}-step hash cycle); inspect failure root cause instead of toggling."
            ),
            Self::PatchContextMismatch { path } => format!(
                "[omk:kibitzer {code}] patch context mismatch on '{path}'; read exact target lines before constructing next edit."
            ),
            Self::ReadDeduplicated {
                path,
                first_seen_turn,
            } => format!(
                "[omk:kibitzer {code}] '{path}' unchanged since turn {first_seen_turn}; reuse prior context or read a specific line range."
            ),
            Self::VerificationDrift { unverified_edits } => format!(
                "[omk:kibitzer {code}] {unverified_edits} unverified edits accumulated; run test/verify command before further mutations."
            ),
        }
    }
}

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub struct NudgeBudgetLedger {
    pub current_turn_id: u32,
    pub turn_tokens_used: u32,
    pub session_tokens_used: u32,
    pub single_cap_tokens: u32,
    pub turn_cap_tokens: u32,
    pub session_cap_tokens: u32,
}

impl Default for NudgeBudgetLedger {
    fn default() -> Self {
        Self {
            current_turn_id: 0,
            turn_tokens_used: 0,
            session_tokens_used: 0,
            single_cap_tokens: SINGLE_NUDGE_MAX_TOKENS,
            turn_cap_tokens: TURN_NUDGE_MAX_TOKENS,
            session_cap_tokens: SESSION_NUDGE_MAX_TOKENS,
        }
    }
}

impl NudgeBudgetLedger {
    pub fn sync_turn(&mut self, turn_id: u32) {
        if self.current_turn_id != turn_id {
            self.current_turn_id = turn_id;
            self.turn_tokens_used = 0;
        }
    }

    pub fn remaining_tokens_for_call(&self) -> u32 {
        let turn_rem = self.turn_cap_tokens.saturating_sub(self.turn_tokens_used);
        let sess_rem = self
            .session_cap_tokens
            .saturating_sub(self.session_tokens_used);
        self.single_cap_tokens.min(turn_rem).min(sess_rem)
    }

    pub fn commit(&mut self, tokens: u32) {
        self.turn_tokens_used = self.turn_tokens_used.saturating_add(tokens);
        self.session_tokens_used = self.session_tokens_used.saturating_add(tokens);
    }
}

#[derive(Debug, Clone, PartialEq, Eq, Default)]
pub struct KibitzerDecision {
    /// Newline-prefixed suffix appended after the tool_result body; empty when nothing fits.
    pub appended_suffix: String,
    pub applied_rules: Vec<KibitzerRuleId>,
    pub dropped_rules: Vec<KibitzerRuleId>,
    pub estimated_tokens: u32,
}

#[derive(Debug, Default, Clone, Copy)]
pub struct StatelessKibitzerEngine;

impl StatelessKibitzerEngine {
    /// Pure function of (signals, ledger): sort P0 -> P2 then KIB-01 -> KIB-08, keep one
    /// signal per rule, and fit lines into the smallest of the single/turn/session caps.
    pub fn evaluate(signals: &[KibitzerSignal], ledger: &NudgeBudgetLedger) -> KibitzerDecision {
        if signals.is_empty() {
            return KibitzerDecision::default();
        }

        let mut sorted: Vec<&KibitzerSignal> = signals.iter().collect();
        sorted.sort_by_key(|sig| (sig.rule_id().priority(), sig.rule_id()));
        sorted.dedup_by_key(|sig| sig.rule_id());

        let max_bytes =
            tokens_to_max_bytes(ledger.remaining_tokens_for_call()).min(RESERVED_NUDGE_BYTES);
        if max_bytes < MIN_VIABLE_NUDGE_BYTES {
            return KibitzerDecision {
                dropped_rules: sorted.into_iter().map(KibitzerSignal::rule_id).collect(),
                ..KibitzerDecision::default()
            };
        }

        let mut suffix = String::new();
        let mut applied_rules = Vec::new();
        let mut dropped_rules = Vec::new();

        for sig in sorted {
            let line = sig.render_line();
            let candidate_len = suffix.len().saturating_add(1).saturating_add(line.len());

            if candidate_len <= max_bytes {
                suffix.push('\n');
                suffix.push_str(&line);
                applied_rules.push(sig.rule_id());
            } else if applied_rules.is_empty() {
                // The highest-priority line alone is too long: keep a truncated copy of it.
                let avail_line_bytes = max_bytes.saturating_sub(4); // '\n' + "..."
                if avail_line_bytes >= MIN_VIABLE_NUDGE_BYTES {
                    let cut = floor_utf8_boundary(&line, avail_line_bytes);
                    suffix.push('\n');
                    suffix.push_str(&line[..cut]);
                    suffix.push_str("...");
                    applied_rules.push(sig.rule_id());
                } else {
                    dropped_rules.push(sig.rule_id());
                }
            } else {
                dropped_rules.push(sig.rule_id());
            }
        }

        let estimated_tokens = estimate_tokens_conservative(suffix.len());
        KibitzerDecision {
            appended_suffix: suffix,
            applied_rules,
            dropped_rules,
            estimated_tokens,
        }
    }
}
