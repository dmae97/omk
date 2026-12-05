# OMK v3.0.4

Patch release on top of OMK 3.0.3. It adds new models to the catalog without touching existing entries, fixes a startup crash when `dist/cli.js` is launched directly, and makes the empty-repository context bootstrap opt-in.

## Highlights

- **New models, existing entries unchanged**: the catalogs gain 244 models from 21 providers and OpenRouter image models. No existing model was removed or changed. The generators accept `--add-only` for this kind of refresh. Bedrock Kimi K3.1 stays out of the catalog, like Kimi K3.
- **Direct `dist/cli.js` launch**: starting the CLI from `packages/coding-agent/dist/cli.js` no longer stops with `Theme not found: dark`.
- **No automatic context files**: a bare `omk` launch in an empty Git repository no longer writes project context documents unless `OMK_PROJECT_CONTEXT_BOOTSTRAP=1` is set. `omk init --project` still sets them up on request.
- **Dependencies**: `cross-spawn` 7.1.2 and `glob` 14.0.6.

All eight public npm packages move to `3.0.4` in lockstep. See the [coding-agent changelog](../packages/coding-agent/CHANGELOG.md#304---2026-12-04) and the [ai changelog](../packages/ai/CHANGELOG.md#304---2026-12-04) for full details.
