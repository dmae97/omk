<h1 align="center">OMK</h1>

<p align="center">
  Fail-closed CLI harness for coding agents: OS sandboxing, locked test verification gates, and git worktree isolation.
</p>

<p align="center">
  <a href="https://www.npmjs.com/package/open-multi-agent-kit"><img alt="npm version" src="https://img.shields.io/npm/v/open-multi-agent-kit?style=flat-square&label=npm" /></a>
  <a href="https://www.npmjs.com/package/open-multi-agent-kit"><img alt="npm downloads per month" src="https://img.shields.io/endpoint?url=https%3A%2F%2Fraw.githubusercontent.com%2Fdmae97%2Fomk%2Fbadges%2Fnpm-downloads.json&style=flat-square" /></a>
  <a href="https://github.com/dmae97/omk/releases/latest"><img alt="latest GitHub release" src="https://img.shields.io/github/v/release/dmae97/omk?style=flat-square&label=release" /></a>
  <a href="https://github.com/dmae97/omk/actions/workflows/ci.yml"><img alt="CI status" src="https://img.shields.io/github/actions/workflow/status/dmae97/omk/ci.yml?branch=main&style=flat-square&label=CI" /></a>
  <a href="https://github.com/dmae97/omk/stargazers"><img alt="GitHub stars" src="https://img.shields.io/github/stars/dmae97/omk?style=flat-square" /></a>
  <a href="LICENSE"><img alt="MIT license" src="https://img.shields.io/github/license/dmae97/omk?style=flat-square" /></a>
</p>

<h2 align="center">The test passed. OMK refused to finish.</h2>

<p align="center">
  Changing the expected answer gives exit 0. With <code>--lock-tests</code>, OMK allows
  the edit but refuses completion until the original test passes on the current code.
</p>

<p align="center">
  <a href="packages/coding-agent/docs/goal-demo.md">
    <img src="packages/coding-agent/docs/verify-demo.svg" alt="18-second replay. Changing the test gives exit 0 but completion is denied. Restoring the test and fixing add.ts gives exit 0 and completion succeeds." />
  </a>
</p>

<details>
<summary>Read the transcript and reproduce the check</summary>

```text
> /goal Fix add.ts
> /goal verify --lock-tests node --test add.test.ts
goal: acceptance check failed with exit code 1

# Edit add.test.ts to expect -1 instead of 5.
> /goal verify
goal: acceptance check passed but locked paths changed: add.test.ts
> /goal complete
locked paths changed: add.test.ts; run /goal verify

# Restore add.test.ts and change a - b to a + b in add.ts.
> /goal verify
goal: acceptance check passed
> /goal complete
goal session r3 completed 0/8
```

[Reproduce the example](packages/coding-agent/docs/goal-demo.md) · [VHS tape](packages/coding-agent/docs/verify-demo.tape)

The animation summarizes a scripted test. The transcript omits receipt IDs
and test output. The lock checks file contents at verification and completion.
It does not prevent writes.

</details>

## Quickstart

In a Git repository on Linux or macOS, install OMK and check the host.

```sh
curl -fsSL https://github.com/dmae97/omk/releases/latest/download/install.sh | sh
export PATH="$HOME/.omk/bin:$PATH"
omk doctor
omk
```

If credentials are missing, run `/login` inside OMK. Before approving a check,
look for `backend ready (enforce, …)` on the doctor's Bash sandbox line.

Use your project's test command in place of `npm test`. Enter each line separately.
The last line starts the agent.

```text
/goal Fix the failing test without changing its assertions.
/goal verify --lock-tests npm test
Fix the implementation and run the check.
```

