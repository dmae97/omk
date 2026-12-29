# Pareto Harness Algorithms and Benchmarks

This document describes the five opt-in Pareto harness algorithms added on top of OMK `3.1.1`, their canonical thresholds, the optional `omk-tui-ide` plugin boundary, the local deterministic micro-benchmark results, and the owner-gated npm namespace cleanup runbook.

All five algorithms remain opt-in (`OMK_PARETO_HARNESS=1` or individual flags) so G0 flag-off sessions stay byte-identical. `OMK_PARETO_HARNESS=1` expands its nine sub-flags in `omk doctor harness`.

## Canonical Defaults

Coding-agent runtime modules import these constants from `packages/coding-agent/src/core/harness-loop/defaults.ts`. `packages/adaptorch-wpl/src/coupling-gate.ts` independently exports `MAX_PARALLEL_WRITE_COUPLING = 0.25` to keep the WPL package decoupled from coding-agent.

| Module | Parameter | Default | Purpose |
| --- | --- | --- | --- |
| `core4-lazy-schema.ts` | `INITIAL_PROMPT_BUDGET_TOKENS` | `1200` | Caps the initial Core-4 system prompt fixed prefix. |
| `harness-loop/stall-evaluator.ts` | `EDIT_THRASH_THRESHOLD` | `0.50` (4-turn window) | Flags repeated edits to the same hunks. |
| `harness-loop/stall-evaluator.ts` | `VERIFY_STALL_ESCALATE_K` | `2` | Promotes to an escalation model after 2 identical verify failures. |
| `harness-loop/stall-evaluator.ts` | `VERIFY_STALL_RACE_K` | `3` | Triggers Best-of-2 cross-family worktree racing on hard stalls. |
| `tool-morphing/cross-provider-handoff.ts` | `HANDOFF_PACKET_MAX_TOKENS` | `1800` | Caps cross-provider handoff state packets to avoid cold prefill. |
| `omk-adaptorch-wpl/coupling-gate.ts` | `MAX_PARALLEL_WRITE_COUPLING` | `0.25` | Downgrades coupled parallel write lanes to sequential execution. |
| `goal-verify/autoconfig-two-stage.ts` | `STAGE1_FAST_CHECK_TIMEOUT_MS` | `15000` | Bounds intermediate Stage-1 related-test runs to 15 seconds. |
| `tools/tier3-obs-spill.ts` | `TIER3_BULK_STDOUT_BYTES` | `3072` | Keeps at least 15 head + 25 tail lines, more while whole lines fit, and spills raw stdout to `0600` log files. |

## Algorithms

### 1. Model-Family Tool Morphing and Cross-Provider State Handoff

`omk-protocol` defines `CanonicalPatchIR` (`packages/protocol/src/canonical-patch-ir.ts`) with `replace`, `create`, `delete`, and `rename` operations, rejecting absolute, `~/`, parent-traversal, and `.git/` paths. The coding-agent adapter (`packages/coding-agent/src/core/tool-morphing/`) executes multi-operation patches atomically with snapshot rollback and maps each model family to its native edit syntax via `SessionTurnAdmission.fitTools` (`pareto-session-bridge.ts`):

- `codex` (`openai-codex`, GPT-5/6/o-series): V4A `apply_patch` unified patch blocks (including `*** Move to:` and `*** End of File`).
- `claude-glm-kimi` (`anthropic`, GLM, Kimi): `str_replace(path, old_string, new_string, start_line?)` with line-anchor disambiguation.
- `qwen-deepseek` (Qwen, DeepSeek, local Ollama/vLLM/GGUF): `SEARCH/REPLACE` fence blocks with staged and block-boundary fuzzy indentation repair.

When switching across providers or families in `AgentSession.setModel`, `applyParetoModelSwitch` compiles a deterministic state packet (`<= 1,800` tokens) carrying goal invariants, `git diff --stat`, failed attempt digests, and top stderr frames instead of replaying raw history.

### 2. Stall-Entropy Auto-Escalation Loop

`packages/coding-agent/src/core/harness-loop/` evaluates three deterministic signals without extra LLM calls:

