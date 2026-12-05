# Phase 01. 보드 명령의 자동 반영 기록과 되돌리기

**Execution profile**: standard

## 목표

`board.ts` 의 쓰기 명령이 `--auto <종류>:<PR>`, `--auto-extend <종류>:<PR>` 를 받아 같은 저장 안에서 항목에 되돌리기 기록을 남기고, 새 명령 `undo <id>` 가 그 기록으로 반영 전 상태를 한 번에 되돌린다.

**범위 외**: 표시를 붙이는 쪽(board-sync, finish-pr)은 phase 02, 알림과 orch 진입점은 phase 03 이다. `checks` 칸과 `step-check` 는 PR 3 이다.

## 컨텍스트

- 쓰기는 `extensions/work-board/bin/board.ts` 의 `main` 이 잠금 안에서 `read()` → `apply(a, board)` → `saveBoard` 로 한다. 기록은 이 잠금 안, `apply` 직전과 직후에 대상 항목의 값을 비교해 만든다.
- 단계 줄은 `stepSource(item)`(modules/work-board/item.ts)이 고른 칸의 번호 줄이다. 번호는 `parseStep` 이 읽는다.
- `feature-advance` 는 `merged-pr` 에 있는 PR 을 무시한다(종료 코드 0, 저장 없음).
- 설계의 "되돌리기 (PR 2)" 절이 기록 형식과 규칙의 원본이다.

**요구사항**: REQ10

**근거 문서**: `docs/features/board-follow/spec.md`, `docs/features/board-follow/design.md`

## 의도 메모

- 기록은 명령마다 바꾼 값만 담는다. 줄 열쇠는 `line:<번호>`, 단계가 아닌 줄은 `rest` 한 덩어리(줄 목록과 자리), 칸 열쇠는 칸 이름, worker 줄의 `feature-report` 는 `feature-report@<워크트리>` 다.
- 비교와 되돌리기 판정은 JSON 문자열 비교로 한다. 없는 값은 `null` 이다.
- `rest` 는 단계 줄이 든 목록(`stepSource` 가 고른 칸)의 단계 아닌 줄만 본다. 다른 칸의 줄은 기록하지 않는다.
- 다른 종류나 PR 의 `--auto` 가 오면 앞 기록을 버리고 새로 쓴다.
- 같은 종류와 PR 기록이 있으면 같은 반영의 다음 명령이다. 처음 바뀐 열쇠만 `before` 에 더하고 `after` 는 늘 지금 값으로 쓴다. `before` 와 `after` 가 같아진 열쇠는 뺀다. `at` 은 처음 기록할 때만 쓴다.
- 바뀐 것이 없고 같은 기록도 없으면 기록을 만들지 않는다.
- `--auto-extend` 는 기록의 종류와 PR 이 같고, `at` 에서 1시간 안이고, 명령 직전 값이 기록의 `after` 와 모두 같을 때만 기록에 더한다. 아니면 쓰기만 한다.
- `undo` 는 진행률 없는 doing 거절 규칙을 적용하지 않는다(반영 전으로 돌리는 것이라서).

## 작업 항목

### 1. `extensions/work-board/bin/board.ts` 에 옵션과 기록

- `parse` 에 `auto`, `auto-extend` 문자열 옵션을 더한다. 값은 `^(merge|link|check):[1-9]\d*$` 이고 둘은 함께 쓰지 않는다. 읽기 명령, `undo`, `del`, `del-done`, `clear-done` 에는 쓰지 않는다. `COMMANDS` 에 `undo` 를 더하고 `undo` 는 id 하나만 받는다.
- `snapshot(item)` 함수: 위 열쇠들의 값을 담은 객체를 낸다. 칸은 `status`, `pr`, `merged-pr`, `progress`, `worktree`, `feature`, `feature-repo`, `feature-final-pr`, `feature-final-report` 다.
- `recordAuto(item, pre, flag, extend, now)` 함수: 위 의도 메모의 규칙으로 `item['auto-undo']` 를 만들거나 늘린다.
- `--auto merge|link:<PR>` 인데 그 PR 이 `auto-undone` 에 있으면 `Refused` 로 거절한다(`되돌린 PR 이라 다시 반영하지 않는다`).
- `feature-advance` 는 `auto-undone` 에 있는 PR 도 `merged-pr` 처럼 무시한다.
- `main` 의 잠금 안에서 `apply` 전에 `find(board, a.id)` 의 snapshot 을 잡고, `apply` 가 참이면 `recordAuto` 를 부른다. 항목이 그 명령으로 새로 생겼으면 기록하지 않는다.
- 항목을 새로 만드는 `set` 과 `worker-add` 경로에서 `createdAt` 에 `localIso(new Date())` 를 쓴다. `itemObject` 의 칸 목록에 `createdAt` 을 더한다.

