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
and cost comes from the pricing table. 44 cases (32 recorded before the parser, 12 before
the byte-level revision). SHA-256 of `google-stream.json`: `5ac72a90792bf92dd78b9e84f22f353b54c5e1b77cfa0dec65088282f2707427`.

Covered: text/thinking block switching and deltas, `thought: false`, signatures
(latest non-empty wins, signature-only parts ignored), tool calls (JS-order argument
JSON, missing args, missing or empty name), `responseId` (first non-empty), finish
reasons (`MAX_TOKENS`, safety family, tool calls forcing `toolUse`, unknown reason
error), usage (cached input, thoughts, replacement, negative and fractional counts,
missing total), framing (`\n\n`, `\r\r`, `\r\n\r\n`, comments, non-`data:` events,
incomplete tail, whitespace tail), first candidate only.

Byte level (the body is served as recorded `ReadableStream` reads): a UTF-8 sequence split
across reads, invalid bytes and overlong/surrogate encodings as U+FFFD per maximal subpart
(`TextDecoder`), a truncated sequence completed or dropped at the end; a transport error in
an open text block, after a tool call and after `STOP`; an abort mid-thinking, before any
byte, and after a clean or `SAFETY` body (abort wins over the finish reason).

## Rust

`native/omk-providers/src/google_stream.rs`: `GoogleStream::new(provider, model, now_ms)`,
`feed(&[u8]) -> events`, `finish(transport_error, aborted) -> events`. Decoding uses
`<[u8]>::utf8_chunks`; only a sequence cut off by the end of a read is carried over.
`finish` follows streamGoogle's order: a transport error or incomplete tail fails with the
block still open; otherwise the block closes, then abort, then an error finish reason. Arguments reuse `tool_schema::js_reparse`.
Generated ids follow `name_Date.now()_counter`; the counter is per stream, while Node's
is module-global, so ids for calls without an id differ across Node streams in one
process. That difference is not observable in one stream and is documented, not hidden.
A non-2xx body never reaches the parser: the SDK raises an `ApiError` first, so it belongs to
the dispatch boundary.

## Verification

| Check | Result |
| --- | --- |
| Recorded reads / one-byte reads | 44/44 each |
| Generated id rule (missing and duplicate ids) | pass |
| Hand mutants, byte revision (7: pending carry, replacement, truncation position, abort reason, transport error, abort check, close order) | all fail |
| Hand mutants, first revision (12: delimiters, order, `thought`, empty signature, toolUse override, responseId, negative tokens, total, incomplete tail, unknown reason, name default, candidate) | all fail |
| Recorder `--check` (7 corpora), `google-fixtures.test.mjs` | pass |
| `cargo clippy --all-targets -D warnings`, `cargo test` | 0 warnings, 37 ok |
| `node scripts/check-native.mjs` | exit 0 |

## Dispatch boundary

`native/omk-providers/src/stream_dispatch.rs` is shared by Google and OpenAI-compatible Chat
Completions. Its internal parser accepts a builder's `{url, method?, headers, body}` value
(an omitted method is POST, any other refused; `host`, `content-length` and
`transfer-encoding` refused; header values marked sensitive; scheme, host and userinfo checked
by the transport). `send(parser, transport, limits, cancellation, on_event)` streams the body
through a `ResponseStream` (`GoogleStream`, `CompletionsStream`) and returns the final message.

- A non-2xx status stops reading at its first byte; the body is never parsed or echoed and
  the error is `provider response failed`.
- Cancellation reports `aborted` / `Request was aborted`; other transport failures report
  `provider response failed`.
- `GoogleStream::feed` caps the unterminated buffer at 1 MiB (`MAX_BUFFER_BYTES`, matching
  `sse::Decoder`), clears buffered bytes on overflow, emits `SSE buffer exceeds 1 MiB`, and
  stops accepting further frames. Drained frames totaling over 1 MiB continue to succeed.
- `Prepared::send` stops reading from the transport immediately once the parser emits an
  `error` event.
- `Prepared::new` and `Prepared::header` are removed from the public API; external callers
  must go through catalog-checked constructors (`Prepared::google` and
  `Prepared::completions`), and header verification runs over loopback HTTP.

`tests/stream_dispatch.rs` runs both providers over loopback HTTP through `Prepared::google`
and `Prepared::completions`: the request body arrives byte for byte with every recorded
header, a recorded Node stream comes back as the same events and final message, an
SSE-shaped 403 body never reaches the events, a mid-stream cancel ends `aborted`, and both
oversized `Content-Length` and chunked responses past `Limits.max_response_bytes` terminate
with `stopReason: "error"` / `errorMessage: "provider response failed"` (never `done`). Defect found here: the shared boundary first required `method`, which
the Chat Completions builder omits, so every OpenAI request was refused. Hand mutants (status
ignored, abort as error, headers dropped, `host` allowed, non-POST allowed, `method`
required, final message not tracked) all fail on a fresh build.

Not in this part: credential and catalog resolution (the next section), retries and cost
(`k1-retry-cost.md`), the `provider` binary route, and Vertex project/location/ADC
(`k1-google-vertex-adc.md`).

## Credential and catalog access

`native/omk-providers/src/access.rs` resolves what a request needs before it is built:
`Access::resolve(catalog, Route {provider, model, api, unsupported}, snapshot, sources, env)`
finds the catalog model, checks its API and refuses providers needing state this crate does
not have, resolves the key (runtime, store, environment, then the provider config `apiKey`;
an empty key is missing), and resolves catalog headers (model, provider config, model
override, `$VAR` expansion, `authorization: Bearer` when `authHeader` is set).
`Access::admit` refuses a built request whose base URL, model, API, provider or vision
disagree with the catalog model, so the key only goes to the catalog's own endpoint.

`Prepared::google` and `Prepared::completions` use it; catalog headers override the
builder's, and `host`/`content-length`/`transfer-encoding` are refused from either source.
Chat Completions refuses `github-copilot` (per-request headers) and the Cloudflare providers
(templated endpoints).

Refusal order: catalog, model, API/unsupported, credential, request target, headers. This
differs from the Anthropic `dispatch::prepare`, where a bad catalog header wins over a wrong
endpoint; the Anthropic path keeps its own copy (its OAuth and server-fallback rules) and is
not merged here.

`tests/stream_access.rs`: runtime and config keys, Bearer token, `$VAR` catalog headers
overriding builder headers, each refusal's error (missing and empty stored key, wrong API,
unknown model, foreign base URL, foreign provider, unresolved header, reserved header),
unsupported providers. Found while testing: a `null` overlay `apiKey` makes the catalog
invalid (Node's custom-provider rule), and no test covered an empty stored key until its
mutant survived. Hand mutants (base URL, provider, API, unsupported list, empty key,
config key, catalog headers, reserved catalog header) all fail.

Done since: retries and cost in `k1-retry-cost.md`, the `provider` binary route, and Vertex
project/location/ADC in `k1-google-vertex-adc.md`.