1. `EditThrashIndex >= 0.50` across a 4-turn window (tracking hunks across `edit`, `str_replace`, and `apply_patch`).
2. `VerifyStallCount >= 2` consecutive identical normalized failure signatures (`SHA-256` of top 5 error frames with hex addresses and timestamps stripped). A passing check (`verifyExitCode === 0`) resets the streak immediately.
3. `PatchParseFailureStreak >= 2` consecutive syntax or tool-format failures.

`StallEscalationController` promotes from the live worker model to an escalation model for at most 2 turns via a State Handoff Packet (injected via `omk.sendUserMessage(..., { deliverAs: "steer" })`), and immediately returns to the worker model once the error signature changes, passes, or hits the turn cap. At `VerifyStallCount >= 3`, it triggers the Best-of-2 cross-family worktree race hook.

### 3. Zero-Config 2-Stage `/goal verify` and AST Anti-Reward-Hacking Gate

- `/goal verify --auto` infers verification commands from `package.json`, `pyproject.toml`, or `Cargo.toml` (`inferVerifyConfig`).
- `planTwoStageVerification` traces reverse static imports (including Python relative dot imports and Cargo multi-filter commands) from `git diff --name-only` to run only related tests in Stage-1 (`<= 15 s`), then runs Stage-2 full verification when Stage-1 passes (`runGoalTwoStageCheck` wired inside `GoalAcceptance.check`).
- `auditGitWorkspaceForRewardHacking` scans modified and untracked files across JS/TS, Python, Rust, and Go without adding runtime dependencies, skipping comments, strings, escaped template backticks, JS regex literals, and Rust lifetimes. When `OMK_GOAL_AST_AUDIT=1` (or `OMK_PARETO_HARNESS=1`), `GoalAcceptance` rejects completion on per-file test assertion drops, skip/only/todo/xfail/ignore markers, empty `catch`/`except: pass`/`except: ...` blocks, or `exit(0)`/`exit()` calls with `file:line` feedback.

### 4. Core-4 Lazy Schema and 4-Tier Typed Observation Compaction

- `core4-lazy-schema.ts` keeps the initial system prompt fixed prefix to `read`, `edit`/`apply_patch`/`str_replace`, `write`, and `bash` strictly under `1,200` tokens, compresses deferred MCP/subagent/skill/pstack capabilities into a 1-line index, filters outbound tool schemas in `SessionTurnAdmission.fitTools`, and preserves `AGENTS.md`, `appendSystemPrompt`, and `providerAppend` in the dynamic tail.
- `tiered-observation-compaction.ts` classifies messages into four tiers: `TIER_0_INVARIANT` (permanently pinned), `TIER_1_ACTIVE_FAILURE` (capped at `400` tokens, tombstoned only when a matching verification command class later passes), `TIER_2_SUPERSEDED_READ` (folded to `[Superseded by turn #N edit|read]` keyed by `(path, offset, limit)` so non-overlapping slice reads survive), and `TIER_3_BULK_STDOUT` (outputs over `3 KB` keep top 15 + bottom 25 lines and spill raw logs atomically to a per-UID `0700` directory under `<tmpdir>/omk-obs-<uid>/<sha256>.log` with mode `0600`, wired into `bash.ts` `OutputAccumulator`).

### 5. Coupling-Density Gate and Best-of-2 Worktree Racing

- `omk-adaptorch-wpl` exports `evaluateParallelWriteCoupling` (`packages/adaptorch-wpl/src/coupling-gate.ts`), computing $\rho = |E_{\text{shared}}| / |V|$ across workspace-internal imports and shared symbols (filtering out `node:*` stdlib and bare external packages). When $\rho \ge 0.25$, `subagent-coupling-gate.ts` downgrades parallel write batches to single-lane sequential execution inside `snapshotLaneLaunchInput` (wired via `subagent-lane-authority.ts`).
- `worktree-race.ts` gates Best-of-2 cross-family git worktree racing to hard stalls (`VerifyStallCount >= 3`), mirrors uncommitted tracked and untracked edits into detached race worktrees, selects the first passing lane (with `selectRaceWinner` preferring fewer diff lines, including newly created untracked files, when comparing completed outcomes), immediately reclaims every registered losing lane PGID via `reclaimProcessGroup`, and bounds read-only exploration summaries to `<= 300` tokens.

