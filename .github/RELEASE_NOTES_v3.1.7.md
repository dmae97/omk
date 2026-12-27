# OMK v3.1.7

Patch release on top of OMK 3.1.6. It strengthens verification AST soundness with incremental caching and dependency-graph test selection, speeds up extension startup and hardens the tmux status rail, and brings Claude Sonnet 5.6 / Opus 5.6 catalog updates alongside native provider streaming improvements.

## Highlights

- **Verification soundness, incremental cache, and test graph (`native/omk-verify`, `packages/coding-agent`).**
  - Adds pure constant, reflexive, and `.not.` polarity tautology evaluation across TypeScript, Python, and Rust, plus dead-branch (`if (false)`, `if False:`, `if false`) and `#[cfg(any())]` handling.
  - Closes Rust/TypeScript anti-reward scanner parity gaps and switches diff comparison to multiset violation fingerprinting so swapping one violation for another cannot bypass the gate.
  - Reuses tree-sitter parsers via `ParserPool` and skips reparsing unchanged files with SHA-256 cached AST metrics in `native/omk-verify`.
  - Upgrades reverse-import test discovery to a multi-language BFS blueprint graph supporting dynamic JS/TS `import()`, Rust `crate::`/`super::`/`self::`/`mod` resolution, and hop-distance ranking.
- **TUI and extension startup hardening (`packages/coding-agent`).**
  - Writes the tmux status rail frame under `XDG_RUNTIME_DIR` when usable (#643), tolerates main-process event-loop stalls without closing a live pane, and cleans up the rail directory when the owner exits abruptly.
  - Speeds up extension startup and batch-scoped local helper cache reloads while preserving fresh reloads on edited files.
- **Provider and model updates (`packages/ai`, `native/omk-ai`, `native/omk-providers`).**
  - Adds Claude Sonnet 5.6 and Opus 5.6 catalog entries, pricing, and compaction fallback (#645), plus Anthropic and Bedrock thinking and temperature compatibility updates.
  - Adds the native `omk-ai` stream client, cross-provider handoff packet, and Debug secret redaction (#633, #640), removes the 30 s total stream timeout in `omk-providers` (#634), and adds Google/Chat Completions streaming, bounded Google SSE buffering, thought-signature handling, K1 retry/cost parity, and multi-provider CLI routing (#635, #636, #641, #642).

All eight public npm packages move to `3.1.7` in lockstep. See the [coding-agent changelog](../packages/coding-agent/CHANGELOG.md#317---2026-12-27) for details.
