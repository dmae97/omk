# OMK v3.0.5

Patch release on top of OMK 3.0.4. It hardens the coding-agent harness with built-in shell exfiltration and pipe-to-shell blocks, recurring-error stall detection, and a dedicated Gemini prompt preset, fixes tool-pair repair ordering, adds repository quality ratchets and unit test coverage, and refreshes `README.md`.

## Highlights

- **Command safety floor**: `command-safety` now blocks remote pipe-to-shell downloads (`shell.pipe_to_shell`), destructive block-device/filesystem commands (`fs.block_device_destroy`), and credential/secret exfiltration over HTTP (`secret.exfiltration`).
- **Recurring-error stall detection**: `progress-stall` normalizes volatile tokens (timestamps, absolute paths, ports, line numbers) and wires into the built-in `identical-loop` extension so repeated failures with varying arguments trigger stall recovery earlier.
- **Gemini prompt preset**: `prompt-preset` adds a dedicated `gemini` preset for `google*` providers and Gemini models.
- **Tool-pair repair fix**: `tool-pair-repair` excludes orphan tool results that precede tool calls instead of corrupting transcript pairing.
- **Documentation & repo guards**: `README.md` updates its featured community contributor grid (6×4), 3.0.x capabilities, `omk-speak-like-you-eat` package entry, and FAQ/comparison guidance; `SECURITY.md` wording is cleaned up; `check:explicit-any` and `check:open-core` guards plus expanded unit tests (`agent`, `coding-agent`, TUI first-frame benchmark) land on `main`.

All eight public npm packages move to `3.0.5` in lockstep. See the [coding-agent changelog](../packages/coding-agent/CHANGELOG.md#305---2026-12-07) and the [agent changelog](../packages/agent/CHANGELOG.md#305---2026-12-07) for full details.
