# K1 Google Generative AI request unit

Date: 2026-11-30. Base: `origin/main` at `70349b0b87`.
Scope: request bytes for the text-only Google Generative AI surface. Not complete
K1, RC2, live dispatch, Vertex or installed-runtime acceptance.

## Oracle

`scripts/fixtures/google-recorder.ts` drives the real `streamGoogle` and the
`@google/genai` SDK through an in-memory `fetch`. That fetch refuses a retry and
any credential other than the synthetic `faux-key`. `scripts/record-google-fixtures.mjs`
runs it with an isolated `HOME` and an allowlisted environment, and `--check`
compares without rewriting. The 25-case fixture was recorded before any Rust
conversion existed. SHA-256 of `native/omk-providers/tests/fixtures/google.json`:
`43e3ea1c45f9de3c49aa21aedb8a50682d94936dd259a133e67df5b3f6653af4`.

Recorded surface: URL `models/{model}:streamGenerateContent?alt=sse` under the base
URL, `x-goog-api-key` and `content-type` headers (`user-agent` and
`x-goog-api-client` excluded as SDK/platform headers), system instruction omission
for an empty prompt, `maxOutputTokens` including `0`, ECMAScript temperature
numbers, `parametersJsonSchema` tools in input order, `toolConfig` only when tools
exist, thinking budget/level/include-only, disabled-thinking levels for
Gemini 3 Pro and Flash, the non-reasoning model drop, and ECMAScript-trim
assistant history filtering (U+FEFF dropped, U+0085 kept).

## Rust

`native/omk-providers/src/google.rs` builds `{url, method, headers, body}` from
typed input. It reuses the existing canonical base URL check, raw schema
compaction, ECMAScript number formatting and ECMAScript blank set. The
`request-google` executable receives only the input and a fixed synthetic key.

Refused without partial stdout, in both library and executable: oracle fields,
model ids with path or query characters, non-canonical base URLs, image content,
tool calls and results, thinking blocks, unknown tool choice or thinking level,
negative token counts and lone surrogates.

## Verification

| Check | Result |
|---|---|
| Recorder `--check` and `scripts/test/google-fixtures.test.mjs` | 25 cases, fixture unchanged, 1 pass |
| RED against a stub `build_request` | `requests_match_sdk_bytes...` failed with "not implemented"; refusal test passed |
| GREEN `cargo test --test google` | 2 passed: 25 library and 25 executable byte comparisons, 11 refusals |
| gitleaks on the new files | no leaks |

Crate-wide `fmt --check`, Clippy with `-D warnings` and the full test run are
recorded in the PR description with their exit codes.

## Open

Images and multimodal function responses, tool call and result history,
thought-signature replay, `requiresToolCallId` models, `THINKING_LEVEL_UNSPECIFIED`,
custom model headers, `onPayload`, the SSE response parser, Vertex and live
transport remain outside this unit.
