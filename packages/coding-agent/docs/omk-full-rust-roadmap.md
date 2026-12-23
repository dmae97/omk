# OMK 전면 Rust화 로드맵

상태 초안 (2026-12-21 갱신, `1jehuang/jcode` MIT 선별 이식 반영, Rattle 철회)
실행 명세 `kitty-specs/omk-full-rust-01MAAHMH/`
기준 문서 [omk-2-rust-core.md](omk-2-rust-core.md). K 단계의 범위와 수용 게이트는 기준 문서가 정한다. 이 문서는 게이트를 바꾸지 않고 순서, 측정한 규모, 이식 기반, 현재 상태, 단계별 첫 작업만 더한다.

## 1. 목표

OMK 코어 전체를 TypeScript에서 Rust로 옮긴다. 최종 상태(K8)는 다음과 같다.

- Rust 코어가 기본이고 Node 코어는 제거된다.
- Node는 코어 소유자가 아니라 **확장 호스트의 런타임**으로만 남는다. 기존 TypeScript 확장은 계속 동작한다.
- 사용자 데이터(세션 파일, `settings.json`, `auth.json`, `models.json`, `~/.omk` 구조)는 바뀌지 않는다. 마지막 Node 코어로 되돌아가도 같은 세션을 읽을 수 있어야 한다.
- `specs/constitution.md`의 lockstep npm 패키지 8개 이름과 배포 방식은 유지한다(구 기준 문서 작성 당시 7개). Rust 바이너리는 GitHub Release 자산으로 배포한다(결정 E1).
- `https://github.com/1jehuang/jcode`(MIT License, `Copyright (c) 2025 Jeremy Huang`, 고정 커밋 `8bbcecc41f737e137d658e95a40678bb45be529e`, v1.11.8)의 검증된 코어 크레이트와 모듈을 OMK `native/` 계약 위에 선별 이식한다.

옮기지 않는 것: `packages/initcheck`, `packages/promptguard`(Go 모듈), Orbit·gpui-flow 데스크톱 클라이언트(공개 RPC의 클라이언트).

## 2. `jcode` 선별 이식 전략과 경계

`1jehuang/jcode`(MIT, 커밋 `8bbcecc41f737e137d658e95a40678bb45be529e`)는 전체 포크나 통째 교체가 아니라 선별 이식 기반으로 쓴다. 전체 포크를 채택하지 않는 이유는 다음과 같다.

1. **사용자 데이터와 롤백 호환.** `jcode`는 `~/.jcode/` 아래 자체 JSON, SQLite, 서버 레지스트리 형식을 쓴다. 통째 교체하면 OMK의 `~/.omk` JSONL 형식과 Node 롤백 계약(`FR-007`, `SC-003`)이 깨진다.
2. **TypeScript 확장 호스트 부재.** `jcode`는 셸 스크립트 수명주기 훅(`docs/HOOKS.md`)과 self-dev 재컴파일만 제공한다. OMK의 `ExtensionAPI` 28개 이벤트, 24개 API 메서드, 커스텀 UI, `omk+pi` 호환 계약을 대체할 수 없다.
3. **OS 샌드박스 부재.** `jcode`는 명령 패턴 게이트(`bash_destructive_gate`)와 선택적 Docker `elastic-linux` 릴레이를 쓴다. OMK가 기본 강제하는 Linux `bubblewrap`(`omk-execution`)과 macOS `sandbox-exec` 감독이 없다.
4. **의존성 및 보안 정책.** `jcode` 워크스페이스는 99개 크레이트(`jcode-serverless`, `gmail`, `google_calendar`, `telegram`, `mobile_sync`, `jarvis_voice`, `ambient`, `telemetry-worker` 등), `vendor/ratatui-jcode`(`patch.crates-io`), `reqwest 0.12`와 `rustls/aws_lc_rs` 스택을 끌어들인다. `docs/SECURITY_DEPENDENCIES.md`에는 미해결 RustSec 권고 11건(`bincode`/`syntect`, `paste`, `lru`, `rand`, `lettre`, `rustls-webpki` 4건, `lopdf`, `lexical-core`/`imap`)이 기록되어 있다. OMK는 `specs/120-rust-core/decisions.md`의 B1(단계별 의존성 번들 승인과 `=` 고정), B5(저장소 `vendor/` 커밋 금지, `--locked` 빌드), B6(파일 상단 MIT 출처 표기와 `NOTICE` 갱신)을 지킨다.

K1부터 K7까지의 선별 이식 및 제외 범위는 다음과 같다.

