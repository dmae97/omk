# OMK v3.1.9

Patch release on top of OMK 3.1.8. It adds opt-in adaptive reasoning effort selection (`EffortEngineV2`), opt-in cache-aware outbound token economy stages, multi-source subagent discovery with normalized OMK defaults and BM25F catalog search, a unified `OMK_HARNESS_PROFILE` / `settings.harnessFlags` bridge, and the lazy-loaded `/harness` inspection command. All new features stay off by default to preserve G0 session and request parity.

## Highlights

- **Opt-in adaptive effort engine (`packages/coding-agent`).**
  - Adds `OMK_EFFORT_ENGINE=v2` (`EffortEngineV2`) using canonical rung difficulty coordinates, smooth convex dual budget shadow pricing, asymmetric fast-escalation hysteresis with one emergency escalation credit on high surprise, and exact object-identity passthrough for prompt-cache stability.
  - Supports partial `thinkingLevelMap` model catalogs via `getSupportedThinkingLevels`, guards non-finite inputs, and clamps safety floors to the highest supported rung.
  - Adds `OMK_COMPACT_LOW_EFFORT=1` to clamp summarization thinking effort to `low` without pulling effort policy modules onto the cold compaction path.
- **Opt-in cache-aware token economy (`packages/coding-agent`).**
  - Adds `OMK_TOKEN_ECONOMY=1` with composable outbound-only stages: `OMK_CACHE_COST_GATE=1` (optimal right-to-left suffix-cut selection with sticky committed prefix and `WeakMap` token caching), `OMK_TRAJECTORY_DIET=1` (linear-time ANSI/log folding, mutation-aware redundant lookup elision, and segment-keyed resolved bash failure condensation), `OMK_GOAL_AWARE_SKIMMER=1` (identifier-splitting structural line skimmer with re-read markers), and `OMK_EPISODE_FOLDING=1` (monotonic ID capsules for closed exploration episodes).
  - Counts `toolCall` arguments and `thinking` blocks when estimating context pressure and suffix recompute cost, and avoids negative-saving or zero-saving prefix rewrites.
- **Multi-source subagent discovery, normalization, and search (`packages/coding-agent`).**
  - Discovers markdown subagent definitions across external, user, and nearest ancestor project directories with 1-level subdirectory recursion, body-derived descriptions, and strict `realpath` root containment checks that block symlink escapes.
  - Normalizes foreign tool names and model aliases to OMK defaults, enforces individual `write`/`edit` deny permissions, removes `bash` from read-only specs, fails closed on empty scoped tool lists, and forwards parent thinking level (`off` excluded) through `DefaultSubagentRunnerHost`.
  - Adds cached BM25F inverted-index catalog search (`manage_subagents` `discover` action) supporting English and Korean queries, plus `OMK_NATIVE_SUBAGENTS=auto` to stay dormant when an external `subagent` tool is registered.
- **Harness profile bridge and `/harness` command (`packages/coding-agent`).**
  - Adds `OMK_HARNESS_PROFILE` (`off` | `minimal` | `balanced` | `apex`) and `settings.harnessFlags` resolution with strict `process.env > settings.harnessFlags > profile preset` precedence and prototype-key guards.
  - Adds the opt-in, zero-tool, lazy-loaded `/harness` inspection command (enabled automatically when `OMK_HARNESS_PROFILE` is active or `OMK_HARNESS_COMMAND=1`; disabled with `OMK_HARNESS_COMMAND=0`) without modifying `HARNESS_FACTORIES` or the default extension inventory.

All eight public npm packages move to `3.1.9` in lockstep. See the [coding-agent changelog](../packages/coding-agent/CHANGELOG.md#319---2027-01-01) for details.
