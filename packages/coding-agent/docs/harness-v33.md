# Harness v3.2 / v3.3 Opt-In Safeguards and Context Algorithms

This guide documents the opt-in harness extensions and context/edit algorithms shipped in OMK `3.1.3`. Every capability stays off by default so G0 flag-off sessions stay byte-identical. Enable the integrated bundle with `OMK_HARNESS_V32=1` (or global `~/.omk/agent/settings.json` `harnessFlags.harnessV32: true`) and inspect active provenance with `omk doctor harness`.

## Opt-In Capabilities

| Flag | Module | Behavior |
| --- | --- | --- |
| `OMK_REPO_MAP` | `core/repo-map-pagerank.ts`, `core/repo-map-extension.ts` | Builds a workspace-confined symbol def/ref graph (TS/JS, Python, Rust, Go; skips symlinks and build dirs), ranks files via deterministic Personalized PageRank seeded on active files, and binary-searches an elided Markdown skeleton fitting `<= 1,500` tokens in the dynamic prompt tail. |
| `OMK_CONTEXT_FOLDING` | `core/context-folding.ts`, `core/context-folding-extension.ts` | Implements scoped sub-trajectory branch/fold/abort lifecycle (`MAX_FOLD_DEPTH=4`, `MAX_OPEN_BRANCHES=16`) and `/fold` command, collapsing exploratory tool turns into a SHA-256 receipt-signed summary (`<= 400` tokens) while preserving `pinned`, `system`, and active error invariants. |
| `OMK_HASHLINE_EDIT` | `core/hashline-edit.ts`, `core/hashline-edit-extension.ts` | Annotates `read` tool outputs with deterministic 4-hex-char content hashes (`L:hhhh\| ...`) and applies multi-hunk `replace`/`insert_after`/`delete` edits atomically bottom-up with bounded unique relocation (`+-12` lines), offset-locked range ends, EOL preservation, and fail-closed candidate diagnostics. |
| `OMK_L1_AFTER_EDIT` | `core/l1-after-edit-trigger.ts` | Injects lightweight language diagnostics and related-test hints after 2 edits or `> 40` changed lines across `edit`, `write`, `apply_patch`, and `str_replace`, filtering touched paths through workspace and `realpathSync` confinement before slicing or test lookup. |
| `OMK_GOAL_CRITIC` | `core/goal-verify/independent-critic.ts`, `goal-critic-gate.ts` | Audits settled `/goal` completions in a fresh context (objective, bounded git diff, verification receipt only) for up to 2 rounds and fails closed on schema drift, tool requests, aborted/error stops, or critical findings. |
| `OMK_WPL_TOOL_GUARD` | `core/wpl-pre-tool-guard-extension.ts`, `wpl-scope-paths.ts` | Enforces `allowed_paths`, `forbidden_globs`, `max_turns`, and `max_wall_sec` in `tool_call` before the OS sandbox using a quote-aware bash operator tokenizer and `apply_patch` `Move to:` inspection. |

## Always-On Reliability and Stream Hardening

- **Noisy CI tool-output normalization** (`core/tools/tool-output-compactor.ts`): strips extended ESC/backspace sequences, repetitive ISO-8601 CI timestamps on non-protected lines (preserving `ERROR`/`FAIL` timestamps, tables, and coverage rows), and collapses intermediate progress-bar frames with strict non-inflation fallback.
- **Streaming prompt-cache usage clamping and cycle safety** (`packages/ai`, `native/omk-providers/src/reducer.rs`): clamps negative/`NaN` provider usage fields, bounds `cacheWrite1h <= cacheWrite` across Node and Rust reducers with safe-`u64` validation, and guards circular tool schemas with `WeakSet` while preserving Rust/Node fixture parity.
- **Verified-receipt memory and lock snapshot confinement** (`core/verified-memory-admission.ts`, `core/rust-hotpath-bridge.ts`): rejects forged provenance, detects obfuscated prompt injections and credential keys (including `-`-terminated Google API keys), blocks intermediate symlink escapes, and normalizes workspace-relative lock paths (`./package.json` == `package.json`).

## Claim Boundary

These algorithms are self-measured on deterministic local test suites and synthetic fixtures (`omk eval` and Vitest/Cargo unit suites). OMK targets state-of-the-art quality as a CLI coding-agent harness; live LLM leaderboard leadership is not claimed without controlled same-model runs. See [Turn metrics and harness evaluation](metrics.md).
