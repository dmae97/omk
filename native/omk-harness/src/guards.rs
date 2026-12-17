use crate::budget::hex_short_8;
use serde::{Deserialize, Serialize};
use sha2::{Digest, Sha256};
use std::collections::{HashMap, HashSet, VecDeque};

const MAX_EDIT_HISTORY_PER_PATH: usize = 16;

pub fn sha256_digest(bytes: &[u8]) -> [u8; 32] {
    Sha256::digest(bytes).into()
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub enum NormalizedPath {
    InWorkspace(String),
    EscapesWorkspace(String),
}

fn is_absolute_like(unified: &str) -> bool {
    let bytes = unified.as_bytes();
    unified.starts_with('/')
        || unified.starts_with('~')
        || (bytes.len() >= 2 && bytes[0].is_ascii_alphabetic() && bytes[1] == b':')
}

/// Normalize a workspace-relative path without filesystem I/O. Absolute, home-relative,
/// drive-letter and `..`-escaping paths are reported as escapes.
pub fn normalize_logical_path(raw: &str) -> NormalizedPath {
    let unified = raw.trim().replace('\\', "/");
    if is_absolute_like(&unified) {
        return NormalizedPath::EscapesWorkspace(unified);
    }
    let mut stack: Vec<&str> = Vec::new();
    for seg in unified.split('/') {
        match seg {
            "" | "." => {}
            ".." => {
                if stack.pop().is_none() {
                    return NormalizedPath::EscapesWorkspace(unified);
                }
            }
            normal => stack.push(normal),
        }
    }
    if stack.is_empty() {
        NormalizedPath::InWorkspace(".".to_string())
    } else {
        NormalizedPath::InWorkspace(stack.join("/"))
    }
}

/// Like [`normalize_logical_path`], but an absolute path under `workspace_root` is first
/// made relative to it. Tools accept absolute paths, so they must not count as escapes.
pub fn normalize_workspace_path(workspace_root: Option<&str>, raw: &str) -> NormalizedPath {
    let unified = raw.trim().replace('\\', "/");
    if let Some(root) = workspace_root {
        let root = root.trim().replace('\\', "/");
        let root = root.trim_end_matches('/');
        if !root.is_empty()
            && let Some(rest) = unified.strip_prefix(root)
            && (rest.is_empty() || rest.starts_with('/'))
        {
            return normalize_logical_path(rest.trim_start_matches('/'));
        }
    }
    normalize_logical_path(&unified)
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Hash, Default, Serialize, Deserialize)]
pub struct ReadRange {
    pub offset: Option<u32>,
    pub limit: Option<u32>,
}

impl ReadRange {
    pub const fn is_full_file(self) -> bool {
        self.offset.is_none() && self.limit.is_none()
    }
}

#[derive(Debug, Clone, PartialEq, Eq, Hash)]
struct ReadCacheKey {
    path: String,
    range: ReadRange,
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub struct ReadDedupRecord {
    pub content_sha256: [u8; 32],
    pub first_seen_turn: u32,
    pub byte_len: usize,
}

impl ReadDedupRecord {
    pub fn format_stub(&self, path: &str, range: ReadRange) -> String {
        let short_hash = hex_short_8(&self.content_sha256);
        let range_label = match (range.offset, range.limit) {
            (Some(off), Some(lim)) => format!(" (offset={off}, limit={lim})"),
            (Some(off), None) => format!(" (offset={off})"),
            (None, Some(lim)) => format!(" (limit={lim})"),
            (None, None) => String::new(),
        };
        format!(
            "[omk:read-dedup] {path}{range_label} unchanged since turn {} (sha256:{short_hash}, {}B)",
            self.first_seen_turn, self.byte_len
        )
    }
}

/// Read-output hashes per (path, range). Hashes are over the bytes the read tool returned.
#[derive(Debug, Default, Clone)]
pub struct ReadDedupStore {
    entries: HashMap<ReadCacheKey, ReadDedupRecord>,
}

impl ReadDedupStore {
    pub fn new() -> Self {
        Self::default()
    }

