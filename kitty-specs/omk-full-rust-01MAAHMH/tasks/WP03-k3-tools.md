---
work_package_id: WP03
title: "K3 기본 도구와 샌드박스"
dependencies:
- WP02
requirement_refs:
- FR-001
- FR-002
- FR-005
- FR-010
planning_base_branch: main
merge_target_branch: main
branch_strategy: single_branch on main
subtasks:
- T013
- T014
- T015
- T016
- T017
history: []
agent_profile: implementer-ivan
authoritative_surface: native/omk-execution/
create_intent: []
execution_mode: code_change
owned_files:
- native/omk-execution/
- native/omk-policy/
role: implementer
tags: []
tracker_refs: []
---

# WP03: K3 기본 도구와 샌드박스

## 목표

read, write, edit, bash, grep, find, ls를 Rust로 옮기고 플랫폼별 감독을 갖춘다.

## 하위 작업

- [ ] T013: 도구마다 Node 출력(잘림 포함)을 fixture로 녹화한다.
- [ ] T014: Linux는 `omk-execution` 감독을 재사용한다.
- [ ] T015: macOS `sandbox-exec` 감독을 새로 만든다.
- [ ] T016: Windows 감독 동작을 Node 코어와 맞춘다.
- [ ] T017: 샌드박스 판정 fixture를 세 플랫폼에서 직접 실행한다.

## `jcode` 선별 이식 범위

- 이식 및 참고 대상(`1jehuang/jcode`, MIT, 커밋 `8bbcecc41f737e137d658e95a40678bb45be529e`)은 `crates/jcode-tool-core`, `crates/jcode-tool-types`, `crates/jcode-command-risk`, `crates/jcode-app-core/src/tool/{read.rs,write.rs,edit.rs,patch.rs,apply_patch.rs,agentgrep.rs,bash.rs,large_output.rs,file_lock.rs,file_diff.rs}`다.
- OS 샌드박스는 OMK `omk-execution`(Linux `bubblewrap`), 신규 macOS `sandbox-exec`, Windows refuse를 유지한다.
- 제외 대상은 `tool/{gmail,calendar,browser*,applet,ambient,desktop_selfdev,jcode_docs,remote_exec,inline_html}`이다.
- 반입 전 B1 의존성·RustSec 검토(`=` 핀)와 복사 파일 상단 MIT 출처 표기 및 루트 `NOTICE` 갱신(B6)을 같은 PR에 포함한다.

## 수용 조건

- 도구 출력이 잘림을 포함해 Node와 같다.
- 샌드박스 판정이 Linux, macOS, Windows에서 Node 코어와 같다.

## 게이트를 통과하지 못하면

원인과 근거 명령을 이 파일 Activity Log에 남기고 다음 WP를 시작하지 않는다. Node oracle fixture는 Rust 결과에 맞춰 고치지 않는다. 옮긴 경계는 Node 소유로 되돌릴 수 있어야 한다.

## Activity Log

- 2026-12-21: 계획 수립 (planned)
- 2026-12-21: 1jehuang/jcode(MIT, 8bbcecc41f737e137d658e95a40678bb45be529e) 선별 이식 계획 반영
