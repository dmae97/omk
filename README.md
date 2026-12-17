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
- [Release notes for v3.1.4](.github/RELEASE_NOTES_v3.1.4.md)

### Repository understanding

Optional OpenWiki retrieval uses [context budget settings](packages/coding-agent/docs/settings.md#repository-wiki-retrieval).
Generated pages are advisory. Check claims against the current source and tests.

<!-- releases:start -->

## Release v3.1.4

### Added

- Full-viewport scrollable TUI transcript body copy overlay (`Alt+C`, `/copy select`, `TranscriptCopyController`, `TranscriptCopyView`, `TranscriptCopyModel`) with downward drag auto-scrolling and prompt/sidebar non-overlap (`extraGutter` reservation in `status-sidebar-setup.ts`).
- Opt-in native subagent subsystem (`OMK_NATIVE_SUBAGENTS=1`, default off) under `core/subagents/` and `core/extensions/builtin/native-subagents.ts` providing `define_subagent`, `invoke_subagent`, `send_message`, and `manage_subagents` with built-in presets (`self`, `research`, `reviewer`, `verifier`), git worktree isolation (`inherit`, `share`, `branch`), model tiering (`inherit`, `flash_lite`, `flash`, `pro`), persistent session reuse, and recursive descendant teardown.
- Multi-chunk compaction summarization (`core/compaction/chunked-summarization.ts`), deterministic tab/space edit reindentation and similar-line recovery diagnostics (`core/tools/edit-reindent.ts`, `edit-stage-match.ts`, `edit-similar-lines.ts`, `edit-failure-feedback.ts`), and per-route failure cooldown tracking (`core/route-cooldown.ts`).

### Changed

- `core/extensions/builtin/command-safety-gate.ts` now uses `classifyCommandRiskV2` as the single parser authority, with `priv.*` precedence over non-privilege `confirm` verdicts, depth-overflow fail-closed (`shell.nested_depth_exceeded`), all-clause `find -exec` inspection, and interpreter inline flag extraction.
- `core/adaptive-effort.ts` adds leaky-bucket switch budget refill (`EFFORT_SWITCH_REFILL_TURNS = 16`) for long sessions and escalates repeated non-bash `edit` failures on the same file to `debug`.
- `core/agent-session.ts`, `core/provider-error-classification.ts`, `core/provider-retry.ts`, `core/quota-retry-policy.ts`, and `core/failover-model-switch.ts` consume structured provider error metadata (`providerError` / `providerErrorCode`), apply per-route cooldown ordering during route rotation and failover, and strip trailing failed assistant turns before compaction or retry.
- `core/progress-stall.ts`, `core/subagent-loop-guard.ts`, and `core/finish-check.ts` break recurring error streaks on intervening settled successes, isolate subagent loop budgets per subagent key, and keep `<finish_discipline>` prompt injection idempotent across read-only tool checks.

### Fixed

- Fixed frozen argument mutation and in-queue enforcement checks in `core/tools/edit.ts` and `core/tools/write.ts`, and fixed extension runner isolation edge cases in `core/extensions/runner.ts`.

Release notes live in [RELEASE_NOTES_v3.1.4.md](.github/RELEASE_NOTES_v3.1.4.md).

## Release v3.1.3

### Added

- Opt-in Harness v3.2 / v3.3 safeguard and context bundle (`OMK_HARNESS_V32=1` and 6 individual flags, default off for G0 parity), expanding all 39 opt-in entries in `omk doctor harness` (`docs/harness-v33.md`).
- Structural Symbol-Graph RepoMap with deterministic Personalized PageRank (`OMK_REPO_MAP`, `core/repo-map-pagerank.ts`, `core/repo-map-symbols.ts`, `core/repo-map-extension.ts`) ranking TS/JS, Python, Rust, and Go symbols seeded on active files and fitting `<= 1,500` tokens in the dynamic prompt tail while skipping symlinks and build directories.
- Scoped Sub-Trajectory Context Folding (`OMK_CONTEXT_FOLDING`, `core/context-folding.ts`, `core/context-folding-extension.ts`) implementing a bounded branch/fold/abort state machine and `/fold` command (`MAX_FOLD_DEPTH=4`, `<= 400`-token SHA-256 receipts) that preserves `pinned`, `system`, and active error invariants.
- Hash-Anchored Line Edit Verifier (`OMK_HASHLINE_EDIT`, `core/hashline-edit.ts`, `core/hashline-edit-extension.ts`) annotating `read` outputs with deterministic 4-hex-char content hashes (`L:hhhh|`) for atomic multi-hunk patching with bounded unique relocation (`+-12` lines), offset-locked range ends, EOL preservation, and fail-closed candidate diagnostics.
- Local 40-task `omk eval` CLI (#621), L1 after-edit verification trigger (`OMK_L1_AFTER_EDIT`, #622), fresh-context 2-round independent `/goal` critic (`OMK_GOAL_CRITIC`, #622/#624), quote-aware WPL pre-tool guard (`OMK_WPL_TOOL_GUARD`, `wpl-scope-paths.ts`, #622/#623), verified-receipt memory admission with prompt-injection/credential defense (#622/#624), and `omk doctor` Rust hotpath bridge (#622/#624).

### Changed

- `tool-output-compactor.ts` adds extended ESC/backspace stripping, repeating ISO-8601 CI timestamp stripping on non-protected lines (preserving `ERROR`/`FAIL` timestamps, tables, and coverage rows), and multi-line progress-bar collapsing with strict non-inflation fallback.
- Root `README.md` adds the fail-closed control-loop flow diagram, opt-in harness v3.2/v3.3 overview table, and full 8-package workspace matrix.

### Fixed

- Hardened `wpl-pre-tool-guard-extension.ts`, `l1-after-edit-trigger.ts`, `independent-critic.ts`, `verified-memory-admission.ts`, `rust-hotpath-bridge.ts`, and `system-prompt-cache-boundary.ts` against bash redirection bypasses/false positives, workspace/symlink escapes before `.slice(0, 3)` and test lookup, critic `error`/`aborted` stop bypasses, `-`-terminated Google API keys, sub-ms TTL truncation, and UTF-16 surrogate-splitting cache boundaries.

Release notes live in [RELEASE_NOTES_v3.1.3.md](.github/RELEASE_NOTES_v3.1.3.md).

## Release v3.1.2

### Added

- Opt-in Pareto harness bundle (`OMK_PARETO_HARNESS=1` and 9 individual flags, default off so G0 flag-off sessions stay byte-identical), expanding all 10 active entries in `omk doctor harness` (`docs/pareto-harness.md`).
- Model-family tool morphing (`OMK_TOOL_MORPHING`) and bounded `<= 1,800`-token cross-provider handoff (`OMK_CROSS_PROVIDER_HANDOFF`) wired through `SessionTurnAdmission.fitTools` and `AgentSession.setModel` (`core/tool-morphing/`, `pareto-session-bridge.ts`).
- Deterministic Stall-Entropy auto-escalation controller and extension (`OMK_AUTO_ESCALATION`, `core/harness-loop/`) tracking `EditThrashIndex`, `VerifyStallCount`, and `PatchParseFailureStreak` with immediate de-escalation on signature change or passing verification.
- Zero-config `/goal verify --auto` inference, 2-stage reverse-import verification (`OMK_GOAL_VERIFY_TWO_STAGE`, `<= 15 s` Stage-1 with `status: "timeout"` classification), and zero-dependency multi-language AST Anti-Reward-Hacking auditing (`OMK_GOAL_AST_AUDIT`) wired into `GoalAcceptance.check` (`core/goal-verify/`).
- Core-4 lazy tool schema prefix (`OMK_CORE4_LAZY_SCHEMA`, `< 1,200` tokens with `AGENTS.md` preserved in dynamic tail) and 4-tier observation compaction (`OMK_TIERED_COMPACTION`, atomic per-UID `0600` `TIER_3_BULK_STDOUT` spilling wired into `bash.ts` `OutputAccumulator`).
- Coupling-density parallel write gate (`OMK_COUPLING_GATE`, $\rho \ge 0.25$ sequential downgrade using session `cwd`) and Best-of-2 cross-family worktree racing (`OMK_WORKTREE_RACE`, dirty-state mirroring and full losing-lane PGID cleanup).
- Optional `omk-tui-ide` plugin boundary (`OMK_TUI_IDE_PLUGIN=0` / `OMK_MINIMAL_CLI=1`) disabling Ctrl+B sidebar and progress-diagram overlays while keeping `/todos` and `Alt+T` active via `createLeanTodosOnlyController`, plus reproducible HarnessTax/Pareto benchmark CLI (`scripts/bench/harnesstax-pareto.mjs`) and owner-gated legacy npm deprecation script (`scripts/deprecate-legacy-npm.sh`).

### Changed

- Root `README.md` restores a centered hero header, top badge bar with the `badges`-branch npm downloads indicator, and centered verify-first demo alongside the scoped Linux sandbox probe diagnostics (#619).

Release notes live in [RELEASE_NOTES_v3.1.2.md](.github/RELEASE_NOTES_v3.1.2.md).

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
