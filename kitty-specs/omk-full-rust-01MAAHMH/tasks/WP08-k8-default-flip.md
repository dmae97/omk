---
work_package_id: WP08
title: "K8 기본 전환"
dependencies:
- WP06
- WP07
requirement_refs:
- FR-007
- FR-008
- FR-010
planning_base_branch: main
merge_target_branch: main
branch_strategy: single_branch on main
subtasks:
- T040
- T041
- T042
- T043
- T044
history: []
agent_profile: implementer-ivan
authoritative_surface: packages/coding-agent/
create_intent: []
execution_mode: code_change
owned_files:
- packages/coding-agent/
role: implementer
tags: []
tracker_refs: []
---

# WP08: K8 기본 전환

## 목표

Rust 코어를 기본값으로 바꾸고 Node 코어를 제거한다.

## 하위 작업

- [ ] T040: K1~K7 증거와 `1jehuang/jcode`(커밋 `8bbcecc41f737e137d658e95a40678bb45be529e`) MIT 출처 표기(`NOTICE`와 파일 상단), B1 의존성 검토, `cargo audit` 결과를 모아 빠진 것이 없는지 확인한다.
- [ ] T041: 기본값을 Rust 코어로 바꾼다.
- [ ] T042: Node 코어 코드를 제거하고 확장 호스트 런타임만 남긴다.
- [ ] T043: 마지막 Node 코어로 롤백해 같은 세션을 읽는 시험을 남긴다.
- [ ] T044: 릴리스 노트와 이전 안내를 쓴다.

## 수용 조건

- K1~K7 수용 증거가 모두 있다.
- 롤백한 Node 코어가 Rust가 쓴 세션을 읽는다.
- `specs/constitution.md`의 lockstep npm 패키지 8개(구 기준 문서 작성 당시 7개)의 이름과 배포 방식이 유지된다.
- `1jehuang/jcode`(커밋 `8bbcecc41f737e137d658e95a40678bb45be529e`)에서 이식한 모든 파일의 MIT 출처 표기, 루트 `NOTICE`, B1 의존성 검토, `cargo audit` 결과가 일치한다.

## 게이트를 통과하지 못하면

원인과 근거 명령을 이 파일 Activity Log에 남기고 다음 WP를 시작하지 않는다. Node oracle fixture는 Rust 결과에 맞춰 고치지 않는다. 옮긴 경계는 Node 소유로 되돌릴 수 있어야 한다.

## Activity Log

- 2026-12-21: 계획 수립 (planned)
- 2026-12-21: 1jehuang/jcode(MIT, 8bbcecc41f737e137d658e95a40678bb45be529e) 선별 이식 계획 반영
