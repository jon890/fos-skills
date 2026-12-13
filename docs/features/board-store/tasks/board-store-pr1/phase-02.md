# Phase 02. 잠금 안의 트랜잭션을 맡는 store.ts 를 만든다

**Execution profile**: deep

## 목표

`modules/work-board/store.ts` 에 보드 읽기와 정규화, `transact`, 저장을 두고 board.ts 의 쓰기 경로가 `transact(file, () => [op], { recompute: false })` 를 부르게 한다.
보드 파일을 쓰는 코드가 이 파일 하나가 되고(ADR-029 의 "한 곳" 을 옮긴다), 여러 동작이 전부 반영되거나 하나도 반영되지 않는 것과 오래된 쓰기를 다시 계산으로 막는 것을 저장소 interface 테스트로 확인한다.

**범위 외**: `main(argv, io)` 내보내기, 머리 주석의 사용법 정리(phase 3). orch 호출부가 `transact` 를 쓰는 일(PR2, PR3).

## 컨텍스트

**요구사항**: REQ1, REQ2, REQ3

**근거 문서**: `docs/features/board-store/spec.md`, `docs/features/board-store/design.md`, `docs/adr/044-board-store-transaction.md`, `docs/adr/029-board-write-lock.md`

설계의 "잠금 안의 차례 (PR1)" 1-7 과 "다시 계산 (PR1)" 이 `transact` 의 차례를 정한다. "CLI adapter 가 지키는 것" 표가 CLI 가 그대로 둘 출력과 종료 코드를 정한다.

지금 코드(phase 1 뒤):

- 잠금: `modules/file-lock.ts` 의 `withFileLock(path, fn, { waitMs })` 와 `Lock`(`held()`, `file`), `LockTimeout`. 이 파일은 바꾸지 않는다. `held()` 는 잠금 파일 내용이 자기 표지와 같은지 본다. 끝의 `finally` 는 `held()` 가 참일 때만 잠금 파일을 지운다. 그래서 표지가 바뀐 잠금 파일은 남고, 30초(`staleMs`)가 지나기 전에는 다시 잡을 수 없다.
- `saveBoard` 를 부르는 테스트: `board-lock.spec.ts:23`, `:26` 과 `board-del.spec.ts:26` 이 반환 boolean 을 단언한다. 이 phase 에서 고칠 수 없다.
- 저장: `board.ts` 의 `saveBoard(path, board, lock, backup)`(지금 1928줄)는 `${path}.${pid}.tmp` 에 `JSON.stringify(board, null, 1)` 로 쓰고, `lock.held()` 를 확인하고, 사본이면 `.bak` 를 남기고 이름을 바꾼다. 사본 옮기기 실패는 stderr 경고다.
- `main` 의 잠금 경로: 읽기, `--auto` 되돌린 PR 거절, `snapshot`, `applyOp`, `recordAuto`, `updatedAt` 과 바뀐 항목의 `stepAt`, 사본 결정, 저장, 표지가 사라지면 "보드 잠금을 다른 프로세스가 넘겨받아 쓰지 않았다: <잠금 파일>" 과 1, `LockTimeout` 은 "파일 잠금을" 을 "보드 잠금을" 로 바꿔 1, 저장하지 않았으면 이번에 만든 빈 폴더를 지운다.
- 읽기 두 벌: orch 의 `readBoard`(`skills/orch/scripts/lib/board.ts:45`)는 `items` 객체 꼴과 `goal` 을 받고 파일이 없으면 예외다. board.ts 는 파일이 없으면 빈 보드이고 줄을 `{text, done}` 으로 바꾼다. 설계 DECISION6 이 둘을 합친다. orch 의 `readBoard` 는 이 PR 에서 바꾸지 않는다(PR3).

## 의도 메모

- 다시 계산 한도는 두 번이다. 세 번째에도 바이트가 다르면 `conflict` 로 거절하고 쓰지 않는다(설계 DECISION3).
- CLI 는 `recompute: false` 다. 바이트 비교를 하지 않고 표지가 사라지면 `lost` 로 지금 글과 종료 코드 1 이다(REQ3).
- 계획 함수는 `structuredClone` 한 보드를 받는다. 같은 트랜잭션에서 두 번 불릴 수 있으므로 바깥 상태를 바꾸면 안 된다는 제약을 머리 주석과 타입 이름(예: `PurePlan`)에 적는다.
- 예상하지 못한 예외(계획 함수나 동작이 던진 것)는 잠금을 풀고 그대로 던진다.
- 기각: 저장소가 잠금 안의 변경을 알아보지 않는다. 넘겨받힘과 잠금을 모르는 쓰기가 변경을 덮는다(ADR-044).

## 작업 항목

### 1. `modules/work-board/store.ts` 신규

