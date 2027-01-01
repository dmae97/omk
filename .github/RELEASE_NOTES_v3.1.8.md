# OMK v3.1.8

Patch release on top of OMK 3.1.7. It hardens outbound context protection and tiered compaction, preserves bytes and modes in `edit` and opt-in patch tools, expands `tool_search` and read-only `bash` safety, adds WorkBuddy refusal details, advances native `omk-providers` authentication and credential support, and cleans up repository boundary artifacts.

## Highlights

- **Outbound context and compaction (`packages/coding-agent`, #651, #652, #653).**
  - Stale-output masking (`OMK_COMPACT_MASK_STALE_TOOL_OUTPUT`) and tiered compaction (`OMK_TIERED_COMPACTION`) no longer shorten tool results the model has not answered yet; when keeping them would fill 75% or more of the context window, compaction still runs.
  - Tiered compaction no longer folds a file read after a later edit or re-read failed, no longer clears a failed check unless the same command passes, and no longer shortens `bash` output over 3 KB before the model sees it once.
  - Shortened tool results now fill their 3 KB byte budget with whole lines instead of stopping at 15 head and 25 tail lines.
- **Edit fidelity, tool discovery, and read-only bash safety (`packages/coding-agent`, `packages/agent`, #648, #654, #655).**
  - Opt-in patch tools (`OMK_TOOL_MORPHING`) move and restore files byte for byte with their mode; `edit` refuses non-UTF-8 files and preserves line endings outside the replaced text.
  - `tool_search` finds extension tools hidden by `OMK_CORE4_LAZY_SCHEMA` even when no MCP server is connected, and a found tool is callable on the next turn of the same run. `Agent.prepareNextTurn` also receives the finished turn's context.
  - The read-only `bash` classifier rejects abbreviated long options such as `sort --outp=file` and `tail --fol`, plus file-writing `tree -R` and `file -C`.
- **Provider and native `omk-providers` updates (`packages/ai`, `native/omk-providers`, #656, #657, #658, #659).**
  - WorkBuddy errors now include the provider's explanation when a request is refused.
  - Adds Vertex Application Default Credentials support, static OpenCode OAuth key resolution in Rust, and opted-in Rust config command execution in `native/omk-providers`.
- **Repository boundary hygiene (#660).**
  - Removes the unreferenced local Python dispatch script under `scripts/adaptorch-dispatch/` and replaces workstation-specific absolute paths in historical notes, planning records, comments, and test defaults with neutral placeholders or environment-only lookup (`ADAPTORCH_SOURCE`).

All eight public npm packages move to `3.1.8` in lockstep. See the [coding-agent changelog](../packages/coding-agent/CHANGELOG.md#318---2026-12-31) for details.
