# OMK v3.1.1

Patch release on top of OMK 3.1.0. It cuts runaway reasoning on `max`, fixes the failure signal that adaptive effort reads from bash results, stops cutting long reasoning streams by default, and recommends AdaptOrch routing for dependent multi-step work. No breaking changes.

## Highlights

- **`max` is spent where it pays off.**
  - On the same prompt, `max` used about 7x the output tokens and about 6x the time of `xhigh` (self-measured, one prompt, claude-opus-5-5, adaptive effort off).
  - Adaptive effort (`OMK_ADAPTIVE_EFFORT`, default on) now sends a configured `max` or `ultra` as `xhigh` in the plan and verify phases (and in debug after the 4-stretch limit), and as `high` in explore, edit, build and run, as before.
  - Debug calls, where the same command keeps failing, send the full configured level. That restoration is limited to 4 stretches per session.
  - `OMK_ADAPTIVE_EFFORT=0` sends the configured level for every call.
- **Failures are detected from bash exit text.** bash reports a non-zero exit in the result text and leaves `isError` false, so repeated failures were not classified as debug. A trailing `Command exited with code N` with N non-zero now counts as a failure.
- **Long reasoning streams are not cut by default.** `httpIdleTimeoutMs` now defaults to `0` (disabled), where it was `300000`. Set a positive value to restore a limit.
- **AdaptOrch is recommended for dependent work.** Route the real subtasks and their edges with the MCP tool `adaptorch_route_topology` before starting. The router runs locally and returns an execution order, not a correctness proof. AdaptOrch stays a separate, optional product: nothing is sent until you configure its MCP server. See [OMK + AdaptOrch](../packages/coding-agent/docs/omk-adaptorch.md).

All eight public npm packages move to `3.1.1` in lockstep. See the [coding-agent changelog](../packages/coding-agent/CHANGELOG.md#311---2026-12-13) for details.
