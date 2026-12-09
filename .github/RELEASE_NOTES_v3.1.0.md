# OMK v3.1.0

Intentional minor feature release on top of OMK 3.0.7. It adds remote Streamable HTTP MCP server support, lazy first-frame hydration for large interactive sessions, global-only declarative `harnessFlags` configuration in `settings.json`, a multi-session fleet token reservation fix, an opt-in React Flow progress diagram with clean Working loader ownership, optimistic repo sidebar drag UX, and expanded opt-in harness guards and `omk doctor harness` while keeping backward compatibility and G0 flag-off defaults unchanged.

## Highlights

- **Remote Streamable HTTP MCP transport (#610)**:
  - Adds `McpHttpTransport` and pure boundary helpers (`http-framing.ts`) using Node built-in `fetch` with zero new dependencies.
  - Supports `url` and `headers` entries in `mcp.json`, JSON and `text/event-stream` SSE responses, `Mcp-Session-Id` propagation, and best-effort `DELETE` teardown on close.
  - Enforces `http:`/`https:` scheme validation, redirect and embedded-credential refusal, CRLF header rejection, a 16 MiB response cap, no parent environment expansion in project `.omk/mcp.json` configs, and query/header-value redaction in `loadMcpInventory`.
- **Large-session lazy first-frame hydration (#611, issue #104)**:
  - Extracts `InteractiveMode.renderSessionContext` into `hydrateSessionContextToChat` and wraps settled historical messages, completed tools, and custom entries in `LazyChatComponent`.
  - Keeps unmatched pending tool calls and editor history eager, preserves byte-identical `renderAll()` output, and reduces initial hydration plus first-frame render from 354.9ms to 65.9ms in the 3,572-turn (100k-line) benchmark while skipping allocation for 97.4% of off-screen children.
- **Global-only declarative `harnessFlags` in `settings.json` (#612)**:
  - Adds `HARNESS_FLAG_SPECS`, `parseHarnessFlagsSettings`, `resolveHarnessFlagEnv`, and `applyGlobalHarnessFlagsToEnv` (`harness-flag-settings.ts`) for all 11 opt-in harness flags introduced in v3.0.6, plus extended flag parity (`harness-flag-extended.ts`) for `readDedup`, `editOscillationGuard`, `toolCircuitBreaker`, `toolResultBudget`, and `progressDiagram`.
  - Exposes global-only `SettingsManager.getHarnessFlags()` / `setHarnessFlags()` applied at CLI boot with strict precedence (`explicit env > global ~/.omk/agent/settings.json > default off`), ignoring project `.omk/settings.json` and leaving `process.env` and G0 defaults untouched when unset.
- **Multi-session fleet token reservation fix (#609)**:
  - Updates `computeUnifiedSessionQuota` (`multi-session-resource-ledger.ts`) to subtract both spent tokens (`summary.totalTokensUsed`) and peers' active reservations (`tokenBudgetCap`) inside the existing lock, preventing two processes from double-reserving the same `OMK_FLEET_MAX_TOKENS` budget.
  - Rethrows lease-write failures in `SessionFleetCoordinator` when limits are active while retaining the `< Number.MAX_SAFE_INTEGER` guard for unlimited runs.
- **Live React Flow progress diagram, Working ownership, drag UX, and opt-in harness advancement (#615)**:
  - Adds opt-in `OMK_PROGRESS_DIAGRAM=1|compact` (`progress-diagram*.ts`) and `/diagram` with a width-aware persistent widget (`ProgressDiagramSurface`) that owns Working visibility while active (carrying `esc interrupt` in the diagram footer), falls back automatically to single-line compact flow under 50 columns, restores `Working...` immediately on `/diagram off` or mid-turn reset, preserves non-working compaction/retry loaders in `InteractiveMode.setWorkingVisible`, and freezes scrolled-off `OmkStatusHeaderComponent` lines on `invalidate()`.
  - Adds boxed `/plan` stage flow, optimistic left repo sidebar drag-resize/selection/cross-border drop UX (`files-sidebar-drag.ts`), and non-blocking WSL2 clipboard support (`clipboard.ts`).
  - Adds opt-in `OMK_READ_DEDUP`, `OMK_EDIT_OSCILLATION_GUARD`, `OMK_TOOL_CIRCUIT_BREAKER`, `OMK_TOOL_RESULT_BUDGET`, expanded frontier/prompt-preset profiles, and the `omk doctor harness` CLI while preserving default-off G0 parity.

All eight public npm packages move to `3.1.0` in lockstep. See the [coding-agent changelog](../packages/coding-agent/CHANGELOG.md#310---2026-12-09) for full details.
