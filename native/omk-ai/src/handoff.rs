//! `OMK_CROSS_PROVIDER_HANDOFF`: on a model switch inside one cache domain (same origin,
//! wire format, vendor family and tool profile) the sealed history is kept as is. Across a
//! domain boundary the history is not replayed: a deterministic state packet of at most
//! 1,800 tokens (6,300 B) is synthesized without any LLM call and sealed as the single seed
//! message of a new epoch.
//!
//! Keeping the history is about validity, not warmth: provider prompt caches are per model,
//! so a tier switch (e.g. Sonnet -> Opus) still pays one cold prefill.

use crate::client::{AiEndpointConfig, ProviderWireFormat, SealedMessage};
use crate::effort::EffortLevel;
use crate::morph::{EpochToolBinding, MorphError, MorphProfile};
use serde::{Deserialize, Serialize};
use serde_json::json;
use sha2::{Digest, Sha256};
use std::fmt::Write as _;
use std::net::IpAddr;
use std::time::Instant;
use thiserror::Error;

pub const HANDOFF_MAX_TOKENS: u32 = 1_800;
pub const HANDOFF_MAX_BYTES: usize = tokens_to_max_bytes(HANDOFF_MAX_TOKENS);
pub const HANDOFF_LATENCY_BUDGET_US: u64 = 5_000;

const RAW_STDERR_SCAN_CAP_BYTES: usize = 8_192;
const MIN_SECTION_BUDGET_BYTES: usize = 72;
const NEUTRALIZED_MARKERS: &[(&str, &str)] = &[
    ("[omk:", "[omk_escaped:"),
    ("</system", "[/tag:system"),
    ("<system", "[tag:system"),
    ("</instruction", "[/tag:instruction"),
    ("<instruction", "[tag:instruction"),
];

/// Conservative integer estimate at 3.5 bytes/token: ceil(bytes * 2 / 7).
pub fn estimate_tokens_conservative(byte_len: usize) -> u32 {
    let doubled = u64::try_from(byte_len)
        .unwrap_or(u64::MAX)
        .saturating_mul(2);
    u32::try_from(doubled.div_ceil(7)).unwrap_or(u32::MAX)
}

/// Largest byte length whose estimate stays within `tokens`: floor(tokens * 7 / 2).
pub const fn tokens_to_max_bytes(tokens: u32) -> usize {
    (tokens as usize).saturating_mul(7) / 2
}

