---
work_package_id: WP04
title: "K4 확장 호스트"
dependencies:
- WP03
requirement_refs:
- FR-001
- FR-002
- FR-006
- FR-010
planning_base_branch: main
merge_target_branch: main
branch_strategy: single_branch on main
subtasks:
- T018
- T019
- T020
- T021
- T022
history: []
agent_profile: implementer-ivan
authoritative_surface: native/omk-contract/
create_intent: []
execution_mode: code_change
owned_files:
- native/omk-contract/
- native/omk-harness/
role: implementer
tags: []
tracker_refs: []
---

# WP04: K4 확장 호스트

## 목표

확장 호스트의 와이어, 읽기 사본, 탐색, manifest 해석을 Rust로 옮기고, 지금의 모듈 로딩은 클라이언트로 남긴다.

## 하위 작업

- [ ] T018: 호스트 와이어와 읽기 사본을 Rust로 구현한다.
- [ ] T019: 확장 탐색과 manifest 해석을 옮긴다.
- [ ] T020: 기존 Node 모듈 로딩을 호스트 클라이언트로 연결한다.
- [ ] T021: Pi 방언 사례를 포함한 적합성 게이트를 돌린다.
- [ ] T022: 호스트 충돌과 중단 시험을 만든다.

## `jcode` 선별 이식 범위

- 이식 및 참고 대상(`1jehuang/jcode`, MIT, 커밋 `8bbcecc41f737e137d658e95a40678bb45be529e`)은 `crates/jcode-transport/src/{unix.rs,windows.rs}`(Unix 소켓과 Windows named pipe IPC)와 `crates/jcode-base/src/hooks.rs`(외부 프로세스 훅 참고 전용)다.
- OMK의 Node 확장 호스트, 28개 이벤트, 24개 API 메서드, `omk+pi` 방언 계약을 그대로 유지한다.
- 반입 전 B1 의존성·RustSec 검토(`=` 핀)와 복사 파일 상단 MIT 출처 표기 및 루트 `NOTICE` 갱신(B6)을 같은 PR에 포함한다.

## 수용 조건

- 기준 문서의 적합성 게이트가 Pi 방언 사례를 포함해 통과한다.
- 호스트 충돌·중단 시험이 통과한다.
- 기존 TypeScript 확장이 수정 없이 동작한다.

## 게이트를 통과하지 못하면

원인과 근거 명령을 이 파일 Activity Log에 남기고 다음 WP를 시작하지 않는다. Node oracle fixture는 Rust 결과에 맞춰 고치지 않는다. 옮긴 경계는 Node 소유로 되돌릴 수 있어야 한다.

## Activity Log

- 2026-12-21: 계획 수립 (planned)
- 2026-12-21: 1jehuang/jcode(MIT, 8bbcecc41f737e137d658e95a40678bb45be529e) 선별 이식 계획 반영
