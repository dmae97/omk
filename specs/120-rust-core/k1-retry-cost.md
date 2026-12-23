# K1 retry rules and cost calculation unit

Date 2026-12-21. Base `origin/main` at `fda0d4c5cc`.
Scope covers WP01 T002 (`native/omk-providers/src/retry.rs`) and T003 (`native/omk-providers/src/cost.rs`). This unit wires zero runtime callers and changes zero `Cargo.toml` or `Cargo.lock` entries.

## Attribution

Both modules selectively adapt pure-Rust structure from `1jehuang/jcode` (`crates/jcode-provider-core/src/{retry_after,pricing,route_pricing}.rs`, commit `8bbcecc41f737e137d658e95a40678bb45be529e`, MIT License, Copyright (c) 2025 Jeremy Huang) and align behavior with OMK's Node oracle. Root `NOTICE` records the MIT attribution.

## Independent Node oracle

`scripts/fixtures/k1-retry-cost-recorder.ts` calls the real Node implementations (`packages/ai/src/utils/{provider-retry-delay,retry-backoff,retry,status-code}.ts` and `packages/ai/src/{models,usage-share}.ts`) with synthetic inputs and zero network calls. `scripts/record-k1-retry-cost-fixtures.mjs` pins `TZ=UTC` so RFC 7231 asctime dates without an explicit zone remain deterministic across hosts.

| Fixture | Schema | Cases | SHA-256 |
| --- | --- | --- | --- |
| `native/omk-providers/tests/fixtures/k1-retry.json` | `omk.k1-retry.v1` | 31 delay, 10 backoff, 32 assistant error | `3b464fc4bb717a4780aed32db778f78b4c361da303001758464a748ec59c2713` |
| `native/omk-providers/tests/fixtures/k1-cost.json` | `omk.k1-cost.v1` | 15 pricing and cost | `633381022345e3e093457064bdb418eedb9e1a224e702e49f27ae6d700689d22` |

## Rust parity details

- `retry.rs` uses standard library code only and handles `retry-after-ms`, delta-second `retry-after`, IMF-fixdate, RFC 850, and asctime HTTP dates, exponential jitter, backoff clamping (`MAX_RETRY_TIMER_MS`), non-retryable quota and billing guards, retryable error patterns, and transport-context status-code matching.
- `cost.rs` preserves Node's IEEE-754 operation order (`(rate / 1_000_000.0) * tokens` and `(cache_write * short + input * 2.0 * long) / 1_000_000.0`), non-negative sanitization, explicit and implicit `pricingStatus` rules, and 1h cache-write clamping.
- `tests/cost.rs` decodes expected decimal text through `serde_json::value::RawValue` and `str::parse::<f64>()` because the B1-locked `serde_json` feature set omits `float_roundtrip`. On `known-normal.total` (`0.0076500000000000005`), default `serde_json` rounded by 1 ULP while `cost.rs` matched Node's exact bit pattern (`4575469871663925324`).

## Mutation RED proof

- Bypassing `is_non_retryable_limit_error` in `retry.rs` failed `tests/retry.rs` (exit 101, `block-insufficient-quota` expected `false`, got `true`).
- Dropping the `2.0` multiplier on 1h cache writes in `cost.rs` failed `tests/cost.rs` (exit 101, `known-cache-1h.cache_write` expected `0.002325`, got `0.001725`).
- After restoring both files, `tests/retry.rs` (2 passed) and `tests/cost.rs` (1 passed) returned exit 0.

## Dependency delta

None. `scripts/check-provider-dependencies.mjs --graphs` passes unchanged across all six targets.
