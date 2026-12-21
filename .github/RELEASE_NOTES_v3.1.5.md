# OMK v3.1.5

Patch release on top of OMK 3.1.4. It fixes tmux startup noise and first-frame border wrapping when the optional status-rail pane splits, isolates the tmux E2E test socket directory, keeps Anthropic settled-turn user-text block bytes stable for prompt cache hits, hardens OS sandbox ancestor and git-control-area integrity, adds native Rust `omk-harness` and `omk-verify` gates, and patches three production npm audit advisories. Flag-off G0 sessions stay unchanged. No breaking changes.

## Highlights

- **tmux and MCP startup fixes (`packages/coding-agent`).**
  - Suppresses errorless `idle` MCP server startup warnings in `cli/mcp-attach.ts` while continuing to report `idle` states with errors.
  - Adds `TmuxStatusRail.waitForInitialResize(timeoutMs = 150)` and awaits it before `this.ui.start()` in `modes/interactive/interactive-mode.ts` so the first rendered frame matches the post-split tmux pane width instead of wrapping across scrollback.
  - Isolates `TMUX_TMPDIR` to a private `0700` temp directory inside `test/tmux-status-rail.test.ts` so the real-tmux E2E test runs cleanly in restricted environments.
- **Native Rust gates and prompt-cache stability (`native/`, `packages/ai`).**
  - Adds the native Rust `omk-harness` tool-result interceptor (#630) and `omk-verify` lock snapshot and AST audit gate (#632).
  - Keeps Anthropic settled-turn user-text block bytes stable in `packages/ai` with matching block-form handling in `omk-providers` (#628), and enforces committed `Cargo.lock` without system-library crates.
- **Sandbox and dependency hardening.**
  - Pins protected sandbox ancestors against rename-away (#629) and fails bash runs when the git control area changes (#631).
  - Bumps three production dependencies to patched versions to clear npm audit findings (#627).

All eight public npm packages move to `3.1.5` in lockstep. See the [coding-agent changelog](../packages/coding-agent/CHANGELOG.md#315---2026-12-21) for details.
