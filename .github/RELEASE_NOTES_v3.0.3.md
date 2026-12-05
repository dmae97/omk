# OMK v3.0.3

Patch release on top of OMK 3.0.2. It stops a plain launch from writing into your repository and fixes two runtime edge cases.

## Highlights

- **No automatic writes on launch**: a bare `omk` launch no longer installs pstack agents into `~/.omk/agent/agents/` or pstack skills into the current repository. `OMK_AUTO_PSTACK=1` restores the automatic setup; `omk init --global` and `omk init --project` install on request.
- **Extension messages during settlement**: an extension that calls `sendUserMessage` without `deliverAs` from `agent_settled` no longer loses the message to `Agent is already processing`. The message is deferred and runs as a new turn.
- **Old Node.js**: `omk` on Node.js older than 22.19 now prints the required version and the standalone binary link, and exits 1, instead of a `SyntaxError` stack trace.
- **README**: community pull request authors are listed near the top.

All eight public npm packages move to `3.0.3` in lockstep. See the [coding-agent changelog](../packages/coding-agent/CHANGELOG.md#303---2026-12-01) for full details.
