use serde::{Deserialize, Serialize};
use sha2::{Digest, Sha256};
use std::collections::{HashMap, VecDeque};

pub const TOTAL_TOOL_RESULT_BUDGET_BYTES: usize = 3_072;
pub const BODY_BUDGET_BYTES: usize = 2_624;
pub const RESERVED_NUDGE_BYTES: usize = 448;

pub const SINGLE_NUDGE_MAX_TOKENS: u32 = 96; // 336 B at 3.5 B/tok
pub const TURN_NUDGE_MAX_TOKENS: u32 = 128; // 448 B at 3.5 B/tok
pub const SESSION_NUDGE_MAX_TOKENS: u32 = 640; // 2,240 B at 3.5 B/tok

const DEFAULT_SPILL_CAPACITY: usize = 64;

/// Conservative integer estimate at 3.5 bytes/token: ceil(byte_len * 2 / 7).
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

pub fn floor_utf8_boundary(s: &str, max_bytes: usize) -> usize {
    if max_bytes >= s.len() {
        return s.len();
    }
    let mut idx = max_bytes;
    while idx > 0 && !s.is_char_boundary(idx) {
        idx -= 1;
    }
    idx
}

pub fn ceil_utf8_boundary(s: &str, min_bytes: usize) -> usize {
    if min_bytes >= s.len() {
        return s.len();
    }
    let mut idx = min_bytes;
    while idx < s.len() && !s.is_char_boundary(idx) {
        idx += 1;
    }
    idx
}

pub fn hex_short_8(digest: &[u8; 32]) -> String {
    const HEX: &[u8; 16] = b"0123456789abcdef";
    let mut out = String::with_capacity(16);
    for &b in &digest[..8] {
        out.push(char::from(HEX[usize::from(b >> 4)]));
        out.push(char::from(HEX[usize::from(b & 0x0f)]));
    }
    out
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct FoldedObservation {
    pub body: String,
    pub was_folded: bool,
    pub original_bytes: usize,
    pub full_sha256: [u8; 32],
}

/// Fold `raw` to at most `max_body_bytes`: head 65% + fixed-size marker + tail 35%,
/// cutting only on UTF-8 boundaries.
pub fn fold_observation_body(raw: &str, max_body_bytes: usize) -> FoldedObservation {
    let full_sha256: [u8; 32] = Sha256::digest(raw.as_bytes()).into();
    let original_bytes = raw.len();

    if original_bytes <= max_body_bytes {
        return FoldedObservation {
            body: raw.to_string(),
            was_folded: false,
            original_bytes,
            full_sha256,
        };
    }

    let total_lines = raw
        .bytes()
        .filter(|&b| b == b'\n')
        .count()
        .saturating_add(1);
    let short_hash = hex_short_8(&full_sha256);
    let marker = format!(
        "\n...[omk:folded total={original_bytes}B lines={total_lines} sha256={short_hash} | narrow read range]...\n"
    );

    if marker.len() >= max_body_bytes {
        let cut = floor_utf8_boundary(raw, max_body_bytes);
        return FoldedObservation {
            body: raw[..cut].to_string(),
            was_folded: true,
            original_bytes,
            full_sha256,
        };
    }

    let content_budget = max_body_bytes - marker.len();
    let head_end = floor_utf8_boundary(raw, content_budget.saturating_mul(65) / 100);
    let tail_budget = content_budget - head_end;
    let tail_start =
        ceil_utf8_boundary(raw, original_bytes.saturating_sub(tail_budget)).max(head_end);

    let mut folded = String::with_capacity(max_body_bytes);
    folded.push_str(&raw[..head_end]);
    folded.push_str(&marker);
    folded.push_str(&raw[tail_start..]);

    FoldedObservation {
        body: folded,
        was_folded: true,
        original_bytes,
        full_sha256,
    }
}

/// Fixed-capacity FIFO store for folded originals, keyed by SHA-256.
#[derive(Debug, Clone)]
pub struct InMemorySpillStore {
    max_entries: usize,
    order: VecDeque<[u8; 32]>,
    blobs: HashMap<[u8; 32], String>,
}

impl Default for InMemorySpillStore {
    fn default() -> Self {
        Self::with_capacity(DEFAULT_SPILL_CAPACITY)
    }
}

impl InMemorySpillStore {
    pub fn with_capacity(max_entries: usize) -> Self {
        let cap = max_entries.max(1);
        Self {
            max_entries: cap,
            order: VecDeque::with_capacity(cap),
            blobs: HashMap::new(),
        }
    }

    pub fn insert(&mut self, sha256: [u8; 32], full_payload: String) {
        if self.blobs.contains_key(&sha256) {
            return;
        }
        if self.order.len() >= self.max_entries
            && let Some(evicted) = self.order.pop_front()
        {
            self.blobs.remove(&evicted);
        }
        self.order.push_back(sha256);
        self.blobs.insert(sha256, full_payload);
    }

    pub fn get(&self, sha256: &[u8; 32]) -> Option<&str> {
        self.blobs.get(sha256).map(String::as_str)
    }

    pub fn len(&self) -> usize {
        self.blobs.len()
    }

    pub fn is_empty(&self) -> bool {
        self.blobs.is_empty()
    }
}