    pub fn check_hit(
        &self,
        normalized_path: &str,
        range: ReadRange,
        candidate_sha256: &[u8; 32],
    ) -> Option<&ReadDedupRecord> {
        let key = ReadCacheKey {
            path: normalized_path.to_string(),
            range,
        };
        self.entries
            .get(&key)
            .filter(|rec| &rec.content_sha256 == candidate_sha256)
    }

    pub fn record_read(
        &mut self,
        normalized_path: &str,
        range: ReadRange,
        content_sha256: [u8; 32],
        turn_id: u32,
        byte_len: usize,
    ) {
        self.entries.insert(
            ReadCacheKey {
                path: normalized_path.to_string(),
                range,
            },
            ReadDedupRecord {
                content_sha256,
                first_seen_turn: turn_id,
                byte_len,
            },
        );
    }

    /// Drop every range cached for a path after it is edited.
    pub fn invalidate_path(&mut self, normalized_path: &str) -> usize {
        let before = self.entries.len();
        self.entries.retain(|k, _| k.path != normalized_path);
        before.saturating_sub(self.entries.len())
    }

    pub fn invalidate_all(&mut self) {
        self.entries.clear();
    }
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub struct OscillationHit {
    pub path: String,
    pub cycle_steps: usize,
    pub total_oscillations: u32,
    pub reverted_sha256: [u8; 32],
}

#[derive(Debug, Default, Clone)]
struct PathHashHistory {
    states: VecDeque<[u8; 32]>,
    oscillations: u32,
}

/// Detects an edit that returns a file to an earlier state (A -> B -> A).
/// All hashes are over file bytes, never over tool output text.
#[derive(Debug, Default, Clone)]
pub struct EditOscillationGuard {
    per_path: HashMap<String, PathHashHistory>,
}

impl EditOscillationGuard {
    pub fn new() -> Self {
        Self::default()
    }

    /// Seed the baseline state from a full-file read when no history exists yet.
    pub fn seed_baseline(&mut self, normalized_path: &str, baseline_sha256: [u8; 32]) {
        let entry = self
            .per_path
            .entry(normalized_path.to_string())
            .or_default();
        if entry.states.is_empty() {
            entry.states.push_back(baseline_sha256);
        }
    }

    pub fn record_transition(
        &mut self,
        normalized_path: &str,
        before_sha256: Option<[u8; 32]>,
        after_sha256: [u8; 32],
    ) -> Option<OscillationHit> {
        let entry = self
            .per_path
            .entry(normalized_path.to_string())
            .or_default();

        if entry.states.is_empty()
            && let Some(before) = before_sha256
        {
            entry.states.push_back(before);
        }

        if entry.states.back() == Some(&after_sha256) {
            return None;
        }

        let prior_window = entry.states.len().saturating_sub(1);
        let matched_idx = entry
            .states
            .iter()
            .take(prior_window)
            .rposition(|h| h == &after_sha256);

        let hit = matched_idx.map(|idx| {
            entry.oscillations = entry.oscillations.saturating_add(1);
            OscillationHit {
                path: normalized_path.to_string(),
                cycle_steps: entry.states.len().saturating_sub(idx),
                total_oscillations: entry.oscillations,
                reverted_sha256: after_sha256,
            }
        });

        if entry.states.len() >= MAX_EDIT_HISTORY_PER_PATH {
            entry.states.pop_front();
        }
        entry.states.push_back(after_sha256);
        hit
    }
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
pub struct CircuitBreakerConfig {
    pub failure_threshold: u32,
}

impl Default for CircuitBreakerConfig {
    fn default() -> Self {
        Self {
            failure_threshold: 3,
        }
    }
}

#[derive(Debug, Clone, PartialEq, Eq, Hash)]
struct CircuitKey {
    tool_name: String,
    target_signature: String,
}

#[derive(Debug, Default, Clone)]
struct CircuitSlot {
    consecutive_failures: u32,
    is_open: bool,
}

#[derive(Debug, Clone)]
pub struct ToolCircuitBreaker {
    config: CircuitBreakerConfig,
    slots: HashMap<CircuitKey, CircuitSlot>,
}

impl Default for ToolCircuitBreaker {
    fn default() -> Self {
        Self::new(CircuitBreakerConfig::default())
    }
}

impl ToolCircuitBreaker {
    pub fn new(config: CircuitBreakerConfig) -> Self {
        Self {
            config: CircuitBreakerConfig {
                failure_threshold: config.failure_threshold.max(1),
            },
            slots: HashMap::new(),
        }
    }

