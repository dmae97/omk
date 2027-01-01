# Changelog

## [3.1.9] - 2027-01-01

### Changed

- No changes in this package. The version moves to 3.1.9 in lockstep with the other OMK packages.

## [3.1.8] - 2026-12-31

### Changed

- Read `ADAPTORCH_SOURCE` from the environment only in the engine parity test (skipping cleanly when unset) and removed the workstation path from the matching `vera-vocabulary.ts` comment (`#660`). The version moves to 3.1.8 in lockstep with the other OMK packages.

## [3.1.7] - 2026-12-27

### Changed

- No changes in this package. The version moves to 3.1.7 in lockstep with the other OMK packages.

## [3.1.6] - 2026-12-22

### Changed

- No changes in this package. The version moves to 3.1.6 in lockstep with the other OMK packages.

## [3.1.5] - 2026-12-21

### Changed

- No changes in this package. The version moves to 3.1.5 in lockstep with the other OMK packages.

## [3.1.4] - 2026-12-17

### Changed

- No changes in this package. The version moves to 3.1.4 in lockstep with the other OMK packages.

## [3.1.3] - 2026-12-15

### Fixed

- Hardened `policy-wall.ts`, `receipt-signature.ts`, and `work-packet-guard.ts` boundary validation with regression tests in `security-hardening-regression.test.ts`.

## [3.1.2] - 2026-12-14

### Added

- `evaluateParallelWriteCoupling` and `MAX_PARALLEL_WRITE_COUPLING = 0.25` (`coupling-gate.ts`) to compute internal shared-dependency density $\rho = |E_{\text{shared}}| / |V|$ and downgrade coupled parallel write lanes to sequential execution.

## [3.1.1] - 2026-12-13

### Changed

- No changes in this package. The version moves to 3.1.1 in lockstep with the other OMK packages.

## [3.1.0] - 2026-12-09

### Changed

- No changes in this package. The version moves to 3.1.0 in lockstep with the other OMK packages.

## [3.0.7] - 2026-12-08

### Changed

- No changes in this package. The version moves to 3.0.7 in lockstep with the other OMK packages.

## [3.0.6] - 2026-12-07

### Changed

- No changes in this package. The version moves to 3.0.6 in lockstep with the other OMK packages.

## [3.0.5] - 2026-12-07

### Changed

- No changes in this package. The version moves to 3.0.5 in lockstep with the other OMK packages.

## [3.0.4] - 2026-12-04

### Changed

- No changes in this package. The version moves to 3.0.4 in lockstep with the other OMK packages.

## [3.0.3] - 2026-12-01

### Changed

- No changes in this package. The version moves to 3.0.3 in lockstep with the other OMK packages.

## [3.0.2] - 2026-11-30

### Removed

- Removed the unused internal `retryNotBefore` helper. It was never exported from the package entry point.

## [3.0.1] - 2026-11-28

### Changed

- Lockstep release with OMK 3.0.1.

## [3.0.0] - 2026-11-26

- Version alignment only.

## [2.0.4] - 2026-11-23

- Version alignment only.

## [2.0.3] - 2026-11-22

## [2.0.2] - 2026-11-21

## [2.0.1] - 2026-11-15

## [2.0.0] - 2026-11-14

## [1.5.14] - 2026-11-12

## [1.5.13] - 2026-11-11

## [1.5.12] - 2026-11-11

## [1.5.11] - 2026-11-10

## [1.5.10] - 2026-10-27

## [1.5.9] - 2026-10-26

## [1.5.8] - 2026-10-24


## [1.5.7] - 2026-10-23


## [1.5.6] - 2026-10-22


## [1.5.5] - 2026-10-21


## [1.5.4] - 2026-10-20

### Changed

- Lockstep version alignment with OMK 1.5.4. No functional changes in this package.

## [1.5.3] - 2026-10-19

### Changed

- Lockstep version alignment with OMK 1.5.3. No runtime behavior changed in this package.

## [1.5.2] - 2026-10-18

### Changed

- Lockstep version alignment with OMK 1.5.2 to restore publication of all seven workspace packages after the 1.5.1 registry staging conflict. Provider recovery behavior is unchanged from 1.5.1.

## [1.5.1] - 2026-10-18

## [1.5.0] - 2026-10-18

- `ADAPTORCH_DEFAULT_API_URL`, used by `createAdaptOrchApiClientFromEnv()` when `ADAPTORCH_API_URL` is unset, is now `https://adaptorch.com`. The previous `https://api.adaptorch.com` does not resolve, so every default-configured request failed before reaching the API.

## [1.4.3] - 2026-10-17

### Changed

- Lockstep version alignment with OMK 1.4.3. No AdaptOrch service or default transport is enabled by this release.

## [1.4.2] - 2026-10-16

### Changed

- Lockstep version alignment with OMK 1.4.2. No AdaptOrch service or default transport is enabled by this release.

## [1.4.1] - 2026-10-13

### Changed

- Lockstep version alignment with OMK 1.4.1. No AdaptOrch service or default transport is enabled by this release.

## [1.4.0] - 2026-10-11

## [1.3.2] - 2026-10-10

### Changed

- Lockstep version alignment with the OMK packages; no changes in this package.