### 2. `undo <id>` 명령

- 기록이 없으면 `되돌릴 자동 반영이 없다` 로 거절한다.
- 지금 snapshot 과 `after` 를 열쇠마다 비교해 다른 열쇠가 있으면 그 열쇠 목록을 적어 거절한다. 기록은 남긴다.
- 열쇠마다 `before` 로 돌린다. 줄은 번호로 찾아 고치고, `before` 가 `null` 인 줄은 빼고, 없던 줄은 끝에 더한다. `rest` 는 단계가 아닌 줄을 모두 빼고 `before` 의 줄을 기록한 자리에 넣는다. 칸은 `null` 이면 지운다.
- 종류가 `merge`, `link` 면 PR 을 `auto-undone`(번호 문자열 목록)에 더하고 `pr` 칸에서 뺀다. 마지막으로 `auto-undo` 를 지운다.
- 성공하면 stdout 에 `{"undone": {"id", "kind", "pr"}}` JSON 한 줄을 낸다.
- 머리 주석과 `HELP` 에 `--auto`, `--auto-extend`, `undo`, 새 칸을 적는다.

### 3. `extensions/work-board/references/behavior.md`

`--auto`, `--auto-extend`, `undo`, `auto-undo`, `auto-undone`, `createdAt` 칸을 짧게 적는다.

### 4. 이 phase 를 검증하는 `extensions/work-board/tests/board-auto-undo.spec.ts`

- 기능 항목에 `feature-advance --pr 77 --auto merge:77` 뒤 `undo` 하면 `pr` 칸에서 77 만 빠지고 `stepAt` 을 뺀 나머지 줄과 칸이 반영 전과 같으며 `auto-undone` 에 77 이 있다.
- 여러 명령 반영: `set --detail ... --auto merge:5`, `step ... --auto merge:5`, `set --pr '' --merged-pr 5 --auto merge:5` 뒤 `before` 가 처음 값만 담고 되돌리기가 셋을 모두 돌린다.
- `--auto-extend merge:5` 의 `set <id> wait` 가 1시간 안이면 기록에 들어가 되돌리기가 doing 으로 돌린다. `at` 을 2시간 전으로 바꾼 기록이면 쓰기만 하고 기록이 늘지 않는다.
- 기록에 없는 줄을 고친 뒤에는 되돌리기가 된다. 기록에 있는 단계 줄을 사람이 고친 뒤에는 거절하고 항목이 그대로다.
- `merge:5` 기록 뒤 `--auto merge:6` 이 오면 기록이 6 하나로 바뀐다.
- 기록 없는 항목의 `undo` 는 종료 코드 1 이다.
- 되돌린 PR 의 `feature-advance --pr 77` 은 저장하지 않고, `step ... --auto merge:77` 은 거절한다.
- 새 항목에 `createdAt` 이 생긴다.

## 검증

```bash
node scripts/run-tests.ts extensions/work-board/tests/board-auto-undo.spec.ts extensions/work-board/tests/board-workers.spec.ts extensions/work-board/tests/board.spec.ts
node scripts/run-tests.ts --tsc-only
```

## 변경 파일

| 파일 | 변경 |
|---|---|
| `extensions/work-board/bin/board.ts` | 수정 |
| `extensions/work-board/references/behavior.md` | 수정 |
| `extensions/work-board/tests/board-auto-undo.spec.ts` | 신규 |
| `extensions/work-board/tests/board.spec.ts` | 수정 (새 항목의 `createdAt` 기대값) |
| `extensions/work-board/changes/board-auto-undo.minor.md` | 신규 |
