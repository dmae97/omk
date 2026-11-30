# OMK v3.0.2

Patch release on top of OMK 3.0.1. It hardens goal verification, loop and fleet guards, and session reliability, and continues the Rust provider port.

## Highlights

- **Goal verification you cannot game**: `/goal verify --lock <path>` and `--lock-tests` refuse a passing check after a locked file changed, the active goal survives compaction as a hidden pin, and the write and edit tools refuse `.git/config`. An opt-in `/goal resume` preflight (`OMK_GOAL_RESUME_PREFLIGHT=1`) blocks resuming into a drifted workspace.
- **Loop and fleet guards**: repeating 2-3 call cycles with the same arguments now warn at 3 and block at 6, and fleet admission is serialized so simultaneous sessions respect `OMK_FLEET_MAX_CPU_SLOTS`.
- **Session reliability**: Bash results no longer duplicate on a retried flush, multi-compaction forks rebind correctly, corrupted session trees are detected without touching the JSONL, and turn metrics stay under their 8 MiB cap.
- **Files explorer**: partial results past the directory and search limits, selection-independent wheel scrolling, full previews on 24-row terminals, and a `◧ Files (narrow)` chip when the sidebar does not fit.
- **Compatibility**: `OMK_CLIPBOARD_OSC52` replaces `PI_CLIPBOARD_OSC52` (kept as an alias), and the `omk+pi` manifest dialect prints a deprecation warning.
- **Rust core (spec 120 K1)**: Google Generative AI requests, including tool-call and tool-result history, are compared byte-for-byte against independent Node SDK recordings. This is source and replay parity, not runtime activation.

All eight public npm packages move to `3.0.2` in lockstep. See the [coding-agent changelog](../packages/coding-agent/CHANGELOG.md#302---2026-11-30) for full details.
