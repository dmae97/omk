> omk can create skills. Ask it to build one for your use case.

# Skills

Skills are self-contained capability packages that the agent loads on-demand. A skill provides specialized workflows, setup instructions, helper scripts, and reference documentation for specific tasks.

This source tree includes six public [Neo skills](neo.md) in `resources/neo/skills`. They fill names not supplied by user, project, or explicit skills. `--no-skills` disables automatic loading, while `OMK_BUNDLED_SKILLS=0` disables only the bundled set. Explicit `--skill` paths remain available. Bundled instructions do not install or connect MCP servers; MCP setup remains opt-in. This source integration does not imply that older published packages include Neo.

OMK implements the [Agent Skills standard](https://agentskills.io/specification), warning about most violations but remaining lenient. OMK allows skill names to differ from their parent directory even though the standard disallows it; that rule is suboptimal for shared skill directories used across multiple agent harnesses.

## Table of Contents

- [Locations](#locations)
- [Optional Document Compiler](#optional-document-compiler)
- [How Skills Work](#how-skills-work)
- [Skill Commands](#skill-commands)
- [Skill Structure](#skill-structure)
- [Frontmatter](#frontmatter)
- [Validation](#validation)
- [Example](#example)
- [Skill Repositories](#skill-repositories)

## Locations

> **Security:** Skills can instruct the model to perform any action and may include executable code the model invokes. Review skill content before use.

OMK loads skills from:

- Global:
  - `~/.omk/agent/skills/`
  - `~/.agents/skills/`
- Project:
  - `.omk/skills/`
  - `.agents/skills/` in `cwd` and ancestor directories (up to git repo root, or filesystem root when not in a repo)
- Packages: `skills/` directories or `omk.skills` entries in `package.json`
- Settings: `skills` array with files or directories
- CLI: `--skill <path>` (repeatable, additive even with `--no-skills`)

Discovery rules:
- In `~/.omk/agent/skills/` and `.omk/skills/`, direct root `.md` files are discovered as individual skills
- In all skill locations, directories containing `SKILL.md` are discovered recursively
- In `~/.agents/skills/` and project `.agents/skills/`, root `.md` files are ignored

Disable discovery with `--no-skills` (explicit `--skill` paths still load).

## Optional Document Compiler

Install [`omk-book-to-skill`](book-to-skill.md) to compile PDF, EPUB, DOCX, HTML, Markdown, text, RTF, MOBI, and AZW sources into generated skills. It is an optional OMK package, not a built-in skill, and keeps Python extractors outside OMK core.

### Using Skills from Other Harnesses

To use skills from Claude Code or OpenAI Codex, add their directories to settings:

```json
{
  "skills": [
    "~/.claude/skills",
    "~/.codex/skills"
  ]
}
```

For project-level Claude Code skills, add to `.omk/settings.json`:

```json
{
  "skills": ["../.claude/skills"]
}
```

## How Skills Work

1. At startup, omk scans skill locations and extracts names and descriptions
2. The system prompt includes available skills in XML format per the [specification](https://agentskills.io/integrate-skills)
3. When a task matches, the agent uses `read` to load the full SKILL.md (models don't always do this; use prompting, `/skill:name`, or `!skill:name` to force it)
4. The agent follows the instructions, using relative paths to reference scripts and assets

This is progressive disclosure: only descriptions are always in context, full instructions load on-demand.

### Per-prompt admission limit

With `OMK_SKILL_ADMISSION` enabled (default), each new top-level user prompt can
load up to **10 distinct skill bodies**. This is not a lifetime limit for the
session: the next user prompt gets ten fresh slots without `/new` or a restart.
Explicit skill commands, model `read` calls, automatic loads and worker hand-offs
share the current prompt's allowance. Repeating the same skill and body within
that prompt reuses its slot; a changed body takes another slot.

Queued steering/follow-up input and automatic continuations do not start a fresh
allowance. Neither do compaction, model switches or resume alone. Admission and
prompt-boundary records remain in the session file, so these operations restore
the current scope rather than accumulating every earlier task's skills. Unknown
record versions still fail closed. Skills' names/descriptions in the inventory
or `defaultActiveSkills` are metadata, not loaded bodies, and do not spend slots.
Prompt/token budgets apply independently; `OMK_SKILL_ADMISSION=0` opts out.

### Requests with several capabilities

The skill selector behind automatic loads and provider-harness grants scores the whole
request and, when it has two or more clauses (split at sentence ends, list items, commas and
`and`/`then`/`그리고`-style conjunctions), each clause on its own. A skill counts with its best
clause, so "fix the React layout, add pytest tests, and review the compose networking" can
reach a frontend, a testing and a Docker skill instead of three near-duplicate review skills.
A clause needs three or more content words and two matched words to count. The grant still
holds at most three skills and takes one per clause before a second skill for a clause that is
already covered; the wider explored set is kept as `candidates` with the clause each matched and,
when not granted, the skill that already covers it. An unsectioned single-clause request ranks exactly as
before. An accepted next-task suggestion prompt is matched by its title and scope line, not by
the host's checklist wording.

Markdown ATX headings (`#` through `######`) define explicit request sections. The heading
path is retained with each body clause, so `## React frontend` followed by `Fix spacing`
can match a frontend skill even when either line alone is too short. Nested headings
retain their parent context; sibling headings replace it. Headings inside expanded skill
instructions or fenced code blocks are not request sections, and bare file paths do not
become capability clauses.

For clause matches in sectioned requests, selection takes at most one skill per explicit section. Both
`selected` and `candidates` include its `section` heading path, while `covers` still names
the matching clause. Automatic loading respects that grant instead of filling unused
slots with another skill from an already covered section. The three-skill cap, strong
match threshold, body budget and admission rules remain unchanged, so a section without
a strong match is not automatically loaded. This adds no model or network call.

With automatic loading enabled, sectioned prompts also produce a visible `skill-sections`
message and structured `details.sections`. The message is shown to the operator only: it is
never sent to the model (also after resume) or into compaction and branch summaries.
It covers at most the first 16 sections, with headings cut to 120 characters. Each section lists its selector grants separately
from their actual `loaded` or `in_context` status. Uncovered sections distinguish missing
matches, matches below the strong threshold, the selection cap, a skill assigned elsewhere,
insufficient body context and clauses outside the existing twelve-clause scoring bound.
Body-budget exhaustion, unreadable files and admission refusal are reported from the actual
loading attempt; a selector grant alone is not evidence that instructions were delivered.

For an uncovered section, the message reuses the `!omk` hub resolver against the current
invocable inventory and supplies the installed hub's location plus a section-specific search
query. The operator can read that hub to follow its specialist discovery instructions. When native skill search
is active, the handoff points to `skill_search`; otherwise it points to the available inventory.
Missing or explicit-only hubs are not advertised. This is a metadata handoff: it does not read
or admit additional hub/specialist bodies, execute searches, or increase the grant cap. Skill
admission and body budgets still apply to subsequent reads. Ordinary unsectioned requests,
automatic continuations and flag-off/observe-only prompts emit no section diagnostic message;
the system prompt stays unchanged and run logs still contain hashes and counts only.

### Automatic loading checks the current context

With `OMK_SKILL_AUTO_LOAD` and skill admission enabled (both default on), strong
matches can contribute up to three bodies within the per-prompt skill budget
(12,000 estimated body tokens, using UTF-8 bytes divided by four).
The native session checks its active branch and retained context before skipping
a body that was admitted earlier. If compaction or branch navigation removed the
instructions, a relevant body can be loaded again within the current prompt's
allowance. A body already present is not duplicated. A changed body still needs a new
slot, and compaction or branching does not start a fresh per-prompt allowance.

When `OMK_RUN_LOG_DIR` is set, `skill-autoload.jsonl` includes `contextChecked`,
`contextAbsent` and `restoredFromHistory` for each candidate. These fields record instruction
availability and delivery, not task success or verification. No body cache or
extra model call is introduced. Custom SDK stores without `buildSessionContext`
retain the earlier lifetime deduplication behavior. Set `OMK_SKILL_AUTO_LOAD=0`
to disable automatic loading; explicit skill commands remain available.

### Catalog cache

Startup caches skill metadata in `cache/skill-catalog-v2.json` under the agent
directory. Unchanged, complete fingerprints allow reuse; `.gitignore`, `.ignore`,
and `.fdignore` changes invalidate discovery just like skill file edits. A depth
or entry limit, unreadable path, or symlink cycle makes the fingerprint incomplete,
so OMK uses the original scanner rather than a partial cached inventory. Results
are stored only when fingerprints agree before and after a scan.

Writers use exclusive, owner-only temporary files and atomic rename. Concurrent
writers may replace each other's cache snapshots (causing misses), but do not share
or remove each other's temporary files. The 64-entry limit bounds cached roots,
not the number of skills. Cache hits return cloned metadata; corrupt entries and
legacy v1 files are misses. Legacy files are not deleted or migrated in place.

This is metadata-based invalidation, not an atomic filesystem snapshot, and does
not change scanner precedence, trust rules, or skill availability. Cold scans pay
for a second fingerprint walk; incomplete trees cannot use the cache fast path.

### Default active skills

Set `defaultActiveSkills` in global settings to mark selected discovered skills active in every prompt without repeating `!skill:` invocations:

```json
{
  "defaultActiveSkills": ["programming", "review-work", "security-review"]
}
```

The global-only setting accepts up to 64 exact skill names, not paths or patterns. Only user-scoped discovered skills can satisfy it; a project skill with the same name is not promoted. Project settings cannot replace or clear the list.

OMK adds a compact active-skills marker containing names and, for explicit-only skills hidden from the normal inventory, the location needed to read them. It does not concatenate every `SKILL.md`; descriptions remain in the normal inventory and full instructions stay on-demand. With context budgeting enabled, active inventory entries receive hard priority. `!skill:` and SDK `activeSkillNames` selections merge for that turn; `/skill:` continues to expand the selected skill directly. Unknown or unavailable names have no prompt effect.

This file is an explicit operator choice, so it may activate a skill whose frontmatter otherwise requires direct invocation. Active skills do not expand authorization and apply only when relevant. Keep the list focused because overlapping language or workflow instructions can conflict.

When the native `xai` Grok harness is enabled, OMK may additionally mark up to three matching, non-explicit-only skills active for a non-queued top-level `prompt()` request. It scores the live discovered descriptions; operator and bang selections still merge normally.

### Per-prompt selections keep the system prompt stable

The skill choice of a session's first prompt (harness picks, `!skill:` selections, and the context-budget ranking) is written into the system prompt and then kept for the session, so the provider's prompt cache keeps its prefix. A later prompt whose choice differs gets it as a hidden message after the user message (`<prompt_skills>`), which takes precedence over the system prompt's choice. Only the most recent `<prompt_skills>` message applies. With context budgeting on, the whole budget query (skills and context files) stays frozen to the first prompt, so context files are not re-ranked for later prompts (a known limit; budgeting is off by default). The frozen choice is not saved with the session: after `--resume` the first prompt freezes it again. A rebuilt base prompt (tool, model or settings change, `/reload`) or a change to `defaultActiveSkills` freezes the next prompt's choice again.

With context budgeting on, a later prompt's `<prompt_skills>` message also lists up to five relevant skills (`<relevant_skills>`) ranked against that prompt. A follow-up with no skill signal of its own ("fix it", "이어서 해줘"; every skill below the selector's weak floor) is ranked by the session's last two user prompts as well, the previous one weighted 0.8 and the one before 0.64, each reduced to its first eight distinct tokens to bound the cost. A prompt with its own signal is ranked by itself only, so switching topics drops the previous topic's skills.

### Skill search (`OMK_SKILL_SEARCH`)

With many skills the `<available_skills>` list grows the system prompt by every description. Setting `OMK_SKILL_SEARCH=1` (experimental, default off) switches a session that has more than 24 model-invocable skills and the `read` tool to search mode:

- The system prompt has one fixed line instead of the list, and a fixed `skill_search` tool (`query`, optional `limit` 1–8) is added. Both stay the same for the whole session.
- `skill_search` ranks names and descriptions with BM25 and returns `name — description — location` lines; the agent then reads the SKILL.md it picks. A Korean query also matches by stem, without its 조사 or 하다/되다 ending: "커밋해줘" finds "커밋" and "pdf에서" finds "pdf".
- At each task start, up to three new candidates above a score floor arrive as a hidden `<skill_candidates>` message. A skill is offered once per session. Subagent workers keep the tool but get no candidates (`OMK_SKILL_SEARCH_SUGGEST=0`).
- The index is built on the first search or task start, never at startup, and cached in `cache/skill-index-v1.json` under the agent directory. Changed SKILL.md files (path, size, mtime, inode) or a new index format rebuild it; a corrupt file is a miss. The cache is one file per agent directory, not per project: projects with different skills overwrite it, and the next session in the other project rebuilds it.
- If another tool (an extension, MCP server or SDK tool) is already named `skill_search`, the session keeps the normal skill list and prints one warning; without the flag such a tool never changes the prompt.
- With `OMK_RUN_LOG_DIR` set, `skill-select.jsonl` records session, index, search and suggest events with hashes and counts only, never the query, skill names or paths.

#### Ranking mode (`OMK_SKILL_SELECT`)

`OMK_SKILL_SELECT=bm25|metacon` (experimental, default unset = off) picks how search mode ranks skills; it turns search mode on the same way and wins over `OMK_SKILL_SEARCH`, which stays an alias of `bm25`. The mode is fixed at session start and only changes which skills `skill_search` and the task-start candidates return, never the system prompt or tools.

- `bm25`: the BM25 order above.
- `metacon`: narrows to the BM25 top 64, then picks a set of skills that together cover the words of the query (local capability-coverage planning, no model or network call). Remaining slots are filled in BM25 order. Each result is marked `metacon` or `bm25-fill` in the tool details and the run log.
- In both modes, skills whose SKILL.md content is byte-identical (same content hash) appear once. Duplicates and already-offered skills, including their content-identical aliases, are removed before the 64-candidate cap, so they cannot crowd out remaining matches. The highest-ranked name represents each identical-content group, with ties broken by name. BM25 scores still use the complete searched corpus.
- Any other value (including `wpl`) leaves skill search off and prints one warning.

With 24 skills or fewer, without `read`, or with the flag off, prompts are unchanged.

## Skill Commands

Skills register as `/skill:name` commands and interactive `!` launcher entries:

```bash
/skill:brave-search           # Load and execute the skill
/skill:pdf-tools extract      # Load skill with arguments
!skill:brave-search           # Load and execute from the bang launcher
!brave-search query           # Shorthand when brave-search is a known skill
!omk frontend build a navbar  # Route through OMK role hubs, selecting omk-frontend
```

Arguments after the command are appended after the skill content for the current turn.

In interactive autocomplete, select a `/name` or `/skill:name` skill with Enter or Tab, then write the request and press Enter to submit. Selecting a skill leaves the draft editable; ordinary slash commands such as `/help` still execute on Enter selection.

`!omk <role-or-request>` is a deterministic OMK hub router. Exact role aliases such as `frontend`, `backend`, `loop`, and `plan` select `omk-frontend`, `omk-backend-data`, `omk-loop`, and `omk-plan`; free-form prompts are scored against the same hub vocabulary and fall back to `omk-skills` when no role is clear.

In interactive mode, type `!` to open skill autocomplete. Selecting a skill inserts the explicit `!skill:name` form, and `!omk` is offered when the OMK skill hub index is available. Bash remains available as `! command`, and `!! command` runs bash without sending output to the model. If `!token` is not a known skill, it falls back to bash; use `! command` when a command name might collide with a skill. `!omk` is reserved for OMK hub routing and never falls through to bash.

Toggle skill commands via `/settings` in interactive mode or in `settings.json`:

```json
{
  "enableSkillCommands": true
}
```

### Searchable skill picker

Run `/skills` or `/skills <query>` to browse the current session's discovered skills. Press **Alt+S** while composing a question to open the same picker without clearing the draft. The shortcut is configurable as `app.skills.select`; `/skills` remains available when the terminal reserves that key.

Search matches names and descriptions case-insensitively. Use arrows or PageUp/PageDown to navigate. The preview shows the description, source scope, file location and explicit-only status. Enter inserts one `!skill:name` invocation before the question; choosing another skill replaces a recognized leading invocation rather than stacking it. Escape or Ctrl+C cancels without changing the draft. Images remain attached, and picking never submits a prompt.

The picker uses loaded metadata, not another filesystem scan or a model request. It does not read skill bodies, change `defaultActiveSkills`, enable packages or save settings. It respects `enableSkillCommands`; `/reload` refreshes discovery. The default editor and custom editors inheriting its action handlers support Alt+S; other custom editors can use `/skills`.

This interaction was informed by Pi's [fuzzy skill selector](https://pi.dev/packages/@ramarivera/pi-skill-selector) and [draft-preserving picker](https://pi.dev/packages/pi-skill-picker), inspected on 2026-10-13. OMK reuses its own `Input`, `SelectList` and resource loader; no third-party extension is installed. `$` stays ordinary text, avoiding conflicts with shell variables. Persistent resource enable/disable remains the existing `omk config` workflow described in [Packages](packages.md).

## Skill Structure

A skill is a directory with a `SKILL.md` file. Everything else is freeform.

```
my-skill/
├── SKILL.md              # Required: frontmatter + instructions
├── scripts/              # Helper scripts
│   └── process.sh
├── references/           # Detailed docs loaded on-demand
│   └── api-reference.md
└── assets/
    └── template.json
```

### SKILL.md Format

````markdown
---
name: my-skill
description: What this skill does and when to use it. Be specific.
---

# My Skill

## Setup

Run once before first use:
```bash
cd /path/to/skill && npm install
```

## Usage

```bash
./scripts/process.sh <input>
```
````

Use relative paths from the skill directory:

```markdown
See [the reference guide](references/REFERENCE.md) for details.
```

## Frontmatter

Per the [Agent Skills specification](https://agentskills.io/specification#frontmatter-required):

| Field | Required | Description |
|-------|----------|-------------|
| `name` | Yes | Max 64 chars. Lowercase a-z, 0-9, hyphens; dots may separate segments (e.g. `spec-kitty.plan`). Unlike the standard, OMK does not require this to match the parent directory because that standard requirement is suboptimal for shared skill directories. |
| `description` | Yes | Max 1024 chars. What the skill does and when to use it. |
| `license` | No | License name or reference to bundled file. |
| `compatibility` | No | Max 500 chars. Environment requirements. |
| `metadata` | No | Arbitrary key-value mapping. |
| `allowed-tools` | No | Space-delimited list of pre-approved tools (experimental). |
| `disable-model-invocation` | No | When `true`, skill is hidden from system prompt. Users must use `/skill:name` or `!skill:name`. |

### Name Rules

- 1-64 characters
- Lowercase letters, numbers, hyphens only
- OMK extension: dots may separate non-empty segments (`spec-kitty.plan`, as generated by Spec Kitty for Pi); no leading, trailing or consecutive dots
- No leading/trailing hyphens
- No consecutive hyphens
OMK does not require the name to match the parent directory. The Agent Skills standard does, but that requirement is suboptimal for shared skill directories used by multiple tools.

Valid: `pdf-processing`, `data-analysis`, `code-review`
Invalid: `PDF-Processing`, `-pdf`, `pdf--processing`

### Description Best Practices

The description determines when the agent loads the skill. Be specific.

Good:

```yaml
description: Extracts text and tables from PDF files, fills PDF forms, and merges multiple PDFs. Use when working with PDF documents.
```

Poor:

```yaml
description: Helps with PDFs.
```

## Validation

OMK validates skills against the Agent Skills standard. Most issues produce warnings but still load the skill:

- Name exceeds 64 characters or contains invalid characters
- Name starts/ends with hyphen or has consecutive hyphens
- Description exceeds 1024 characters

Unknown frontmatter fields are ignored.

**Exception:** Skills with missing description are not loaded.

Name collisions (same name from different locations) warn and keep the first skill found.

## Example

```
brave-search/
├── SKILL.md
├── search.js
└── content.js
```

**SKILL.md:**

````markdown
---
name: brave-search
description: Web search and content extraction via Brave Search API. Use for searching documentation, facts, or any web content.
---

# Brave Search

## Setup

```bash
cd /path/to/brave-search && npm install
```

## Search

```bash
./search.js "query"              # Basic search
./search.js "query" --content    # Include page content
```

## Extract Page Content

```bash
./content.js https://example.com
```
````

## Skill Repositories

- [Anthropic Skills](https://github.com/anthropics/skills) - Document processing (docx, pdf, pptx, xlsx), web development
- [OMK Skills](https://github.com/badlogic/omk-skills) - Web search, browser automation, Google APIs, transcription
