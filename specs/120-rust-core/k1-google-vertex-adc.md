# K1 Google Vertex with Application Default Credentials

Date: 2026-12-23. Branch: `feat/wp01-t005-vertex-adc`.
Scope: what `streamGoogleVertex` does without an API key. It finds a Google credential, trades
it for an access token and sends the request with that token. Not a completed call with a real
Google credential, and not the installed OMK runtime.

## Oracle

`scripts/fixtures/google-vertex-adc-recorder.ts` drives the real `streamGoogleVertex` with the
installed `@google/genai` 1.52.0, `google-auth-library` 10.6.2 and `gcp-metadata` 8.1.2. It
points `node:http` and `node:https` at a loopback server and replaces `fetch`, so no request
leaves the machine. The clock is frozen and RS256 adds no randomness, so the signed assertion
compares byte for byte. The signing key is the published example of RFC 7515 A.2.1.

Each of the 90 cases holds an environment, the files, every credential request with its answer,
and then either the Vertex request or the error.
SHA-256 of `google-vertex-adc.json`: `18b80b0e88ccb6b032e86e081ad6fa557ef792877a141918edc2096fdecbfa90`.

- Headers that Node's HTTP stack sets, `accept` included, are not recorded. Neither are
  `user-agent` and `x-goog-api-client`, which name Google's Node libraries and their versions.
- A JWT is stored as three segments, because secret scanners flag a whole one.
- A wait between two attempts is recorded as gaxios asks for it. The recorder does not sleep
  through it.
- `gcp-metadata` decides once per process whether it runs on Google Cloud. The recorder resets
  that decision for each case. Without the reset the first case decides for all of them.

## Credentials as a list of hops

`Vertex::prepare` picks the credential as `google-vertex.ts` does. An API key wins. A missing or
blank key, a `<...>` placeholder and `gcp-vertex-credentials` mean Application Default
Credentials.

`adc::Credentials::discover` turns every kind of credential into a list of hops. A hop is one
HTTP request and the rule that reads its answer. The token of the last hop authorizes the call.

| Credential | Hops |
| --- | --- |
| gcloud user login | `User` |
| service account key | `Key`, an RS256 assertion signed by the approved `rustls` ring provider |
| attached service account | `Metadata` |
| impersonated service account | the hops of its source, `Impersonate` |
| workload or workforce identity | `Subject` if a URL serves the identity token, `Federate`, `Impersonate` if the file names an account |
| workforce login | `Workforce` |

Hops do no I/O, so `src/vertex/tests.rs` replays the recording through them. The replay also asks
the transport whether it would have sent each request. `adc::Tokens` sends them, with the retries
of google-auth-library: three for status 408, 429 and 5xx, two when nothing answers, and three
when a known metadata server does not answer. The waits before them are 100, 500 and 1500 ms.

No dependency was added.

## One exchange per token lifetime

The Node provider exchanges the credential again for every model call. `adc::Tokens` keeps the
last access token of a process until five minutes before it expires, which is the margin of
google-auth-library. Another credential, key or quota project never gets the kept token.

Concurrent calls wait for one exchange and share how it ended, failure included. The next call
tries again. A deadline or a cancellation is not shared, because it belongs to one call.

A kept token can be revoked before it expires. A 401 for a kept token gets one new token and one
more attempt, before any event reaches the caller. A 401 for a new token is final, as in Node. So
is a 401 for an `Authorization` header that the catalog configures, because no token was sent.

## Where Rust differs from Node

- A token request goes only to `https://*.googleapis.com`. Node follows any endpoint that a
  credential file names, so a planted file can collect a token there.
- A project holds lowercase letters, digits, `-`, `.` and `:`. A location holds lowercase letters,
  digits and `-`. Both become part of the URL.
- A URL that serves an identity token may use plain HTTP on this machine, on a link-local address,
  or when `Metadata-Flavor` is its only header, as on Google's metadata server. Node allows any
  host.
- AWS, executable and X.509 identity sources are refused by name. So is a universe other than
  `googleapis.com`.
- One attempt of a credential request may take 30 seconds, and the deadline of the call bounds all
  attempts. Node waits without a limit.
- Node asks whether the metadata server exists before it asks for a token. Rust asks for the
  token. A machine that is not known to be on Google Cloud gets one attempt of three seconds, the
  limit of Node's first question. As in Node, an answer that Google did not sign means that there
  is no metadata server.
- Node also recognizes a Compute Engine machine by its MAC address. Rust reads the BIOS vendor.
- Rust does not ask the metadata server for a project ID, because a Vertex call must name one.
- Refusals are typed and hold no file content, path or server text. Known OAuth and Google API
  error names are kept.
- Proxy variables are ignored, as in the rest of this crate.
- `user-agent` and `x-goog-api-client` are not sent.

## Verification

| Check | Result |
| --- | --- |
| RED `tests/vertex_cli.rs` before the port | 4 of 4 failed with `UnsupportedProvider` |
| Oracle replay | 90 of 90 cases |
| Catalog Vertex models through the `provider` executable over loopback | 24 of 24, 0 of 24 before |
| Token requests for three calls in one process | Node 3, Rust 1 |
| Token requests when four concurrent calls meet a 503 | 4, one exchange with its three retries |
| Invented credentials sent to Google's own token servers | Node and Rust got the same answer: 401 `invalid_client` for a user login, 400 `invalid_grant` for a key, 400 `invalid_request` for a workload |
| Hand mutants, one broken line at a time | 63 of 63 fail a test. Then 4 of 4 for the waits, which had no test until then |
| Recorder `--check` (9 corpora) | pass |
| `cargo clippy --all-targets -D warnings`, `cargo test` | 0 warnings; 155 passed, 0 failed, 1 ignored as before |

These defects surfaced after the first replay was green:

- The replay sends nothing, so it could not see that the transport refused `http://localhost`.
  The google-auth-library README has a local server hand out identity tokens. The replay now asks
  the transport's own rule about every recorded request.
- A credential request had no time limit of its own. A silent server held every other call.
- An independent review found four more. `GOOGLE_VERTEX_BASE_URL` was not trimmed. A refusal by
  another cloud's metadata server read as a refused credential. Waiting calls repeated a failed
  exchange one after another, 16 requests for four calls. A 401 for a configured `Authorization`
  header sent the model request twice.
- A real user login showed one more. Google refused it with `invalid_grant` and the subtype
  `invalid_rapt`, which means that a person must log in again. google-auth-library says so and
  Rust did not. Now it does, and the recording holds the case.
- The recorder slept through the retries and took 8 to 13 seconds, where each other recorder takes
  about one. All of them share a test with a limit of 45 seconds. It records the waits now.
- Mutants showed twelve rules without a test that fails without them, the waits last. Each has one
  now.

## Open

A call with a real credential that Google accepts, which WP01 leaves optional. AWS, executable
and X.509 identity sources. The tests and the recorder expect a machine that is not on Google
Cloud.