| 단계 | `jcode` 이식 및 참고 대상 (`8bbcecc41f737e137d658e95a40678bb45be529e`) | 유지하는 OMK 계약 | 제외 대상 |
|------|-----------------------------------------------------------------------|-------------------|-----------|
| K1 공급자 (`WP01`) | `crates/jcode-provider-core`(`retry_after.rs`, `pricing.rs`, `route_pricing.rs`, `catalog_refresh.rs`, `failover.rs`, `completion_usage.rs`), `crates/jcode-schema-dialect`, `crates/jcode-provider-{anthropic,openai,gemini,openrouter,copilot,cursor,bedrock}`, `crates/jcode-app-core/src/network_retry.rs`, `crates/jcode-base/src/{model_pricing,kv_cache_monitor}.rs` | `reqwest =0.13.5`, `rustls(ring)`, Node oracle fixture | `jcode-provider-antigravity*`, `jcode-provider-grok-build*`, `jcode-azure-auth`, `reqwest 0.12`/`aws_lc_rs` |
| K2 루프·세션 (`WP02`) | `crates/jcode-agent-runtime`(`thiserror`와 `tokio::sync`), `crates/jcode-compaction-core`(`serde_json`만 의존), `crates/jcode-app-core/src/{agent.rs,turn_cancel_registry.rs,stream_batching.rs,restart_snapshot.rs}`, `crates/jcode-base/src/soft_interrupt_store.rs` | `omk-contract` JSONL 세션 저장소, G0 해시 | `jcode-storage`, `~/.jcode/` 형식, `serverless_*`, `mobile_*` |
| K3 도구·샌드박스 (`WP03`) | `crates/jcode-tool-core`, `crates/jcode-tool-types`, `crates/jcode-command-risk`, `crates/jcode-app-core/src/tool/{read.rs,write.rs,edit.rs,patch.rs,apply_patch.rs,agentgrep.rs,bash.rs,large_output.rs,file_lock.rs,file_diff.rs}` | `omk-execution`(Linux `bubblewrap`), 신규 macOS `sandbox-exec`, Windows refuse | `tool/{gmail,calendar,browser*,applet,ambient,desktop_selfdev,jcode_docs,remote_exec,inline_html}` |
| K4 확장 호스트 (`WP04`) | `crates/jcode-transport/src/{unix.rs,windows.rs}`(Unix 소켓과 Windows named pipe IPC), `crates/jcode-base/src/hooks.rs`(외부 프로세스 훅 패턴 참고) | `omk-contract` 와이어, 읽기 사본, Node 클라이언트, 28개 이벤트, 24개 API, `omk+pi` | 셸 훅으로 확장 API 대체 |
| K5 headless RC (`WP05`) | `crates/jcode-harness-api/src/{client.rs,events.rs,requests.rs,sockets.rs,transcript.rs}`, `crates/jcode-harness-api-server`, `crates/jcode-app-core/src/{server.rs,server_spawn.rs}`(선택적 공유 데몬 및 stdio·소켓 브릿지 패턴) | print, json, rpc, acp 모드와 `OMK_RUST_CORE` | `jcode-serverless*`, `runtime.jcode.sh`, `jcode-telemetry-core` |
| K6 터미널 UI (`WP06`) | `ratatui`, `crossterm`, `arboard` 스택과 `crates/jcode-tui-{core,render,markdown,messages,style,tool-display,session-picker,account-picker,usage-overlay,visual-debug}`, `crates/jcode-render-core`, `crates/jcode-terminal-{image,prompt}`, `crates/jcode-fuzzy` | OpenTUI 헤더 모양, OMK 확장 UI 합성, B5 no-vendor(crates.io `ratatui` 우선) | `vendor/ratatui-jcode`(프로파일 병목과 별도 B1 승인 전 금지), `syntect`/`bincode`, `jcode-tui-anim`, `jcode-voice`, `jcode-companion`, `jcode-gpui-components`, `objc2` |
| K7 나머지 (`WP07`) | `crates/jcode-base/src/mcp/{client.rs,manager.rs,protocol.rs,remote.rs,oauth.rs,schema_cache.rs,pool.rs}`, `crates/jcode-base/src/skill.rs`, `crates/jcode-swarm-core`(파일 충돌 감지와 스웜 코디네이션), `crates/jcode-plan`, `crates/jcode-todo-policy` | `omk-verify`, `/goal`(spec 119), `omk+pi` 패키지 관리자 기존 수용 시험 | `jcode-embedding`/`tract-*`, `ambient`, `overnight`, `mobile_*`, `gmail`/`telegram`, `jcode-update-core` |

## 3. 지켜야 할 규칙

기준 문서의 단계 규칙을 그대로 따른다.

