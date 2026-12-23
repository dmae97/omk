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
`provider`/`model`/`api` (absent = the target's). An assistant `provider` without an input `provider`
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
| `cargo test` (all targets) after the `api` unit | 34 ok, 0 failed |

## Assistant `api` mismatch

`scripts/fixtures/google-api-mismatch-recorder.ts`, 5 cases recorded before the Rust
change (a new recorder, so the 25-case signature corpus and its source hash stay
fixed). SHA-256 of `google-api-mismatch.json`: `31baba17888d7bf794848a18aba6d707c2003ddac4f03b401e3e5c4290b08f30`.
An assistant `api` other than `google-generative-ai` makes the turn cross-model in
`transformMessages`: signatures dropped, thinking turned into text, redacted and
empty-but-signed blocks removed, `claude-` ids normalized. An explicit
`google-generative-ai` stays same-model. `api` on user/tool-result turns is refused.
RED: refused unknown `api`. GREEN 5/5. Mutants (ignore `api`, any `api` = cross,
`api` allowed on tool results) all fail.

Note: `record-google-fixtures.mjs` never rewrites an existing oracle; delete the
fixture before re-recording a changed scenario set.

## Provenance & cross-model thinking contract

In the Node core, every provider stream initializes `AssistantMessage` with explicit
`api`, `provider`, and `model` (`packages/ai/src/providers/{google,google-vertex,anthropic,openai-completions}.ts`).
When replaying history into Google requests, `transformMessages` (`packages/ai/src/providers/transform-messages.ts`)
intentionally treats any difference in `provider`, `model`, or `api` as cross-origin:
it drops `redacted: true` thinking blocks, removes `thoughtSignature`/`thinkingSignature`
and empty thinking blocks, and downgrades non-empty unredacted thinking text to plain
`{text}` (without `thought: true`).

The Rust serializer (`native/omk-providers/src/google.rs`) matches that Node oracle
behavior verbatim:

- Omitted assistant `provider`, `model`, or `api` fields default to the target so
  earlier text-only and tool-history corpora remain valid.
- Supplying an assistant `provider` without target `Input.provider` fails closed
  (`build_request` returns an error) instead of guessing.
- Offline regression tests in `native/omk-providers/tests/google_signature.rs` pin
  cross-origin redacted/signature stripping, unredacted thinking downgrade, omitted
  origin defaulting, and orphan assistant `provider` refusal.

Note for PR #635 description update: this branch also carries image history
(`k1-google-image.md`) and Vertex API-key requests (`k1-google-vertex.md`).

## Open

Images: `k1-google-image.md`. Vertex API-key requests: `k1-google-vertex.md`. Still
open: the SSE response parser, Vertex project/ADC and live transport.
