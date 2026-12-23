# 계획: OMK 전면 Rust화

명세: [spec.md](spec.md)
로드맵: [packages/coding-agent/docs/omk-full-rust-roadmap.md](../../packages/coding-agent/docs/omk-full-rust-roadmap.md)

## 기술 맥락

| 항목 | 값 |
|------|----|
| 기준 구현(oracle) | 현재 Node 코어. fixture는 Node 녹화기로 만든다 |
| 참고·이식 기반 | `1jehuang/jcode`(MIT, 커밋 `8bbcecc41f737e137d658e95a40678bb45be529e`, v1.11.8) 선별 이식 |
| 대상 | Rust stable, `native/` 크레이트 |
| 선택 방식 | `OMK_RUST_CORE` (K5~K7), K8에서 기본값 |
| 플랫폼 | Linux, macOS, Windows |
| 배포 | lockstep npm 패키지 8개 유지(구 기준 문서 7개), Rust 바이너리는 GitHub Release 자산 |

## 단계와 WP

| 단계 | WP | 받는 크레이트 | `jcode` 선별 이식 대상 | 게이트 (기준 문서) |
|------|----|---------------|------------------------|--------------------|
| K1 공급자 | WP01 | `omk-providers`, `omk-ai` | `jcode-provider-core`, `jcode-schema-dialect`, 공급자 크레이트 7종, `network_retry.rs`, `model_pricing.rs`, `kv_cache_monitor.rs` | 공급자별 요청 본문·헤더가 TS fixture와 일치 |
| K2 루프·세션 | WP02 | `omk-contract` + 새 크레이트 | `jcode-agent-runtime`, `jcode-compaction-core`, `agent.rs`, `turn_cancel_registry.rs`, `stream_batching.rs`, `restart_snapshot.rs`, `soft_interrupt_store.rs` | G0 세션 해시, 종료·재개 시험 |
| K3 도구 | WP03 | `omk-execution`, `omk-policy` | `jcode-tool-core`, `jcode-tool-types`, `jcode-command-risk`, 핵심 `tool/` 모듈 10종 | 잘림 포함 출력 동등, 3개 플랫폼 샌드박스 판정 동등 |
| K4 확장 호스트 | WP04 | `omk-contract`, `omk-harness` | `jcode-transport/{unix,windows}.rs`, `hooks.rs`(참고) | 적합성 게이트(Pi 방언 포함), 호스트 충돌·중단 |
| K5 headless 후보 | WP05 | `omk-runtime` | `jcode-harness-api*`, `server.rs`, `server_spawn.rs`(참고) | 플랫폼별 패키지 산출물 수용, 롤백, 두 코어 Pi 의존 0 |
| K6 터미널 UI | WP06 | `omk-workbench` + 새 크레이트 | `ratatui`/`crossterm`/`arboard`, `jcode-tui-*`, `jcode-render-core`, `jcode-terminal-{image,prompt}`, `jcode-fuzzy` | fixture 렌더 검토, 실제 터미널 확인 |
| K7 나머지 | WP07 | `omk-verify` + 하위 시스템별 | `mcp/` 핵심 모듈, `skill.rs`, `jcode-swarm-core`, `jcode-plan`, `jcode-todo-policy` | 하위 시스템별 기존 수용 시험 |
| K8 기본 전환 | WP08 | - | MIT 출처 표기·`NOTICE`·`cargo audit` 검증 | 위 전부 |

## `jcode` 반입 규칙 (B1, B5, B6)

- 모든 신규 Cargo 의존성은 lockfile 변경 전에 단계별 B1 번들 검토를 거쳐 `=`로 버전을 고정한다.
- 저장소 내 `vendor/` 디렉터리 커밋을 금지한다(B5). `vendor/ratatui-jcode`는 프로파일링 병목 확인과 별도 B1 승인 없이 반입하지 않는다.
- 복사한 모든 파일 상단에 MIT 출처(`1jehuang/jcode`, 커밋 `8bbcecc41f737e137d658e95a40678bb45be529e`)를 적고, 같은 PR에서 루트 `NOTICE`를 갱신한다(B6).
- `jcode`의 미해결 RustSec 권고 대상(`bincode`/`syntect`, `lettre`, `imap`/`lexical-core`, `lopdf`, `tract-*`)과 비핵심 스택(`jcode-serverless*`, `mobile_*`, `gmail`, `telegram`, `ambient`, `jarvis_voice`, `jcode-telemetry-core`)은 반입하지 않는다.

## 진행 규칙

- 앞 WP의 수용 조건이 측정으로 통과해야 다음 WP를 시작한다. WP06과 WP07은 병렬로 진행할 수 있다.
- PR은 경계 하나 단위로 작게 나눈다. K1에서 쓴 방식(Node oracle 녹화기 → Rust 구현 → 녹화 조각·1바이트 조각 fixture → 변이 RED)을 다른 단계에서도 쓴다.
- fixture 시나리오를 바꾸면 기존 fixture를 지우고 다시 녹화한다. 녹화기는 기존 fixture가 있으면 다시 쓰지 않는다.

## 위험

| 위험 | 대응 |
|------|------|
| K7 범위가 큼(`coding-agent/src/core` 13.4만 줄) | 하위 시스템마다 따로 판정하고 따로 합친다 |
| 확장 API 호환 깨짐 | K4 적합성 게이트를 K5~K8 동안 계속 돌린다 |
| 플랫폼 차이(샌드박스, IME, 클립보드) | 각 플랫폼에서 직접 실행한 결과만 증거로 인정한다 |
| 두 코어 분기 | K5~K7 동안 Node 코어 변경은 같은 fixture로 Rust 쪽에도 검사한다 |
| `jcode` 스택·보안 권고 불일치(`reqwest 0.12`/`aws_lc_rs`, RustSec 11건, `vendor/ratatui-jcode`) | OMK의 `reqwest =0.13.5`와 `rustls(ring)`에 어댑팅하고 `bincode`/`syntect`, `lettre`, `imap`/`lexical-core`, `lopdf`, `tract-*`는 반입을 금지한다 |
| `jcode` 데이터·훅 모델 혼입(`~/.jcode/`, 셸 훅 전용) | `omk-contract` JSONL과 Node 확장 호스트를 단일 진실 원천으로 고정하고 `jcode-storage`는 반입을 금지한다 |
