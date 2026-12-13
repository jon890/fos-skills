# 보드 저장소 PR1 인수 검증 계획

## 인수 검증 계획

| 요구사항 | 준비 조건 | 실행 절차 | 기대 결과 | 실행 환경 | 실행 담당 | 선행 조건 | 시점 |
| --- | --- | --- | --- | --- | --- | --- | --- |
| REQ1 | 항목 둘이 든 임시 보드 파일 | `node scripts/run-tests.ts extensions/work-board/tests/board-store.spec.ts` 의 "셋째 동작 거절" 사례를 돌리고, 같은 꼴의 짧은 스크립트로 `transact` 에 `set`, `step`, 없는 항목의 `step` 을 넘긴 뒤 보드 파일의 sha256 을 앞뒤로 비교한다 | `ok: false`, `refusal.kind` 가 `no-item`, `refusal.at` 이 2, 파일 해시가 앞과 같다 | 이 워크트리의 node, 임시 폴더 | worker | 없음 | PR 전 |
| REQ1 | 같은 임시 보드 파일 | 계획 함수가 예외를 던질 때, `{ refuse }` 를 돌려줄 때, 잠금이 바쁠 때(`waitMs` 100)를 각각 돌린다 | 셋 모두 파일 해시가 같고 `.lock` 파일이 남지 않는다. 예외는 그대로 던져진다 | 이 워크트리의 node, 임시 폴더 | worker | 없음 | PR 전 |
| REQ2 | 단계 줄이 있는 항목 하나의 임시 보드 파일 | 계획 함수가 첫 호출에서 보드 파일의 다른 항목 제목을 직접 고치고 동작 하나를 돌려주게 해 `transact` 를 부른다 | 계획 함수가 두 번 불리고, 저장된 파일에 고친 제목과 이번 동작이 함께 있다 | 이 워크트리의 node, 임시 폴더 | worker | 없음 | PR 전 |
| REQ2 | 같은 임시 보드 파일 | 계획 함수가 부를 때마다 파일을 고치게 해 `transact` 를 부른다. 계획 함수가 첫 호출에서 잠금 표지 파일 내용을 바꾸고 수정 시각을 40초 전으로 돌려 넘겨받힘을 흉내 낸 경우도 돌린다 | 계속 고치면 `conflict` 이고 파일은 마지막으로 고친 내용이다. 표지를 바꾼 경우 `recompute` 기본값에서는 다시 계산해 저장하고, `recompute: false` 에서는 `lost` 다 | 이 워크트리의 node, 임시 폴더 | worker | 없음 | PR 전 |
| REQ3 | 이 PR 의 phase 3 커밋(첫 커밋 묶음의 끝) | 그 커밋을 checkout 한 상태에서 `git diff --exit-code --diff-filter=MD origin/main -- extensions/work-board/tests` 와 `node scripts/run-tests.ts extensions/work-board/tests` 를 돌린다 | 기존 CLI 테스트 파일이 바뀌지 않았고 모두 통과한다. 커밋 SHA 와 통과 줄을 PR 본문에 적는다 | 이 워크트리 | worker | 없음 | PR 전 |
| REQ3 | PR 의 마지막 커밋 | `node --disable-warning=ExperimentalWarning extensions/work-board/bin/board.ts --help`, 모르는 명령, 없는 항목의 `step`, 빈 보드의 `get` 을 실제 프로세스로 돌리고 `origin/main` 의 board.ts 와 stdout, stderr, 종료 코드를 비교한다 | 네 경우 모두 글과 종료 코드가 같다(0, 2, 1, 4) | 이 워크트리와 `git worktree` 로 만든 `origin/main` 임시 checkout | worker | 없음 | PR 전 |
| REQ3 | PR 의 마지막 커밋 | `node scripts/run-tests.ts --changed` 로 board.ts 를 띄우는 orch 테스트를 함께 돌린다 | 모두 통과한다. orch 는 board.ts 를 계속 띄우므로 CLI 출력이 같으면 바뀌는 것이 없다 | 이 워크트리 | worker | 없음 | PR 전 |
