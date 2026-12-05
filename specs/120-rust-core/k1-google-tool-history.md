# K1 Google tool-call history request unit

Date: 2026-11-30. Base: `origin/main` at `e7ab7ab1b4`.
Scope: request bytes for Google Generative AI tool calls and text tool results.
Not complete K1, RC2, live dispatch, Vertex or installed-runtime acceptance.

## Oracle

`scripts/fixtures/google-tools-recorder.ts` drives the real `streamGoogle`, the
`transformMessages` repair and the `@google/genai` SDK through the same in-memory
`fetch` as the text unit (no retry, synthetic `faux-key` only). The recorder script
now records each fixture set once and never rewrites an existing oracle. The 25-case
fixture was recorded before any Rust conversion existed. SHA-256 of
`native/omk-providers/tests/fixtures/google-tools.json`:
`df785cb406c5a93cf4254fafcf7ed7e4cebb3bee2240db6f1838da70f4f341e3`.
`google.json` is unchanged (`43e3ea1c...`).

Recorded surface: `functionCall` parts (`{id?, args, name}`), `functionResponse`
parts (`{name, response: {output|error}, id?}`), consecutive responses merged into
one user turn, text results joined with `\n`, synthetic `No result provided` errors
for unanswered calls (before the next user or assistant turn and at the end),
dropped `error`/`aborted` assistant turns with their results, stale and empty-id
results dropped, ECMAScript-trimmed result ids, duplicate results, and ids only for
`claude-` and `gpt-oss-` models.

## Rust

`google.rs` parses messages through a flat wire struct, so raw tool arguments are
never buffered by a tagged enum, then applies the transform-messages repair and the
convertMessages part mapping. Arguments are re-emitted as
`JSON.stringify(JSON.parse(raw))` by `tool_schema::js_reparse`: array-index keys
first, first-insertion order with the last duplicate's value, ECMAScript numbers.

Refused without partial stdout: thought signatures, non-object arguments, missing
call fields, unknown stop reasons, image tool results, malformed results, thinking
blocks and tool calls inside user content.

## Verification

| Check | Result |
|---|---|
| Recorder `--check`, `scripts/test/google-fixtures.test.mjs` | both corpora unchanged, 1 pass |
| RED: `cargo test --test google_tools` before the port | library refused `call-and-result` |
| GREEN `--test google_tools` / `--test google` | 25+25 byte comparisons each, refusals pass |
| Hand mutants (merge, drop, trim, synthetic, live-id, id models) | all 6 fail the corpus test |
| `js_reparse` unit test against Node `JSON.stringify(JSON.parse(...))` | pass |
| `cargo fmt --check`, `clippy --all-targets -D warnings`, `cargo test` | 0, 0, 32 suites ok |

## Open

Cross-model id normalization, thought-signature replay, images in results,
multimodal function responses, the SSE response parser, Vertex and live transport.
