# config-zone PR6 인수 검증 계획

## 인수 검증 계획

| 요구사항 | 준비 조건 | 실행 절차 | 기대 결과 | 실행 환경 | 실행 담당 | 선행 조건 | 시점 |
| --- | --- | --- | --- | --- | --- | --- | --- |
| REQ1 | 워크트리의 실제 `docs/data-schema.md` | `node .claude/skills/docs-refresh/scripts/check-drift.ts` 와 `node --test .claude/skills/docs-refresh/tests/check-drift.spec.ts` 를 돌린다 | 설정 표 어긋남 0건. `schemaKeys` 가 finish, cleanup 을 뺀 모든 절을 돌려주고 queue 는 문서 표 몫 키만 돌려준다 | 로컬 node | worker | 없음 | PR 전 |
| REQ1 | 워크트리 | `grep -nE "export (const|function) [A-Z_]*_KEYS|export function section" skills/orch/scripts/core/config.ts` | 절별 아는 키 목록과 `section` 이 없다. queue 문서 몫 목록, `CLEANUP_KEYS`, `SWEEP_RETENTION_KEYS`, `REMOVED_CONFIG_KEYS` 만 나온다 | 로컬 셸 | worker | 없음 | PR 전 |
| REQ1 | 표에는 있고 문서 표에는 없는 키, 표에서 빠진 절 | `check-drift.spec.ts` 의 어긋남 사례와 절 누락 사례 | 어긋남 줄이 나오고, 절이 빠지면 `schemaKeys` 가 던진다 | 로컬 node | worker | 없음 | PR 전 |
| REQ6 | 워크트리 | `node scripts/run-tests.ts --changed` 와 바뀐 테스트 파일을 `node --test` 로 돌린다 | 모두 통과. 남긴 queue 표본 행이 그대로 통과한다 | 로컬 node | worker | 없음 | PR 전 |
| REQ6 | PR head | CI 전체 테스트 | 통과 | GitHub Actions | worker | push 와 PR 생성 | PR 뒤 |
