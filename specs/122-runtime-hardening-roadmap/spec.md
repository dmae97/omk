# 122: Runtime hardening roadmap

Status: active. Owner: dmae97. Covers the five runtime weaknesses raised after the
3.0.1 docs and release cleanup. Each step ends in a gate that fails on regression.
"Measured" means observed in this repository on 2026-11-30. "Planned" means not built.

## Current state

| # | Area | Shipped and gated | Open |
| --- | --- | --- | --- |
| 1 | File-tool confinement and OS sandbox | write/edit canonicalize through realpath and refuse paths outside the workspace roots, `.git/hooks/**` and `.git/config` (`workspace-write-guard.ts`, `sandbox-boundary-hardening.test.ts`). bash `denyWrite` covers the same paths plus `.omk/settings.json`. Linux probe reports the AppArmor userns restriction with a fix. | No Landlock fallback. No Windows backend (enforce fails closed on win32 and points to WSL2). |
| 2 | `/goal verify` integrity and latency | `--lock <path>` and `--lock-tests` hash files at approval; a pass after a locked file changed is refused (`goal-locks.ts`, `goal-controller-acceptance.test.ts`). | Two-stage fast and full gate. Parallel read-only tool dispatch. `/goal revert`. Latency is not measured yet. |
| 3 | Node to Rust boundary, Pi removal | `pi-inventory --check` fails on any unreviewed change to Pi imports. Packages carry no core Pi manifest dependency (#572). Production `src/` imports no Pi package except the native clipboard addon (`pi-inventory.test.mjs`). K0 byte goldens for provider requests, RPC transcripts and seven sessions live in `native/omk-contract`. | K1 provider slices are replay-only. No Rust subsystem is the default runtime. |
| 4 | Compaction | Explicit user rules (`RULE:`, `MUST`, `규칙:` and so on) are re-injected verbatim with source digests after every summary (`knowledge-triage.ts`). The active `/goal` objective, round and approved check are re-added as a `goal_pin` message after every compaction (`goal-compaction-pin.ts`). | Context Budget V2 stays opt-in. No cache hit-rate metric in `omk stats`. The last failing check output is not pinned. |
| 5 | Install scripts and packaging | The shipped closure of the published packages runs two install scripts, both allowlisted with reasons: `@google/genai` (no-op echo) and `protobufjs` (version warning). `ssh2` and `cpu-features` arrive only through the gondolin example. `check:install-scripts` fails on any new one or on a stale entry. | README still says `--ignore-scripts`. Internal packages are still published separately. No three-OS clean-install release gate. |

## Decisions

- D1. The Rust migration replaces subsystems behind the existing `omk-protocol` and K0
  golden contract, one at a time, never the whole CLI. TUI and extension host stay in
  TypeScript. Order by blast radius and measurable gain: provider request building
  (K1, in progress), then the sandbox runner (bwrap/Landlock argv and policy
  decisions), then file search and patch, then the deterministic compaction parts
  (triage and pinning, not the LLM summary). A subsystem becomes default only after
  its golden fixtures match byte for byte and it ships behind a rollback switch.
- D2. Pi removal is a ratchet, not a rewrite. The remaining Pi references are test
  fixtures for legacy extension aliases and the clipboard addon. New production
  imports are refused by test; test fixtures may only shrink.
- D3. Pinning restates facts from sources the agent cannot rewrite: the user's session
  entries for rules, the durable goal journal plus the process-scoped approval for the
  goal. Never from the previous summary.
- D4. "Zero-script install" is defined over the shipped closure, measured from the
  lockfile, with an allowlist that must name a reason. The README flag is dropped only
  after the release smoke shows no script that changes the install.

## Roadmap

Each step is one PR with its gate.

| Step | Work | Exit predicate |
| --- | --- | --- |
| R1 | Landlock backend for Linux when bwrap cannot create user namespaces (kernel 5.13+, ABI probe). | Ubuntu 24.04 runner with the AppArmor restriction on: `omk doctor` green, sandbox escape suite passes under Landlock. |
| R2 | Windows backend: Job Object plus restricted token for bash, with the write/edit guard unchanged. | Windows CI runner: escape suite passes; enforce no longer fails closed on win32. |
| R3 | `/goal verify` two-stage gate: an optional fast command per settled turn, the approved full command only when the agent claims completion or the fast check passes. | Same 30-task subset: median wall time per goal down at least 20% at equal pass rate, measured with the benchmark checklist. |
| R4 | `omk stats` reports `prefix_hash_stable` and provider cache-read share per turn. | A fixture session with a cache-breaking extension shows the break turn. |
| R5 | Pin the last failing acceptance output tail (bounded) in `goal_pin`. | 20-compaction regression: objective, check and failure tail survive byte for byte. |
| R6 | Release smoke: clean Ubuntu 24.04, macOS and Windows runners run `npm install -g` without `--ignore-scripts` under `--foreground-scripts`, then `omk doctor` and a dummy-model `/goal verify` loop. | Release workflow blocks publish on failure; README drops `--ignore-scripts`. |
| R7 | Bundle internal packages into `open-multi-agent-kit`; publish only `omk-protocol` and the extension SDK. | One published version per release; `check:release-consistency` enforces it. |
| R8 | Sandbox runner in Rust (D1 second subsystem). | K0 goldens plus the escape suite pass on the Rust runner; rollback switch tested. |

## Not in scope

Rewriting the TUI or extension host in Rust. Replacing `@google/genai` or `protobufjs`
only to drop an allowlisted script that changes nothing.
