# 보드 저장소 PR2 인수 검증 계획

## 인수 검증 계획

| 요구사항 | 준비 조건 | 실행 절차 | 기대 결과 | 실행 환경 | 실행 담당 | 선행 조건 | 시점 |
| --- | --- | --- | --- | --- | --- | --- | --- |
| REQ1 | 임시 보드 파일에 단계 하나인 항목 `a` | `skills/orch/tests/board-file-ops.spec.ts` 의 전부 또는 전무 사례: 칸 비우기와 없는 단계 끝내기를 한 트랜잭션으로 넘긴다 | 거절되고 보드 파일 바이트가 그대로다. 둘째를 있는 단계로 바꾸면 둘 다 반영된다 | 로컬 node 테스트, 임시 폴더 | worker | 없음(phase 01 커밋 뒤) | PR 전 |
| REQ1 | 임시 보드와 가짜 gh, 머지된 PR 이 걸린 항목 둘 | 이 PR 의 board-sync 로 `--board <임시 보드>` 를 한 번 돌리고 보드 파일을 읽는다 | 항목마다 결과가 한 번에 저장된다. 머지 반영 항목은 단계 끝냄과 done 이 함께 있고, 반영하지 않은 항목은 바이트가 그대로다 | 로컬 node, 임시 폴더 | worker | 없음(phase 02 커밋 뒤) | PR 전 |
| REQ2 | 가짜 gh 가 첫 조회 때 항목의 단계 아닌 줄과 제목을 고친다 | `board-sync-pr.spec.ts`(또는 `board-sync.spec.ts`)의 사람 수정 사례 (가) | 머지 반영(done)과 사람이 고친 글이 함께 저장된다 | 로컬 node 테스트, 가짜 gh | worker | 없음(phase 02 커밋 뒤) | PR 전 |
| REQ2 | 가짜 gh 가 첫 조회 때 항목 `a` 의 pr 칸에 PR 번호를 더한다. 항목 `b` 는 머지 반영 대상 | 같은 파일의 사례 (나) | `a` 는 `BOARD a stale` 로 이번 틱에 반영되지 않고 사람이 고친 값이 남는다. `b` 는 done 이다. 종료 코드 0 | 로컬 node 테스트, 가짜 gh | worker | 없음(phase 02 커밋 뒤) | PR 전 |
| REQ2 | board-follow 의 연결 판정 뒤 줄이 바뀐 보드 | `board-follow.spec.ts` 의 `linkPlan`, `redesignPlan` 사례 | `retry-later` 거절, 바뀌지 않았으면 동작 하나 | 로컬 node 테스트 | worker | 없음(phase 03 커밋 뒤) | PR 전 |
| REQ4 | 이 PR 의 워크트리 | `git grep -n "BOARD_BIN\|board-bin\|staleBoardWrite\|scriptCommand\|if-rev" -- skills/orch/scripts/board/board-sync.ts skills/orch/scripts/board/board-follow.ts` 를 돌리고, `BOARD_BIN` 을 없는 경로로 둔 채 `board-follow.spec.ts` 와 `board-sync*.spec.ts` 를 돈다 | grep 결과가 머리 주석 밖에서 0 줄이다. 테스트가 board.ts 를 띄우지 않고 통과한다 | 로컬 셸과 node 테스트 | worker | 없음(phase 02, 03 커밋 뒤) | PR 전 |
| REQ4 | 이 PR 의 워크트리 | `node scripts/run-tests.ts --changed` 와 `node skills/orch/tests/fixtures/golden-run.ts` | 실패 0. 기존 board-sync, 루프 틱 출력 기록이 바뀌지 않는다 | 로컬 node | worker | 없음(phase 03 커밋 뒤) | PR 전 |
