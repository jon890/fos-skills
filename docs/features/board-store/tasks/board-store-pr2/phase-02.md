# Phase 02. board-sync 를 조회표와 항목마다 한 트랜잭션으로

**Execution profile**: deep

## 목표

board-sync 가 항목마다 board.ts 를 여러 번 띄우던 것을, 잠금 밖에서 조회표를 채우는 판정 한 번과 잠금 안에서 같은 판정을 다시 도는 계획 함수 하나의 트랜잭션으로 바꾼다. 항목 안의 부분 반영과 `--if-rev` 거절에 기대던 오래된 쓰기 막기가 구조로 바뀐다.

**범위 외**: board-follow(phase 03). board-sync 가 부르는 argv 조립 함수(`core/*`, `lib/feature-advance.ts`, `lib/last-pr.ts`)의 본문. 루프 단계(`loop/steps/board.ts`)는 board-sync 의 인자와 출력이 그대로라 고치지 않는다.

## 컨텍스트

**요구사항**: REQ1, REQ2, REQ4

**근거 문서**: `docs/features/board-store/design.md` 의 "board-sync 와 board-follow 의 계획 함수", "실패와 일관성", 설계 DECISION4

- 대상: `skills/orch/scripts/board/board-sync.ts` 의 `main`. 항목 루프(`itemsLoop:`)가 판정과 외부 조회와 출력과 board.ts 실행을 한 자리에서 한다.
- 외부 조회 자리(이것을 조회표 뒤로 옮긴다): `prSnapshot`(pr view state,isDraft), `linkedSnapshot`, `mergedPrForBranch`, `openPrsKnown`, `allOpenPrs`, `deployedNow`(배포), `judge`(마지막 PR 판정), `lastPrRules`, `boardSettings`, `reviewPrsByItem`, `pidFileAlive(finish-<PR>.pid)`, `prTaskRef`, `featureAdvance`(안에서 gh 와 git 으로 설계 표를 읽는다).
- 부수 효과 자리(결과 뒤로 옮긴다): `out`, `brief`, `err` 줄, `notified` 갱신(갱신 필요 알림 기록), `recordUnmatched`, `rowChangeLines` 출력.
- 틱 사실(항목 루프 전에 한 번 읽고 그대로 쓴다): 보드 경로, `branches`(worktreePaths), `names`(worktreeNames), `boardOwnership`, `reviewOriginsByItem`, `autoAdvance`, `deliveryRequestItems`, `now`, `mainCheckout(repo)`, 인자로 받은 `workerEnds`, `workerRevivals`, `workerSteps`, `completedItems`, `completedReviews`, `open`.
- 저장소: `transact(file, plan)` 은 계획 함수를 잠금 안에서 깊은 사본으로 부르고, 저장 직전 파일이 바뀌었으면 다시 부른다(두 번까지, 넘으면 `conflict`). 계획 함수는 바깥 상태를 바꾸면 안 된다(`modules/work-board/store.ts` 머리 주석).
- phase 01 의 `boardOps`(argv 를 동작으로), `itemSteps`, `taggedItemSteps` 를 쓴다.
- 테스트 도우미: `skills/orch/tests/board-sync-world.ts`(가짜 gh 가 `state.json` 을 읽는다), 실행은 `fixtures/board-sync-run.ts` 의 같은 프로세스 서버다.

## 의도 메모

