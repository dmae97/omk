# K1 Google image history unit

Date: 2026-12-18. Branch: `feat/k1-google-thought-signature` (PR #635).
Scope: request bytes for Google Generative AI history with image blocks in user
turns and tool results. Not the SSE response parser, Vertex or live transport.

## Oracle

`scripts/fixtures/google-image-recorder.ts` drives the real `streamGoogle`,
`transformMessages` and `@google/genai` through an in-memory `fetch`
(synthetic key, no network). 27 cases recorded before any Rust change. SHA-256 of
`native/omk-providers/tests/fixtures/google-image.json`: `363d05880af74b3eee9a8ef9e36476da7b32e9732ebf16b4fa15b9e6041c7656`.

Recorded surface:

- vision models: user images become top-level `inlineData {data, mimeType}`.
- no vision: images become the shared placeholders (user / tool), consecutive
  placeholders collapse, an existing placeholder text absorbs the next image.
- tool results on Gemini >= 3 and non-Gemini models: images go into
  `functionResponse.parts[].inlineData {mimeType, data}`; image-only results say
  `(see attached image)`; errors keep the images.
- Gemini < 3 (`gemini-` or `gemini-live-` + major < 3, case-insensitive,
  zero-padded): a separate user turn `Tool result image:` + images after the
  response; several results each get their own turn.
- version edge cases: `gemini-10`, `gemini-300`, no version, `gemini-live`
  without a version.

## Rust

`Input.vision: Option<bool>` (model `input` includes `image`). An image in the
history with no `vision` is refused, as in the other providers. User and tool
content reuse `request_content::InputContent` and `texts` (4096-block limit,
placeholder collapse). Top-level and nested inline parts are separate types
because the SDK re-orders top-level parts only.

## Verification

| Check | Result |
| --- | --- |
| RED `cargo test --test google_image` before the port | refused unknown `vision` |
| GREEN `--test google_image` | 27/27 |
| Recorder `--check` (5 corpora), `google-fixtures.test.mjs` | pass |
| `cargo clippy --all-targets -D warnings`, `cargo test` | 0 warnings, 35 ok |
| Hand mutants (live prefix, case, see-attached text, legacy image turn, user placeholder, u8 overflow guard, missing-vision guard) | all 7 fail |
| `node scripts/check-native.mjs` | exit 0 |
