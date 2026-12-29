---
work_package_id: WP01
title: "K1 공급자 마무리"
dependencies: []
requirement_refs:
- FR-001
- FR-002
- FR-003
- FR-010
planning_base_branch: main
merge_target_branch: main
branch_strategy: single_branch on main
subtasks:
- T001
- T002
- T003
- T004
- T005
- T006
history: []
agent_profile: implementer-ivan
authoritative_surface: native/omk-providers/
create_intent: []
execution_mode: code_change
owned_files:
- native/omk-providers/
- native/omk-ai/
role: implementer
tags: []
tracker_refs: []
---

# WP01: K1 공급자 마무리

## 목표

Rust 공급자 계층을 끝내 모든 공급자 요청과 스트림을 Rust가 맡을 수 있게 한다.

## 하위 작업

- [x] T001: 열린 PR을 순서대로 합친다: #634 타임아웃, #633 `omk-ai` 스트림 클라이언트, #635 Google 요청, #636 Google·Chat Completions 스트림과 공통 접근.
- [x] T002: 재시도 규칙용 Node oracle 녹화기를 만들고 Rust 구현을 fixture에 맞춘다.
- [x] T003: 비용 계산을 Node 결과와 fixture로 맞춘다.
- [x] T004: 공급자 바이너리 라우트를 연결한다.
- [x] T005: Vertex project/location/ADC 인증을 추가한다(실제 자격 증명 시험은 선택).
- [ ] T006: 인증 저장소와 카탈로그 로딩이 Rust 쪽에 다 있는지 기능 표와 대조한다.

## `jcode` 선별 이식 범위

- 이식 및 참고 대상(`1jehuang/jcode`, MIT, 커밋 `8bbcecc41f737e137d658e95a40678bb45be529e`)은 `crates/jcode-provider-core`(`retry_after.rs`, `pricing.rs`, `route_pricing.rs`, `catalog_refresh.rs`, `failover.rs`, `completion_usage.rs`), `crates/jcode-schema-dialect`, `crates/jcode-provider-{anthropic,openai,gemini,openrouter,copilot,cursor,bedrock}`, `crates/jcode-app-core/src/network_retry.rs`, `crates/jcode-base/src/{model_pricing,kv_cache_monitor}.rs`다.
- OMK `reqwest =0.13.5`, `rustls(ring)`, Node oracle fixture 계약을 유지한다.
- 제외 대상은 `jcode-provider-antigravity*`, `jcode-provider-grok-build*`, `jcode-azure-auth`, `reqwest 0.12`/`aws_lc_rs`다.
- 반입 전 B1 의존성·RustSec 검토(`=` 핀)와 복사 파일 상단 MIT 출처 표기 및 루트 `NOTICE` 갱신(B6)을 같은 PR에 포함한다.

## 수용 조건

- 요청 본문과 헤더가 공급자마다 녹화된 TypeScript fixture와 일치한다(기준 문서 K1 게이트).
- 항목마다 변이 시험이 RED다.
- 실제 자격 증명 시험은 선택으로 남아 있다.
- `cargo test`와 네이티브 검사가 통과한다.

## 게이트를 통과하지 못하면

원인과 근거 명령을 이 파일 Activity Log에 남기고 다음 WP를 시작하지 않는다. Node oracle fixture는 Rust 결과에 맞춰 고치지 않는다. 옮긴 경계는 Node 소유로 되돌릴 수 있어야 한다.

## Activity Log

- 2026-12-21: 계획 수립 (planned)
- 2026-12-21: 1jehuang/jcode(MIT, 8bbcecc41f737e137d658e95a40678bb45be529e) 선별 이식 계획 반영
- 2026-12-21: T002(`retry.rs`), T003(`cost.rs`), 독립 Node oracle fixture(`k1-retry.json`, `k1-cost.json`), 변이 RED/GREEN, `NOTICE`, `specs/120-rust-core/k1-retry-cost.md`, `specs/120-rust-core/k2-jcode-b1-prereview.md` 완료(무의존성 추가). PR #634 `--ignored` 35s 테스트(`28791af3b5`) 로컬 통과(35.02s). T001은 PR #634/#633/#635/#636 소유자 리뷰 항목 해소 전 미병합 유지.
- 2026-12-23: T001 완료. PR #636(`1fa5f7fe3d` -> #635), PR #634(`76900f57d1` -> `main`), PR #633(`98a494ca6e` -> `main`), 후속 `omk-ai` Debug 마스킹 PR #640(`5fe0599324` -> `main`), 리뷰 보강 커밋 `68f9071917`을 포함한 PR #635(`6d3cc68bf5` -> `main`) 병합 완료(모두 GitHub CI 6/6 SUCCESS).
- 2026-12-23: T004 완료. `native/omk-providers/src/bin/provider.rs` `stream` 명령을 카탈로그 `api` 기준으로 `anthropic-messages`, `google-generative-ai`, `openai-completions`에 연결하고 그 외 API(`google-vertex`, `openai-responses` 등)는 `UnsupportedProvider`로 거부. `tests/dispatch_stream.rs`에 Google/Chat Completions EOF 전 flush 및 미지원 API 거부 루프백 CLI 테스트 3건 추가, 변이 RED/GREEN 통과.
- 2026-12-23: T005 완료. `native/omk-providers/src/adc.rs`와 `vertex.rs`가 ADC 자격 증명(사용자 로그인, 서비스 계정 키, 메타데이터 서버, 서비스 계정 가장, 워크로드·워크포스 신원)을 Node oracle 90건(`google-vertex-adc.json`)과 같은 요청으로 처리한다. `provider stream`의 `google-vertex` 경로에 연결했고 의존성은 더하지 않았다. 실제 사용자 로그인으로 보낸 요청은 Google이 재로그인을 요구하며 거절했다(Node도 같음). 성공한 실제 호출은 아직 없다. 변이 결과와 Node와 다른 점은 `specs/120-rust-core/k1-google-vertex-adc.md`에 있다.