- 조회표는 범용 기록 하나로 둔다. `ask(key, fetch)` 가 기록 모드에서는 없으면 `fetch()` 를 부르고 남기며, 다시 돌기 모드에서는 남긴 값만 돌려주고 없으면 `RetryLater` 를 던진다. 판정 코드는 한 벌이고 조회 방식만 바뀐다(설계 "조회표").
- `linkedSnapshot` 이 캐시에 PR 상태를 미리 넣던 것(`tagStates.set`)은 `seed(key, value)` 로 옮긴다. 다시 돌기 모드의 `seed` 는 그 호출의 덮개(overlay)에만 넣어 계획 함수가 기록을 바꾸지 않는다.
- `featureAdvance` 는 범위 밖 파일이라 고치지 않고, 결과 전체를 `ask` 로 감싼다. 키는 항목, 단계, source 의 JSON 의 sha256 이다. 잠금 안의 항목이 다르면 키가 달라 `retry-later` 다.
- 지문(`--if-rev`)을 붙이지 않는다. `guardedCommands` 대신 통째 저장(`set --detail`) 한 개를 맨 앞에 두는 순서만 지킨다. dry-run 출력에서도 `--if-rev` 가 빠진다(부르는 명령이 실제로 그렇다).
- 결과 처리: `ok` 면 판정 줄과 `rowChangeLines`, `BOARD <id> done|updated` 를 내고 `recordUnmatched` 를 부른다. `retry-later` 와 `conflict` 는 지금의 지문 거절처럼 `board-sync: <id> 의 줄이 바뀌어 다음 틱에 다시 읽는다` 와 `BOARD <id> stale` 을 내고 다음 항목으로 간다(한 항목의 거절이 다른 항목을 막지 않는다). 그 밖의 거절(`busy` 포함)은 경고 글과 거절 글을 stderr 에 내고 `board-sync: 보드 명령이 실패했다: <id>` 와 함께 1 로 끝난다(지금 board.ts 실패와 같다).
- 출력 줄은 잠금 안 판정의 것을 쓴다. 잠금 안 판정이 끝나지 못했으면(`retry-later`) 잠금 밖 판정의 줄을 쓴다.
- 잠금 밖 판정에서 명령이 하나도 없으면 트랜잭션을 열지 않는다. `--dry-run` 은 잠금 밖 판정만 돌고 지금처럼 명령 줄을 낸다.
- `ask` 는 fetch 의 예외도 기록하고 다시 돌기 때 같은 예외를 다시 던진다. 판정 안에서 예외를 받는 catch(`boardSettings`, `lastPrRules` 자리)는 `RetryLater` 를 먼저 다시 던진다. 그래야 다시 돌기의 기록 없음이 설정 오류로 바뀌지 않는다.
- 잠금 안 판정이 `skip` 이면 계획 함수는 `[]` 를 돌려주고 그 판정의 줄만 낸다(`updated` 도 `stale` 도 내지 않는다). 잠금 안 판정의 명령이 비면 `[]` 를 돌려주고 `BOARD <id> updated` 를 내지 않는다.
- `rowChangeLines(id, stdout)` 에는 결과마다 `JSON.stringify(outcome.value)` 를 넘긴다.
- `--if-rev` 는 board-sync 가 직접 붙이던 두 자리(`--merged-pr` 를 쓰는 set, 단계를 모두 끝낸 기능 항목의 `set done`)에서 지운다. `featureAdvance` 결과 인자의 `--if-rev`, `--if-pr-rev` 는 범위 밖 파일이라 그대로 두고 변환이 버린다. 그래서 dry-run 출력에는 feature-advance 줄에만 지문 옵션이 남는다.
- 보드 읽기를 저장소의 `readBoard` 로 바꾸면 줄이 `{text, done}` 으로 정규화된다. `detailArgs` 는 끝난 줄을 `✓ ` 로 내므로 `[x] ` 꼴로 저장된 옛 줄이 있는 항목의 dry-run 줄이 달라질 수 있다. `items` 가 없거나 null 인 보드는 지금처럼 종료 코드 1 이다(지금도 `'items'` 예외로 1). `items` 안의 객체 아닌 값은 지금처럼 건너뛴다(정규화 전에 제외한다).
- `supersededOnWorktree` 는 보드 전체의 줄 객체를 가리키므로 계획 함수 안에서 받은 보드로 다시 계산한다.

## 작업 항목

### 1. `board-sync.ts` 의 조회표

같은 파일에 `class Lookups { ask<T>(key, fetch): T; seed(key, value): void; replay(): Lookups }` 와 `class RetryLater extends Error` 를 둔다. 위 외부 조회 자리를 모두 `look.ask` 로 감싼 도우미 묶음 `queries(look)` 로 바꾼다. 키 예: `pr:<N>`, `pr-fresh:<N>`, `merged-branch:<B>`, `open-prs`, `all-open-prs`, `deploy:<N>`, `judge:<N>:<task-ref>`, `last-pr-rules`, `board-settings`, `review-prs`, `finishing:<N>`, `task-ref:<제목>`, `feature-advance:<sha256>`.

### 2. 항목 판정 함수

루프 본문을 `decide(item, look, superseded): Decision` 으로 뺀다. `Decision` 은 `{ skip: boolean; cmds: string[][]; finish: boolean; logs: ['out'|'brief'|'err', string][]; notified?: { id, next } ; reflected: { pr, steps } | null }` 꼴이다. `return 1` 로 끝나던 "단계 목록을 읽지 못했다" 갈래는 `itemSteps` 가 실패하지 않으므로 없어진다. `boardSteps(boardBin, id, board)` 는 `itemSteps(item)`, `taggedBoardSteps` 는 `taggedItemSteps(item)` 이다. 판정 안에서 `process.stdout`, `process.stderr` 에 쓰지 않는다.

### 3. 항목마다 한 트랜잭션

