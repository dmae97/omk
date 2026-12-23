---
work_package_id: WP05
title: "K5 headless 릴리스 후보"
dependencies:
- WP04
requirement_refs:
- FR-002
- FR-005
- FR-007
- FR-008
- FR-010
planning_base_branch: main
merge_target_branch: main
branch_strategy: single_branch on main
subtasks:
- T023
- T024
- T025
- T026
- T027
- T028
history: []
agent_profile: implementer-ivan
authoritative_surface: native/omk-runtime/
create_intent: []
execution_mode: code_change
owned_files:
- native/omk-runtime/
- packages/coding-agent/src/modes/
role: implementer
tags: []
tracker_refs: []
---

# WP05: K5 headless 릴리스 후보

## 목표

print, JSON, RPC, ACP 모드를 `OMK_RUST_CORE`로 골랐을 때 Rust 코어가 맡게 한다.

## 하위 작업

- [ ] T023: `OMK_RUST_CORE` 선택을 각 모드 진입점에 연결한다.
- [ ] T024: 공개 RPC 대화 기록이 Node 코어와 같은지 fixture로 비교한다.
- [ ] T025: 두 코어 모두 Pi 의존이 0인지 검사한다.
- [ ] T026: Node 빌드와 컴파일 빌드 양쪽의 패키지 산출물을 각 플랫폼에서 직접 수용 시험한다.
- [ ] T027: Node 코어로 롤백하는 시험을 만든다.
- [ ] T028: K5를 실을 버전을 정한다(기준 문서의 2.0.0 계획은 과거 기록).

## `jcode` 선별 이식 범위

- 이식 및 참고 대상(`1jehuang/jcode`, MIT, 커밋 `8bbcecc41f737e137d658e95a40678bb45be529e`)은 `crates/jcode-harness-api/src/{client.rs,events.rs,requests.rs,sockets.rs,transcript.rs}`, `crates/jcode-harness-api-server`, `crates/jcode-app-core/src/{server.rs,server_spawn.rs}`(브릿지와 선택적 공유 데몬 아키텍처 참고)다.
- OMK print, json, rpc, acp 모드와 `OMK_RUST_CORE` 계약을 그대로 유지한다.
- 제외 대상은 `jcode-serverless*`, `runtime.jcode.sh`, `jcode-telemetry-core`다.
- 반입 전 B1 의존성·RustSec 검토(`=` 핀)와 복사 파일 상단 MIT 출처 표기 및 루트 `NOTICE` 갱신(B6)을 같은 PR에 포함한다.

## 수용 조건

- 패키지 산출물 수용 시험이 Linux, macOS, Windows에서 통과한다.
- Node 코어 롤백이 확인된다.
- 두 코어 모두 Pi 의존이 0이다.
- 기준 문서 "What is still open"의 K5 전 항목이 닫혔다.

## 게이트를 통과하지 못하면

원인과 근거 명령을 이 파일 Activity Log에 남기고 다음 WP를 시작하지 않는다. Node oracle fixture는 Rust 결과에 맞춰 고치지 않는다. 옮긴 경계는 Node 소유로 되돌릴 수 있어야 한다.

## Activity Log

- 2026-12-21: 계획 수립 (planned)
- 2026-12-21: 1jehuang/jcode(MIT, 8bbcecc41f737e137d658e95a40678bb45be529e) 선별 이식 계획 반영
