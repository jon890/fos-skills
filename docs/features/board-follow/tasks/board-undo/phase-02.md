# Phase 02. 머지 반영 경로가 되돌리기 표시를 붙이고 되돌린 PR 을 다시 반영하지 않는다

**Execution profile**: standard

## 목표

board-sync 와 finish-pr 이 worker PR 머지를 반영하는 명령 묶음에 `--auto merge:<PR>` 를 붙이고, 반영 뒤 틱의 상태 맞추기에 `--auto-extend` 를 붙인다. 두 경로 모두 `auto-undone` 의 PR 을 "이미 반영한 PR" 로 본다.

**범위 외**: 반영 알림과 `orch board undo` 는 phase 03 이다. PR 없는 worker 보고, 마일스톤 배포 반영, 시각과 사건 대기, 끊김 줄 고치기는 기록하지 않는다(설계 DECISION39).

## 컨텍스트

- `skills/orch/scripts/board/board-sync.ts` 의 `main` 은 항목마다 `cmds`, `after` 를 모아 `guardedCommands` 로 줄 세운 뒤 board.ts 를 부른다. 머지 반영은 셋이다. `hasFeaturePr` 경로의 `featureAdvance`, 마일스톤의 `mergedCommands`(`reflected` 를 정하는 곳), 일반 항목의 `prSteps` 끝내기. 사건 꼬리표 경로는 `tag.event === 'merge'` 일 때 머지 반영이다.
- `skills/orch/scripts/queue/finish-pr.ts` 의 반영은 `advance.args`, `setBoardLegacy`, `setBoardMilestone`(둘 다 `updateBoardRows`), 꼬리표 항목의 `set done`, `setBoardDone` 이다. `alreadyReflected` 와 후보 찾기가 `merged-pr` 를 본다.
- `guardedCommands`(core/board.ts)는 `set --detail` 을 맨 앞으로 옮긴다. 표시는 그 전후와 관계없이 같은 기록에 들어간다.

**요구사항**: REQ10

**근거 문서**: `docs/features/board-follow/spec.md`, `docs/features/board-follow/design.md`

## 의도 메모

- 판정 규칙은 바꾸지 않고 표시와 "이미 반영한 PR" 집합만 바꾼다.
- 반영하는 틱이면 그 항목의 명령 묶음 전체에 표시를 붙인다. 같은 틱의 다른 쓰기도 한 번의 반영으로 함께 되돌린다(설계 "되돌리기").
- `--auto-extend` 는 기록이 있는 항목의, 반영하지 않는 틱의, 상태 칸이나 `worktree` 칸만 바꾸는 `set` 에만 붙인다. 기간과 값 확인은 board.ts 가 한다.

## 작업 항목

### 1. `skills/orch/scripts/core/board.ts` 의 공용 함수

- `reflectedPrs(item)`: `merged-pr` 와 `auto-undone` 의 번호 집합.
- `withAuto(cmds, flag)`: 명령마다 `--auto <flag>` 를 붙인 새 목록. `autoExtendable(cmd)`: `set <id>` 뒤에 상태만, `--worktree <값>` 만, 또는 그 둘만 있으면 참이다. `--if-rev` 를 포함해 다른 옵션이 있으면 거짓이다.

### 2. `skills/orch/scripts/board/board-sync.ts`

- `reflectedNow`, `link()` 의 이미 반영한 머지 확인, `staleSteps` 의 `known` 을 `reflectedPrs` 로 바꾼다.
- 반영 PR(`featureAdvance` 를 넣은 `num`, `reflected.pr`, 꼬리표의 머지 사건 PR 가운데 첫 번호)이 있으면 마지막 `commands` 에 `withAuto(..., 'merge:<PR>')` 를 적용한다. 꼬리표의 머지 사건 PR 이 `auto-undone` 에 있으면 그 줄을 끝내지 않는다.
- 반영 PR 이 없고 항목에 `auto-undo` 가 있으면 `autoExtendable` 명령에 `--auto-extend <기록 종류>:<기록 PR>` 를 붙인다. 같은 묶음에 `step`, `feature-advance` 가 있거나 항목을 닫는 틱(`finish`)이면 다른 일의 반영이라 붙이지 않는다.
- 한 틱에 꼬리표 머지 사건이 둘 이상이면 첫 PR 로만 기록한다. 둘째 PR 의 줄은 되돌린 뒤 다음 틱에 다시 끝날 수 있고, 이 경우는 받아들인다.
- 머리 주석에 표시 규칙을 한 줄로 적는다.

### 3. `skills/orch/scripts/queue/finish-pr.ts`

- `board()` 와 `updateBoardRows()` 에 선택 인자 `auto` 를 두어 명령마다 `--auto merge:<PR>` 를 붙인다. `advance.args`, `setBoardLegacy`, `setBoardMilestone`, 꼬리표 항목의 `set done`, `setBoardDone` 이 쓴다. `linkRowPr` 는 붙이지 않는다.
- 후보 찾기, `alreadyReflected`, 893 줄 근처의 조건을 `reflectedPrs` 로 바꾼다.
- 찾은 항목의 `auto-undone` 에 이 PR 이 있으면 `last` 를 거짓으로 두고 기능 단계 판정을 건너뛴다. `reflectBoard` 첫머리에서 `보드 <id> 는 PR <N> 를 되돌린 항목이라 고치지 않는다` 를 남기고 돌아간다. 지시서 삭제와 요청 완료가 돌지 않는다.
- `lib/feature-advance.ts` 와 `core/feature-stages.ts` 는 `merged-pr` 만 보는 채로 둔다. 되돌린 PR 은 `pr` 칸에서 빠져 두 함수에 닿지 않고, board.ts 가 마지막으로 거절한다.

### 4. 테스트

- `skills/orch/tests/board-sync.spec.ts`: 설계 PR 머지 반영 뒤 항목에 `auto-undo`(종류 merge, PR 77)가 생긴다. board.ts `undo` 뒤 같은 동기화를 다시 돌려도 77 이 다시 반영되지 않고 줄이 반영 전과 같다. 일반 항목의 머지 반영에도 기록이 생긴다. 반영 다음 틱에 사람 차례 상태 맞추기(doing → wait)가 기록에 들어가 되돌리기가 doing 으로 돌린다.
- `skills/orch/tests/finish-pr.spec.ts`: 기능 항목의 마무리 반영에 `auto-undo` 가 생기고, 되돌린 PR 로 다시 돌린 마무리는 보드를 고치지 않고 `last_of_task` 가 거짓이다. 보드 명령 줄을 그대로 비교하는 기존 사례는 머지 반영 줄 끝의 `--auto merge:77` 을 기대값에 더한다.
- board-sync 의 사건 꼬리표 경로: 머지 사건 반영에 기록이 생기고, 되돌린 뒤 다음 동기화가 그 줄을 다시 끝내지 않는다. `--dry-run` 출력 기대값에 표시를 더한다.

## 검증

```bash
node scripts/run-tests.ts skills/orch/tests/board-sync.spec.ts skills/orch/tests/finish-pr.spec.ts skills/orch/tests/lib-board.spec.ts
node scripts/run-tests.ts --tsc-only
```

## 변경 파일

| 파일 | 변경 |
|---|---|
| `skills/orch/scripts/core/board.ts` | 수정 |
| `skills/orch/scripts/board/board-sync.ts` | 수정 |
| `skills/orch/scripts/queue/finish-pr.ts` | 수정 |
| `skills/orch/tests/board-sync.spec.ts` | 수정 |
| `skills/orch/tests/finish-pr.spec.ts` | 수정 |