`main` 의 항목 루프: 잠금 밖 `decide(item, look, superseded)` → 명령이 있으면 `transact(board, (b) => { const it = find(b, id) ... decide(it, look.replay(), supersededOnWorktree(b.items)) ... return boardOps(cmds) })`. 항목이 사라졌으면 `retry-later` 로 거절한다. `RetryLater` 는 계획 함수 안에서 `{ refuse: { kind: 'retry-later', message } }` 로 바꾼다. 위 "결과 처리" 대로 출력과 기록을 한다. 보드 읽기는 저장소의 `readBoard`(`modules/work-board/store.ts`)를 쓴다. 읽기 실패 글 `board-sync: 보드를 읽지 못했다: <경로>: <이유>` 와 종료 코드 1 은 그대로다.

### 4. `--board-bin` 제거와 머리 주석

`OPTIONS` 와 `USAGE` 에서 `--board-bin` 을 지우고, `BOARD_BIN`, `run`, `scriptCommand`, `staleBoardWrite`, `guardedCommands`, `boardSteps`, `taggedBoardSteps` import 를 지운다. 머리 주석의 "단계 줄 판정과 끝내기는 보드 명령에 맡긴다" 와 `--board-bin` 줄을 저장소 트랜잭션 설명으로 고친다. 끝의 못 맞춘 머지 정리(`pruneUnmatched`)는 `itemSteps` 로 단계를 읽는다.

### 5. `skills/orch/changes/board-store-pr2.patch.md`

한 줄: 보드 동기화가 항목마다 한 번에 저장해, 항목 안의 일부만 반영되거나 읽은 뒤 사람이 고친 글을 덮는 일이 없어진다.

### 6. 이 phase 를 검증하는 테스트

- `skills/orch/tests/board-sync-world.ts`: `sync` 의 `boardBin` 옵션과 `--board-bin` 전달을 지운다. 가짜 gh 에 `state.editOnce` 가 있으면 첫 호출 때 보드 파일(`state.editOnce.board`)의 항목 하나를 고치고 표지 파일을 남기는 갈래를 더한다(잠금을 모르는 사람의 수정 재현).
- `skills/orch/tests/board-sync-pr.spec.ts`: "단계 목록을 모르는 보드 명령이면 고치지 않고 1 로 멈춘다" 를 지우고(이음새가 사라졌다), `--board-bin` 을 주면 사용법 오류 2 인지 보는 사례를 둔다. dry-run 기대값은 그대로 통과해야 한다.
- 새 사례(REQ2, 같은 파일이나 `board-sync.spec.ts`): (가) 통째 저장(`set --detail`)이 생기는 항목(`남은 일:` 줄이 있는 일반 항목의 마지막 PR 머지)에서 가짜 gh 가 조회 중 항목의 제목과 첫 단계 글을 고쳐도, 머지 반영(done)과 사람이 고친 글이 함께 남는다. 옛 코드는 지문 거절로 `stale` 이 되거나 사람 글을 덮으므로 이 사례가 이번 변경을 증명한다. (나) 마일스톤 항목(`stages` 칸) `a` 에서 가짜 gh 가 조회 중 pr 칸 앞에 새 PR 번호를 더하면(조회표에 없는 질문이 생긴다) `a` 는 `BOARD a stale` 로 이번 틱에 반영되지 않고 사람이 고친 값은 남으며, 다음 항목 `b` 는 done 이 된다.
- `skills/orch/tests/board-path-callers.spec.ts`: sync 의 dry-run 사례에서 `--if-rev` 수 기대를 0 으로, 기대 줄을 `set a --detail 1. PR --detail 2. 머지` 로 고친다. "sync 는 오래된 목록을 거절한 항목을 건너뛰고" 의 sync 갈래는 `--board-bin` 대신 위 (나) 로 옮기고 이 파일에서는 release 갈래만 남긴다.
- 나머지 `board-sync*.spec.ts`, `board-pr-rows-flow.spec.ts`, `board-unmatched.spec.ts`, `review-item.spec.ts` 는 고치지 않고 통과해야 한다(출력과 보드 결과가 같다).

## 검증

```bash
node scripts/run-tests.ts skills/orch/tests/board-sync.spec.ts skills/orch/tests/board-sync-pr.spec.ts skills/orch/tests/board-sync-events.spec.ts skills/orch/tests/board-sync-feature.spec.ts skills/orch/tests/board-sync-rows.spec.ts skills/orch/tests/board-path-callers.spec.ts skills/orch/tests/board-pr-rows-flow.spec.ts skills/orch/tests/board-unmatched.spec.ts skills/orch/tests/review-item.spec.ts
node skills/orch/tests/fixtures/golden-run.ts
node scripts/run-tests.ts --changed
```

## 변경 파일

| 파일 | 변경 |
|---|---|
| `skills/orch/scripts/board/board-sync.ts` | 수정 |
| `skills/orch/changes/board-store-pr2.patch.md` | 신규 |
| `skills/orch/tests/board-sync-world.ts` | 수정 |
| `skills/orch/tests/board-sync-pr.spec.ts` | 수정 |
| `skills/orch/tests/board-path-callers.spec.ts` | 수정 |
