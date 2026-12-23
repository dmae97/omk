# 작업: OMK 전면 Rust화

명세: [spec.md](spec.md) · 계획: [plan.md](plan.md) · 로드맵: [omk-full-rust-roadmap.md](../../packages/coding-agent/docs/omk-full-rust-roadmap.md)

| WP | 제목 | 선행 | 하위 작업 | 상태 |
|----|------|------|-----------|------|
| WP01 | K1 공급자 마무리 | - | T001-T006 | planned |
| WP02 | K2 에이전트 루프와 세션 | WP01 | T007-T012 | planned |
| WP03 | K3 기본 도구와 샌드박스 | WP02 | T013-T017 | planned |
| WP04 | K4 확장 호스트 | WP03 | T018-T022 | planned |
| WP05 | K5 headless 릴리스 후보 | WP04 | T023-T028 | planned |
| WP06 | K6 터미널 UI | WP05 | T029-T033 | planned |
| WP07 | K7 나머지 하위 시스템 | WP05 | T034-T039 | planned |
| WP08 | K8 기본 전환 | WP06, WP07 | T040-T044 | planned |

`WP01`-`WP08`은 `1jehuang/jcode`(MIT, 커밋 `8bbcecc41f737e137d658e95a40678bb45be529e`)의 검증된 코어 크레이트와 모듈을 선별 이식한다.
Rattle 포팅 작업 패키지는 2026-12-21 소유자 결정으로 전면 철회되어 삭제되었다.

## 실행 순서

```
WP01 K1 ─▶ WP02 K2 ─▶ WP03 K3 ─▶ WP04 K4 ─▶ WP05 K5 ─┬─▶ WP06 K6 ─┐
                                                       └─▶ WP07 K7 ─┴─▶ WP08 K8
```

앞 WP의 수용 조건이 측정으로 통과해야 다음 WP를 시작한다. WP06과 WP07은 병렬로 진행할 수 있다.
