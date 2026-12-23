# Pareto Harness Algorithms and Benchmarks

This document describes the five opt-in Pareto harness algorithms added on top of OMK `3.1.1`, their canonical thresholds, the optional `omk-tui-ide` plugin boundary, the local deterministic micro-benchmark results, and the owner-gated npm namespace cleanup runbook.

All five algorithms remain opt-in (`OMK_PARETO_HARNESS=1` or individual flags) so G0 flag-off sessions stay byte-identical. `OMK_PARETO_HARNESS=1` expands its nine sub-flags in `omk doctor harness`.

## Canonical Defaults

Coding-agent runtime modules import these constants from `packages/coding-agent/src/core/harness-loop/defaults.ts`. `packages/adaptorch-wpl/src/coupling-gate.ts` independently exports `MAX_PARALLEL_WRITE_COUPLING = 0.25` to keep the WPL package decoupled from coding-agent.

| Module | Parameter | Default | Purpose |
| --- | --- | --- | --- |
| `harness-loop/stall-evaluator.ts` | `EDIT_THRASH_THRESHOLD` | `0.50` (4-turn window) | Flags repeated edits to the same hunks. |
| `harness-loop/stall-evaluator.ts` | `VERIFY_STALL_ESCALATE_K` | `2` | Reports a stall after 2 identical failures of one check. |
| `harness-loop/stall-evaluator.ts` | `VERIFY_STALL_RACE_K` | `3` | Triggers Best-of-2 cross-family worktree racing on hard stalls. |
| `tool-morphing/cross-provider-handoff.ts` | `HANDOFF_PACKET_MAX_TOKENS` | `1800` | Caps cross-provider handoff state packets to avoid cold prefill. |
| `omk-adaptorch-wpl/coupling-gate.ts` | `MAX_PARALLEL_WRITE_COUPLING` | `0.25` | Downgrades coupled parallel write lanes to sequential execution. |
| `goal-verify/autoconfig-two-stage.ts` | `STAGE1_FAST_CHECK_TIMEOUT_MS` | `15000` | Bounds intermediate Stage-1 related-test runs to 15 seconds. |
| `compaction/aged-result-folding.ts` | `AGED_RESULT_MIN_REQUESTS` | `10` | Requests that must have carried a tool result before it may be folded. |
| `compaction/aged-result-folding.ts` | `AGED_RESULT_MIN_SAVED_TOKENS` | `256` | Smaller savings are not worth a placeholder. |
| `compaction/aged-result-folding.ts` | `AGED_RESULT_MIN_TOKENS_FOR_THINKING` | `10000` | What a fold must remove on models where it also loses thinking. |
| `tools/bash.ts` | `SHELL_RESULT_MAX_BYTES` | `3072` | Shows the start and end of longer `bash` output and keeps the rest in a `0600` temp file. |

## Algorithms

### 1. Model-Family Tool Morphing and Cross-Provider State Handoff

`omk-protocol` defines `CanonicalPatchIR` (`packages/protocol/src/canonical-patch-ir.ts`) with `replace`, `create`, `delete`, and `rename` operations, rejecting absolute, `~/`, parent-traversal, and `.git/` paths. The coding-agent adapter (`packages/coding-agent/src/core/tool-morphing/`) executes multi-operation patches atomically with snapshot rollback and maps each model family to its native edit syntax via `SessionTurnAdmission.fitTools` (`pareto-session-bridge.ts`):

- `codex` (`openai-codex`, GPT-5/6/o-series): V4A `apply_patch` unified patch blocks (including `*** Move to:` and `*** End of File`).
- `claude-glm-kimi` (`anthropic`, GLM, Kimi): `str_replace(path, old_string, new_string, start_line?)` with line-anchor disambiguation.
- `qwen-deepseek` (Qwen, DeepSeek, local Ollama/vLLM/GGUF): `SEARCH/REPLACE` fence blocks with staged and block-boundary fuzzy indentation repair.

