# 명세: OMK 전면 Rust화

미션: `omk-full-rust-01MAAHMH`
유형: software-dev
대상 브랜치: `main`
로드맵: [packages/coding-agent/docs/omk-full-rust-roadmap.md](../../packages/coding-agent/docs/omk-full-rust-roadmap.md)
기준 문서: [packages/coding-agent/docs/omk-2-rust-core.md](../../packages/coding-agent/docs/omk-2-rust-core.md)

## 배경

OMK 코어는 TypeScript로 약 29.7만 줄(테스트 제외)이다. `native/` 아래 Rust 크레이트 8개(약 1.5만 줄)가 계약(K0)과 공급자 일부(K1)를 맡고 있다. 이 미션은 `1jehuang/jcode`(MIT License, 커밋 `8bbcecc41f737e137d658e95a40678bb45be529e`, v1.11.8)의 코어 크레이트와 모듈을 선별 이식해 K1부터 K8까지 구현 기간을 줄이되, OMK의 계약과 수용 게이트를 그대로 유지한다.

## 사용자 시나리오

1. **기존 사용자**는 K8 이후 같은 명령, 같은 설정 파일, 같은 세션 파일로 OMK를 쓴다. 바뀐 것은 코어 실행 파일뿐이다.
2. **확장 작성자**의 TypeScript 확장은 수정 없이 Rust 코어의 확장 호스트에서 동작한다.
3. **K5~K7 기간의 초기 사용자**는 `OMK_RUST_CORE`로 Rust 코어를 고르고, 문제가 있으면 Node 코어로 돌아가 같은 세션을 이어 쓴다.
4. **RPC 클라이언트**(Orbit, gpui-flow)는 공개 RPC가 그대로라 바꿀 것이 없다.

## 기능 요구사항

| ID | 요구사항 |
|----|----------|
| FR-001 | 경계마다 Node가 녹화한 fixture를 기준값으로 두고 Rust 출력과 바이트 단위로 비교한다. 불일치하면 Rust를 고친다. |
| FR-002 | 경계마다 권한 소유자는 하나다. 같은 부수 효과를 Node와 Rust가 함께 실행하지 않는다. |
| FR-003 | K1: 공급자마다 요청 본문과 헤더가 녹화된 TypeScript fixture와 같다. 실제 자격 증명 시험은 선택이다. |
| FR-004 | K2: 오프라인 공급자에서 G0 세션 해시가 같고, 실제 진입점에서 종료·재개 시험이 통과한다. |
| FR-005 | Linux, macOS, Windows를 모두 지원하고 각 플랫폼에서 직접 실행해 확인한다. |
| FR-006 | K4: 기존 TypeScript 확장이 수정 없이 동작하고, Pi 방언 사례를 포함한 적합성 게이트가 통과한다. |
| FR-007 | 사용자 데이터 형식(세션 JSONL, `settings.json`, `auth.json`, `models.json`, `~/.omk` 구조)은 바뀌지 않는다. 마지막 Node 코어가 Rust가 쓴 세션을 읽는다. |
| FR-008 | K5 전까지 Rust 코어는 `OMK_RUST_CORE`로 명시해서 고를 때만 쓰인다. K8에서만 기본값을 바꾼다. |
| FR-009 | K6: 터미널 UI는 OpenTUI 헤더 모양을 유지하고 IME, 클립보드, tmux, 모션 줄이기를 실제 터미널에서 확인한다. |
| FR-010 | `1jehuang/jcode`(MIT, 커밋 `8bbcecc41f737e137d658e95a40678bb45be529e`) 코드는 `omk-contract`와 Node oracle을 우선하는 선별 이식으로만 반입한다. 반입 전 B1 의존성·보안 검토(`=` 핀, RustSec 미해결 권고 크레이트 제외)와 B5 no-vendor를 지키고, 복사 파일 상단 출처 표기와 루트 `NOTICE` 갱신(B6)을 같은 PR에 포함한다. |

## 비기능 요구사항

| ID | 요구사항 |
|----|----------|
| NFR-001 | 각 경계에는 변이 시험이 있고, 구현을 하나씩 깨면 시험이 실패한다. |
| NFR-002 | 호스팅 CI가 막히면 `ci.yml`을 로컬에서 재현해 검증한다. |
| NFR-003 | 공개 저장소에 들어가는 문서와 코드에는 로컬 절대 경로, 비공개 프로젝트 이름, 자격 증명을 넣지 않는다. |

## 범위 밖

- `packages/initcheck`, `packages/promptguard`(Go 모듈).
- Orbit, gpui-flow 데스크톱 클라이언트.
- 확장 API를 TypeScript에서 다른 언어로 바꾸는 일.
- K 단계 게이트를 바꾸는 일. 게이트는 기준 문서가 정한다.
- Rattle(`anthropics/rattle`) 포팅(2026-12-21 소유자 결정으로 전면 철회, 재검토 없음).
- `jcode`의 비핵심·호스팅·모바일·이메일 스택(`jcode-serverless*`, `mobile_*`, `gmail`, `google_calendar`, `telegram`, `jarvis_voice`, `ambient`, `jcode-embedding`/`tract-*`, `jcode-telemetry-core`, 무단 `vendor/ratatui-jcode` 벤더링).

## 성공 기준

- SC-001: K1~K8의 기준 문서 게이트가 측정 증거와 함께 통과한다.
- SC-002: K8 이후 저장소에 Node 코어가 없고, Node는 확장 호스트 런타임으로만 쓰인다.
- SC-003: K8 직전 Node 코어로 롤백해도 Rust가 쓴 세션을 이어 쓸 수 있다.
- SC-004 `specs/constitution.md`의 lockstep npm 패키지 8개(구 기준 문서 작성 당시 7개)의 이름과 배포 방식이 유지된다.
- SC-005 `1jehuang/jcode`(커밋 `8bbcecc41f737e137d658e95a40678bb45be529e`)에서 선별 이식한 모든 파일에 MIT 출처 표기가 있고, 루트 `NOTICE`와 단계별 B1 의존성·RustSec 검토 기록이 일치한다.
