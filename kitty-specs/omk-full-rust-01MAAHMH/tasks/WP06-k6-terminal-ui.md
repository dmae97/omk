---
work_package_id: WP06
title: "K6 터미널 UI"
dependencies:
- WP05
requirement_refs:
- FR-001
- FR-005
- FR-009
- FR-010
planning_base_branch: main
merge_target_branch: main
branch_strategy: single_branch on main
subtasks:
- T029
- T030
- T031
- T032
- T033
history: []
agent_profile: implementer-ivan
authoritative_surface: native/omk-workbench/
create_intent: []
execution_mode: code_change
owned_files:
- native/omk-workbench/
- packages/tui/
role: implementer
tags: []
tracker_refs: []
---

# WP06: K6 터미널 UI

## 목표

렌더러, 편집기, IME, 이미지, 키 바인딩, 확장 합성을 OpenTUI 헤더 모양 그대로 Rust로 옮긴다.

## 하위 작업

- [ ] T029: Node TUI의 fixture 렌더를 녹화한다.
- [ ] T030: Rust 렌더러와 편집기를 만든다.
- [ ] T031: IME, 이미지, 키 바인딩, 확장 합성을 옮긴다.
- [ ] T032: fixture 렌더를 디자인 규칙과 대조해 검토한다.
- [ ] T033: 실제 터미널에서 IME, 클립보드, tmux, 모션 줄이기를 확인한다.

## `jcode` 선별 이식 범위

- 이식 및 참고 대상(`1jehuang/jcode`, MIT, 커밋 `8bbcecc41f737e137d658e95a40678bb45be529e`)은 `ratatui`, `crossterm`, `arboard` 스택과 `crates/jcode-tui-{core,render,markdown,messages,style,tool-display,session-picker,account-picker,usage-overlay,visual-debug}`, `crates/jcode-render-core`, `crates/jcode-terminal-{image,prompt}`, `crates/jcode-fuzzy`다.
- B5 no-vendor 규칙에 따라 crates.io 표준 `ratatui`를 먼저 사용한다. `vendor/ratatui-jcode`는 프로파일링 병목 확인과 별도 B1 승인 없이 반입하지 않는다.
- OpenTUI 헤더 모양과 OMK 확장 UI 합성을 유지한다.
- 제외 대상은 `syntect`/`bincode`(RustSec 권고), `jcode-tui-anim`, `jcode-voice`, `jcode-companion`, `jcode-gpui-components`, `objc2`다.
- 반입 전 B1 의존성·RustSec 검토(`=` 핀)와 복사 파일 상단 MIT 출처 표기 및 루트 `NOTICE` 갱신(B6)을 같은 PR에 포함한다.

## 수용 조건

- fixture 렌더가 디자인 규칙 검토를 통과한다.
- 실제 터미널 확인(IME, 클립보드, tmux, 모션 줄이기)이 통과한다.

## 게이트를 통과하지 못하면

원인과 근거 명령을 이 파일 Activity Log에 남기고 다음 WP를 시작하지 않는다. Node oracle fixture는 Rust 결과에 맞춰 고치지 않는다. 옮긴 경계는 Node 소유로 되돌릴 수 있어야 한다.

## Activity Log

- 2026-12-21: 계획 수립 (planned)
- 2026-12-21: 1jehuang/jcode(MIT, 8bbcecc41f737e137d658e95a40678bb45be529e) 선별 이식 계획 반영
