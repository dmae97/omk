# K1 OpenAI-compatible Chat Completions SSE response parser unit

Date: 2026-12-18. Branch: `feat/k1-google-stream` (PR #636).
Scope: the events and final message `streamOpenAICompletions` builds from a streamed body.
Sent through the shared `stream_dispatch` boundary (see `k1-google-stream.md`). Not credentials,
retries, cost, or the Responses API.

## Oracle

`scripts/fixtures/openai-completions-stream-recorder.ts` feeds a synthetic body (a string, or
recorded `ReadableStream` reads ending in a transport error or abort) to the real
`streamOpenAICompletions` and the openai SDK through an in-memory `fetch` (synthetic key,
`maxRetries: 0`, no network). `partial`, `timestamp` and `usage.cost` are removed.
48 cases recorded before the Rust parser. SHA-256 of `openai-completions-stream.json`:
`ece4e1717f70fc643cd09d71fd0ab082d2ad50e880fc36b7d95d30b64506e348`.

Covered: text, empty and null content; finish reasons (`end`, `function_call`,
`content_filter`, unknown, a missing one, an error reason later recovered); reasoning
fields (`reasoning_content`, `reasoning`, `reasoning_text`, first non-empty wins,
opencode-go replay field); interleaved text and thinking; tool calls (streamed, parallel,
by index or id, late id and name, late index, a second id that keeps the first,
truncated, invalid and control-character arguments, JS key order); encrypted
`reasoning_details` as `thoughtSignature`; usage (cached, cache-hit, cache write, choice
fallback, negative and fractional, xAI reasoning with and without a total, xAI by base
URL); `responseId`/`responseModel`; `[DONE]`, `thread.*` events, non-object data,
in-stream `error` (message, code/type metadata, `metadata.raw`), CRLF, comments,
multi-line data, a second choice; a split UTF-8 sequence, a transport error mid-call, an
abort mid-text and after a clean body.

## Rust

`native/omk-providers/src/openai_completions_stream.rs`:
`CompletionsStream::new(provider, model, base_url)`, `feed(&[u8])`,
`finish(transport_error, aborted)`. Framing reuses `sse::Decoder` (the openai and
Anthropic SDK `SSEDecoder`/`LineDecoder` are byte-identical); arguments reuse
`json_parse::parse_streaming_json`; signatures reuse `tool_schema::js_reparse` on the raw
detail text, since `serde_json::Value` does not keep key order.

Defects found against the oracle while porting (each now covered by a case):

- Node keeps every block open and closes all of them after the body, in creation order;
  a text-then-call-then-text stream appends to the first text block.
- Calls are found by stream index, then by any id they were seen with; a later id never
  replaces the first one.
- An `event: error` frame without a truthy `error` member is an ordinary chunk; only a
  truthy `error` member throws, and `providerErrorCode` keeps only non-blank strings.

## Verification

| Check | Result |
| --- | --- |
| Recorded reads / one-byte reads | 48/48 each |
| Hand mutants (14: block closing, single text block, call by index, late id, `[DONE]`, `thread.*`, recovered error, missing finish, xAI reasoning, cache-hit tokens, opencode-go field, `metadata.raw`, same-model `responseModel`, signature key order) | all fail |
| Recorder `--check` (8 corpora), `google-fixtures.test.mjs` | pass |
| `cargo clippy --all-targets -D warnings`, `cargo test` | 0 warnings, 39 ok |
| `node scripts/check-native.mjs` | exit 0 |