The system prompt lists the family's edit tool in place of `edit`, with its syntax.

When switching across providers or families in `AgentSession.setModel`, `applyParetoModelSwitch` compiles a deterministic state packet (`<= 1,800` tokens) carrying goal invariants, `git diff --stat`, failed attempt digests, and top stderr frames instead of replaying raw history.

### 2. Stall-Entropy Auto-Escalation Loop

`packages/coding-agent/src/core/harness-loop/` evaluates three deterministic signals without extra LLM calls:

1. `EditThrashIndex >= 0.50` across a 4-turn window (tracking hunks across `edit`, `str_replace`, and `apply_patch`).
2. `VerifyStallCount >= 2` failures of the same check with the same normalized signature (`SHA-256` of top 5 error frames with hex addresses, timestamps and run times masked). A check is a test, build, lint or type-check command whose exit status the `bash` call returns; searches, other commands and pipelines that end in a filter such as `| tail` are not evidence. A pass of that check, a new user prompt, a model change or tree navigation clears it.
3. `PatchParseFailureStreak >= 2` consecutive syntax or tool-format failures.

Each stall escalates once, on the turn that shows it; a cancelled turn records and sends nothing.

On a stall the model gets one short notice naming what is stuck, and `StallEscalationController` emits an `omk:harness:escalation` event with the escalation target (`OMK_ESCALATION_MODEL`) and a State Handoff Packet. OMK does not switch models itself; a host or extension that listens to the event can. The controller returns to the worker model once the check passes, its failure changes, or after 2 turns. At `VerifyStallCount >= 3` it calls the `onWorktreeRace` hook, which an SDK host supplies for Best-of-2 cross-family worktree racing.

### 3. Zero-Config 2-Stage `/goal verify` and AST Anti-Reward-Hacking Gate

- `/goal verify --auto` infers verification commands from `package.json`, `pyproject.toml`, or `Cargo.toml` (`inferVerifyConfig`).
- `planTwoStageVerification` traces reverse static imports (including Python relative dot imports and Cargo multi-filter commands) from the files git reports as changed, to run only related tests in Stage-1 (`<= 15 s`), then runs Stage-2 full verification when Stage-1 passes (`runGoalTwoStageCheck` wired inside `GoalAcceptance.check`).
- `auditGitWorkspaceForRewardHacking` scans modified and untracked files across JS/TS, Python, Rust, and Go without adding runtime dependencies, skipping comments, strings, escaped template backticks, JS regex literals, and Rust lifetimes. When `OMK_GOAL_AST_AUDIT=1` (or `OMK_PARETO_HARNESS=1`), `GoalAcceptance` rejects completion on per-file test assertion drops, skip/only/todo/xfail/ignore markers, empty `catch`/`except: pass`/`except: ...` blocks, or `exit(0)`/`exit()` calls with `file:line` feedback. It compares the whole repository that holds the working directory with `HEAD` and follows renames; a test renamed out of the suite counts as deleted. When git cannot report the changes (outside a repository, on an orphan branch, or on an unreadable file), completion is rejected. In a repository without commits, every file is new.

### 4. Core-4 Lazy Schema and Aged-Result Folding

