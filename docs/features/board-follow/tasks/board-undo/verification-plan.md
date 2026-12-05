# 되돌리기 인수 검증 계획

## 인수 검증 계획

| 요구사항 | 준비 조건 | 실행 절차 | 기대 결과 | 실행 환경 | 실행 담당 | 선행 조건 | 시점 |
| --- | --- | --- | --- | --- | --- | --- | --- |
| REQ10 | 첫 미완료가 `기능 technical-design` 인 기능 항목과 머지된 worker PR | `skills/orch/tests/board-sync.spec.ts` 의 반영 뒤 되돌리기 사례를 돌린다 | 되돌린 뒤 항목이 반영 전과 같고, 다음 동기화에도 그 PR 이 다시 붙지 않는다 | 임시 보드, 가짜 gh | worker | 없음 | PR 전 |
| REQ10 | finish-pr 이 반영한 기능 항목 | `skills/orch/tests/finish-pr.spec.ts` 의 되돌리기 사례를 돌린다 | 기록이 생기고, 되돌린 PR 로 다시 돈 마무리가 보드를 고치지 않는다 | 임시 보드, 가짜 gh | worker | 없음 | PR 전 |
| REQ10 | 반영 뒤 단계 줄을 직접 고친 항목, 기록 없는 항목 | `extensions/work-board/tests/board-auto-undo.spec.ts` 를 돌리고 `orch board undo` 를 부른다 | 거절 이유와 함께 항목이 그대로이고 종료 코드 1 이다 | 임시 보드 | worker | 없음 | PR 전 |
| REQ9 | 되돌리기 기록이 있는 항목 | `skills/orch/tests/board-auto-notice.spec.ts` 를 돌린다 | 알림 한 줄에 항목 id, PR 번호, 끝낸 단계, 더한 단계, 되돌릴 명령이 있고 같은 기록으로 다시 보내지 않는다 | 임시 보드, 가짜 전송 | worker | 없음 | PR 전 |
| REQ9, REQ10 | 이 저장소 보드의 사본 | 사본에 `feature-advance --auto merge:<N>` 을 쓰고 `orch board undo` 를 부른 뒤 사본을 원본과 비교한다 | 되돌린 사본은 `pr` 칸에서 그 PR 만 빠지고 `auto-undone` 이 더해졌으며, `stepAt` 과 `updatedAt` 을 뺀 나머지는 원본과 같다 | 로컬 사본 | worker | 없음 | PR 전 |
