# Using OMK

This page collects day-to-day usage details that do not fit on the quickstart page.

## Interactive Mode

<p align="center"><img src="images/interactive-mode.png" alt="Interactive Mode" width="600"></p>

The interface has four main areas:

- **Startup header** - shortcuts, loaded context files, prompt templates, skills, and extensions
- **Messages** - user messages, assistant responses, tool calls, tool results, notifications, errors, and extension UI
- **Editor** - where you type; border color indicates the current thinking level
- **Footer** - working directory, session name, token/cache usage, cost, context usage, and current model

The editor can be replaced temporarily by built-in UI such as `/settings` or by custom extension UI.

### Editor Features

| Feature | How |
| --------- | ----- |
| File reference | Type `@` to fuzzy-search project files |
| Path completion | Press Tab to complete paths |
| Multi-line input | Shift+Enter, or Ctrl+Enter on Windows Terminal |
| Images | Paste screenshots with Ctrl+V / Alt+V, drop local image paths into the terminal, or use `/attach add <paths>`; previews appear above the editor |
| Skill/bash launcher | `!` opens skill completion; `!skill:name prompt` invokes a skill; `!omk <role-or-request>` routes through OMK role hubs |
| Skill picker | Alt+S preserves the draft while browsing by name/description; `/skills [query]` opens the same picker |
| Shell command | `! command` runs and sends output to the model |
| Hidden shell command | `!! command` runs without sending output to the model |
| External editor | Ctrl+G opens `$VISUAL` or `$EDITOR` |

See [Keybindings](keybindings.md) for all shortcuts and customization.

### Images and screenshots in the prompt

```text
/attach add "./Screen Shot.png" ./second.jpg
/attach paste
/attach list
/attach remove 2
/attach clear
```

Copy a screenshot, return to OMK and press **Alt+V** (or **Ctrl+V** when the terminal forwards it). On macOS, capture to the clipboard with **Ctrl+Cmd+Shift+4**; on Windows/WSL, use **Win+Shift+S**. OMK never changes your terminal shortcuts automatically.

Terminals normally drop files as quoted or escaped paths. A bracketed paste containing only explicit local PNG, JPEG, WebP or GIF paths attaches those files without changing existing prompt text. Multiple paths and `file://` URIs are supported. Text mixed with paths stays ordinary text; use `/attach add` for filenames without an explicit path prefix. Remote URLs are not downloaded.

Press **Enter** to send text and images together, or submit an image-only prompt. **Alt+Enter** also includes images when queueing a follow-up. A loading indicator blocks submission until acquisition completes. A text-only model, compaction or rejected queue submission retains the draft for retry. `/attach clear` and a successful `/new` invalidate pending reads; late results cannot attach to the new draft.

Identical images appear once. Limits are eight images, 10 MiB per image, 32 MiB per draft and 40 million header-declared pixels. File reads are bounded and image container signatures are checked instead of trusting extensions or clipboard MIME labels. A failed multi-file batch leaves the existing draft intact. Previews use small cached RGBA thumbnails; decoding failures show metadata instead. The model receives the original image bytes, not the thumbnail.

File drops require bracketed paste from the terminal; custom editors must support the optional `onPaste` callback or forward the image shortcut. Clipboard access is local: a remote SSH process cannot read your desktop clipboard. See [Terminal setup](terminal-setup.md) for terminal-specific forwarding.

## Slash Commands

Type `/` in the editor to open command completion. Extensions can register custom commands, skills are available as `/skill:name`, `!skill:name`, or `!name` for known skills, `!omk <role-or-request>` selects an OMK role hub such as frontend, backend, loop, or plan, and prompt templates expand via `/templatename`.

OMK omits decorative `[OMX]` and `[OMO]` prefixes from completion descriptions,
without adding another harness label. A marker-only description becomes `OMK resource`.
The formatter preserves original skill metadata, invocation names and source scope;
this display change enables no foreign tools or compatibility guarantees.

