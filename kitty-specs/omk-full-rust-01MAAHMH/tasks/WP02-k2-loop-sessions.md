---
work_package_id: WP02
title: "K2 에이전트 루프와 세션"
dependencies:
- WP01
requirement_refs:
- FR-001
- FR-002
- FR-004
- FR-010
planning_base_branch: main
merge_target_branch: main
branch_strategy: single_branch on main
subtasks:
- T007
- T008
- T009
- T010
- T011
- T012
history: []
agent_profile: implementer-ivan
authoritative_surface: native/
create_intent: []
execution_mode: code_change
owned_files:
- native/
role: implementer
tags: []
tracker_refs: []
---

# WP02: K2 에이전트 루프와 세션

## 목표

에이전트 루프, 세션 저장소, 분기, 큐, 압축, 재시도를 Rust로 옮긴다.

## 하위 작업

- [ ] T007: 루프·세션 크레이트 경계를 정한다(크레이트 하나로 둘지 나눌지).
- [ ] T008: 오프라인 공급자로 G0 세션 해시를 다시 녹화한다.
- [ ] T009: 큐, 분기, 압축, 재시도 순서를 사건 단위 fixture로 고정한다.
- [ ] T010: 세션 JSONL 읽기·쓰기를 `omk-contract` 타입 위에 구현한다.
- [ ] T011: 실제 진입점에서 종료와 재개 시험을 만든다.
- [ ] T012: 마지막 Node 코어가 Rust가 쓴 세션을 읽는지 확인한다.

## `jcode` 선별 이식 범위

- 이식 및 참고 대상(`1jehuang/jcode`, MIT, 커밋 `8bbcecc41f737e137d658e95a40678bb45be529e`)은 `crates/jcode-agent-runtime`, `crates/jcode-compaction-core`, `crates/jcode-app-core/src/{agent.rs,turn_cancel_registry.rs,stream_batching.rs,restart_snapshot.rs}`, `crates/jcode-base/src/soft_interrupt_store.rs`다.
- 세션 저장소는 `omk-contract` JSONL을 단일 진실 원천으로 유지한다.
- 제외 대상은 `jcode-storage`, `~/.jcode/` 형식, `serverless_*`, `mobile_*`다.
- 반입 전 B1 의존성·RustSec 검토(`=` 핀)와 복사 파일 상단 MIT 출처 표기 및 루트 `NOTICE` 갱신(B6)을 같은 PR에 포함한다.

## 수용 조건

- 오프라인 공급자에서 G0 세션 해시가 일치한다.
- 실제 진입점에서 종료·재개 시험이 통과한다.
- Rust가 쓴 세션을 Node 코어가 읽는다.

## 게이트를 통과하지 못하면

원인과 근거 명령을 이 파일 Activity Log에 남기고 다음 WP를 시작하지 않는다. Node oracle fixture는 Rust 결과에 맞춰 고치지 않는다. 옮긴 경계는 Node 소유로 되돌릴 수 있어야 한다.

## Activity Log

- 2026-12-21: 계획 수립 (planned)
- 2026-12-21: 1jehuang/jcode(MIT, 8bbcecc41f737e137d658e95a40678bb45be529e) 선별 이식 계획 반영
