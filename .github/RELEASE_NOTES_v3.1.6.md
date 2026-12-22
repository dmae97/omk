# OMK v3.1.6

Patch release on top of OMK 3.1.5. It fixes two defects in the opt-in native subagents, removes internal modules that nothing called, and lets the npm publish job request provenance attestations.

## Highlights

- **Native subagent fixes (`packages/coding-agent`, #638).**
  - With `OMK_NATIVE_SUBAGENTS=1`, the CLI registers the session runner, so `invoke_subagent` can start a worker. Before, only the SDK entry point registered it.
  - Killing a subagent keeps its `share` or `branch` worktree while it holds uncommitted files or commits that no other ref has, and the kill result names the kept path.
  - Native subagents stay off by default. The default lazy tool schema still leaves their tools out of model requests; set `OMK_CORE4_LAZY_SCHEMA=0` to expose them.
- **Unused internal modules removed (#638).**
  - Removes the lane isolation planner, package gallery, run usage ledger, computer-use MCP presets and verified-cost metric from `packages/coding-agent`, and the operation-trace and effect-journal modules from `packages/agent`.
- **npm publishing (#638).**
  - The publish job now holds `id-token: write` so npm can attach a provenance attestation. Authentication still uses the npm token. Check the npm registry for whether an attestation is listed.

All eight public npm packages move to `3.1.6` in lockstep. See the [coding-agent changelog](../packages/coding-agent/CHANGELOG.md#316---2026-12-22) for details.