1. **경계마다 권한 소유자는 하나다.** 같은 부수 효과를 Node와 Rust가 함께 실행하지 않는다.
2. **Node 구현이 기준값(oracle)이다.** 각 경계는 Node가 녹화한 fixture와 Rust 출력을 바이트 단위로 비교한다. 결과가 다르면 Node 쪽 기록을 고쳐 맞추지 않고 Rust를 고친다.
3. **변이 시험으로 시험의 효력을 확인한다.** 구현을 하나씩 깨면 시험이 실패(RED)해야 한다.
4. **수용 증거 없이는 기본값을 바꾸지 않는다.** K5 전까지 Rust 코어는 `OMK_RUST_CORE`로 명시해서 고를 때만 쓰인다.
5. **세 플랫폼을 모두 지원한다.** Linux, macOS, Windows에서 각각 직접 실행해 확인한다.
6. **실제 자격 증명 시험은 선택이다.** 기본 검증은 녹화된 fixture와 오프라인 공급자로 한다.

## 4. 규모 (2026-12-21 측정)

TypeScript(테스트 제외)는 약 29.7만 줄이고, `main`(`fda0d4c5cc`, 2026-12-18) 기준 Rust는 크레이트 8개, 약 1.5만 줄이다.

| 단계 | 옮길 TypeScript | 줄 수 | 받는 Rust 크레이트 (있는 것 / 새로 만들 것) |
|------|-----------------|------:|----------------------------------------------|
| K1 공급자 | `packages/ai/src` | 63,832 | `omk-providers` 6,783줄, `omk-ai`(PR #633, 아직 합쳐지지 않음) |
| K2 루프·세션 | `packages/agent/src`, `coding-agent/src/core`의 세션·압축 계층 | 18,760 + 압축 5,925 + 세션 계층 | `omk-contract` 2,601줄(세션 JSONL 타입) / 루프·세션 저장 크레이트 새로 |
| K3 도구 | `coding-agent/src/core/tools`, `guardrails` | 6,947 + 4,948 | `omk-execution` 1,375줄, `omk-policy` 295줄 |
| K4 확장 호스트 | `coding-agent/src/core/extensions` | 8,210 | `omk-contract`(호스트 와이어 타입), `omk-harness` 1,398줄 |
| K5 headless | `coding-agent/src/modes`(print, JSON, RPC, ACP) | 29,894 중 일부 | `omk-runtime` 339줄 |
| K6 터미널 UI | `packages/tui/src`, 대화형 모드 | 14,013 + `modes` 나머지 | `omk-workbench` 403줄 / 렌더러 크레이트 새로 |
| K7 나머지 | 목표, 검증 원장, 스케줄러, MCP, 스킬, 패키지 관리자, 서브에이전트 | `core`의 나머지 대부분 | `omk-verify` 1,891줄 / 하위 시스템별 크레이트 |
| K8 기본 전환 | Node 코어 제거 | - | - |

`coding-agent/src/core`만 13.4만 줄이라 K7이 가장 크다. K7은 하위 시스템마다 따로 판정한다.

## 5. 현재 상태

| 단계 | 상태 | 근거 |
|------|------|------|
| K0 계약 | 완료 | `native/omk-contract`, 생성된 타입 선언, 기능 표 75개 항목 |
| K1 공급자 | 진행 중 | Anthropic 요청·스트림 완료. Google·Chat Completions·공통 접근은 PR #635, #636. 스트림 클라이언트 #633, 타임아웃 수정 #634 |
| K2 ~ K8 | 시작 전 | |

K1에서 남은 일: 열린 PR 합치기, 재시도, 비용 계산, 공급자 바이너리 라우트, Vertex project/location/ADC.

## 6. 실행 순서

```
K1 공급자 ──▶ K2 루프·세션 ──▶ K3 도구 ──▶ K4 확장 호스트 ──▶ K5 headless 후보
                                                               ├─▶ K6 터미널 UI ──┐
                                                               └─▶ K7 나머지 ─────┴─▶ K8 기본 전환
```

- K4를 UI보다 먼저 두는 이유: 확장이 동작하는 headless Rust 코어만으로도 쓸모가 있고, 따로 받아들이거나 거부할 수 있다.
- K6과 K7은 K5 뒤에 병렬로 진행할 수 있다. K7 하위 시스템끼리도 서로 독립이면 병렬로 진행한다.
- 단계 하나가 게이트를 통과하지 못하면 그 뒤 단계는 시작하지 않는다. 이미 옮긴 경계는 Node 소유로 되돌릴 수 있어야 한다.

## 7. 단계별 첫 작업

각 단계는 기준 문서의 게이트를 그대로 수용 조건으로 쓴다. `jcode` 코드를 반입하기 전에는 해당 단계의 B1 의존성·RustSec 검토와 B6 출처 표기(`NOTICE` 포함) 계획을 먼저 끝낸다. 아래는 시작할 때 먼저 할 일이다.

- **K1**. 열린 PR을 순서대로 합친다(#634, #633, #635, #636). 재시도와 비용은 `jcode-provider-core` 모듈을 참고하되 `reqwest =0.13.5`와 `rustls(ring)`에 맞추고, Node oracle 녹화기를 먼저 만든다.
- **K2**. 오프라인 공급자로 G0 세션 해시를 다시 녹화하고, 큐·분기·압축·재시도 순서를 사건 단위 fixture로 고정한다. `jcode-agent-runtime`과 `jcode-compaction-core`를 선별 이식하고, 종료와 재개 시험은 실제 진입점에서 한다.
- **K3**. 도구 출력(잘림 포함)을 Node와 바이트 비교한다. `jcode-tool-core`, `jcode-command-risk`, `tool/` 핵심 모듈을 선별 이식한다. Linux는 `omk-execution` 감독을 재사용하고, macOS는 `sandbox-exec` 감독을 새로 만든다. 샌드박스 판정은 세 플랫폼에서 Node 코어와 같아야 한다.
- **K4**. 와이어, 읽기 사본, 확장 탐색과 manifest 해석을 Rust로 옮기고, 지금의 모듈 로딩은 클라이언트로 남긴다. IPC 계층은 `jcode-transport`의 Unix 소켓과 Windows named pipe 패턴을 참고한다. Pi 방언 사례를 포함한 적합성 게이트와 호스트 충돌·중단 시험을 통과해야 한다.
- **K5**. `OMK_RUST_CORE`로 print, JSON, RPC, ACP 모드를 Rust 코어가 맡는다. 브릿지와 선택적 공유 데몬 구조는 `jcode-harness-api*`와 `server.rs`를 참고한다. 패키지 산출물을 Node 빌드와 컴파일 빌드 양쪽에서, 각 플랫폼에서 직접 수용 시험한다. 두 코어 모두 Pi 의존이 0이어야 한다.
- **K6**. B1 승인 뒤 crates.io 표준 `ratatui`, `crossterm`, `arboard` 스택과 `jcode-tui-*` 모듈을 선별 이식해 렌더러, 편집기, IME, 이미지, 키 바인딩, 확장 합성을 옮긴다. `vendor/ratatui-jcode`는 프로파일링 병목 확인과 별도 B1 승인 없이 넣지 않는다. fixture 렌더를 디자인 규칙과 대조한 뒤 실제 터미널(IME, 클립보드, tmux, 모션 줄이기)에서 확인한다.
- **K7**. `jcode` MCP 클라이언트, 스킬, 스웜 코디네이션, 계획·할 일 정책을 선별 이식하고, 하위 시스템마다 기존 수용 시험을 Rust 소유자에게 그대로 돌린다.
- **K8**. 위 단계의 증거가 모두 있고 `NOTICE`와 파일 상단 MIT 표기가 일치할 때 기본값을 바꾸고 Node 코어를 제거한다. 마지막 Node 코어로 롤백해 같은 세션을 읽는 시험을 남긴다.

## 8. 열린 결정

- 기준 문서의 [2.0.0 release scope](omk-2-rust-core.md#200-release-scope)는 "2.0.0 ships at stage K5"라고 적고 있지만, 문서 스스로 이를 과거 계획 기록이라고 밝힌다. 공개 릴리스는 이미 v3.1.4(2026-12-17)이므로 K5 산출물을 어느 버전에 실을지 다시 정해야 한다.
- 기준 문서 "What is still open"의 항목(네이티브 바이너리 고정의 Windows/macOS 동등성, 클립보드 네이티브 애드온 등)은 K5 전에 닫아야 한다.
- K2 이후 크레이트 경계(크레이트 하나에 루프와 세션을 같이 둘지)는 K2 시작 때 정한다.
- `jcode`식 선택적 공유 데몬 모드를 K5 범위에 넣을지 K5 이후로 미룰지 정한다.
- 각 단계에서 `jcode` 코드와 크레이트를 반입하기 전에 B1 의존성 번들 검토(`=` 핀, 라이선스, RustSec, proc-macro)를 완료한다.

## 9. Rattle 포팅 철회

2026-12-21 소유자 결정으로 Rattle(`anthropics/rattle`) 포팅 계획을 전면 철회한다. 이전의 연기 작업 패키지는 삭제했고 재검토 조건도 두지 않는다.
