# K1 Google thought-signature and cross-model history unit

Date: 2026-12-18. Base: `origin/main` at `fda0d4c5cc`.
Scope: request bytes for Google Generative AI assistant history that carries
thinking blocks, `textSignature`/`thinkingSignature`/`thoughtSignature`, or comes
from another provider/model. Not complete K1, RC2, live dispatch, Vertex or
installed-runtime acceptance.

## Oracle

`scripts/fixtures/google-signature-recorder.ts` is the tool recorder with a new
scenario set: it drives the real `streamGoogle`, `transformMessages` and the
`@google/genai` SDK through the same in-memory `fetch` (synthetic `faux-key`, no
network). The 25-case fixture was recorded before any Rust change. SHA-256 of
`native/omk-providers/tests/fixtures/google-signature.json`:
`c158e5d6f49db0f43e1e1b4c10fde928ff8ae8ce8877b976c86d2910db42ec5e`.
`google.json` and `google-tools.json` are unchanged.

Recorded surface:

- same model: thinking becomes `{text, thought: true, thoughtSignature?}`; text
  keeps a valid `thoughtSignature`; calls keep theirs next to `functionCall`;
  empty text/thinking survive only with a valid signature; redacted thinking is
  replayed like any other thinking.
- signature validity (`isValidThoughtSignature`): length a multiple of 4, base64
  alphabet, at most two `=`; padded, short, URL-safe and padding-only cases.
- another provider or model: every signature is dropped, thinking becomes plain
  text, empty and redacted thinking disappear.
- ids for `claude-`/`gpt-oss-` targets: cross-model ids are rewritten per UTF-16
  unit to `[A-Za-z0-9_-]` and cut to 64; the matching tool result follows the map;
  same-model ids stay raw.

## Rust

`Input` takes an optional target `provider`; assistant messages take optional
`provider`/`model` (absent = the target's). Assistant `api` is not an input field,
so it is always the target's. An assistant `provider` without an input `provider`
is refused instead of guessed. `RawBlock` accepts each signature field only on its
own block type; cross-type fields are refused.

## Verification

| Check | Result |
| --- | --- |
| Recorder `--check`, `scripts/test/google-fixtures.test.mjs` | 3 corpora unchanged, pass |
| RED: `cargo test --test google_signature` before the port | refused unknown `provider` |
| GREEN `--test google_signature` / `google_tools` / `google` | 25 cases each, refusals pass |
| Hand mutants (length check, cross keeps signature, cross `thought`, no ids) | all 4 fail |
| `node scripts/check-native.mjs` | exit 0 |

## Open

Assistant `api` mismatch, images in results, multimodal function responses, the SSE
response parser, Vertex and live transport.
