# 검증 자동 등록 인수 검증 계획

## 인수 검증 계획

| 요구사항 | 준비 조건 | 실행 절차 | 기대 결과 | 실행 환경 | 실행 담당 | 선행 조건 | 시점 |
| --- | --- | --- | --- | --- | --- | --- | --- |
| REQ1 | 임시 저장소, 표시가 각각 하나인 지시서 셋(지시서 칸, 브랜치만 적은 검증 지시서, PR 을 적은 검증 지시서) | `skills/orch/scripts/worker/launch-worker-verification.spec.ts` 와 `skills/orch/scripts/loop/steps/verification.spec.ts` 를 실행한다 | 셋 다 대기열에 들어간 때부터 PR 이 막힌다. 표시 없는 PR 과 리뷰 지시서는 막히지 않는다 | 가짜 Orca 와 메모리 GitHub | worker | 없음 | PR 전 |
| REQ8 | 막힌 PR 하나, 전송이 실패하는 가짜 Orca | `skills/orch/scripts/loop/steps/verification.spec.ts` 에서 틱을 되풀이하고 상태를 새로 읽는다 | 같은 이유는 한 번, 전송 실패 뒤에는 다시, 이유가 바뀌면 새로 한 번 알린다 | 가짜 Orca 와 메모리 GitHub | worker | 없음 | PR 전 |
| REQ9 | 진행 중인 검증과 끝난 담당 dispatch | `skills/orch/scripts/loop/steps/verification.spec.ts` 에서 담당자의 상태를 바꾸며 틱을 돌린다 | 결과 없이 끝나면 중단이 된다. Orca 를 읽지 못한 틱에는 그대로다 | 가짜 Orca 와 메모리 GitHub | worker | 없음 | PR 전 |
| REQ10 | 같은 PR 에 지시서 칸, worker 요청, 검증 지시서로 세 번 등록 | `skills/orch/scripts/core/verification.spec.ts` 를 실행한다 | 검증은 하나이고 한 번 통과하면 풀린다. 결과가 나온 뒤 다시 요청하면 새 검증이다 | 단위 테스트 | worker | 없음 | PR 전 |
