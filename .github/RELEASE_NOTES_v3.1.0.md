# OMK v3.1.0

Intentional minor feature release on top of OMK 3.0.7. It adds remote Streamable HTTP MCP server support, lazy first-frame hydration for large interactive sessions, global-only declarative `harnessFlags` configuration in `settings.json`, and a multi-session fleet token reservation fix while keeping backward compatibility and G0 flag-off defaults unchanged.

## Highlights

- **Remote Streamable HTTP MCP transport (#610)**:
  - Adds `McpHttpTransport` and pure boundary helpers (`http-framing.ts`) using Node built-in `fetch` with zero new dependencies.
  - Supports `url` and `headers` entries in `mcp.json`, JSON and `text/event-stream` SSE responses, `Mcp-Session-Id` propagation, and best-effort `DELETE` teardown on close.
  - Enforces `http:`/`https:` scheme validation, redirect and embedded-credential refusal, CRLF header rejection, a 16 MiB response cap, no parent environment expansion in project `.omk/mcp.json` configs, and query/header-value redaction in `loadMcpInventory`.
- **Large-session lazy first-frame hydration (#611, issue #104)**:
  - Extracts `InteractiveMode.renderSessionContext` into `hydrateSessionContextToChat` and wraps settled historical messages, completed tools, and custom entries in `LazyChatComponent`.
  - Keeps unmatched pending tool calls and editor history eager, preserves byte-identical `renderAll()` output, and reduces initial hydration plus first-frame render from 354.9ms to 65.9ms in the 3,572-turn (100k-line) benchmark while skipping allocation for 97.4% of off-screen children.
- **Global-only declarative `harnessFlags` in `settings.json` (#612)**:
  - Adds `HARNESS_FLAG_SPECS`, `parseHarnessFlagsSettings`, `resolveHarnessFlagEnv`, and `applyGlobalHarnessFlagsToEnv` (`harness-flag-settings.ts`) for all 11 opt-in harness flags introduced in v3.0.6.
  - Exposes global-only `SettingsManager.getHarnessFlags()` / `setHarnessFlags()` applied at CLI boot with strict precedence (`explicit env > global ~/.omk/agent/settings.json > default off`), ignoring project `.omk/settings.json` and leaving `process.env` and G0 defaults untouched when unset.
- **Multi-session fleet token reservation fix (#609)**:
  - Updates `computeUnifiedSessionQuota` (`multi-session-resource-ledger.ts`) to subtract both spent tokens (`summary.totalTokensUsed`) and peers' active reservations (`tokenBudgetCap`) inside the existing lock, preventing two processes from double-reserving the same `OMK_FLEET_MAX_TOKENS` budget.
  - Rethrows lease-write failures in `SessionFleetCoordinator` when limits are active while retaining the `< Number.MAX_SAFE_INTEGER` guard for unlimited runs.

All eight public npm packages move to `3.1.0` in lockstep. See the [coding-agent changelog](../packages/coding-agent/CHANGELOG.md#310---2026-12-08) for full details.