    fn key(tool_name: &str, target_signature: &str) -> CircuitKey {
        CircuitKey {
            tool_name: tool_name.to_string(),
            target_signature: target_signature.to_string(),
        }
    }

    pub fn check_open(&self, tool_name: &str, target_signature: &str) -> Option<u32> {
        self.slots
            .get(&Self::key(tool_name, target_signature))
            .filter(|slot| slot.is_open)
            .map(|slot| slot.consecutive_failures)
    }

    /// Record a failure; returns the failure count once the circuit is open.
    pub fn record_failure(&mut self, tool_name: &str, target_signature: &str) -> Option<u32> {
        let threshold = self.config.failure_threshold;
        let slot = self
            .slots
            .entry(Self::key(tool_name, target_signature))
            .or_default();
        slot.consecutive_failures = slot.consecutive_failures.saturating_add(1);
        if slot.consecutive_failures >= threshold {
            slot.is_open = true;
            Some(slot.consecutive_failures)
        } else {
            None
        }
    }

    pub fn record_success(&mut self, tool_name: &str, target_signature: &str) {
        self.slots.remove(&Self::key(tool_name, target_signature));
    }

    /// Re-reading the target closes every circuit keyed on it, allowing an evidence-based retry.
    pub fn reset_for_target(&mut self, normalized_path: &str) {
        self.slots
            .retain(|k, _| k.target_signature != normalized_path);
    }
}

/// `--lock-tests` paths plus the unverified-edit counter.
#[derive(Debug, Clone)]
pub struct SessionIntegrityState {
    locked_paths: HashSet<String>,
    unverified_edits: u32,
    verification_drift_threshold: u32,
}

impl SessionIntegrityState {
    pub fn new(
        locked_paths: impl IntoIterator<Item = impl AsRef<str>>,
        verification_drift_threshold: u32,
    ) -> Self {
        let locked_paths = locked_paths
            .into_iter()
            .filter_map(|raw| match normalize_logical_path(raw.as_ref()) {
                NormalizedPath::InWorkspace(clean) => Some(clean),
                NormalizedPath::EscapesWorkspace(_) => None,
            })
            .collect();
        Self {
            locked_paths,
            unverified_edits: 0,
            verification_drift_threshold: verification_drift_threshold.max(1),
        }
    }

    /// True for a locked file or any path under a locked directory.
    pub fn is_locked(&self, normalized_path: &str) -> bool {
        if self.locked_paths.contains(normalized_path) || self.locked_paths.contains(".") {
            return true;
        }
        self.locked_paths.iter().any(|locked| {
            normalized_path.starts_with(locked.as_str())
                && normalized_path.as_bytes().get(locked.len()) == Some(&b'/')
        })
    }

    /// Count one edit made since the last verification; returns the count at the threshold.
    pub fn record_unverified_edit(&mut self) -> Option<u32> {
        self.unverified_edits = self.unverified_edits.saturating_add(1);
        (self.unverified_edits >= self.verification_drift_threshold)
            .then_some(self.unverified_edits)
    }

    pub fn reset_verification_drift(&mut self) {
        self.unverified_edits = 0;
    }

    pub fn unverified_edits(&self) -> u32 {
        self.unverified_edits
    }
}