#[derive(Debug, Error)]
pub enum HandoffError {
    #[error("handoff token cap ({0} tokens) is too small to fit mandatory envelope")]
    BudgetTooSmall(u32),
    #[error("failed to rebind epoch tool schema: {0}")]
    MorphBind(#[from] MorphError),
    #[error("failed to seal handoff wire turn: {0}")]
    Seal(#[from] serde_json::Error),
}

#[derive(Debug, Clone, PartialEq, Eq, Hash, Serialize, Deserialize)]
#[serde(rename_all = "kebab-case")]
pub enum VendorFamily {
    Anthropic,
    OpenAi,
    DeepSeek,
    Qwen,
    Google,
    /// Local servers lose their KV slot when weights change, so the model id is part of it.
    LocalModel(String),
    Other(String),
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct ProviderCacheDomain {
    pub origin: String,
    pub wire_format: ProviderWireFormat,
    pub vendor_family: VendorFamily,
    pub morph_profile: MorphProfile,
}

impl ProviderCacheDomain {
    pub fn from_endpoint(cfg: &AiEndpointConfig, tool_morphing_enabled: bool) -> Self {
        let (origin, is_local) = normalize_origin(&cfg.endpoint_url);
        Self {
            morph_profile: EpochToolBinding::select_profile_for_model(
                tool_morphing_enabled,
                &cfg.model,
                is_local,
            ),
            vendor_family: classify_vendor_family(&cfg.model, is_local),
            wire_format: cfg.wire_format,
            origin,
        }
    }
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
pub struct HandoffPolicy {
    pub enabled: bool,
    pub tool_morphing_enabled: bool,
    pub max_tokens: u32,
    /// Below this many settled turns there is nothing worth summarizing.
    pub min_settled_turns: usize,
}

impl Default for HandoffPolicy {
    fn default() -> Self {
        Self {
            enabled: true,
            tool_morphing_enabled: true,
            max_tokens: HANDOFF_MAX_TOKENS,
            min_settled_turns: 1,
        }
    }
}

impl HandoffPolicy {
    /// `0`, `false`, `off`, `no` or `disabled` turn it off; unset is on.
    pub fn from_env_value(raw: Option<&str>, tool_morphing_enabled: bool) -> Self {
        let disabled = raw.map(str::trim).is_some_and(|v| {
            ["0", "false", "off", "no", "disabled"]
                .iter()
                .any(|off| v.eq_ignore_ascii_case(off))
        });
        Self {
            enabled: !disabled,
            tool_morphing_enabled,
            ..Self::default()
        }
    }

    pub fn from_process_env(tool_morphing_enabled: bool) -> Self {
        Self::from_env_value(
            std::env::var("OMK_CROSS_PROVIDER_HANDOFF").ok().as_deref(),
            tool_morphing_enabled,
        )
    }
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub enum SwitchStrategy {
    /// Same cache domain: keep the sealed history and the epoch.
    RetainTranscript {
        epoch_id: u64,
        profile: MorphProfile,
    },
    /// Different domain: start the next epoch from a synthesized state packet.
    SynthesizeHandoff {
        next_epoch_id: u64,
        next_profile: MorphProfile,
        from_domain: ProviderCacheDomain,
        to_domain: ProviderCacheDomain,
    },
    /// Handoff disabled or nothing settled yet: next epoch, history replayed as is. Replaying
    /// thinking blocks or apply_patch calls into another vendor or profile can be rejected.
    FullTranscriptReplay {
        next_epoch_id: u64,
        next_profile: MorphProfile,
    },
}

pub fn evaluate_model_switch(
    policy: &HandoffPolicy,
    current_epoch_id: u64,
    settled_turn_count: usize,
    from_cfg: &AiEndpointConfig,
    to_cfg: &AiEndpointConfig,
) -> SwitchStrategy {
    let from_domain = ProviderCacheDomain::from_endpoint(from_cfg, policy.tool_morphing_enabled);
    let to_domain = ProviderCacheDomain::from_endpoint(to_cfg, policy.tool_morphing_enabled);
    if from_domain == to_domain {
        return SwitchStrategy::RetainTranscript {
            epoch_id: current_epoch_id,
            profile: to_domain.morph_profile,
        };
    }
    let next_epoch_id = current_epoch_id.saturating_add(1);
    let next_profile = to_domain.morph_profile;
    if !policy.enabled || settled_turn_count < policy.min_settled_turns {
        return SwitchStrategy::FullTranscriptReplay {
            next_epoch_id,
            next_profile,
        };
    }
    SwitchStrategy::SynthesizeHandoff {
        next_epoch_id,
        next_profile,
        from_domain,
        to_domain,
    }
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, PartialOrd, Ord, Serialize, Deserialize)]
#[serde(rename_all = "kebab-case")]
pub enum FileChangeKind {
    Modified = 0,
    Added = 1,
    Deleted = 2,
    Moved = 3,
}

impl FileChangeKind {
    pub const fn tag(self) -> &'static str {
        match self {
            Self::Modified => "M",
            Self::Added => "A",
            Self::Deleted => "D",
            Self::Moved => "R",
        }
    }
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct FileDiffStat {
    pub rel_path: String,
    pub kind: FileChangeKind,
    pub added_lines: u32,
    pub deleted_lines: u32,
    pub post_sha256: Option<[u8; 32]>,
    /// Directly tied to the latest failure or edit; listed first.
    pub hot_target: bool,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "kebab-case")]
pub enum ReceiptStatusSummary {
    VerifiedClean,
    UnverifiedEditsPending,
    VerifyFailed,
}

impl ReceiptStatusSummary {
    pub const fn as_str(self) -> &'static str {
        match self {
            Self::VerifiedClean => "verified-clean",
            Self::UnverifiedEditsPending => "unverified-edits-pending",
            Self::VerifyFailed => "verify-failed",
        }
    }
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct LockIntegritySummary {
    pub lock_tests_enforced: bool,
    pub locked_file_count: usize,
    pub locked_merkle_root: [u8; 32],
    pub baseline_assertions: u32,
    pub current_assertions: u32,
    pub unverified_edits: u32,
    pub receipt_status: ReceiptStatusSummary,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct OpenCircuitSummary {
    pub tool_name: String,
    pub target: String,
    pub consecutive_failures: u32,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct OscillationSummary {
    pub rel_path: String,
    pub cycle_steps: usize,
    pub total_oscillations: u32,
}

#[derive(Debug, Clone, Default, PartialEq, Eq, Serialize, Deserialize)]
pub struct FailureDiagnostics {
    pub last_command: Option<String>,
    pub exit_code: Option<i32>,
    pub raw_error_excerpt: String,
    pub open_circuits: Vec<OpenCircuitSummary>,
    pub oscillations: Vec<OscillationSummary>,
}

impl FailureDiagnostics {
    pub fn is_empty(&self) -> bool {
        self.last_command.is_none()
            && self.exit_code.is_none()
            && self.raw_error_excerpt.trim().is_empty()
            && self.open_circuits.is_empty()
            && self.oscillations.is_empty()
    }
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct HandoffStateInput {
    pub prev_epoch_id: u64,
    pub next_epoch_id: u64,
    pub from_provider_label: String,
    pub from_model: String,
    pub to_provider_label: String,
    pub to_model: String,
    pub prior_settled_turns: u32,
    pub active_goal: String,
    pub verify_command: Option<String>,
    pub lock_integrity: LockIntegritySummary,
    pub diagnostics: FailureDiagnostics,
    pub diff_stats: Vec<FileDiffStat>,
    /// Confirmed findings and approaches not to retry (P2, dropped first).
    pub milestones_and_avoid_notes: Vec<String>,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "kebab-case")]
pub enum HandoffSlotId {
    P0GoalAndLockState,
    P1FailuresAndGuards,
    P1WorkspaceDiffStats,
    P2NotesAndAvoidList,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct CrossProviderHandoffPacket {
    pub content: String,
    pub byte_len: usize,
    pub estimated_tokens: u32,
    pub state_sha256: [u8; 32],
    pub synthesis_duration_us: u64,
    pub included_slots: Vec<HandoffSlotId>,
    pub truncated_or_dropped_slots: Vec<HandoffSlotId>,
}

/// The next epoch: its binding and the sealed seed message that starts its history.
pub struct EpochHandoffBundle {
    pub packet: CrossProviderHandoffPacket,
    pub epoch: EpochToolBinding,
    pub seed_message: SealedMessage,
}

#[derive(Debug, Default, Clone, Copy)]
pub struct CrossProviderHandoffSynthesizer;

impl CrossProviderHandoffSynthesizer {
    /// Waterfall fill P0 -> P1 -> P1 -> P2 within `min(max_tokens, 1,800)` tokens. Output
    /// bytes depend only on the input, independent of the order of its vectors.
    pub fn synthesize(
        input: &HandoffStateInput,
        max_tokens: u32,
    ) -> Result<CrossProviderHandoffPacket, HandoffError> {
        let started = Instant::now();
        let token_cap = max_tokens.min(HANDOFF_MAX_TOKENS);
        let max_bytes = tokens_to_max_bytes(token_cap);

        let mut circuits = input.diagnostics.open_circuits.clone();
        circuits.sort_by(|a, b| {
            b.consecutive_failures
                .cmp(&a.consecutive_failures)
                .then_with(|| a.tool_name.cmp(&b.tool_name))
                .then_with(|| a.target.cmp(&b.target))
        });
        let mut oscillations = input.diagnostics.oscillations.clone();
        oscillations.sort_by(|a, b| {
            b.total_oscillations
                .cmp(&a.total_oscillations)
                .then_with(|| a.rel_path.cmp(&b.rel_path))
                .then_with(|| a.cycle_steps.cmp(&b.cycle_steps))
        });
        let mut diffs = input.diff_stats.clone();
        diffs.sort_by(|a, b| {
            b.hot_target
                .cmp(&a.hot_target)
                .then_with(|| a.rel_path.cmp(&b.rel_path))
                .then_with(|| a.kind.cmp(&b.kind))
        });

        let goal = sanitize_untrusted_text(&input.active_goal, 2_048);
        let verify_cmd = input
            .verify_command
            .as_deref()
            .map(|c| sanitize_untrusted_text(c, 512));
        let stderr = sanitize_head_and_tail_window(
            &input.diagnostics.raw_error_excerpt,
            RAW_STDERR_SCAN_CAP_BYTES,
        );
        let notes: Vec<String> = input
            .milestones_and_avoid_notes
            .iter()
            .map(|n| sanitize_untrusted_text(n, 512))
            .filter(|n| !n.is_empty())
            .collect();

        let state_sha256 = canonical_state_hash(
            input,
            &goal,
            verify_cmd.as_deref(),
            &stderr,
            &circuits,
            &oscillations,
            &diffs,
            &notes,
        );
        let header = format!(
            "[omk:handoff v1 | epoch={}->{} | from={}:{} | to={}:{} | settled_turns={}]",
            input.prev_epoch_id,
            input.next_epoch_id,
            sanitize_inline_token(&input.from_provider_label),
            sanitize_inline_token(&input.from_model),
            sanitize_inline_token(&input.to_provider_label),
            sanitize_inline_token(&input.to_model),
            input.prior_settled_turns,
        );
        let footer = format!(
            "[omk:handoff-end | state_sha256={} | continue from disk state without re-reading unchanged files]",
            hex_short_8(&state_sha256)
        );

        let overhead = header.len() + footer.len() + 2;
        if max_bytes <= overhead + MIN_SECTION_BUDGET_BYTES {
            return Err(HandoffError::BudgetTooSmall(token_cap));
        }
        let mut remaining = max_bytes - overhead;
        let mut sections: Vec<String> = Vec::with_capacity(4);
        let mut included = Vec::with_capacity(4);
        let mut cut = Vec::new();
        let has_diag = !input.diagnostics.is_empty();
        let has_diffs = !diffs.is_empty();
        let has_notes = !notes.is_empty();
        const SEP: usize = 2; // "\n\n" before every section after the first

        // P0: goal and lock / verification state.
        let diag_reserve = if has_diag {
            (remaining / 3).min(1_400)
        } else {
            0
        };
        let diff_reserve = if has_diffs {
            (remaining / 4).min(1_120)
        } else {
            0
        };
        let slot1_cap = remaining
            .saturating_sub(diag_reserve + diff_reserve)
            .max(remaining.min(1_540));
        let (slot1, slot1_cut) = render_p0(
            &goal,
            verify_cmd.as_deref(),
            &input.lock_integrity,
            slot1_cap,
        );
        remaining = remaining.saturating_sub(slot1.len());
        sections.push(slot1);
        included.push(HandoffSlotId::P0GoalAndLockState);
        if slot1_cut {
            cut.push(HandoffSlotId::P0GoalAndLockState);
        }

        // P1: unresolved failures and active guards.
        if has_diag {
            let diff_floor = if has_diffs {
                (remaining / 3).min(1_120)
            } else {
                0
            };
            let avail = remaining.saturating_sub(diff_floor + SEP);
            let slot2_cap = if has_notes { avail.min(2_450) } else { avail };
            if slot2_cap >= MIN_SECTION_BUDGET_BYTES {
                let (text, was_cut) = render_p1_diagnostics(
                    input.diagnostics.last_command.as_deref(),
                    input.diagnostics.exit_code,
                    &circuits,
                    &oscillations,
                    &stderr,
                    slot2_cap,
                );
                remaining = remaining.saturating_sub(text.len() + SEP);
                sections.push(text);
                included.push(HandoffSlotId::P1FailuresAndGuards);
                if was_cut {
                    cut.push(HandoffSlotId::P1FailuresAndGuards);
                }
            } else {
                cut.push(HandoffSlotId::P1FailuresAndGuards);
            }
        }

        // P1: workspace diff stats.
        if has_diffs {
            let p2_courtesy = if has_notes && remaining > 1_600 {
                (remaining / 5).min(560)
            } else {
                0
            };
            let slot3_cap = remaining.saturating_sub(p2_courtesy + SEP);
            if slot3_cap >= MIN_SECTION_BUDGET_BYTES {
                let (text, was_cut) = render_p1_diffs(&diffs, slot3_cap);
                remaining = remaining.saturating_sub(text.len() + SEP);
                sections.push(text);
                included.push(HandoffSlotId::P1WorkspaceDiffStats);
                if was_cut {
                    cut.push(HandoffSlotId::P1WorkspaceDiffStats);
                }
            } else {
                cut.push(HandoffSlotId::P1WorkspaceDiffStats);
            }
        }

        // P2: findings and avoid-list, only from what is left.
        if has_notes {
            let slot4_cap = remaining.saturating_sub(SEP);
            let (text, was_cut) = if slot4_cap >= MIN_SECTION_BUDGET_BYTES {
                render_p2_notes(&notes, slot4_cap)
            } else {
                (String::new(), true)
            };
            if !text.is_empty() {
                sections.push(text);
                included.push(HandoffSlotId::P2NotesAndAvoidList);
            }
            if was_cut {
                cut.push(HandoffSlotId::P2NotesAndAvoidList);
            }
        }

        let content = format!("{header}\n{}\n{footer}", sections.join("\n\n"));
        if content.len() > max_bytes {
            return Err(HandoffError::BudgetTooSmall(token_cap));
        }
        Ok(CrossProviderHandoffPacket {
            byte_len: content.len(),
            estimated_tokens: estimate_tokens_conservative(content.len()),
            content,
            state_sha256,
            synthesis_duration_us: u64::try_from(started.elapsed().as_micros()).unwrap_or(u64::MAX),
            included_slots: included,
            truncated_or_dropped_slots: cut,
        })
    }

    /// Synthesize the packet, bind the next epoch's tools and effort, and seal the seed turn.
    pub fn execute_epoch_handoff(
        input: &HandoffStateInput,
        next_profile: MorphProfile,
        next_effort: EffortLevel,
        max_tokens: u32,
    ) -> Result<EpochHandoffBundle, HandoffError> {
        let packet = Self::synthesize(input, max_tokens)?;
        let epoch = EpochToolBinding::bind(input.next_epoch_id, next_profile, next_effort)?;
        let seed_message =
            SealedMessage::seal(&json!({ "role": "user", "content": packet.content }))?;
        Ok(EpochHandoffBundle {
            packet,
            epoch,
            seed_message,
        })
    }
}

// ------------------------- slot renderers -------------------------

fn render_p0(
    goal: &str,
    verify_cmd: Option<&str>,
    lock: &LockIntegritySummary,
    cap: usize,
) -> (String, bool) {
    let mut out = String::with_capacity(256);
    out.push_str("## P0. Goal & Verification Lock\n");
    let _ = writeln!(
        out,
        "lock_tests={} (files={}, merkle={}) | assertions={}->{} | unverified_edits={} | status={}",
        lock.lock_tests_enforced,
        lock.locked_file_count,
        hex_short_8(&lock.locked_merkle_root),
        lock.baseline_assertions,
        lock.current_assertions,
        lock.unverified_edits,
        lock.receipt_status.as_str(),
    );
    if let Some(cmd) = verify_cmd.filter(|s| !s.is_empty()) {
        let _ = writeln!(out, "verify_cmd: {}", &cmd[..floor_utf8_boundary(cmd, 160)]);
    }
    out.push_str("goal: ");
    if out.len() >= cap {
        let end = floor_utf8_boundary(&out, cap);
        return (out[..end].trim_end().to_string(), true);
    }
    let budget = cap - out.len();
    if goal.len() <= budget {
        out.push_str(goal);
        return (out, false);
    }
    out.push_str(&goal[..floor_utf8_boundary(goal, budget.saturating_sub(3))]);
    out.push_str("...");
    (out, true)
}

fn render_p1_diagnostics(
    last_command: Option<&str>,
    exit_code: Option<i32>,
    circuits: &[OpenCircuitSummary],
    oscillations: &[OscillationSummary],
    stderr: &str,
    cap: usize,
) -> (String, bool) {
    let mut out = String::from("## P1. Unresolved Diagnostics & Guards");
    let mut truncated = false;
    let push_line = |out: &mut String, line: String| {
        if out.len() + line.len() <= cap {
            out.push_str(&line);
            true
        } else {
            false
        }
    };
    if last_command.is_some() || exit_code.is_some() {
        let cmd = last_command.map_or_else(|| "n/a".to_string(), sanitize_inline_token);
        let code = exit_code.map_or_else(|| "n/a".to_string(), |c| c.to_string());
        truncated |= !push_line(&mut out, format!("\nlast_fail: exit={code} cmd={cmd}"));
    }
    for cb in circuits {
        let line = format!(
            "\ncircuit_open: {}({}) failures={}",
            sanitize_inline_token(&cb.tool_name),
            sanitize_inline_token(&cb.target),
            cb.consecutive_failures
        );
        if !push_line(&mut out, line) {
            truncated = true;
            break;
        }
    }
    for osc in oscillations {
        let line = format!(
            "\noscillation: {} ({}-step cycle, count={})",
            sanitize_inline_token(&osc.rel_path),
            osc.cycle_steps,
            osc.total_oscillations
        );
        if !push_line(&mut out, line) {
            truncated = true;
            break;
        }
    }

    let err = stderr.trim();
    if err.is_empty() {
        return (out, truncated);
    }
    let prefix = "\nerror_excerpt:\n";
    if out.len() + prefix.len() + 24 > cap {
        return (out, true);
    }
    out.push_str(prefix);
    let budget = cap - out.len();
    if err.len() <= budget {
        out.push_str(err);
        return (out, truncated);
    }
    let marker = "\n...[snip]...\n";
    if budget > marker.len() + 16 {
        // Head 40% + tail 60%: the assertion summary usually sits at the end.
        let content = budget - marker.len();
        let head_end = floor_utf8_boundary(err, content * 40 / 100);
        let tail_start =
            ceil_utf8_boundary(err, err.len().saturating_sub(content - head_end)).max(head_end);
        out.push_str(&err[..head_end]);
        out.push_str(marker);
        out.push_str(&err[tail_start..]);
    } else {
        out.push_str(&err[..floor_utf8_boundary(err, budget)]);
    }
    (out, true)
}

fn render_p1_diffs(diffs: &[FileDiffStat], cap: usize) -> (String, bool) {
    let added: u64 = diffs.iter().map(|d| u64::from(d.added_lines)).sum();
    let deleted: u64 = diffs.iter().map(|d| u64::from(d.deleted_lines)).sum();
    let mut out = format!(
        "## P1. Workspace Diffs (files={}, +{added}/-{deleted})",
        diffs.len()
    );
    if out.len() >= cap {
        let end = floor_utf8_boundary(&out, cap);
        return (out[..end].to_string(), true);
    }
    let mut rendered = 0_usize;
    for (idx, diff) in diffs.iter().enumerate() {
        let tail_reserve = if idx + 1 < diffs.len() { 32 } else { 0 };
        let hash = diff
            .post_sha256
            .as_ref()
            .map(|h| format!(" sha256:{}", hex_short_8(h)))
            .unwrap_or_default();
        let row = format!(
            "\n- [{}] {} (+{}/-{}){}{}",
            diff.kind.tag(),
            sanitize_inline_token(&diff.rel_path),
            diff.added_lines,
            diff.deleted_lines,
            hash,
            if diff.hot_target { " [hot]" } else { "" }
        );
        if out.len() + row.len() + tail_reserve > cap {
            break;
        }
        out.push_str(&row);
        rendered += 1;
    }
    if rendered == diffs.len() {
        return (out, false);
    }
    let tail = format!("\n... (+{} more files)", diffs.len() - rendered);
    if out.len() + tail.len() <= cap {
        out.push_str(&tail);
    }
    (out, true)
}

fn render_p2_notes(notes: &[String], cap: usize) -> (String, bool) {
    let header = "## P2. Findings & Avoid-List";
    let mut out = String::from(header);
    for (idx, note) in notes.iter().enumerate() {
        let reserve = if idx + 1 < notes.len() { 24 } else { 0 };
        let bullet = format!("\n- {note}");
        if out.len() + bullet.len() + reserve > cap {
            let tail = format!("\n... (+{} more notes)", notes.len() - idx);
            if out.len() + tail.len() <= cap {
                out.push_str(&tail);
            }
            return if out.len() == header.len() {
                (String::new(), true)
            } else {
                (out, true)
            };
        }
        out.push_str(&bullet);
    }
    (out, false)
}

// ------------------------- sanitizing and hashing -------------------------

/// Sanitize only a head and tail window of a large error buffer, keeping latency bounded.
fn sanitize_head_and_tail_window(raw: &str, max_scan_bytes: usize) -> String {
    if raw.len() <= max_scan_bytes {
        return sanitize_untrusted_text(raw, max_scan_bytes);
    }
    let half = max_scan_bytes / 2;
    let head_end = floor_utf8_boundary(raw, half);
    let tail_start = ceil_utf8_boundary(raw, raw.len().saturating_sub(half)).max(head_end);
    let combined = format!("{}\n...[snip]...\n{}", &raw[..head_end], &raw[tail_start..]);
    sanitize_untrusted_text(&combined, max_scan_bytes + 32)
}

/// Strip ANSI CSI and OSC sequences and control characters, then neutralize harness and
/// system markers (ASCII case-insensitive) so untrusted text cannot forge packet structure.
pub fn sanitize_untrusted_text(raw: &str, max_out_bytes: usize) -> String {
    let mut stripped = String::with_capacity(raw.len().min(max_out_bytes.saturating_mul(2)));
    let mut chars = raw.chars().peekable();
    while let Some(ch) = chars.next() {
        if ch == '\x1b' {
            match chars.peek() {
                Some('[') => {
                    chars.next();
                    while let Some(&c) = chars.peek() {
                        chars.next();
                        if ('\u{40}'..='\u{7e}').contains(&c) {
                            break;
                        }
                    }
                }
                Some(']') => {
                    // OSC runs to BEL or ST (ESC \).
                    chars.next();
                    while let Some(c) = chars.next() {
                        if c == '\x07' {
                            break;
                        }
                        if c == '\x1b' && chars.peek() == Some(&'\\') {
                            chars.next();
                            break;
                        }
                    }
                }
                _ => {}
            }
            continue;
        }
        if ch == '\n' || ch == '\t' || !ch.is_control() {
            stripped.push(ch);
        }
    }
    let neutralized = neutralize_markers(&stripped);
    let trimmed = neutralized.trim();
    trimmed[..floor_utf8_boundary(trimmed, max_out_bytes)].to_string()
}

fn neutralize_markers(text: &str) -> String {
    let bytes = text.as_bytes();
    let mut out = String::with_capacity(text.len());
    let mut copied = 0;
    let mut i = 0;
    while i < bytes.len() {
        let hit = NEUTRALIZED_MARKERS.iter().find(|(marker, _)| {
            bytes
                .get(i..i + marker.len())
                .is_some_and(|window| window.eq_ignore_ascii_case(marker.as_bytes()))
        });
        match hit {
            Some((marker, replacement)) => {
                // Markers are ASCII, so `i` and `i + len` are char boundaries.
                out.push_str(&text[copied..i]);
                out.push_str(replacement);
                i += marker.len();
                copied = i;
            }
            None => i += 1,
        }
    }
    out.push_str(&text[copied..]);
    out
}

fn sanitize_inline_token(raw: &str) -> String {
    sanitize_untrusted_text(raw, 160).replace(['\n', '\r', '\t', '|', ']'], "_")
}

fn hash_field(hasher: &mut Sha256, bytes: &[u8]) {
    hasher.update(u64::try_from(bytes.len()).unwrap_or(u64::MAX).to_be_bytes());
    hasher.update(bytes);
}

#[allow(clippy::too_many_arguments)]
fn canonical_state_hash(
    input: &HandoffStateInput,
    goal: &str,
    verify_cmd: Option<&str>,
    stderr: &str,
    circuits: &[OpenCircuitSummary],
    oscillations: &[OscillationSummary],
    diffs: &[FileDiffStat],
    notes: &[String],
) -> [u8; 32] {
    let mut h = Sha256::new();
    h.update(b"omk-ai:cross-provider-handoff:v1\n");
    h.update(input.prev_epoch_id.to_be_bytes());
    h.update(input.next_epoch_id.to_be_bytes());
    h.update(input.prior_settled_turns.to_be_bytes());
    hash_field(&mut h, goal.as_bytes());
    h.update([u8::from(verify_cmd.is_some())]);
    hash_field(&mut h, verify_cmd.unwrap_or("").as_bytes());
    let lock = &input.lock_integrity;
    h.update([u8::from(lock.lock_tests_enforced)]);
    h.update(
        u64::try_from(lock.locked_file_count)
            .unwrap_or(u64::MAX)
            .to_be_bytes(),
    );
    h.update(lock.locked_merkle_root);
    h.update(lock.baseline_assertions.to_be_bytes());
    h.update(lock.current_assertions.to_be_bytes());
    h.update(lock.unverified_edits.to_be_bytes());
    hash_field(&mut h, lock.receipt_status.as_str().as_bytes());
    let diag = &input.diagnostics;
    hash_field(
        &mut h,
        diag.last_command.as_deref().unwrap_or("").as_bytes(),
    );
    h.update(diag.exit_code.map_or([0; 5], |c| {
        let b = c.to_be_bytes();
        [1, b[0], b[1], b[2], b[3]]
    }));
    h.update(
        u64::try_from(circuits.len())
            .unwrap_or(u64::MAX)
            .to_be_bytes(),
    );
    for cb in circuits {
        hash_field(&mut h, cb.tool_name.as_bytes());
        hash_field(&mut h, cb.target.as_bytes());
        h.update(cb.consecutive_failures.to_be_bytes());
    }
    h.update(
        u64::try_from(oscillations.len())
            .unwrap_or(u64::MAX)
            .to_be_bytes(),
    );
    for osc in oscillations {
        hash_field(&mut h, osc.rel_path.as_bytes());
        h.update(
            u64::try_from(osc.cycle_steps)
                .unwrap_or(u64::MAX)
                .to_be_bytes(),
        );
        h.update(osc.total_oscillations.to_be_bytes());
    }
    hash_field(&mut h, stderr.as_bytes());
    h.update(u64::try_from(diffs.len()).unwrap_or(u64::MAX).to_be_bytes());
    for d in diffs {
        hash_field(&mut h, d.rel_path.as_bytes());
        h.update([d.kind as u8, u8::from(d.hot_target)]);
        h.update(d.added_lines.to_be_bytes());
        h.update(d.deleted_lines.to_be_bytes());
        h.update(d.post_sha256.map_or([0; 33], |s| {
            let mut b = [1; 33];
            b[1..].copy_from_slice(&s);
            b
        }));
    }
    h.update(u64::try_from(notes.len()).unwrap_or(u64::MAX).to_be_bytes());
    for n in notes {
        hash_field(&mut h, n.as_bytes());
    }
    h.finalize().into()
}

/// `(scheme://host:port, is_local)`. Local means a loopback, `localhost`, `*.local` or
/// private-network host; authentication mode plays no part.
fn normalize_origin(endpoint_url: &str) -> (String, bool) {
    let Ok(parsed) = reqwest::Url::parse(endpoint_url) else {
        return (endpoint_url.trim().to_ascii_lowercase(), false);
    };
    let host = parsed.host_str().unwrap_or("unknown").to_ascii_lowercase();
    let bare = host.trim_start_matches('[').trim_end_matches(']');
    let is_local = bare == "localhost"
        || bare.ends_with(".localhost")
        || bare.ends_with(".local")
        || bare.parse::<IpAddr>().is_ok_and(|ip| match ip {
            IpAddr::V4(v4) => v4.is_loopback() || v4.is_private() || v4.is_link_local(),
            IpAddr::V6(v6) => v6.is_loopback() || (v6.segments()[0] & 0xfe00) == 0xfc00,
        });
    let origin = match parsed.port_or_known_default() {
        Some(port) => format!("{}://{host}:{port}", parsed.scheme()),
        None => format!("{}://{host}", parsed.scheme()),
    };
    (origin, is_local)
}

fn classify_vendor_family(model_id: &str, is_local: bool) -> VendorFamily {
    let lower = model_id.trim().to_ascii_lowercase();
    if is_local {
        return VendorFamily::LocalModel(lower);
    }
    let (vendor_prefix, core) = lower
        .split_once('/')
        .map_or(("", lower.as_str()), |(p, c)| (p, c));
    let core = core.rsplit('/').next().unwrap_or(core);
    if vendor_prefix == "anthropic" || core.starts_with("claude") {
        VendorFamily::Anthropic
    } else if vendor_prefix == "openai"
        || core.starts_with("gpt-")
        || core.starts_with("o1")
        || core.starts_with("o3")
        || core.starts_with("o4")
        || core.contains("codex")
    {
        VendorFamily::OpenAi
    } else if vendor_prefix == "deepseek" || core.starts_with("deepseek") {
        VendorFamily::DeepSeek
    } else if vendor_prefix == "qwen" || core.starts_with("qwen") {
        VendorFamily::Qwen
    } else if vendor_prefix == "google" || core.starts_with("gemini") {
        VendorFamily::Google
    } else if vendor_prefix.is_empty() {
        VendorFamily::Other(core.to_string())
    } else {
        VendorFamily::Other(vendor_prefix.to_string())
    }
}

fn floor_utf8_boundary(s: &str, max_bytes: usize) -> usize {
    if max_bytes >= s.len() {
        return s.len();
    }
    let mut idx = max_bytes;
    while idx > 0 && !s.is_char_boundary(idx) {
        idx -= 1;
    }
    idx
}

fn ceil_utf8_boundary(s: &str, min_bytes: usize) -> usize {
    if min_bytes >= s.len() {
        return s.len();
    }
    let mut idx = min_bytes;
    while idx < s.len() && !s.is_char_boundary(idx) {
        idx += 1;
    }
    idx
}

fn hex_short_8(digest: &[u8; 32]) -> String {
    digest[..8]
        .iter()
        .fold(String::with_capacity(16), |mut out, b| {
            let _ = write!(out, "{b:02x}");
            out
        })
}