- `OMK_CORE4_LAZY_SCHEMA` leaves MCP tool schemas out of a request until the model loads their server with `tool_search` (`withoutUnloadedTools` in `tool-search.ts`, applied in `SessionTurnAdmission.fitTools`). `tool_search` comes with the flag and names the connected servers in its description. Every other tool is always sent, because nothing could load it later: built-in and extension tools, tools the task contract requires, and MCP tools when `OMK_TOOL_SEARCH=0`. Loading a server changes the tool list, which a provider bills as a new prompt prefix, so the saving is largest when a session needs few of its servers. The rest of the system prompt is the same with and without the flag.
- `aged-result-folding.ts` (`OMK_TIERED_COMPACTION`) replaces old `read`, `bash`, `grep`, `find` and `ls` results, which the model can get again, with a one-line placeholder. A provider bills an unchanged prompt prefix at about a tenth of the input price, so removing a result from the middle bills everything behind it in full once more. The folder therefore waits until carrying the old results has cost as much as that rewrite (the ski-rental rule, priced with the model's own cache prices), then folds the batch with the best balance. When the provider cache has expired it folds everything old at once. A placeholder never changes after it was sent, and results that a compaction kept age from that compaction.

  It replaced a four-tier classifier that rewrote the history almost every turn. Replayed over 388 recorded session segments (29,654 requests of one operator with another agent, its shell and read tools mapped to `bash` and `read`, Claude prices, tokens estimated as characters / 4), folding plus the `bash` limit cut the input bill by 42.1%, or 38.0% after charging one extra request for every hidden line that a later call quoted. On models that bind thinking to its prefix the figures are 22.9% and 19.7%. The transcripts are private, so this replay cannot be repeated from the repository. It also keeps each recorded trajectory fixed and does not show how a model would have acted on the shorter context.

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

Measured on `2026-12-14` (`schemaVersion: omk.local-pareto-bench.v2`, Node `v26.12.1`, 7 alternating runs, `0` errors; limiter is single-threaded V8 execution):

- Cross-provider handoff packet (`applyCrossProviderHandoffOnModelSwitch` over 49 real multi-turn messages): `45,011` measured raw history tokens to `236` tokens (`99.48%` reduction, `<= 1,800` budget, median `4.332 ms`, range `3.954-7.938 ms`).
- AST Anti-Reward-Hacking 16-case multi-language corpus (JS/TS, Python, Rust, Go): precision `1.0000` and recall `1.0000` (`8` TP, `0` FP, `8` TN, `0` FN; median `0.208 ms`, range `0.088-2.109 ms`).
- Coupling gate and stall decision: `0` errors (median `0.112 ms`, range `0.091-0.654 ms`).

Measured on `2026-12-23` (`schemaVersion: omk.local-pareto-bench.v3`, 7 runs, `0` errors):

- First request with 4 core tools and 16 MCP tools of one server each: `3,097` tokens (`725` prompt + `2,372` schemas) to `1,156` tokens (`772` prompt + `384` schemas with `tool_search`), a `62.67%` reduction before any server is loaded.
- Aged-result folding: folds `86,047` bytes of the 49-message fixture (median `0.085 ms`, range `0.062-0.864 ms`).

Claim boundary: these figures are self-measured deterministic local harness checks. Live LLM Terminal-Bench 4.1 or SWE-bench Lite comparisons require an owner-funded API run with an explicit dollar cap. Once live paired manifests are captured, export `uvx harnesstax` JSONL logs and render the white-and-navy Pareto SVG chart with:

```bash
node scripts/bench/harnesstax-pareto.mjs --export-harnesstax <manifest.json> --out harnesstax.jsonl
node scripts/bench/harnesstax-pareto.mjs --chart <manifest.json> --out pareto.svg
```

## Runtime Entry and Legacy npm Namespace Cleanup

- Standalone binary install (`curl -fsSL https://github.com/dmae97/omk/releases/latest/download/install.sh | sh`) requires no local Node.js runtime and verifies release `SHA256SUMS` fail-closed.
- Published npm packages declare `engines.node >= 22.19.0` because repository verification scripts rely on Node 22.19 strip-types and `import.meta.main`; users on Node 20 LTS can use the standalone binary installer directly.
- Read-only `npm view` audit (`2026-12-14`) showed `open-multi-agent-kit@3.1.1` is current, `oh-my-kimichan@1.0.0` points its deprecation text to `@oh-my-kimi/cli`, and both `@oh-my-kimi/cli@1.1.18` and `@dmae97/omk-jailbreak-v6@6.2.0` remain undeprecated. Owners can preview and apply deprecations with `scripts/deprecate-legacy-npm.sh` (`--dry-run` by default, `--execute` with owner approval, Bash 3.2 compatible).
