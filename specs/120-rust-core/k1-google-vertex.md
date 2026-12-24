# K1 Google Vertex request unit (API-key path)

Date: 2026-12-18. Branch: `feat/k1-google-thought-signature` (PR #635).
Scope: request bytes `streamGoogleVertex` sends with an API key. Not project/location/ADC
resolution, the SSE response parser or live transport.

## Oracle

`scripts/fixtures/google-vertex-recorder.ts` drives the real `streamGoogleVertex`,
`transformMessages` and `@google/genai` (`vertexai: true`) through an in-memory
`fetch` (synthetic key, no network). 21 cases recorded before the Rust change.
SHA-256 of `google-vertex.json`: `ad358d5243dd4d39df279c7f9ac9445135c36435574919645b17c80b90896947`.

- URL: blank, empty or `{location}` base URLs use the SDK's global
  `https://aiplatform.googleapis.com/v1/`; otherwise the trimmed base URL, plus `/v1`
  unless a path segment matches `^v\d+(beta\d*)?$` (`v1`, `v1beta`, `v1beta2`, `v2/proxy`;
  not `v2x`, `xv1`, `v1betax`). Then `publishers/google/models/<id>:streamGenerateContent?alt=sse`.
- History: `api: "google-vertex"` is the same API; `google-generative-ai` is cross-API
  (signatures dropped, thinking as text, `claude-` ids normalized).
- `functionCall` keys keep the google-shared.ts order `name, args, id` (the Gemini API
  path rebuilds them as `id, args, name`).

## Rust

`Input.api` (`google-generative-ai` default, `google-vertex`) selects the URL rule, the
same-API comparison and the `functionCall` key order.

## Verification

| Check | Result |
| --- | --- |
| RED `cargo test --test google_vertex` before the port | refused unknown `api` |
| GREEN | 21/21 |
| Recorder `--check` (6 corpora), `google-fixtures.test.mjs` | pass |
| `cargo clippy --all-targets -D warnings`, `cargo test` | 0 warnings, 36 ok |
| Hand mutants (call key order, `{location}`, never versioned, loose beta suffix, hard-coded api, trailing slash) | all 7 fail |
| `node scripts/check-native.mjs` | exit 0 |

## Open

Done since: project, location and Application Default Credentials in
`k1-google-vertex-adc.md`, the Google SSE response parser in `k1-google-stream.md`. Still open:
a call with a real key.
