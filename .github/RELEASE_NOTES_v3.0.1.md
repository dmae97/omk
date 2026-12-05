# OMK v3.0.1

Patch release on top of OMK 3.0.0 focusing on sandbox read-only integrity, verified memory safety and freshness, dynamic reasoning ordering, pricing-certainty classification, skill-selection stability, router policy verification, CI test-path normalization, and release-surface hygiene.

## Highlights

- **Read-only sandbox propagation**: `verified-bash-adapter` and `SessionBashRuntime.executeVerified` now forward `readOnly` end-to-end so default persistent `/plan` sessions enforce sandbox write denial.
- **Verified memory safety & freshness**: `verified-memory-prune.ts` preserves records on transient disk I/O and unverifiable-source errors instead of deleting them, while `SessionMemory.enrich()` forwards `nowMs` into `v2` freshness-decay selection.
- **Pricing certainty (`known` / `free` / `unknown`)**: `omk-ai` distinguishes confirmed paid, confirmed free, and unconfirmed placeholder model rates (`getModelPricingStatus`, `isCostComparableForRouting`, `resolveComparableCostUsd`, `UsageCost.pricingStatus`) and records `pricingStatus` in turn metrics.
- **Dynamic reasoning & explicit skill preservation**: Exhaustively ranks all `ThinkingLevel` values (`off` through `ultra`) in `allocateDynamicReasoningBudget`, and keeps explicitly selected skills and their dependencies intact during greedy pruning (>12 candidates).
- **Router policy verification & promotion**: Adds host-computed policy content hashing and approval binding, attributed execution evidence aggregation, bounded finite verification for bias cells, and frozen-task promotion evaluation alongside the 210/210 gold regression guard.
- **Release-surface & CI recovery**: Normalizes nested test paths in `packages/ai` and `packages/tui` and expands `check-release-surface.mjs` to scan packed npm tarball paths and text content for accidental private leakage.

All eight public npm packages move to `3.0.1` in lockstep. See the [coding-agent changelog](../packages/coding-agent/CHANGELOG.md#301---2026-11-28) for full details.