- 머리 주석: 보드 파일을 쓰는 코드는 이 파일 하나다. 잠금 규약(5초, 30초 넘은 잠금 넘겨받기)은 `modules/file-lock.ts` 와 ADR-029 가 소유한다. `transact` 의 차례, 다시 계산, 계획 함수의 제약(동기, 두 번 불릴 수 있음, gh 호출과 파일 쓰기와 카운터 증가 금지), 저장 꼴(한 칸 들여쓰기, 끝 줄바꿈 없음). 지금 board.ts 머리 주석 129-131줄의 잠금 설명은 phase 3 에서 이쪽으로 옮긴다.
- `readBoard(file): Board`: 잠그지 않는다. 파일이 없으면 예외. `items` 가 객체면 `Object.values` 로 목록, `goal` 은 `doing`, `details`, `next` 는 ops.ts 의 `normalizeItem` 으로 `{text, done}`.
- `readBoardOrEmpty(file): Board`: 파일이 없으면 `{ items: [] }`, 있으면 `readBoard` 와 같다.
- `transact(file, plan, opts?): TxResult`: 설계 "잠금 안의 차례" 1-7 그대로.
  1. `withFileLock(file, ..., { waitMs: opts.waitMs ?? 5000 })`. `LockTimeout` 이면 `{ ok: false, refusal: { kind: 'busy', message: <LockTimeout 의 글 그대로> } }`. 글 바꾸기("파일 잠금을" → "보드 잠금을")는 adapter 가 한다.
  2. 파일 바이트를 읽어 해시(`node:crypto` sha256)를 남기고 정규화한다. 파일이 없으면 빈 보드이고 해시는 "없음" 이다.
  3. `plan(structuredClone(board))`. `{ refuse }` 면 쓰지 않고 그 거절.
  4. 동작마다: 대상 항목이 있고 `op.auto` 가 `merge`, `link` 이며 되돌린 PR 이면 지금 글로 `invalid` 거절. `op.auto` 면 `snapshot`. `applyOp`. 거절이면 메모리 보드를 버리고 `{ ok: false, refusal: { ...refusal, at: 순번 }, warnings }`.
  5. 자동 반영 표시가 있는 동작마다 `recordAuto`.
  6. 바뀐 것이 있으면 `updatedAt` 과 바뀐 항목의 `stepAt` 을 찍고, 사본을 남기는 동작이 있으면 사본을 남긴다. 모든 동작이 `changed: false` 면 저장하지 않고 `saved: false`.
  7. `recompute` 가 참이면 저장 직전 바이트를 다시 읽어 해시를 비교한다. 같고 표지가 있으면 저장. 다르거나 표지가 사라졌으면 그 시도의 `withFileLock` 콜백에서 "다시" 표시를 돌려주고 나와 잠금을 푼다(표지가 남아 있을 때만 `withFileLock` 이 지운다). 그다음 `withFileLock` 을 새로 불러 1부터 다시 한다. 앞 시도의 경고는 버린다. 해시와 표지를 확인한 뒤 `saveBoard` 가 `false` 를 돌려준 경우(표지 확인과 이름 바꾸기 사이의 넘겨받힘)도 같은 다시 하기로 간다. 두 번 다시 해도 다르면 `conflict`. `recompute` 가 거짓이면 비교하지 않고, 표지가 사라지면 `{ kind: 'lost', message: '보드 잠금을 다른 프로세스가 넘겨받아 쓰지 않았다: <잠금 파일>' }`.
- 저장하지 않은 트랜잭션이 만든 빈 폴더는 지운다(지금 `main` 의 `finally`).
- `saveBoard(path, board, lock, backup = false, onWarning?: (w: Warning) => void): boolean` 을 board.ts 에서 옮겨 내보낸다. 반환은 지금처럼 boolean 이다. 사본 옮기기 실패는 stderr 대신 `onWarning({ kind: 'backup', message: '보드는 저장했지만 사본을 옮기지 못했다: …' })` 로 알린다. `transact` 는 그 경고를 결과 `warnings` 에 넣고 adapter 가 같은 글을 낸다.
- `TxOptions` 는 설계대로 `{ waitMs?, recompute?, now? }` 다. `now` 는 `updatedAt`, `stepAt`, 자동 반영 기록의 시각에 쓰고 기본값은 `() => new Date()` 다.
- `stepsOf`, `itemView`, `itemObject`, `fieldOf` 를 ops.ts 에서 다시 내보낸다(설계의 저장소 interface 에 든다).

### 2. `extensions/work-board/bin/board.ts` 수정