## Optional `omk-tui-ide` Plugin Boundary

`packages/coding-agent/src/modes/interactive/tui-ide-plugin.ts` groups the Ctrl+B files sidebar and the React Flow progress diagram behind `OMK_TUI_IDE_PLUGIN` and `OMK_MINIMAL_CLI`. Setting `OMK_TUI_IDE_PLUGIN=0` or `OMK_MINIMAL_CLI=1` boots OMK with zero sidebar or preview overlays and no mouse-routing hooks while keeping `/todos` and `Alt+T` active through `createLeanTodosOnlyController`.

## Reproducible Benchmarks and Claim Boundary

Run the deterministic local micro-benchmark against built `dist/` artifacts (7 alternating A/B runs per metric):

```bash
node scripts/bench/harnesstax-pareto.mjs --self-bench
```

Measured on `2026-12-14` (`schemaVersion: omk.local-pareto-bench.v2`, Node `v26.12.1`, 7 alternating runs, `0` errors; limiter is single-threaded V8 execution plus local tmpfs write for `TIER_3_BULK_STDOUT` spill):

- Turn-1 combined prompt + 20-tool outbound schemas (with `AGENTS.md` preserved in dynamic tail): `3,593` tokens (`1,209` prompt + `2,384` schemas) to `476` tokens (`238` prompt with tail + `238` Core-4 morphed schemas), an `86.75%` reduction. Fixed Core-4 prefix is `150` tokens (`<= 1,200` budget).
- Cross-provider handoff packet (`applyCrossProviderHandoffOnModelSwitch` over 49 real multi-turn messages): `45,011` measured raw history tokens to `236` tokens (`99.48%` reduction, `<= 1,800` budget, median `4.332 ms`, range `3.954-7.938 ms`).
- 4-Tier observation compaction: `19,840` bytes saved on the fixture trace (median `0.264 ms`, range `0.229-1.660 ms`).
- AST Anti-Reward-Hacking 16-case multi-language corpus (JS/TS, Python, Rust, Go): precision `1.0000` and recall `1.0000` (`8` TP, `0` FP, `8` TN, `0` FN; median `0.208 ms`, range `0.088-2.109 ms`).
- Coupling gate and stall decision: `0` errors (median `0.112 ms`, range `0.091-0.654 ms`).

Claim boundary: these figures are self-measured deterministic local harness checks. Live LLM Terminal-Bench 4.1 or SWE-bench Lite comparisons require an owner-funded API run with an explicit dollar cap. Once live paired manifests are captured, export `uvx harnesstax` JSONL logs and render the white-and-navy Pareto SVG chart with:

```bash
node scripts/bench/harnesstax-pareto.mjs --export-harnesstax <manifest.json> --out harnesstax.jsonl
node scripts/bench/harnesstax-pareto.mjs --chart <manifest.json> --out pareto.svg
```

## Runtime Entry and Legacy npm Namespace Cleanup

- Standalone binary install (`curl -fsSL https://github.com/dmae97/omk/releases/latest/download/install.sh | sh`) requires no local Node.js runtime and verifies release `SHA256SUMS` fail-closed.
- Published npm packages declare `engines.node >= 22.19.0` because repository verification scripts rely on Node 22.19 strip-types and `import.meta.main`; users on Node 20 LTS can use the standalone binary installer directly.
- Read-only `npm view` audit (`2026-12-14`) showed `open-multi-agent-kit@3.1.1` is current, `oh-my-kimichan@1.0.0` points its deprecation text to `@oh-my-kimi/cli`, and both `@oh-my-kimi/cli@1.1.18` and `@dmae97/omk-jailbreak-v6@6.2.0` remain undeprecated. Owners can preview and apply deprecations with `scripts/deprecate-legacy-npm.sh` (`--dry-run` by default, `--execute` with owner approval, Bash 3.2 compatible).
