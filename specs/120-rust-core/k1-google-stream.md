# K1 Google SSE response parser unit

Date: 2026-12-18. Branch: `feat/k1-google-stream` (stacked on PR #635).
Scope: the events and final message `streamGoogle` builds from a
`streamGenerateContent?alt=sse` body. Not dispatch wiring, HTTP transport, retries,
cost calculation or Vertex auth.

## Oracle

`scripts/fixtures/google-stream-recorder.ts` feeds a synthetic SSE body to the real
`streamGoogle` and `@google/genai` `processStreamResponse` through an in-memory
`fetch` (synthetic key, no network) and records every event. `partial`, `timestamp` and
`usage.cost` are removed: `partial` aliases the final message, the clock is not parsing,
and cost comes from the pricing table. 32 cases recorded before the Rust parser.
SHA-256 of `google-stream.json`: `30fef5b53dadfd874e001214b5e69cc3d08cfe4685c1eb5109726f32b371df24`.

Covered: text/thinking block switching and deltas, `thought: false`, signatures
(latest non-empty wins, signature-only parts ignored), tool calls (JS-order argument
JSON, missing args, missing or empty name), `responseId` (first non-empty), finish
reasons (`MAX_TOKENS`, safety family, tool calls forcing `toolUse`, unknown reason
error), usage (cached input, thoughts, replacement, negative and fractional counts,
missing total), framing (`\n\n`, `\r\r`, `\r\n\r\n`, comments, non-`data:` events,
incomplete tail, whitespace tail), first candidate only.

## Rust

`native/omk-providers/src/google_stream.rs`: `GoogleStream::new(provider, model, now_ms)`,
`feed(&str) -> events`, `finish() -> events`. Arguments reuse `tool_schema::js_reparse`.
Generated ids follow `name_Date.now()_counter`; the counter is per stream, while Node's
is module-global, so ids for calls without an id differ across Node streams in one
process. That difference is not observable in one stream and is documented, not hidden.
Not ported: a raw (non-SSE) `{"error": ...}` body that the SDK turns into an `ApiError`.

## Verification

| Check | Result |
| --- | --- |
| Whole body / one-character pieces | 32/32 each |
| Generated id rule (missing and duplicate ids) | pass |
| Hand mutants (12: delimiters, order, `thought`, empty signature, toolUse override, responseId, negative tokens, total, incomplete tail, unknown reason, name default, candidate) | all fail |
| Recorder `--check` (7 corpora), `google-fixtures.test.mjs` | pass |
| `cargo clippy --all-targets -D warnings`, `cargo test` | 0 warnings, 37 ok |
| `node scripts/check-native.mjs` | exit 0 |