- 쓰기 경로: `transact(path, () => [toOp(a)], { recompute: false, waitMs })` 하나로 바꾼다. `waitMs` 는 지금처럼 `BOARD_LOCK_WAIT_MS`(숫자만, 없으면 5000).
- 결과를 지금 글로: `ok: false` 면 `warnings` 를 차례로, 그다음 `refusal.message`(`busy` 면 "파일 잠금을" → "보드 잠금을")를 stderr 에 쓰고 1. `ok: true` 면 `warnings` 를 차례로 stderr 에, `outcomes[0].value` 가 있으면 JSON 한 줄을 stdout 에 쓰고 0.
- 읽기 명령은 `readBoardOrEmpty` 를 쓴다.
- `saveBoard` 는 `export { saveBoard } from '../../../modules/work-board/store.ts'` 로 다시 내보낸다. `board-lock.spec.ts`, `board-del.spec.ts` 가 import 한다(phase 6 에서 지운다).
- `withFileLock`, `mkdirSync`, `rmdirSync` 같은 파일 코드가 board.ts 에 남지 않는다.

### 3. `extensions/work-board/tests/board-store.spec.ts` 신규

임시 폴더의 보드 파일로 `transact` 를 부른다. 프로세스를 띄우지 않는다.

- REQ1: 동작 셋 가운데 셋째가 없는 항목의 `step` 이면 `ok: false`, `refusal.kind === 'no-item'`, `refusal.at === 2` 이고 파일 바이트가 앞과 같다.
- REQ1: 계획 함수가 `{ refuse: { kind: 'retry-later', … } }` 를 돌려주면 파일 바이트가 같다. 계획 함수가 예외를 던지면 그 예외가 그대로 나오고 파일이 같고 잠금 파일이 남지 않는다.
- REQ1: 다른 프로세스가 잠금을 쥔 채면(`withFileLock` 으로 잠금을 잡은 자식 프로세스, `board-lock.spec.ts` 의 방법을 따른다) `waitMs: 100` 에서 `busy` 이고 파일이 같다.
- REQ2: 계획 함수가 첫 호출에서 보드 파일을 직접 고친다(잠금을 모르는 쓰기). 계획 함수가 두 번 불리고, 저장된 파일에 그 변경과 이번 동작이 함께 있다.
- REQ2: 계획 함수가 부를 때마다 파일을 고치면 `conflict` 이고 파일은 마지막 변경 그대로다. 계획 함수는 세 번 불린다.
- REQ2: 계획 함수가 첫 호출에서 `<보드 파일>.lock` 의 내용을 다른 글로 바꾸고 `utimesSync` 로 수정 시각을 40초 전으로 돌려 넘겨받힘을 흉내 낸다(`board-lock.spec.ts:34` 의 방법). 저장소는 그 시도를 버리고 잠금을 다시 잡아(낡은 잠금 넘겨받기) 계획 함수를 다시 불러 저장한다. 같은 상황에서 `recompute: false` 면 `lost` 이고 파일이 같다.
- `now` 를 고정하면 `updatedAt` 이 그 시각이다.
- 계획 함수가 받은 보드를 고쳐도 다음 시도에 남지 않는다(두 번째 호출이 받은 보드에 첫 호출의 수정이 없다).
- 모든 동작이 `changed: false` 면 `saved: false` 이고 파일 바이트와 수정 시각이 같다.
- `set --detail` 동작은 `.bak` 를 남긴다.
- 읽기: `items` 가 객체인 파일, `goal` 상태, 문자열 줄을 `readBoard` 가 목록, `doing`, `{text, done}` 으로 준다. 없는 파일에서 `readBoard` 는 예외, `readBoardOrEmpty` 는 빈 보드다.

## 검증

기존 CLI 테스트는 고치지 않은 채 모두 통과해야 한다(REQ3). board.ts 를 띄우는 orch 테스트도 `--changed` 가 함께 골라 돈다. 실패하면 이 phase 안에서 고친다. `board-lock.spec.ts` 의 넘겨받기 사례가 `saveBoard` 다시 내보내기로 계속 돈다.

```bash
node scripts/run-tests.ts extensions/work-board/tests/board-store.spec.ts extensions/work-board/tests/board-ops.spec.ts
node scripts/run-tests.ts extensions/work-board/tests
node scripts/run-tests.ts --tsc-only
node scripts/run-tests.ts --changed
git diff --exit-code --diff-filter=MD origin/main -- extensions/work-board/tests
```

## 변경 파일

| 파일 | 변경 |
|---|---|
| `modules/work-board/store.ts` | 신규 |
| `modules/work-board/ops.ts` | 수정 (저장소가 쓸 도우미 내보내기 보완) |
| `extensions/work-board/bin/board.ts` | 수정 (쓰기 경로를 transact 로, saveBoard 를 store.ts 로) |
| `extensions/work-board/tests/board-store.spec.ts` | 신규 |