| Command | Description |
| --------- | ------------- |
| `/login`, `/logout` | Manage OAuth or API-key credentials |
| `/model` | Switch models, then choose thinking level |
| `/think` | Choose thinking level, or `auto` to route per task through v4 |
| `/scoped-models` | Enable/disable models for Ctrl+P cycling |
| `/settings` | Thinking level, theme, message delivery, transport |
| `/skills [query]` | Search discovered skills and insert one invocation without submitting; see [Skills](skills.md#searchable-skill-picker) |
| `/attach [add <paths>\|paste\|list\|remove [n]\|clear]` | Add image files, paste a screenshot, inspect or remove prompt attachments |
| `/resume` | Pick from previous sessions |
| `/new` | Start a new session |
| `/name <name>` | Set session display name |
| `/session` | Show session file, ID, messages, tokens, and cost |
| `/resource [probe\|policy]` | Show resource pressure and effective concurrency for this run |
| `/debug [save]` | Preview runtime diagnostics; explicitly save a metadata-only local report |
| `/goal [objective]` | Show or set the durable goal for the current working directory |
| `/rnode <runId> [--state-dir DIR]`, `/rnode off` | Observe a verified run's node graph read-only in the pinned status sidebar or the expanded control pane; see [R·NODE](rnode-tui.md) |
| `/tree` | Jump to any point in the session and continue from there |
| `/fork` | Create a new session from a previous user message |
| `/clone` | Duplicate the current active branch into a new session |
| `/compact [prompt]` | Manually compact context, optionally with custom instructions |
| `/copy` | Copy last assistant message to clipboard |
| `/export [file]` | Export session to HTML |
| `/import <path.jsonl>` | Import a JSONL session and continue it |
| `/share` | Upload as private GitHub gist with shareable HTML link |
| `/reload` | Reload keybindings, extensions, skills, prompts, and context files |
| `/hotkeys` | Show all keyboard shortcuts |
| `/changelog` | Display version history |
| `/star` | Open the OMK GitHub repository |
| `/quit` | Quit omk |

### Diagnostics and failure details

`/debug` previews runtime identity, terminal state and the latest typed outcome
without saving or contacting a provider. The existing TUI debug shortcut opens
the same preview instead of dumping the transcript.

`/debug save` explicitly creates a new `omk-debug-*/diagnostics.json` under the OS
temporary directory and prints its path. It does not upload or overwrite a report.
POSIX directory/file permissions are `0700`/`0600`; Windows access follows the
temporary directory's ACLs. Delete that directory when it is no longer needed.

The version-1 JSON report contains approved metadata fields only. It excludes
messages, prompts, images, tool output, rendered screen text, raw errors,
configuration, environment values, credentials, local paths, session/run IDs and
provider/model/tool names. Launch and UI module paths are visible locally, not
saved. Metadata such as timestamps and message counts can still describe your
workload; review a report before sharing it.

There is no raw-transcript option in this command. Old `omk-debug.log` files are
not deleted or rewritten and may contain private transcripts. Explicit raw ANSI
capture via `OMK_TUI_WRITE_LOG` remains a separate, sensitive debugging facility;
see [TUI components](tui.md#debug-logging).

**Runtime identity:** The UI entry file's SHA-256 is observed at module initialization
and compared with the same file during inspection. Missing, oversized, virtual or
unreadable files are `unavailable`, not healthy. This is a single-file observation,
not a fingerprint of all dependencies or proof of the exact executed bytes.
An unchanged entry does not establish that a build includes current source changes.
The package has no embedded build-to-commit binding, so build revision is reported
as unavailable rather than inferred from checkout `HEAD`.

`/reload` refreshes resources, not core JavaScript modules. Its last completion time
is shown separately. Core changes need an authorized build where applicable and a
restarted process. Source-mode QA does not update an installed launcher.
The reload completion notice repeats this boundary: core code stays unchanged in the
running process. After an update, quit and relaunch OMK, then use `/resume` if needed.
Reload does not restart the process or approve any previously blocked action.

**Failure cards:** Cause, impact and next action appear before technical fields.
Ctrl+O (or the configured `app.tools.expand` binding) expands kind/phase/cause code,
observation source, retry flags, run ID, timestamp and route. Credential-shaped
values are masked even when input redaction is disabled; terminal controls are
removed. These local details are not the saved report.

Cards never retry, repair or approve effects. Retryability and automatic-retry
safety stay separate; possible/confirmed side effects require inspection before
repeating work. Duplicate delivery of the same termination is coalesced; separate
failed attempts remain visible. Completed runs stay quiet, and compaction
cancellation retains its concise status. Journal, print, JSON and RPC termination
contracts are unchanged.

Focused regression tests: `test/interactive-mode-diagnostics.test.ts` and
`test/tui-diagnostics.test.ts` in `packages/coding-agent`. These cover the real
command adapter, sensitive-field exclusion, private report creation, runtime file
changes/unavailability, forced masking, narrow-terminal wrapping and theme changes.

### Durable Goals

Use `/goal <objective>` to create or update the durable goal for the current working directory; `/goal` without arguments shows its status. `/goal verify <command>` approves an acceptance check: it runs after each settled turn, and the goal completes only when the check passes on the current workspace. `/goal verify` with no command re-runs the approved check. Passing `--reuse` skips that run when the passing receipt in the current goal generation still matches the workspace; `--force` forces a fresh run even then. Reuse is opt-in because an acceptance result can depend on more than file contents. `/goal verify` reads its own flags (`--reuse`, `--force`/`--rerun`, `--auto`, `--lock`, `--lock-tests`) only before the command; a flag after the command stays part of it. Put `--lock <path>` (repeatable) or `--lock-tests` there to hash files when you approve the check: a pass after any locked file changed is refused, so weakening a test cannot satisfy the goal. `--lock-tests` covers tracked and unignored files matching `test/`, `tests/`, `__tests__/`, `*.test.*`, `*.spec.*`, `test_*.py`, `*_test.go`, plus the root `package.json`. See [Run Protocol](run-protocol.md#durable-goal-lifecycle) for the authoritative persistence, round-limit, continuation, acceptance, and SDK lifecycle rules.

## Built-in Harness Safeguards

`DefaultResourceLoader` enables these first-party safeguards:

| Safeguard | Behavior | Opt out |
| --- | --- | --- |
| Identical-loop guard | Warns from the third consecutive identical tool call, or the third repeat of a two- or three-call cycle with the same args, and blocks the sixth | `OMK_IDENTICAL_LOOP=0` |
| Tool-pair repair | Removes unmatched tool-use and tool-result blocks from outbound context | `OMK_TOOL_PAIR_REPAIR=0` |
| Model prompt presets | Adds model-specific execution guidance for GPT-6 Astra and supported Claude, Kimi, GLM, and Grok models | `OMK_PROMPT_PRESET=0` |
| DeepSeek engine | Adds DeepSeek-only guidance and prunes oversized successful tool results in outbound context at 80% context pressure; original history stays intact | `OMK_DEEPSEEK_HARNESS=0` |
| Goal controller | Registers `/goal`, continues active goals within their round limit after each settled turn, and completes a goal when its approved acceptance check passes | `OMK_GOAL_CONTROLLER=0` |
| Finish check | In headless runs, adds scope, early-save, edge-case and environment rules to the system prompt and one verification turn after a run that changed the workspace; with `OMK_TIME_BUDGET_SEC`, also tells the run to save outputs at 75% of the budget | `OMK_FINISH_CHECK=0` |
| Deliverable guard (experimental) | Off by default. With `OMK_DELIVERABLE_GUARD=on`, headless runs keep the last valid copy of each output file the prompt names, are reminded at 40% of `OMK_TIME_BUDGET_SEC` when one is missing, and get a missing or broken file restored at 90% and when the run settles | Off unless set |

These built-ins remain active with `--no-extensions`. A custom `ResourceLoader` owns its own extension set and does not receive them automatically.

Claude models use a clean prompt context by default: OMK keeps tools, skills, and the Claude preset but omits all discovered context documents. This avoids provider false positives caused by unrelated instruction text. Set `OMK_CLAUDE_CONTEXT_FILES=1` to restore those files for Claude.

### DeepSeek

The default-on `deepseek_harness` engine follows the current selected model,
including recognized DeepSeek IDs on gateways. It does not run `dsh`, change
provider settings or permissions, or upload session logs. Its independent
`OMK_DEEPSEEK_HARNESS=0` opt-out leaves other built-ins unchanged. See
[DeepSeek harness](deepseek-harness.md) for the upstream assessment, exact model
boundary, pruning limits, and verification scope.

### GPT-6 Astra

When the resolved model ID is exactly `gpt-6-astra`, the built-in preset appends
`<model_preset id="gpt-6-astra">` at `before_agent_start`. Provider-qualified IDs
such as `openai/gpt-6-astra` and `openrouter/openai/gpt-6-astra` match the same
model. Similar names, dated variants, and other GPT models do not select this
preset. Select the configured model through `/model`; the preset does not add
model availability to an account. `--thinking ultra` is a selector alias for
Astra's documented ceiling `max`; OMK does not send `reasoning.effort: "ultra"`.

The Astra guidance encourages completing authorized work, asking only material
clarifying questions, explaining any skill instruction that blocks progress,
writing concise prose, delegating independent work when permitted, and using
focused verification without unnecessary repeat runs. Explicit user requests
outrank advisory skill guidance within higher-priority instructions and runtime
permissions. Pending tool results must be accounted for before claiming completion.

Each new request selects guidance from its current model and fresh base prompt;
switching models does not carry the Astra preset into the next request.
`OMK_PROMPT_PRESET=0` disables the existing model-preset built-in, including Astra.
API parameters and transport capabilities remain controlled by the provider/runtime
configuration.

## Automatic Thinking Level Routing

`/think <level>` sets the thinking level manually. Manual levels always win: choosing a concrete level leaves auto routing, so no auto router runs.

`/think auto` enables the deterministic local v4 router (no network calls). Versioned auto commands are no longer accepted; choose `/think auto` for automatic routing or `/think <level>` for a manual override.

The auto router classifies each prompt into a task class (trivial, simple edit, code generation, debug, refactor, review, plan) and maps it to a recommended level, from `minimal` for trivial prompts up to `xhigh` for planning work.

The routing core is deterministic and local. It looks only at bounded turn signals such as:

- prompt length
- presence of code fences or diff markers
- keyword families
- leading intent, localized edit objects, diagnostic evidence, review scope, plan briefs, refactor cues, and implementation objects
- bounded negation of whole-prompt matches and short-range compound-intent detection across a leading conjunction
- recent auto-router task history in the session
- context pressure buckets
- the subagent lane type, when one is set

v4 reports a confidence band (`high`, `medium`, `low`), the score margin between the top two task classes, and a fallback reason on every turn, none of which carry prompt text. When confidence is low or no weighted signal decided the class, v4 raises the resolved level by one step above what the same task class would otherwise resolve to; confidence never lowers it. v4 is checked against a gold-set evaluation harness with fixed train/dev/holdout splits and accuracy, macro-F1, severe-under-allocation, and class-flip/McNemar checks.

Precedence:

- Manual `/think <level>` always wins.
- The router only resolves levels while `auto` mode is active.
- Auto-resolved levels apply per turn only and never overwrite the persisted default thinking level in settings.

Resolved levels are clamped to the model's capabilities: models without `xhigh`/`max` are capped at their highest supported level, and models without reasoning support bypass the router entirely.

The v4 learning path is available only through the global `reasoningRouterLearning` setting and is off by default. When enabled, `/think auto` loads one validated, session-pinned bias snapshot, applies a bounded `-2..2` ladder-step bias, and appends a privacy-safe record containing only bounded enums, booleans, and buckets. A later explicit `/think <level>` choice adds one directional `s1-override` record for the same decision. Project-local settings cannot enable the feature, and records never contain raw prompts, repository paths, diffs, session identifiers, provider payloads, tool output, or hook output.

Default ledgers and snapshots are isolated by an opaque hash of the canonical repository or git worktree root. Compile the current repository's accumulated records between sessions:

```bash
omk router-feedback compile-bias --cwd /path/to/repository
```

Compilation is deterministic. It creates a randomized same-directory temporary file exclusively, enforces POSIX mode `0600`, then atomically renames it over the snapshot; this is atomic replacement, not `fsync`-backed crash durability, and explicit output paths should use a trusted directory. Snapshot loading fails closed on malformed or internally inconsistent cells, including any nonzero bias backed by fewer than five strong records. A session pins either a snapshot or a miss on its first learning-enabled auto turn, so later compilations are observed only by sessions that have not yet attempted that load. Fixed `biasSnapshotPath` or `feedbackLedgerPath` session settings remain explicit compatibility overrides and can intentionally share state across repositories; pass matching `--out` or `--ledger` paths to the compiler when using them.

The ledger intentionally keeps causal buckets instead of free-form memories or raw trajectories. This follows CLIN's causal-abstraction approach ([arXiv:2310.10134](https://arxiv.org/abs/2310.10134)) and session-boundary updates from the Red Queen Gödel Machine ([arXiv:2606.26294](https://arxiv.org/abs/2606.26294)); CTIM-Rover found that repository-level episodic memories could add distracting noise and failed to improve its base coding agent ([arXiv:2505.23422](https://arxiv.org/abs/2505.23422)).

The Adaptorch advisory bridge is also global-only and default-off. Its timeout, TTL, consult-budget, and circuit-breaker lifecycle is wired, but the current advisory transport is a no-op and cannot change the router level.

## Message Queue

You can submit messages while the agent is still working:

- **Enter** queues a steering message, delivered after the current assistant turn finishes executing its tool calls.
- **Alt+Enter** queues a follow-up message, delivered after the agent finishes all work.
- **Escape** aborts and restores queued messages to the editor.
- **Alt+Up** retrieves queued messages back to the editor.

On Windows Terminal, Alt+Enter is fullscreen by default. Remap it as described in [Terminal setup](terminal-setup.md) if you want omk to receive the shortcut.

Configure delivery in [Settings](settings.md) with `steeringMode` and `followUpMode`.

Switching the model or thinking level while the agent works applies to its next request.

## Sessions

Sessions are saved automatically to `~/.omk/agent/sessions/`, organized by working directory.

```bash
omk -c                  # Continue most recent session
omk -r                  # Browse and select a session
omk --no-session        # Ephemeral mode; do not save
omk --name "my task"    # Set session display name at startup
omk --session <path|id> # Use a specific session file or session ID
omk --fork <path|id>    # Fork a session into a new session file
```

Useful session commands:

- `/session` shows the current session file and ID.
- `/tree` navigates the in-file session tree and can summarize abandoned branches.
- `/fork` creates a new session from an earlier user message.
- `/clone` duplicates the current active branch into a new session file.
- `/compact` summarizes older messages to free context.

External controllers can inspect stored sessions without starting the TUI:

```bash
omk sdk session status [id] [--json]
omk sdk session tail [id] [--limit 20]
omk sdk session inspect [id]
omk sdk session send <id> "message"
```

`send` appends a user-message entry; it does not wake or execute an agent. See [SDK](sdk.md#inspect-persisted-sessions-from-the-cli) for flags and output formats.

See [Sessions](sessions.md) and [Compaction](compaction.md) for details.

### Session Doctor and Recovery

```bash
omk session doctor                              # inspect all stored sessions
omk session doctor --session <path|id>          # inspect one session
omk session doctor --session <path|id> --repair --dry-run
omk session doctor --session <path|id> --repair
```

The doctor verifies the session's complete JSONL prefix, run journal, compaction envelopes/transactions, replay-evidence links, workspace, and provider/model binding. `--dry-run` plans repairs without writing. Repair mode takes the session owner lease, so it refuses a session that is open in another OMK process (`session_in_use`). It rechecks file hashes under that lease before writing and only allows unambiguous missing tool results, exact trailing-fragment quarantine, unclosed-run crash recovery, and stale compaction abandonment. Duplicate/orphan tool results, duplicate IDs, broken hashes/chains, and changed preconditions are refused.

Session and journal bytes after the final newline are copied byte-for-byte to a `.quarantine-*` file before the original is atomically rewritten to its valid complete prefix. Opening a session uses the same complete-prefix rule; `SessionManager.getQuarantineReport()` reports any startup quarantine.

Each agent attempt writes fsynced `run_started` and `run_finished` records to `<session>.runjournal`. An unclosed valid run is recorded as an inferred `process_crash` on the next startup. JSON/RPC emit `session_termination`; text and TUI errors include kind, provider/model, retryability, cause, run ID, and next action. Recovered retries therefore record the failed attempt and a later `completed` attempt.

## Context Files

OMK loads `AGENTS.md` or `CLAUDE.md` at startup from:

- `~/.omk/agent/AGENTS.md` for global instructions
- parent directories, walking up from the current working directory
- the current directory

During the same project-directory walk, it loads `PRD.md`, `ARCHITECTURE.md`, `DESIGN.md`, `RULES.md`, `TASKS.md`, and `PROGRESS.md` once each. Use `omk init --project` to create missing project documents without overwriting existing files. With `OMK_PROJECT_CONTEXT_BOOTSTRAP=1`, a bare `omk` launch also creates them in an otherwise empty Git repository root; it is off by default. See [User context setup](context-files.md) for the exact scope and preservation rules.

Use context files for project conventions, commands, safety rules, and preferences. Disable all context document loading with `--no-context-files` or `-nc`.

The core prompt builder places a fixed runtime trust boundary before loaded context and skill metadata. Global context can constrain project context, but loaded resources cannot expand user authorization or override active runtime/security controls. Context paths and text are XML-escaped before prompt assembly so resource content cannot break out of its structural envelope. This is defense in depth, not a code sandbox: extensions are executable trusted code and can explicitly rewrite the system prompt or final provider payload.

### System Prompt Files

Replace the default system prompt with:

- `.omk/SYSTEM.md` for a project
- `~/.omk/agent/SYSTEM.md` globally

Append to the default prompt without replacing it with `APPEND_SYSTEM.md` in either location.

Replacing or appending the default prompt does not remove the core runtime trust boundary; OMK inserts it after custom prompt text and before context files and skills.

## Exporting and Sharing Sessions

Use `/export [file]` to write a session to HTML.

Use `/share` to upload a private GitHub gist with a shareable HTML link.

If you use omk for open source work and want to publish sessions for model, prompt, tool, and evaluation research, see [`badlogic/omk-share-hf`](https://github.com/badlogic/omk-share-hf). It publishes sessions to Hugging Face datasets.

## CLI Reference

```bash
omk [options] [@files...] [messages...]
```

### Package Commands

```bash
omk install <source> [-l]     # Install package, -l for project-local
omk remove <source> [-l]      # Remove package
omk uninstall <source> [-l]   # Alias for remove
omk update [source|self|omk]   # Update omk and packages; reconcile pinned git refs
omk update --extensions       # Update packages only; reconcile pinned git refs
omk update --self             # Update omk only
omk update --extension <src>  # Update one package
omk list                      # List installed packages
omk config                    # Enable/disable package resources
```

These commands manage omk packages, not the omk CLI installation. To uninstall omk itself, see [Quickstart](quickstart.md#uninstall).

See [OMK Packages](packages.md) for package sources and security notes.

### Session Doctor

```bash
omk session doctor [--session <path|id>] [--repair [--dry-run]]
```

Exit codes: `0` healthy or successfully repaired, `1` issues found or dry-run repairs available, `2` refused/usage/CAS failure.

### Provider Doctor

```bash
omk provider doctor <provider-id> [--level <0|1>] [--model <model-id>] [--timeout <ms>] [--probe-model <model-id>]
```

Diagnoses one provider and prints a single sanitized JSON document. Exit codes are stable: `0` ok, `1` diagnosis failed, `2` usage error. The legacy flag form `omk --doctor-provider <provider-id>` (with `--doctor-level`, `--doctor-model`, `--doctor-timeout`) remains an alias.

- **Level 0** (default) — static checks only, no network: config resolution, URL/scheme/address policy, model↔provider relation, credential presence.
- **Level 1** (`--level 1`) — adds non-generative, GET-only reachability probes (root + `/models`) with strict timeouts, no redirects, and DNS/address pinning. Results use the exact probe categories `ok | network | auth | unsupported-endpoint | server`: a root or `/models` 404 is neutral (`unsupported-endpoint`), 401/403 is an auth failure, and 5xx is a `server` failure.
- **Level 2** — reachable only via the explicit `--probe-model <model-id>` opt-in: sends one minimal-token generative request (`max_tokens: 1`) to the completions endpoint. **This may incur provider costs**; the JSON result marks it with `"costWarning": true`. No tool-call probe is ever sent.

Config sources, highest precedence first: `models.json`, `KIMI_BASE_URL`/`KIMI_MODEL_NAME` env, `~/.kimi/config.toml` root keys, then `[providers.<name>]` TOML tables with `type = "openai_legacy"` — the last are classified `custom-openai-compatible`, so native-only checks (login, native config) are skipped and endpoint reachability is checked instead. Credentials, URL userinfo/query/fragment, request bodies, and response bodies never appear in the output; malformed TOML is reported by line number only.

### Resource Doctor

```bash
omk doctor resources [--json]
omk doctor resources --report [--json]
```

The first form probes current host pressure. `--report` does not probe the host;
it scans at most 500 bounded local resource-observation journals and emits only
aggregate pressure/action/probe-health counts. It opens bounded regular files
without following symlinks and never includes paths, prompt or decision IDs,
digests, a command field, or raw capacity. Only reason-qualified records count
toward the 30-record floor; the report always requires human false-positive
review and never promotes `adaptive`.

### Modes

| Flag | Description |
| ------ | ------------- |
| default | Interactive mode |
| `-p`, `--print` | Print response and exit |
| `--mode json` | Output all events as JSON lines; see [JSON mode](json.md) |
| `--mode rpc` | RPC mode over stdin/stdout; see [RPC mode](rpc.md) |
| `--export <in> [out]` | Export a session to HTML |

If the final assistant response reaches the model's output-token limit (`stopReason: "length"`), print mode preserves the partial response, warns on stderr, and exits with status `1` rather than claiming success. JSON mode also returns status `1` for this incomplete result.

A tool call in a reply that reached the output-token limit never runs, because its arguments may be cut off. Each call gets an error result that asks the model to send smaller calls. After three such replies in a row the run ends with an error.

In print mode, omk also reads piped stdin and merges it into the initial prompt:

```bash
cat README.md | omk -p "Summarize this text"
```

An inline prompt after `-p` may start with a dash when it contains a space or newline, such as `omk -p "- fix the failing test"`. A one-word dash token (`-foo`) or a prompt that starts with a `--name=value` token (`"--retries=3 is wrong"`) is still read as an option. Put `--` before such a prompt to pass it as text:

```bash
omk -p -- -foo
omk -p -- "--retries=3 is wrong, fix it"
```

### Model Options

| Option | Description |
| -------- | ------------- |
| `--provider <name>` | Provider, such as `anthropic`, `openai`, or `google` |
| `--model <pattern>` | Model pattern or ID; supports `provider/id` and optional `:<thinking>` |
| `--api-key <key>` | API key, overriding environment variables |
| `--thinking <level>` | `off`, `minimal`, `low`, `medium`, `high`, `xhigh`, `max`, `ultra` |
| `--models <patterns>` | Comma-separated patterns for Ctrl+P cycling |
| `--list-models [search]` | List available models |

### Session Options

| Option | Description |
| -------- | ------------- |
| `-c`, `--continue` | Continue the most recent session |
| `-r`, `--resume` | Browse and select a session |
| `--session <path\|id>` | Use a specific session file or partial UUID |
| `--fork <path\|id>` | Fork a session file or partial UUID into a new session |
| `--session-dir <dir>` | Custom session storage directory |
| `--no-session` | Ephemeral mode; do not save |
| `--name <name>`, `-n <name>` | Set session display name at startup |

### Tool Options

| Option | Description |
| -------- | ------------- |
| `--tools <list>`, `-t <list>` | Allowlist specific built-in, extension, and custom tools |
| `--exclude-tools <list>`, `-xt <list>` | Disable specific built-in, extension, and custom tools |
| `--no-builtin-tools`, `-nbt` | Disable built-in tools but keep extension/custom tools enabled |
| `--no-tools`, `-nt` | Disable all tools |
| `--read-scope <paths>` | Restrict routed read access to comma-separated roots |
| `--write-scope <paths>` | Restrict routed write access to comma-separated roots |
| `--exec-scope <patterns>` | Restrict routed shell commands to comma-separated allow patterns |

Scope options apply to the domain loadout selected from the CLI prompt. They require `OMK_DOMAIN_ROUTING` and an initial prompt; startup fails rather than ignoring an explicit scope. Write access outside a write root and commands outside an exec pattern are denied.

Built-in tools: `read`, `bash`, `edit`, `write`, `grep`, `find`, `ls`.

A long text `read` returns a bounded window and continuation marker. Truncation may spill the selected window to a randomly named owner-only directory under the OS temporary directory and report that path; the directory uses mode `0700` and the file `0600` on POSIX. A first line that alone exceeds the byte cap is clipped without a spill. An inspection-only tool allowlist is therefore not a strict no-write filesystem boundary.

### Resource Options

| Option | Description |
| -------- | ------------- |
| `-e`, `--extension <source>` | Load an extension from path, npm, or git; repeatable |
| `--no-extensions` | Disable extension discovery |
| `--skill <path>` | Load a skill; repeatable |
| `--no-skills` | Disable skill discovery |
| `--prompt-template <path>` | Load a prompt template; repeatable |
| `--no-prompt-templates` | Disable prompt template discovery |
| `--theme <path>` | Load a theme; repeatable |
| `--no-themes` | Disable theme discovery |
| `--no-context-files`, `-nc` | Disable context document discovery and loading |

Combine `--no-*` with explicit flags to load exactly what you need, ignoring settings. Example:

```bash
omk --no-extensions -e ./my-extension.ts
```

### Other Options

| Option | Description |
| -------- | ------------- |
| `--system-prompt <text>` | Replace default prompt; context files and skills are still appended |
| `--append-system-prompt <text>` | Append to system prompt |
| `--verbose` | Force verbose startup |
| `-h`, `--help` | Show help |
| `-v`, `--version` | Show version |

### File Arguments

Prefix files with `@` to include them in the message:

```bash
omk @prompt.md "Answer this"
omk -p @screenshot.png "What's in this image?"
omk @code.ts @test.ts "Review these files"
```

### Examples

```bash
# Interactive with initial prompt
omk "List all .ts files in src/"

# Non-interactive
omk -p "Summarize this codebase"

# Non-interactive with piped stdin
cat README.md | omk -p "Summarize this text"

# Named one-shot session
omk --name "release audit" -p "Audit this repository"

# Different model
omk --provider openai --model gpt-4o "Help me refactor"

# Model with provider prefix
omk --model openai/gpt-4o "Help me refactor"

# Model with thinking level shorthand
omk --model sonnet:high "Solve this complex problem"

# Limit model cycling
omk --models "claude-*,gpt-4o"

# Inspection-only tool allowlist; a long read may create a private temp spill
omk --tools read,grep,find,ls -p "Review the code"

# Disable one extension or built-in tool while keeping the rest available
omk --exclude-tools ask_question
```

### Environment Variables

See [Environment Variables](environment-variables.md) for the authoritative variable list and exact startup semantics.

## Design Principles

OMK keeps the core small while shipping a first-party MCP client and a small default harness layer for loop detection, context repair, model guidance, and durable goals. Broader subagent runtimes, permission UIs, plan mode, and background bash remain extension or package concerns.

For the full rationale, read the [blog post](https://mariozechner.at/posts/2025-11-30-omk-coding-agent/).
