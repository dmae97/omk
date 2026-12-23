---
work_package_id: WP07
title: "K7 나머지 하위 시스템"
dependencies:
- WP05
requirement_refs:
- FR-001
- FR-002
- FR-010
planning_base_branch: main
merge_target_branch: main
branch_strategy: single_branch on main
subtasks:
- T034
- T035
- T036
- T037
- T038
- T039
history: []
agent_profile: implementer-ivan
authoritative_surface: native/omk-verify/
create_intent: []
execution_mode: code_change
owned_files:
- native/omk-verify/
- native/
role: implementer
tags: []
tracker_refs: []
---

# WP07: K7 나머지 하위 시스템

## 목표

목표, 검증 원장과 스케줄러, MCP, 스킬, 패키지 관리자, 서브에이전트를 Rust로 옮긴다.

## 하위 작업

- [ ] T034: 하위 시스템 목록과 각 기존 수용 시험을 표로 만든다.
- [ ] T035: 목표와 검증 원장·스케줄러를 `omk-verify` 위에 옮긴다(H2 이어서).
- [ ] T036: MCP 클라이언트를 옮긴다.
- [ ] T037: 스킬과 패키지 관리자를 옮긴다.
- [ ] T038: 서브에이전트 레인을 옮긴다.
- [ ] T039: 하위 시스템마다 기존 수용 시험을 Rust 소유자에게 돌린다.

## `jcode` 선별 이식 범위

- 이식 및 참고 대상(`1jehuang/jcode`, MIT, 커밋 `8bbcecc41f737e137d658e95a40678bb45be529e`)은 `crates/jcode-base/src/mcp/{client.rs,manager.rs,protocol.rs,remote.rs,oauth.rs,schema_cache.rs,pool.rs}`, `crates/jcode-base/src/skill.rs`, `crates/jcode-swarm-core`(파일 충돌 감지와 스웜 코디네이션), `crates/jcode-plan`, `crates/jcode-todo-policy`다.
- OMK의 `omk-verify`, `/goal`(spec 119), `omk+pi` 패키지 관리자는 기존 OMK 수용 시험을 유지한다.
- 제외 대상은 `jcode-embedding`/`tract-*`, `ambient`, `overnight`, `mobile_*`, `gmail`/`telegram`, `jcode-update-core`다.
- 반입 전 B1 의존성·RustSec 검토(`=` 핀)와 복사 파일 상단 MIT 출처 표기 및 루트 `NOTICE` 갱신(B6)을 같은 PR에 포함한다.

## 수용 조건

- 하위 시스템마다 기존 수용 시험이 Rust 소유자에서 통과한다.
- 하위 시스템마다 권한 소유자가 하나다.

## 게이트를 통과하지 못하면

원인과 근거 명령을 이 파일 Activity Log에 남기고 다음 WP를 시작하지 않는다. Node oracle fixture는 Rust 결과에 맞춰 고치지 않는다. 옮긴 경계는 Node 소유로 되돌릴 수 있어야 한다.

## Activity Log

- 2026-12-21: 계획 수립 (planned)
- 2026-12-21: 1jehuang/jcode(MIT, 8bbcecc41f737e137d658e95a40678bb45be529e) 선별 이식 계획 반영
