use crate::morph::{AtomicMutationBatch, CanonicalFileMutation};
use serde::{Deserialize, Serialize};
use thiserror::Error;

const BEGIN_PATCH_MARKER: &str = "*** Begin Patch";
const END_PATCH_MARKER: &str = "*** End Patch";
const ADD_FILE_PREFIX: &str = "*** Add File: ";
const DELETE_FILE_PREFIX: &str = "*** Delete File: ";
const UPDATE_FILE_PREFIX: &str = "*** Update File: ";
const MOVE_TO_PREFIX: &str = "*** Move to: ";
const END_OF_FILE_MARKER: &str = "*** End of File";

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "kebab-case")]
pub enum MatchStage {
    Exact,
    RightTrim,
    OuterTrim,
    UnicodeNormalized,
}

#[derive(Debug, Error, Clone, PartialEq, Eq)]
pub enum V4aError {
    #[error("invalid V4A patch envelope: {0}")]
    InvalidEnvelope(String),
    #[error("unsafe or escaping target path in patch: '{raw_path}'")]
    UnsafePath { raw_path: String },
    #[error("malformed hunk line in '{path}': '{line}'")]
    MalformedHunkLine { path: String, line: String },
    #[error("target file missing for V4A update: '{path}'")]
    TargetFileMissing { path: String },
    /// Routed to KIB-06 by the harness.
    #[error("V4A patch context mismatch on '{path}'")]
    ContextMismatch { path: String },
    /// Routed to KIB-06 by the harness; the patch is never applied to a guessed location.
    #[error("ambiguous V4A hunk context on '{path}' ({match_count} candidate locations)")]
    AmbiguousContext { path: String, match_count: usize },
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub enum HunkLine {
    Context(String),
    Delete(String),
    Insert(String),
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub struct UpdateHunk {
    pub header_context: Option<String>,
    pub lines: Vec<HunkLine>,
    pub is_eof_anchored: bool,
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub enum V4aFileOp {
    Add {
        path: String,
        lines: Vec<String>,
    },
    Delete {
        path: String,
    },
    Update {
        path: String,
        move_to: Option<String>,
        hunks: Vec<UpdateHunk>,
    },
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub struct V4aPatch {
    pub ops: Vec<V4aFileOp>,
}

/// Normalize a workspace-relative path. Absolute, drive-letter, `~`, `..`-escaping and
/// anything under `.git/` (any case) is rejected.
pub fn validate_safe_rel_path(raw: &str) -> Result<String, V4aError> {
    let unsafe_path = || V4aError::UnsafePath {
        raw_path: raw.to_string(),
    };
    let trimmed = raw.trim();
    if trimmed.is_empty() || trimmed.contains(['\0', '\r', '\n']) {
        return Err(unsafe_path());
    }
    let unified = trimmed.replace('\\', "/");
    if unified.starts_with('/')
        || unified.starts_with('~')
        || unified.as_bytes().get(1) == Some(&b':')
    {
        return Err(unsafe_path());
    }
    let mut stack: Vec<&str> = Vec::new();
    for seg in unified.split('/') {
        match seg {
            "" | "." => {}
            ".." => {
                stack.pop().ok_or_else(unsafe_path)?;
            }
            normal => stack.push(normal),
        }
    }
    match stack.first() {
        None => Err(unsafe_path()),
        Some(first) if first.eq_ignore_ascii_case(".git") => Err(unsafe_path()),
        Some(_) => Ok(stack.join("/")),
    }
}

pub fn parse_v4a_patch(raw_input: &str) -> Result<V4aPatch, V4aError> {
    let stripped = strip_optional_markdown_fence(raw_input.trim());
    let all_lines: Vec<&str> = stripped
        .split('\n')
        .map(|l| l.strip_suffix('\r').unwrap_or(l))
        .collect();

    let begin_idx = all_lines
        .iter()
        .position(|l| l.trim() == BEGIN_PATCH_MARKER)
        .ok_or_else(|| V4aError::InvalidEnvelope("missing '*** Begin Patch' marker".to_string()))?;
    let rel_end = all_lines[begin_idx + 1..]
        .iter()
        .position(|l| l.trim() == END_PATCH_MARKER)
        .ok_or_else(|| V4aError::InvalidEnvelope("missing '*** End Patch' marker".to_string()))?;

    let body = &all_lines[begin_idx + 1..begin_idx + 1 + rel_end];
    let mut idx = 0_usize;
    let mut ops = Vec::new();

    while idx < body.len() {
        let line = body[idx];
        if line.trim().is_empty() {
            idx += 1;
            continue;
        }

        if let Some(raw_path) = line.strip_prefix(ADD_FILE_PREFIX) {
            let path = validate_safe_rel_path(raw_path)?;
            idx += 1;
            let mut lines = Vec::new();
            while idx < body.len() && !body[idx].starts_with("*** ") {
                let content =
                    body[idx]
                        .strip_prefix('+')
                        .ok_or_else(|| V4aError::MalformedHunkLine {
                            path: path.clone(),
                            line: body[idx].to_string(),
                        })?;
                lines.push(content.to_string());
                idx += 1;
            }
            ops.push(V4aFileOp::Add { path, lines });
            continue;
        }

        if let Some(raw_path) = line.strip_prefix(DELETE_FILE_PREFIX) {
            ops.push(V4aFileOp::Delete {
                path: validate_safe_rel_path(raw_path)?,
            });
            idx += 1;
            continue;
        }

        let Some(raw_path) = line.strip_prefix(UPDATE_FILE_PREFIX) else {
            return Err(V4aError::InvalidEnvelope(format!(
                "unrecognized patch directive: '{line}'"
            )));
        };
        let path = validate_safe_rel_path(raw_path)?;
        idx += 1;
        let move_to = match body.get(idx).and_then(|l| l.strip_prefix(MOVE_TO_PREFIX)) {
            Some(raw_dest) => {
                idx += 1;
                Some(validate_safe_rel_path(raw_dest)?)
            }
            None => None,
        };

        let mut hunks: Vec<UpdateHunk> = Vec::new();
        let mut current: Option<UpdateHunk> = None;
        while idx < body.len() {
            let cur = body[idx];
            if cur.trim() == END_OF_FILE_MARKER {
                if let Some(h) = current.as_mut() {
                    h.is_eof_anchored = true;
                }
                idx += 1;
                continue;
            }
            if cur.starts_with("*** ") {
                break;
            }
            if let Some(after_at) = cur.strip_prefix("@@") {
                if let Some(done) = current.take().filter(|h| !h.lines.is_empty()) {
                    hunks.push(done);
                }
                let hdr = after_at.trim();
                current = Some(UpdateHunk {
                    header_context: (!hdr.is_empty()).then(|| hdr.to_string()),
                    lines: Vec::new(),
                    is_eof_anchored: false,
                });
                idx += 1;
                continue;
            }
            let hunk = current.get_or_insert_with(|| UpdateHunk {
                header_context: None,
                lines: Vec::new(),
                is_eof_anchored: false,
            });
            let parsed = if let Some(rest) = cur.strip_prefix(' ') {
                HunkLine::Context(rest.to_string())
            } else if let Some(rest) = cur.strip_prefix('-') {
                HunkLine::Delete(rest.to_string())
            } else if let Some(rest) = cur.strip_prefix('+') {
                HunkLine::Insert(rest.to_string())
            } else if cur.is_empty() {
                // An empty context line whose single leading space was dropped.
                HunkLine::Context(String::new())
            } else {
                return Err(V4aError::MalformedHunkLine {
                    path,
                    line: cur.to_string(),
                });
            };
            hunk.lines.push(parsed);
            idx += 1;
        }
        if let Some(done) = current.take().filter(|h| !h.lines.is_empty()) {
            hunks.push(done);
        }
        if hunks.is_empty() && move_to.is_none() {
            return Err(V4aError::InvalidEnvelope(format!(
                "update block for '{path}' contains neither hunks nor move directive"
            )));
        }
        ops.push(V4aFileOp::Update {
            path,
            move_to,
            hunks,
        });
    }

    if ops.is_empty() {
        return Err(V4aError::InvalidEnvelope(
            "patch contains zero file operations".to_string(),
        ));
    }
    Ok(V4aPatch { ops })
}

/// Convert without reading files: each hunk becomes one Edit of its old/new lines.
pub fn v4a_to_canonical_syntactic(patch_text: &str) -> Result<AtomicMutationBatch, V4aError> {
    let mut ops = Vec::new();
    for file_op in parse_v4a_patch(patch_text)?.ops {
        match file_op {
            V4aFileOp::Add { path, lines } => ops.push(CanonicalFileMutation::Write {
                path,
                content: join_lines(&lines, "\n", !lines.is_empty()),
            }),
            V4aFileOp::Delete { path } => ops.push(CanonicalFileMutation::Delete { path }),
            V4aFileOp::Update {
                path,
                move_to,
                hunks,
            } => {
                for hunk in &hunks {
                    let (old_text, new_text) = hunk_to_old_new_strings(hunk);
                    ops.push(CanonicalFileMutation::Edit {
                        path: path.clone(),
                        old_text,
                        new_text,
                    });
                }
                if let Some(dest) = move_to {
                    ops.push(CanonicalFileMutation::Move {
                        from_path: path,
                        to_path: dest,
                        updated_content: None,
                    });
                }
            }
        }
    }
    Ok(AtomicMutationBatch { ops })
}

/// Resolve every hunk against the current file with the four-stage matcher and emit one
/// Edit whose `old_text` occurs exactly once in the file.
pub fn v4a_to_canonical_resolved<F>(
    patch_text: &str,
    read_file: F,
) -> Result<AtomicMutationBatch, V4aError>
where
    F: Fn(&str) -> Option<String>,
{
    let mut ops = Vec::new();
    for file_op in parse_v4a_patch(patch_text)?.ops {
        match file_op {
            V4aFileOp::Add { path, lines } => ops.push(CanonicalFileMutation::Write {
                path,
                content: join_lines(&lines, "\n", !lines.is_empty()),
            }),
            V4aFileOp::Delete { path } => ops.push(CanonicalFileMutation::Delete { path }),
            V4aFileOp::Update {
                path,
                move_to,
                hunks,
            } => {
                let original = read_file(&path)
                    .ok_or_else(|| V4aError::TargetFileMissing { path: path.clone() })?;
                if hunks.is_empty() {
                    if let Some(dest) = move_to {
                        ops.push(CanonicalFileMutation::Move {
                            from_path: path,
                            to_path: dest,
                            updated_content: Some(original),
                        });
                    }
                    continue;
                }
                let resolved = apply_hunks_four_stage(&path, &original, &hunks)?;
                match move_to {
                    Some(dest) => ops.push(CanonicalFileMutation::Move {
                        from_path: path,
                        to_path: dest,
                        updated_content: Some(resolved.full_updated_source),
                    }),
                    None => ops.push(CanonicalFileMutation::Edit {
                        path,
                        old_text: resolved.spanning_old_text,
                        new_text: resolved.spanning_new_text,
                    }),
                }
            }
        }
    }
    Ok(AtomicMutationBatch { ops })
}

/// Serialize a canonical batch as an OpenAI V4A `apply_patch` body.
pub fn canonical_to_v4a(batch: &AtomicMutationBatch) -> Result<String, V4aError> {
    if batch.ops.is_empty() {
        return Err(V4aError::InvalidEnvelope(
            "cannot encode empty mutation batch".to_string(),
        ));
    }
    let mut out = String::from("*** Begin Patch\n");
    for op in &batch.ops {
        match op {
            CanonicalFileMutation::Write { path, content } => {
                push_line(&mut out, ADD_FILE_PREFIX, &validate_safe_rel_path(path)?);
                for line in split_logical_lines(content).0 {
                    push_line(&mut out, "+", line);
                }
            }
            CanonicalFileMutation::Delete { path } => {
                push_line(&mut out, DELETE_FILE_PREFIX, &validate_safe_rel_path(path)?);
            }
            CanonicalFileMutation::Edit {
                path,
                old_text,
                new_text,
            } => {
                push_line(&mut out, UPDATE_FILE_PREFIX, &validate_safe_rel_path(path)?);
                append_encoded_edit_hunk(&mut out, old_text, new_text);
            }
            CanonicalFileMutation::Move {
                from_path,
                to_path,
                updated_content,
            } => {
                push_line(
                    &mut out,
                    UPDATE_FILE_PREFIX,
                    &validate_safe_rel_path(from_path)?,
                );
                push_line(&mut out, MOVE_TO_PREFIX, &validate_safe_rel_path(to_path)?);
                if let Some(content) = updated_content.as_deref().filter(|c| !c.is_empty()) {
                    out.push_str("@@\n");
                    for line in split_logical_lines(content).0 {
                        push_line(&mut out, "+", line);
                    }
                }
            }
        }
    }
    out.push_str(END_PATCH_MARKER);
    Ok(out)
}

fn push_line(out: &mut String, prefix: &str, body: &str) {
    out.push_str(prefix);
    out.push_str(body);
    out.push('\n');
}

struct ResolvedFileEdit {
    full_updated_source: String,
    spanning_old_text: String,
    spanning_new_text: String,
}

fn apply_hunks_four_stage(
    path: &str,
    original: &str,
    hunks: &[UpdateHunk],
) -> Result<ResolvedFileEdit, V4aError> {
    let eol = if original.contains("\r\n") {
        "\r\n"
    } else {
        "\n"
    };
    let (orig_slices, orig_trailing_nl) = split_logical_lines(original);
    let orig_lines: Vec<String> = orig_slices.into_iter().map(str::to_string).collect();
    let mut working = orig_lines.clone();

    let mut orig_cursor = 0_usize;
    let mut line_delta: isize = 0;
    let mut first_orig_start: Option<usize> = None;
    let mut last_orig_end = 0_usize;

    for hunk in hunks {
        let old_pattern: Vec<&str> = hunk
            .lines
            .iter()
            .filter_map(|hl| match hl {
                HunkLine::Context(s) | HunkLine::Delete(s) => Some(s.as_str()),
                HunkLine::Insert(_) => None,
            })
            .collect();

        let (work_idx, _stage) = find_unique_hunk_position(
            path,
            &working,
            &old_pattern,
            hunk.header_context.as_deref(),
            hunk.is_eof_anchored,
            apply_signed_offset(orig_cursor, line_delta),
        )?;

        let orig_start = apply_signed_offset(work_idx, -line_delta);
        let orig_end = orig_start.saturating_add(old_pattern.len());
        first_orig_start.get_or_insert(orig_start);
        last_orig_end = last_orig_end.max(orig_end);

        // Context lines keep the file's own whitespace, so fuzzy matching adds no format noise.
        let mut replacement = Vec::with_capacity(hunk.lines.len());
        let mut old_offset = 0_usize;
        for hl in &hunk.lines {
            match hl {
                HunkLine::Context(fallback) => {
                    replacement.push(
                        working
                            .get(work_idx + old_offset)
                            .cloned()
                            .unwrap_or_else(|| fallback.clone()),
                    );
                    old_offset += 1;
                }
                HunkLine::Delete(_) => old_offset += 1,
                HunkLine::Insert(added) => replacement.push(added.clone()),
            }
        }
        let (old_len, new_len) = (old_pattern.len(), replacement.len());
        working.splice(work_idx..work_idx + old_len, replacement);
        orig_cursor = orig_end;
        line_delta = line_delta
            .saturating_add(isize::try_from(new_len).unwrap_or(0))
            .saturating_sub(isize::try_from(old_len).unwrap_or(0));
    }

    let keep_trailing_nl = orig_trailing_nl || (original.is_empty() && !working.is_empty());
    let full_updated_source = join_lines(&working, eol, keep_trailing_nl);

    let span_start = first_orig_start.unwrap_or(0);
    let span_orig_end = last_orig_end.min(orig_lines.len());
    let span_work_end = apply_signed_offset(span_orig_end, line_delta).min(working.len());
    let at_eof = span_orig_end == orig_lines.len();
    let mut spanning_old_text = join_lines(
        &orig_lines[span_start..span_orig_end],
        eol,
        at_eof && orig_trailing_nl,
    );
    let mut spanning_new_text = join_lines(
        &working[span_start.min(span_work_end)..span_work_end],
        eol,
        at_eof && keep_trailing_nl,
    );

    // An Edit replaces the first occurrence of old_text; if the span text also occurs
    // elsewhere (or is empty), replace the whole file instead of guessing.
    if spanning_old_text.is_empty() || original.matches(spanning_old_text.as_str()).count() != 1 {
        spanning_old_text = original.to_string();
        spanning_new_text = full_updated_source.clone();
    }

    Ok(ResolvedFileEdit {
        full_updated_source,
        spanning_old_text,
        spanning_new_text,
    })
}

fn find_unique_hunk_position(
    path: &str,
    file_lines: &[String],
    old_pattern: &[&str],
    header_context: Option<&str>,
    is_eof_anchored: bool,
    cursor_start: usize,
) -> Result<(usize, MatchStage), V4aError> {
    let mismatch = || V4aError::ContextMismatch {
        path: path.to_string(),
    };
    let ambiguous = |count: usize| V4aError::AmbiguousContext {
        path: path.to_string(),
        match_count: count,
    };
    let header = header_context.map(str::trim).filter(|s| !s.is_empty());

    if old_pattern.is_empty() {
        if is_eof_anchored {
            return Ok((file_lines.len(), MatchStage::Exact));
        }
        if file_lines.is_empty() {
            return Ok((0, MatchStage::Exact));
        }
        let hdr = header.ok_or_else(mismatch)?;
        let hits: Vec<usize> = file_lines
            .iter()
            .enumerate()
            .skip(cursor_start)
            .filter_map(|(i, line)| line.contains(hdr).then_some(i + 1))
            .collect();
        return match hits.as_slice() {
            [single] => Ok((*single, MatchStage::OuterTrim)),
            [] => Err(mismatch()),
            many => Err(ambiguous(many.len())),
        };
    }
    if old_pattern.len() > file_lines.len() {
        return Err(mismatch());
    }

    let narrowed_start = header
        .and_then(|hdr| {
            file_lines
                .iter()
                .enumerate()
                .skip(cursor_start)
                .find_map(|(i, l)| l.contains(hdr).then_some(i))
        })
        .unwrap_or(cursor_start);
    let last_start = file_lines.len() - old_pattern.len();
    let stages = [
        MatchStage::Exact,
        MatchStage::RightTrim,
        MatchStage::OuterTrim,
        MatchStage::UnicodeNormalized,
    ];

    for search_base in [narrowed_start, cursor_start] {
        for stage in stages {
            if is_eof_anchored {
                if last_start >= search_base
                    && window_matches(&file_lines[last_start..], old_pattern, stage)
                {
                    return Ok((last_start, stage));
                }
                continue;
            }
            if search_base > last_start {
                continue;
            }
            let hits: Vec<usize> = (search_base..=last_start)
                .filter(|&c| {
                    window_matches(&file_lines[c..c + old_pattern.len()], old_pattern, stage)
                })
                .collect();
            match hits.as_slice() {
                [unique] => return Ok((*unique, stage)),
                [] => {}
                many => return Err(ambiguous(many.len())),
            }
        }
        if narrowed_start == cursor_start {
            break;
        }
    }
    Err(mismatch())
}

fn window_matches(window: &[String], pattern: &[&str], stage: MatchStage) -> bool {
    window
        .iter()
        .zip(pattern)
        .all(|(disk, pat)| lines_equal_at_stage(disk, pat, stage))
}

fn lines_equal_at_stage(a: &str, b: &str, stage: MatchStage) -> bool {
    match stage {
        MatchStage::Exact => a == b,
        MatchStage::RightTrim => a.trim_end() == b.trim_end(),
        MatchStage::OuterTrim => a.trim() == b.trim(),
        MatchStage::UnicodeNormalized => {
            normalize_unicode_punct(a.trim()) == normalize_unicode_punct(b.trim())
        }
    }
}

fn normalize_unicode_punct(s: &str) -> String {
    s.chars()
        .map(|ch| match ch {
            '\u{2018}' | '\u{2019}' | '\u{201A}' | '\u{201B}' => '\'',
            '\u{201C}' | '\u{201D}' | '\u{201E}' | '\u{201F}' => '"',
            '\u{2013}' | '\u{2014}' | '\u{2212}' => '-',
            '\u{00A0}' => ' ',
            other => other,
        })
        .collect()
}

fn append_encoded_edit_hunk(out: &mut String, old_text: &str, new_text: &str) {
    let (old_lines, _) = split_logical_lines(old_text);
    let (new_lines, _) = split_logical_lines(new_text);
    let prefix = old_lines
        .iter()
        .zip(&new_lines)
        .take_while(|(a, b)| a == b)
        .count();
    let suffix = old_lines[prefix..]
        .iter()
        .rev()
        .zip(new_lines[prefix..].iter().rev())
        .take_while(|(a, b)| a == b)
        .count();

    out.push_str("@@\n");
    for line in &old_lines[..prefix] {
        push_line(out, " ", line);
    }
    for line in &old_lines[prefix..old_lines.len() - suffix] {
        push_line(out, "-", line);
    }
    for line in &new_lines[prefix..new_lines.len() - suffix] {
        push_line(out, "+", line);
    }
    for line in &old_lines[old_lines.len() - suffix..] {
        push_line(out, " ", line);
    }
}

fn hunk_to_old_new_strings(hunk: &UpdateHunk) -> (String, String) {
    let mut old_lines = Vec::new();
    let mut new_lines = Vec::new();
    for hl in &hunk.lines {
        match hl {
            HunkLine::Context(s) => {
                old_lines.push(s.as_str());
                new_lines.push(s.as_str());
            }
            HunkLine::Delete(s) => old_lines.push(s.as_str()),
            HunkLine::Insert(s) => new_lines.push(s.as_str()),
        }
    }
    (old_lines.join("\n"), new_lines.join("\n"))
}

fn split_logical_lines(text: &str) -> (Vec<&str>, bool) {
    if text.is_empty() {
        return (Vec::new(), false);
    }
    let body = text.strip_suffix('\n').unwrap_or(text);
    let lines = body
        .split('\n')
        .map(|l| l.strip_suffix('\r').unwrap_or(l))
        .collect();
    (lines, text.ends_with('\n'))
}

fn join_lines(lines: &[String], eol: &str, trailing_eol: bool) -> String {
    if lines.is_empty() {
        return String::new();
    }
    let mut joined = lines.join(eol);
    if trailing_eol {
        joined.push_str(eol);
    }
    joined
}

fn apply_signed_offset(base: usize, delta: isize) -> usize {
    if delta >= 0 {
        base.saturating_add(delta.unsigned_abs())
    } else {
        base.saturating_sub(delta.unsigned_abs())
    }
}

pub(crate) fn strip_optional_markdown_fence(raw: &str) -> &str {
    let Some(after_open) = raw.strip_prefix("```") else {
        return raw;
    };
    let Some(nl_pos) = after_open.find('\n') else {
        return raw;
    };
    let inner = &after_open[nl_pos + 1..];
    inner
        .trim_end()
        .strip_suffix("```")
        .map_or(inner, str::trim_end)
}
