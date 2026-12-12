# 측정 보강 인수 검증 계획

## 인수 검증 계획

| 요구사항 | 준비 조건 | 실행 절차 | 기대 결과 | 실행 환경 | 실행 담당 | 선행 조건 | 시점 |
| --- | --- | --- | --- | --- | --- | --- | --- |
| REQ1 | 이 머신의 기존 실측 기록과 남은 세션 파일 | 옛 판독과 새 판독을 기록마다 돌려 비교하는 일회성 스크립트 실행 | Claude 세션 본문 값이 PR 마다 같다. Codex 는 옛 값을 보정 값으로 나눈 값과 같다. 하위 에이전트 몫만 늘어난다 | 로컬 셸과 임시 폴더 | worker | 없음 | PR 전 |
| REQ1 | 만든 세션 파일과 링크로 겹친 홈 둘 | `node --test skills/orch/tests/lib-session-tokens.spec.ts` | 같은 rollout 을 한 번만 센다. 등록표에 없는 제공자는 null | 로컬 테스트 | worker | 없음 | PR 전 |
| REQ2 | 만든 Grok `usage.json` | `node --test skills/orch/tests/lib-session-tokens.spec.ts` | 항목별 값이 맞고 빠진 항목은 null | 로컬 테스트 | worker | 없음 | PR 전 |
| REQ2 | Grok worker 가 연 PR 의 머지 | 머지 뒤 `routing-log.jsonl` 의 그 PR 줄을 본다 | 입력, 출력, 캐시 읽기 토큰이 남는다 | 실제 Orca 로 띄운 Grok worker | 코디네이터 | 머지 뒤 Grok worker 가 PR 하나를 머지 | PR 뒤 |
| REQ3 | 같은 커밋에 두 번 리뷰한 가짜 gh 응답 | `node --test skills/orch/tests/lib-routing-log.spec.ts` | `review_rounds` 가 2 | 로컬 테스트 | worker | 없음 | PR 전 |
| REQ4 | 단가표 파일과 표에 없는 모델 기록 | `node --test skills/orch/tests/model-prices.spec.ts skills/orch/tests/routing-report.spec.ts` | 표에 있는 모델은 비용, 없는 모델은 단가 없음 | 로컬 테스트 | worker | 없음 | PR 전 |
| REQ5 | 주기 둘, 계정 둘, 계정 모르는 옛 dispatch 기록 | `node --test skills/orch/tests/limit-share.spec.ts skills/orch/tests/routing-tasks.spec.ts` | 주기 증가 % 가 비용 비율로 나뉘고, 모르는 경우 한도 모름, 출력에 코디네이터 몫 안내 | 로컬 테스트 | worker | 없음 | PR 전 |
