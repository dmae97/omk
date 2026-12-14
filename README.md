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

## Troubleshooting

[Ubuntu 24.04, AppArmor and blocked bwrap probes](packages/coding-agent/docs/sandboxing.md) · [Other platforms](packages/coding-agent/docs/sandbox-setup.md)

<details>
<summary>Architecture, project links and releases</summary>

Open Multi-Agent Kit is a provider-neutral hard fork of [Pi](https://github.com/badlogic/pi-mono)
with roots in [oh-my-pi](https://github.com/can1357/oh-my-pi). Use `/model` to
switch providers or models in a session.

OMK targets state-of-the-art quality as a CLI coding-agent harness. SOTA is not verified.
See the [evaluation criteria](packages/coding-agent/docs/metrics.md).

- [Documentation](packages/coding-agent/docs/index.md) · [Runtime architecture](packages/coding-agent/docs/runtime-architecture.md) · [Pareto harness algorithms](packages/coding-agent/docs/pareto-harness.md) · [npm package](https://www.npmjs.com/package/open-multi-agent-kit)
- [Contributing](CONTRIBUTING.md) · [Security](SECURITY.md) · [MIT license](LICENSE) · [Notices](NOTICE) · [Discord](https://discord.gg/zgCX5uRy4)
- [AdaptOrch](https://adaptorch.com/) sponsors OMK. Its [integration](packages/coding-agent/docs/omk-adaptorch.md) is optional and off by default.
- [Release notes for v3.1.2](.github/RELEASE_NOTES_v3.1.2.md)

### Repository understanding

Optional OpenWiki retrieval uses [context budget settings](packages/coding-agent/docs/settings.md#repository-wiki-retrieval).
Generated pages are advisory. Check claims against the current source and tests.

<!-- releases:start -->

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

## Release v3.1.1

### Changed

- Adaptive effort (`OMK_ADAPTIVE_EFFORT`, default on) sends a configured `max` or `ultra` as `xhigh` in the plan and verify phases (and in debug after the 4-stretch limit). On the same prompt `max` used about 7x the output tokens and about 6x the time of `xhigh` (self-measured, one prompt, claude-opus-5-5, adaptive effort off). `OMK_ADAPTIVE_EFFORT=0` sends the configured level for every call.
- Debug calls, where the same command keeps failing, send the full configured `max`/`ultra`, for at most 4 stretches per session.
- `httpIdleTimeoutMs` defaults to `0` (disabled), where it was `300000`, so a long reasoning stream is not cut. A positive value restores a limit.
- Docs recommend AdaptOrch routing (`adaptorch_route_topology`) for multi-step work whose steps depend on each other. AdaptOrch stays a separate, optional product and is not called by default.

### Fixed

- Adaptive effort now treats a trailing `Command exited with code N` (N non-zero) in a bash result as a failure. bash leaves `isError` false for non-zero exits, so repeated failures were never classified as debug (218 of 3,829 sampled bash results).

Release notes live in [RELEASE_NOTES_v3.1.1.md](.github/RELEASE_NOTES_v3.1.1.md).

## Release v3.1.0

### Added

- Remote Streamable HTTP MCP transport (`McpHttpTransport`, `http-framing.ts`) using Node built-in `fetch` with `url`/`headers` support in `mcp.json`, JSON and SSE responses, `Mcp-Session-Id` propagation, best-effort `DELETE` teardown, redirect/embedded-credential/CRLF rejection, 16 MiB response cap, and inventory redaction (#610).
- Global-only declarative `harnessFlags` settings (`harness-flag-settings.ts`, `harness-flag-extended.ts`, `SettingsManager.getHarnessFlags()` / `setHarnessFlags()`) applied at CLI boot with precedence `explicit env > global ~/.omk/agent/settings.json > default off`, leaving G0 defaults untouched (#612, #615).
- Opt-in live React Flow progress diagram (`OMK_PROGRESS_DIAGRAM=1|compact`, `/diagram`, `progress-diagram*.ts`) with `ProgressDiagramSurface` owning Working visibility while active, width-aware automatic compact fallback under 50 columns, `esc interrupt` footer cue, compact edit hunk diff cards, and `/plan` boxed stage flow (#615).
- Optimistic left repo sidebar drag-resize, text drag selection, and cross-border file drop UX (`files-sidebar-drag.ts`) plus non-blocking WSL2 OSC 52 + PowerShell clipboard path (#615).
- Opt-in harness extensions and diagnostics: `OMK_READ_DEDUP` (`read-dedup.ts`), `OMK_EDIT_OSCILLATION_GUARD` (`edit-oscillation-guard.ts`), `OMK_TOOL_CIRCUIT_BREAKER` (`tool-circuit-breaker.ts`), `OMK_TOOL_RESULT_BUDGET` (`tool-result-budget.ts`), expanded frontier/prompt-preset profiles, and `omk doctor harness` CLI (#615).

### Changed

- Large-session lazy first-frame hydration (`hydrateSessionContextToChat`, `LazyChatComponent`) defers off-screen historical transcript components while keeping pending tools eager and `renderAll()` byte-identical (#611).
- `README.md` TUI screenshots updated to live React Flow progress canvas, repo drag sidebar, and `/plan` + preview drawer captures (#615).

### Fixed

- Multi-session fleet token reservation (`computeUnifiedSessionQuota`, `SessionFleetCoordinator`) subtracts both spent tokens and peers' active reservations under the existing lock and rethrows lease-write failures when limits are active (#609).
- Eliminated visual tangling between the progress diagram widget and the built-in `Working` loader, preserved active compaction/retry loaders in `InteractiveMode.setWorkingVisible(false)`, preserved same-placement widget order in `setExtensionWidget`, and kept scrolled-off `OmkStatusHeaderComponent` lines frozen on `invalidate()` to prevent scrollback duplication (#615).

Release notes live in [RELEASE_NOTES_v3.1.0.md](.github/RELEASE_NOTES_v3.1.0.md).

<!-- releases:end -->

</details>

## Workspace packages

| Package | Role |
| --- | --- |
| [`open-multi-agent-kit`](packages/coding-agent) | The `omk` CLI, goal verification and sandbox policy |
| [`omk-agent-core`](packages/agent) | Agent loop and tool execution |
| [`omk-protocol`](packages/protocol) | Versioned run contracts and reducers |
| [`omk-tui`](packages/tui) | Terminal rendering and input |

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