## [1.3.1] - 2026-10-08

> Published 2026-10-08: tag `v1.3.1` (`a989d88`), GitHub Release and npm `latest` for all seven packages, built from that commit.

### Changed

- Lockstep source-version alignment with the OMK packages. No AdaptOrch service or default transport is enabled by this preparation.

## [1.3.0] - 2026-10-04

### Changed

- Lockstep version alignment with the OMK packages. This cycle's changes live in `open-multi-agent-kit`.

## [1.2.4] - 2026-09-23

### Changed

- Lockstep version alignment with the OMK packages. This cycle's changes live in `open-multi-agent-kit`.

## [1.2.3] - 2026-09-23

### Changed

- Lockstep version alignment with the OMK packages. This cycle's changes live in `open-multi-agent-kit`.

## [1.2.2] - 2026-09-23

### Changed

- Lockstep version alignment with the OMK packages. This cycle's changes live in `open-multi-agent-kit`.

## [1.2.1] - 2026-09-23

### Fixed

- `routeTopology` reads the DAG from the tool's top-level `subtasks`/`dependencies` arguments, so an MCP caller that passes them at the top level is honored instead of failing to see a DAG.

## [1.2.0] - 2026-09-20

## [1.0.0] - 2026-09-18

## [0.99.0] - 2026-09-13

## [0.98.5] - 2026-09-12

### Changed

- Lockstep version alignment with the OMK packages; no additional WPL behavior is introduced by this version update.

## [0.98.4] - 2026-09-10

### Added

- Added side-effect-free service-link helpers for explicit onboarding surfaces.

### Fixed

- Submission now requires apply eligibility, a non-preview run, run IDs and confirmed adjudication. Deep-wall evidence requires nonempty digest/command and exit code zero; deep checks cannot clear a pre-existing human-review requirement.

## [0.98.3] - 2026-09-06

### Added

- Added readonly VERA vocabulary guards and pure `projectProofClosure()`, `projectProofEvaluationFailure()` and `admitVeraOutcome()` projections. Candidate failure, environment uncertainty, missing evidence and open effects stay distinct. A projected `SHIP` is not release authorization; no remote service is called automatically.

## [0.98.2] - 2026-09-02

## [0.98.1] - 2026-08-30

## [0.98.0] - 2026-08-28

## [0.97.0] - 2026-08-24

## [0.96.2] - 2026-08-21

### Fixed

- Updated the topology client to read and validate AdaptOrch's current `topology` response field and six supported topology values. Malformed or obsolete responses now fail closed before approval comparisons.

## [0.96.1] - 2026-08-20

### Notes

- Version lockstep with `open-multi-agent-kit@0.96.1`; no functional changes in this package.

## [0.96.0] - 2026-08-16

## [0.95.2] - 2026-08-15

## [0.95.1] - 2026-08-01

## [0.95.0] - 2026-07-31

## [0.94.1] - 2026-07-27

## [0.94.0] - 2026-07-27

## [0.93.0] - 2026-07-26

## [0.92.0] - 2026-07-23

## [0.91.0] - 2026-07-21

### Changed

- Promoted from experimental design-stage to stable and wired as a runtime dependency of `open-multi-agent-kit` (lockstep `0.91.0`). The package now ships the Work Packet Loop state machine, outcome adjudicator, B2C correctness-wall mapping, deep verification wall, and receipt signing as part of the CLI distribution.

## [0.90.8] - 2026-07-13

## [0.90.7] - 2026-07-11

### Fixed

- Fixed package repository metadata after the GitHub repository rename by aligning it with `dmae97/omk`.

## [0.90.6] - 2026-07-09

### Added

- Added B2C Correctness Wall orchestration APIs (`evaluateCorrectnessWall`, policy wall, deep-wall evidence gate, live/fixture OA transports, repair hints/budget, signed receipts) with unit coverage; advisory evidence-gated verdicts only (not formal correctness proof).

## [0.90.5] - 2026-07-07

## [0.90.4] - 2026-07-04

### Added

- Added deterministic retry-backoff groundwork for AdaptOrch packets: `backoffDelayMs` combines exponential delay caps with stable per-packet jitter so the same packet id and retry count always produce the same delay.

### Changed

- Adjudication reasons are now structured: `AdjudicationResult` and `PerRunVerdict` carry a machine-readable `reason_code` from the closed `ADJUDICATION_REASON_CODES` set alongside the human-readable `reason` string, and `projectVerdictToDisposition` branches on `reason_code` through a compile-time-total disposition table instead of substring-matching the reason text (which could falsely escalate on incidental wording like "scoped variable" or miss reroutes when drift reasons lacked the word "schema"). `CheckResult` gains an optional `code` field so `content_check`/`trace_check` hooks can classify failures (e.g. `SCOPE_VIOLATION`, `SCHEMA_DRIFT`) explicitly.

## [0.90.3] - 2026-07-02

## [0.90.2] - 2026-07-02

### Added

- Added the experimental AdaptOrch-native Work Packet Loop as the private `omk-adaptorch-wpl` workspace package (adaptorch client, work-packet state machine, adjudicator registry, and loop runner). Not published to npm.