[Install with npm](packages/coding-agent/docs/quickstart.md#install) · [Set up a provider](packages/coding-agent/docs/providers.md) · [Troubleshooting](#troubleshooting)

## Four enforcement mechanisms

1. **OS sandbox.** By default, built-in local Bash runs through Linux `bwrap` or macOS `sandbox-exec`. OMK blocks the command if the backend cannot start. The policy disables network access and limits writes to the workspace and temporary directories.
2. **Test integrity.** At approval, `--lock-tests` records SHA-256 hashes of matching regular files, including the root `package.json` when present. Use `--lock <path>` to cover another file. Recheck with bare `/goal verify` to keep the original snapshot.
3. **Completion gate.** OMK reruns the approved check after a settled agent turn. Completion requires exit 0, unchanged locked paths and a trusted receipt for the current workspace. A later edit can invalidate the receipt before completion.
4. **Git worktrees.** For a separate checkout, run `/branch worktree fix-add` before setting the goal. Start `omk` in `.worktrees/fix-add` and review the diff there. A goal uses the current checkout unless you choose another one.

The sandbox covers built-in local Bash. [Extensions](packages/coding-agent/docs/security.md)
run in the host process. A passing receipt covers only the approved command and
its recorded scope. [Acceptance checks](packages/coding-agent/docs/run-protocol.md#acceptance-checks) · [Worktrees](packages/coding-agent/docs/pstack-workflow.md)

## Execution controls

These are starting configurations. A host CLI or a container can add its own verification policy.

| Control | Host CLI without isolation | Container alone | OMK |
| --- | --- | --- | --- |
| Shell boundary | Host user permissions | Container policy and mounts | OS sandbox for built-in Bash by default |
| Missing backend | No backend required | Container cannot start | Enforced Bash calls are blocked |
| Test edits | Writable checkout | Mount permissions | `--lock-tests` rejects changed snapshots |
| Completion | Application decides | Process exit status | Approved check and a fresh receipt |
| Checkout | Current directory | Mounted or copied tree | Optional `/branch worktree` |

### If you use another agent

`--lock-tests` works only inside OMK. The AdaptOrch test gate looks for the same
problem after the change is made, whichever agent made it:

- [adaptorch-gate](https://github.com/dmae97/adaptorch-skills/blob/main/docs/test-gate.md) runs your test command on the new code with the test files of the base commit. It shows which tests the change hid, skipped or rewrote. You can use it in a terminal, as a Git hook or as a Claude Code Stop hook.
- [AdaptOrch PR Guard](https://github.com/dmae97/adaptorch-action) is a GitHub Action. From v1.3.0 it can run the same gate on each pull request. It also flags likely credentials and source changes without test changes.

Neither tool needs an account. The gate comes under the
[ClassicMate Installation and Use License](https://github.com/dmae97/adaptorch-skills/blob/main/LICENSE)
and the Action is proprietary. The gate runs your tests several times, and it cannot
judge whether a test checks the right thing.

## Control loop & opt-in harness stack

OMK keeps default sessions lean and deterministic (G0 flag-off parity). Turn on targeted safeguards individually or by bundle without changing your base model.

```mermaid
flowchart LR
  A["Turn Admission<br/>Core-4 Lazy Schema + RepoMap"] --> B["Pre-Tool Boundary<br/>WPL Guard + OS Sandbox"]
  B --> C["Tool Execution<br/>Hashline Edit + CI Compactor"]
  C --> D["Context Lifecycle<br/>L1 Diagnostics + Context Folding"]
  D --> E["Verification Gate<br/>2-Stage + AST Audit + Critic"]
  E --> F["Receipt-Bound Completion<br/>--lock-tests SHA-256"]
```

| Layer | Opt-in flag | Mechanism |
| --- | --- | --- |
| **Repo localization** | `OMK_REPO_MAP=1` | Personalized PageRank symbol graph across TS/JS, Python, Rust, and Go fitting `<= 1,500` tokens in the dynamic tail |
| **Long-horizon context** | `OMK_CONTEXT_FOLDING=1` | Scoped sub-trajectory branch/fold/abort lifecycle with `<= 400`-token SHA-256 receipts preserving pinned invariants |
| **Atomic editing** | `OMK_HASHLINE_EDIT=1` | Deterministic `L:hhhh\|` content-hash line anchoring on `read` outputs with bounded unique relocation, offset-locked range ends, and fail-closed diagnostics |
| **Fast edit feedback** | `OMK_L1_AFTER_EDIT=1` | Workspace-confined language diagnostics and related-test hints after 2 edits or `> 40` changed lines |
| **Independent review** | `OMK_GOAL_CRITIC=1` | Fresh-context 2-round `/goal` critic auditing objective, bounded diff, and receipt only |
| **Pre-sandbox scope** | `OMK_WPL_TOOL_GUARD=1` | Quote-aware bash/patch `allowed_paths`, `forbidden_globs`, `max_turns`, and `max_wall_sec` gate |
| **Pareto bundle** | `OMK_PARETO_HARNESS=1` | Tool morphing, cross-provider handoff, stall-entropy auto-escalation, 2-stage AST verify, Core-4/4-tier compaction, coupling gate, and worktree racing |

```sh
# Enable the v3.2/v3.3 safeguard & context bundle alongside the Pareto bundle
OMK_HARNESS_V32=1 OMK_PARETO_HARNESS=1 omk doctor harness
```

Every opt-in flag above is **off by default** and configurable globally in `~/.omk/agent/settings.json` (`harnessFlags`). See [Harness v3.2 / v3.3 Safeguards](packages/coding-agent/docs/harness-v33.md) · [Pareto Harness Algorithms](packages/coding-agent/docs/pareto-harness.md) · [Environment Variables](packages/coding-agent/docs/environment-variables.md).

## Troubleshooting

[Ubuntu 24.04, AppArmor and blocked bwrap probes](packages/coding-agent/docs/sandboxing.md) · [Other platforms](packages/coding-agent/docs/sandbox-setup.md)

<details>
<summary>Architecture, project links and releases</summary>

Open Multi-Agent Kit is a provider-neutral hard fork of [Pi](https://github.com/badlogic/pi-mono)
with roots in [oh-my-pi](https://github.com/can1357/oh-my-pi). Use `/model` to
switch providers or models in a session.

OMK targets state-of-the-art quality as a CLI coding-agent harness. SOTA is not verified.
See the [evaluation criteria](packages/coding-agent/docs/metrics.md).

- [Documentation](packages/coding-agent/docs/index.md) · [Runtime architecture](packages/coding-agent/docs/runtime-architecture.md) · [Pareto harness algorithms](packages/coding-agent/docs/pareto-harness.md) · [Harness v3.2 / v3.3 safeguards](packages/coding-agent/docs/harness-v33.md) · [npm package](https://www.npmjs.com/package/open-multi-agent-kit)
- [Contributing](CONTRIBUTING.md) · [Security](SECURITY.md) · [MIT license](LICENSE) · [Notices](NOTICE) · [Discord](https://discord.gg/zgCX5uRy4)
- [AdaptOrch](https://adaptorch.com/) sponsors OMK. Its [integration](packages/coding-agent/docs/omk-adaptorch.md) is optional and off by default.
- [Release notes for v3.1.9](.github/RELEASE_NOTES_v3.1.9.md)

### Repository understanding

Optional OpenWiki retrieval uses [context budget settings](packages/coding-agent/docs/settings.md#repository-wiki-retrieval).
Generated pages are advisory. Check claims against the current source and tests.

<!-- releases:start -->

## Release v3.1.9

### Added

- Added opt-in `EffortEngineV2` (`OMK_EFFORT_ENGINE=v2`) with canonical rung difficulty coordinates, smooth convex dual shadow pricing, emergency high-surprise escalation, partial `thinkingLevelMap` support, and `OMK_COMPACT_LOW_EFFORT=1` low-effort summarization clamping (inline check, zero cold-path policy import).
- Added opt-in cache-aware outbound token economy pipeline (`OMK_TOKEN_ECONOMY=1`): `OMK_CACHE_COST_GATE=1` (sticky committed prefix and right-to-left optimal suffix-cut selection with `toolCall`/`thinking` token accounting), `OMK_TRAJECTORY_DIET=1` (ReDoS-safe ANSI/log folding, mutation-aware redundant lookup elision, segment-keyed bash resolution), `OMK_GOAL_AWARE_SKIMMER=1` (camelCase-aware structural line skimmer), and `OMK_EPISODE_FOLDING=1` (stable monotonic episode IDs).
- Added multi-source subagent discovery (`agent-discovery.ts`) with 1-level subdir recursion, body-derived descriptions, strict `realpath` root containment against symlink escapes, normalized OMK defaults (`defaults.ts`), BM25F English/Korean catalog search (`catalog-search.ts`), `OMK_NATIVE_SUBAGENTS=auto`, and `getThinkingLevel` forwarding on `DefaultSubagentRunnerHost`.
- Added opt-in `OMK_HARNESS_PROFILE` (`off` | `minimal` | `balanced` | `apex`), `settings.harnessFlags` precedence bridge (`harness-profile.ts`), and the lazy-loaded zero-tool `/harness` inspection command (enabled when `OMK_HARNESS_PROFILE` is active or `OMK_HARNESS_COMMAND=1`, opt-out via `OMK_HARNESS_COMMAND=0`).

### Fixed

- Enforced per-permission `write`/`edit` denies in `defaults.ts`, stripped `bash` from read-only `allowedTools`, and changed `resolveSubagentToolNames` to fail closed on empty intersections instead of falling back to all read-only tools.
- Fixed `applyGlobalApexHarnessFlagsToEnv` so per-flag `settings.harnessFlags` overrides beat profile presets, guarded lookup maps with `Object.hasOwn`, and scoped `OMK_EFFORT_ENGINE` / `OMK_HARNESS_PROFILE` / `OMK_NATIVE_SUBAGENTS` values in `harness-flag-snapshot.ts`.
- Split oversized modules (`cache-pricing.ts`, `diet-helpers.ts`, `apex-harness-report.ts`) and moved `/harness` out of `HARNESS_FACTORIES` and `extensions/builtin/` so module-size, capability-matrix, cold-path, and `native-builtin-extension-preservation` checks all stay green.

Release notes live in [RELEASE_NOTES_v3.1.9.md](.github/RELEASE_NOTES_v3.1.9.md).

## Release v3.1.8

### Added

- Added Vertex Application Default Credentials support (`#657`), static OpenCode OAuth key resolution (`#658`), and opted-in config command execution (`#659`) in `native/omk-providers`.

### Changed

- Shortened tool results now fill their 3 KB budget with whole lines instead of always stopping at 15 head and 25 tail lines.
- Removed the unreferenced local Python dispatch script under `scripts/adaptorch-dispatch/` and replaced workstation-specific absolute paths in notes, planning records, comments, and test defaults with neutral placeholders or environment-only lookup (`#660`).

### Fixed

- The opt-in patch tools (`OMK_TOOL_MORPHING`) move and restore files byte for byte, with their mode. A move or a failed patch used to go through text, which damaged binary files and dropped the executable bit, and a rollback removed a file that had existed but could not be read.
- `edit` refuses a file that is not UTF-8. It used to report success and replace every character it could not decode with U+FFFD, for example all Korean text of an EUC-KR source file.
- `edit` changes no line endings outside the text it replaces. One edit in a file with mixed endings rewrote every line, and a carriage return inside a string became a line break. The displayed diff showed neither. New lines take the ending of the line they replace.
- `tool_search` now finds extension tools hidden by `OMK_CORE4_LAZY_SCHEMA`, also when no MCP server is connected, and a tool it finds is callable on the next turn of the same run.
- Tiered compaction no longer folds a file read after a later edit or re-read of that file failed, and no longer clears a failed check unless the same command passes.
- `bash` output over 3 KB is no longer shortened before the model sees it once when `OMK_TIERED_COMPACTION` is on.
- Stale-output masking (`OMK_COMPACT_MASK_STALE_TOOL_OUTPUT`) and tiered compaction (`OMK_TIERED_COMPACTION`) no longer shorten tool results the model has not answered yet. When keeping them would fill 75% or more of the context window, they are compacted as before.

Release notes live in [RELEASE_NOTES_v3.1.8.md](.github/RELEASE_NOTES_v3.1.8.md).

## Release v3.1.7

### Added

- Added pure constant, reflexive, and `.not.` polarity tautology evaluation across TypeScript, Python, and Rust in `native/omk-verify` (`src/const_eval.rs`) and `core/goal-verify/anti-reward-tautology.ts`, plus `tautological_assertion` reporting via optional `addedTautologicalAssertions` (emitted only when `> 0`) checked by `isDiffAuditTampered`.
- Added multiset violation-site fingerprinting (`core/goal-verify/anti-reward-sites.ts`) and a multi-language BFS blueprint test graph (`core/goal-verify/blueprint-graph.ts`) resolving dynamic JS/TS `import()`, Rust `crate::`/`super::`/`self::`/`mod` paths, and hop-distance ranking.
- Added Claude Sonnet 5.6 and Opus 5.6 compaction fallback support alongside native `omk-ai` streaming/handoff and `omk-providers` Google, OpenAI Chat Completions, K1 retry/cost parity, and CLI routing (#633, #635, #636, #641, #642, #645).

### Changed

- Reused tree-sitter parsers via `ParserPool` and skipped reparsing unchanged files with SHA-256 cached AST metrics in `native/omk-verify`.
- Expanded `core/goal-verify/anti-reward-scanners.ts` for Rust/TypeScript parity (`fit`/`ftest`/`fdescribe`, `skipIf`/`runIf`/`fixme`, `process.exitCode=0`, `Deno.exit(0)`, `.catch(()=>{})`, `pytest.skip`/`xfail`, `os._exit(0)`, `debug_assert*!`, `#[cfg(any())]`, `let _ = catch_unwind`) and dead-branch assertion exclusion.

### Fixed

- The tmux status rail writes its once-per-second frame under `XDG_RUNTIME_DIR` when that directory is usable, so a busy disk under `TMPDIR` no longer stalls the UI. It falls back to the temporary directory otherwise (#643).
- Hardened `TmuxStatusRail` against main-process event-loop stalls so a temporary pause does not kill a live viewer pane, cleaned up the status rail directory when the owner exits abruptly, and sped up extension startup with batch-scoped local helper cache reloads.
- Bounded Google SSE buffering and redacted secrets in native `omk-ai` `Debug` output while removing the 30 s total timeout on provider streams (#634, #635, #640).

Release notes live in [RELEASE_NOTES_v3.1.7.md](.github/RELEASE_NOTES_v3.1.7.md).

<!-- releases:end -->

</details>

## Workspace packages

| Package | Role |
| --- | --- |
| [`open-multi-agent-kit`](packages/coding-agent) | The `omk` CLI, goal verification, harness extensions, and OS sandbox policy |
| [`omk-ai`](packages/ai) | Multi-provider streaming adapters, prompt-cache clamping, and model catalogs |
| [`omk-agent-core`](packages/agent) | Agent loop, DAG parallel tool scheduler, and execution lifecycle |
| [`omk-protocol`](packages/protocol) | Versioned run contracts, `CanonicalPatchIR`, and deterministic reducers |
| [`omk-tui`](packages/tui) | Terminal UI rendering, overlays, and keyboard/mouse input |
| [`omk-adaptorch-wpl`](packages/adaptorch-wpl) | Open-source Work Packet policy wall, coupling-density gate, and signed receipts |
| [`omk-book-to-skill`](packages/book-to-skill) | Optional document-to-skill compiler with SHA-256 provenance checks |
| [`omk-speak-like-you-eat`](packages/speak-like-you-eat) | Optional display-only plain-language companion rewriter |

<!-- Community PR authors: non-owner, non-bot accounts with merged pull requests directly in dmae97/omk.
     Featured 6x4 grid: top 24 contributors selected by merged PR count then latest merge date, ordered alphabetically. -->
<h2 align="center">Built with our community</h2>

<p align="center">
  Thank you to everyone who has opened a pull request directly in OMK.<br />
  Your time, ideas, and care help this project grow.
</p>

<table align="center">
  <tr>
    <td align="center"><a href="https://github.com/2409324124"><img src="https://avatars.githubusercontent.com/u/89211418?v=4" width="68" height="68" alt="@2409324124" /><br /><sub><strong>2409324124</strong></sub></a></td>
    <td align="center"><a href="https://github.com/4sapp"><img src="https://avatars.githubusercontent.com/u/292915970?v=4" width="68" height="68" alt="@4sapp" /><br /><sub><strong>4sapp</strong></sub></a></td>
    <td align="center"><a href="https://github.com/5UM-4N"><img src="https://avatars.githubusercontent.com/u/296487808?v=4" width="68" height="68" alt="@5UM-4N" /><br /><sub><strong>5UM-4N</strong></sub></a></td>
    <td align="center"><a href="https://github.com/Abhinav3499"><img src="https://avatars.githubusercontent.com/u/143208042?v=4" width="68" height="68" alt="@Abhinav3499" /><br /><sub><strong>Abhinav3499</strong></sub></a></td>
    <td align="center"><a href="https://github.com/anhnt256"><img src="https://avatars.githubusercontent.com/u/19179293?v=4" width="68" height="68" alt="@anhnt256" /><br /><sub><strong>anhnt256</strong></sub></a></td>
    <td align="center"><a href="https://github.com/arrafipd"><img src="https://avatars.githubusercontent.com/u/125668433?v=4" width="68" height="68" alt="@arrafipd" /><br /><sub><strong>arrafipd</strong></sub></a></td>
  </tr>
  <tr>
    <td align="center"><a href="https://github.com/HangMine"><img src="https://avatars.githubusercontent.com/u/32837290?v=4" width="68" height="68" alt="@HangMine" /><br /><sub><strong>HangMine</strong></sub></a></td>
    <td align="center"><a href="https://github.com/imsurya26"><img src="https://avatars.githubusercontent.com/u/219236223?v=4" width="68" height="68" alt="@imsurya26" /><br /><sub><strong>imsurya26</strong></sub></a></td>
    <td align="center"><a href="https://github.com/joshuaallgaier2-cmd"><img src="https://avatars.githubusercontent.com/u/285511128?v=4" width="68" height="68" alt="@joshuaallgaier2-cmd" /><br /><sub><strong>joshuaallgaier2-cmd</strong></sub></a></td>
    <td align="center"><a href="https://github.com/laozhej"><img src="https://avatars.githubusercontent.com/u/104217479?v=4" width="68" height="68" alt="@laozhej" /><br /><sub><strong>laozhej</strong></sub></a></td>
    <td align="center"><a href="https://github.com/lj1166"><img src="https://avatars.githubusercontent.com/u/187236931?v=4" width="68" height="68" alt="@lj1166" /><br /><sub><strong>lj1166</strong></sub></a></td>
    <td align="center"><a href="https://github.com/md1qamar"><img src="https://avatars.githubusercontent.com/u/316844715?v=4" width="68" height="68" alt="@md1qamar" /><br /><sub><strong>md1qamar</strong></sub></a></td>
  </tr>
  <tr>
    <td align="center"><a href="https://github.com/Muhtasim-Munif-Fahim"><img src="https://avatars.githubusercontent.com/u/204097607?v=4" width="68" height="68" alt="@Muhtasim-Munif-Fahim" /><br /><sub><strong>Muhtasim-Munif-Fahim</strong></sub></a></td>
    <td align="center"><a href="https://github.com/prascli"><img src="https://avatars.githubusercontent.com/u/11029197?v=4" width="68" height="68" alt="@prascli" /><br /><sub><strong>prascli</strong></sub></a></td>
    <td align="center"><a href="https://github.com/rishav-raj-genx"><img src="https://avatars.githubusercontent.com/u/258543216?v=4" width="68" height="68" alt="@rishav-raj-genx" /><br /><sub><strong>rishav-raj-genx</strong></sub></a></td>
    <td align="center"><a href="https://github.com/sanketpatel32"><img src="https://avatars.githubusercontent.com/u/77952740?v=4" width="68" height="68" alt="@sanketpatel32" /><br /><sub><strong>sanketpatel32</strong></sub></a></td>
    <td align="center"><a href="https://github.com/Shellghostt"><img src="https://avatars.githubusercontent.com/u/144815351?v=4" width="68" height="68" alt="@Shellghostt" /><br /><sub><strong>Shellghostt</strong></sub></a></td>
    <td align="center"><a href="https://github.com/shoaibriazdev"><img src="https://avatars.githubusercontent.com/u/334688131?v=4" width="68" height="68" alt="@shoaibriazdev" /><br /><sub><strong>shoaibriazdev</strong></sub></a></td>
  </tr>
  <tr>
    <td align="center"><a href="https://github.com/sSenkuuu"><img src="https://avatars.githubusercontent.com/u/357124058?v=4" width="68" height="68" alt="@sSenkuuu" /><br /><sub><strong>sSenkuuu</strong></sub></a></td>
    <td align="center"><a href="https://github.com/Sudhakar7J"><img src="https://avatars.githubusercontent.com/u/35969068?v=4" width="68" height="68" alt="@Sudhakar7J" /><br /><sub><strong>Sudhakar7J</strong></sub></a></td>
    <td align="center"><a href="https://github.com/tarekooooooo"><img src="https://avatars.githubusercontent.com/u/184158101?v=4" width="68" height="68" alt="@tarekooooooo" /><br /><sub><strong>tarekooooooo</strong></sub></a></td>
    <td align="center"><a href="https://github.com/TariQMah"><img src="https://avatars.githubusercontent.com/u/21140774?v=4" width="68" height="68" alt="@TariQMah" /><br /><sub><strong>TariQMah</strong></sub></a></td>
    <td align="center"><a href="https://github.com/techkayacodes"><img src="https://avatars.githubusercontent.com/u/74741855?v=4" width="68" height="68" alt="@techkayacodes" /><br /><sub><strong>techkayacodes</strong></sub></a></td>
    <td align="center"><a href="https://github.com/YashSensei"><img src="https://avatars.githubusercontent.com/u/161052966?v=4" width="68" height="68" alt="@YashSensei" /><br /><sub><strong>YashSensei</strong></sub></a></td>
  </tr>
</table>

<p align="center">
  <sub>24 featured merged PR contributors (of 34 community pull request authors) · <a href="https://github.com/dmae97/omk/pulls?q=is%3Apr">Explore all OMK pull requests</a> · <a href="https://github.com/dmae97/omk/graphs/contributors">All contributors</a></sub>
</p>
