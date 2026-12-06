# 지시서 전환과 YAML 요구 인수 검증 계획

## 인수 검증 계획

| 요구사항 | 준비 조건 | 실행 절차 | 기대 결과 | 실행 환경 | 실행 담당 | 선행 조건 | 시점 |
| --- | --- | --- | --- | --- | --- | --- | --- |
| REQ5 | 이 저장소의 실제 줄 형식 지시서 사본(임시 폴더) | `orch spec migrate` 로 미리보기 뒤 `--write --permissions` 로 쓰고 `orch spec lint` 와 `orch spec line` 을 돌린다 | 프론트매터로 읽히고 브랜치, 허락 문구, 보드 연결이 옛 판독과 같다 | 로컬 임시 폴더 | worker | 없음 | PR 전 |
| REQ5 | 설정 `worker.require_frontmatter: true` 인 임시 저장소 | 새 줄 형식 지시서와 띄운 기록이 있는 지시서를 spec-lint 로 검사한다 | 새 지시서만 `전환` 막을 발견, 기록 있는 지시서는 경고 | 임시 git 저장소 | worker | 없음 | PR 전 |
| REQ6 | 이 저장소의 공통 지시서 사본 복사본 | `orch spec sync-common` 미리보기와 `--apply` | 두 새 형식 안내가 표지와 함께 바뀌고 `SYNC-FRONTMATTER ready` | 로컬 임시 폴더 | worker | 없음 | PR 전 |
