# K2+ `1jehuang/jcode` B1 dependency pre-review

Date: 2026-12-21. Reference commit: `1jehuang/jcode` at `8bbcecc41f737e137d658e95a40678bb45be529e` (MIT License, v1.11.8).
Scope: pre-review classification for upcoming K2 through K7 selective porting. This document approves zero new dependencies and changes no `Cargo.toml` or `Cargo.lock`.

Source policies: `specs/120-rust-core/decisions.md` (B1 bundle approval with exact `=` pins, B5 no committed `vendor/`, B6 MIT header plus `NOTICE`), `scripts/check-native.mjs` (`BANNED_NATIVE_PACKAGES`), and `1jehuang/jcode` `docs/SECURITY_DEPENDENCIES.md`.

## 1. Zero new external dependencies (portable under current B1 pins)

| `jcode` crate or module | External deps in `jcode` | OMK note |
|---|---|---|
| `jcode-compaction-core` | `serde_json` | Matches existing `serde_json =1.0.154` pin. |
| `jcode-command-risk` | None (pure `std` plus `jcode-env`) | Inline env lookup or adapt to OMK config boundary. |
| `jcode-fuzzy` | None (pure `std`) | Directly portable with MIT header and `NOTICE`. |
| `jcode-agent-runtime` | `thiserror`, `tokio` (`sync`) | Portable with zero new deps if `Display` and `Error` are hand-written instead of `thiserror`. |
| `jcode-transport` (Unix path) | `tokio` (`io-util`, `net`, `time`) | Matches existing `tokio =1.54.1` features except `io-util`/`net`/`time` check per crate. |

## 2. Requires owner B1 review bundle before lockfile change

| Target stage | Candidate crates | License note | Required gate |
|---|---|---|---|
| K1/K2 error helpers | `thiserror` | MIT OR Apache-2.0 | Pin exact `=` version. Note PR #633 (`omk-ai`) uses `thiserror = "2"` without `=` and sits outside the `omk-providers` B1 graph. |
| K4 Windows IPC | `windows-sys`, `hex`, `sha2` | MIT OR Apache-2.0 | Needed only under `cfg(windows)` named-pipe transport in `jcode-transport`. `sha2 =0.10.9` already appears in `omk-harness`. |
| K6 terminal UI | `ratatui`, `crossterm`, `unicode-width`, `unicode-segmentation`, `pulldown-cmark`, `arboard` | MIT / MIT OR Apache-2.0 | Use crates.io releases only per B5 no-vendor rule. Do not import `vendor/ratatui-jcode` unless profiling proves a bottleneck and the owner approves a separate B1 bundle. Audit `ratatui` transitive `lru` (`RUSTSEC-2026-0002`) and `paste` (`RUSTSEC-2024-0436`). |

## 3. Hard-blocked (`BANNED_NATIVE_PACKAGES` or open RustSec in `jcode`)

| Crate or stack | Reason |
|---|---|
| `aws-lc-rs`, `aws-lc-sys` | Listed in `scripts/check-native.mjs` `BANNED_NATIVE_PACKAGES`. Keep `rustls` on `ring`. |
| `openssl`, `openssl-sys`, `native-tls`, `hyper-tls`, `tokio-native-tls` | Listed in `BANNED_NATIVE_PACKAGES`. |
| `git2`, `libgit2-sys`, `libssh2-sys`, `libz-sys`, `curl`, `curl-sys`, `bindgen` | Listed in `BANNED_NATIVE_PACKAGES`. |
| `syntect`, `bincode` | `jcode` tracks `RUSTSEC-2025-0141` (unmaintained `bincode`). |
| `lettre` | `jcode` tracks `RUSTSEC-2026-0141` (not needed by OMK). |
| `imap`, `imap-proto`, `lexical-core` | `jcode` tracks `RUSTSEC-2023-0086` (mail stack excluded from OMK). |
| `lopdf`, `pdf-extract` | `jcode` tracks `RUSTSEC-2026-0187` (PDF stack excluded from OMK). |
| `tract-*`, `tokenizers` | Local embedding stack excluded from OMK; pulls `paste` (`RUSTSEC-2024-0436`) and `rand` (`RUSTSEC-2026-0097`). |
| `reqwest 0.12` | Conflicts with OMK's B1-approved `reqwest =0.13.5` plus `rustls =0.23.46` (`ring`). Adapt ported provider code to `reqwest =0.13.5`. |

## 4. Open follow-up items

- Confirm `rustls-webpki` transitive advisories noted in `jcode` (`RUSTSEC-2026-0098`, `0099`, `0104`, `0049`) against OMK's pinned `rustls =0.23.46` lockfile during the next `cargo audit` run.
- Do not add any crate from section 2 until an exact-pinned B1 bundle review JSON and license notice record are approved by the owner.
