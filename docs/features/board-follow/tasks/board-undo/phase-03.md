# Phase 03. 반영 알림과 orch board undo

**Execution profile**: standard

## 목표

루프 보드 단계가 새 되돌리기 기록마다 `BOARD-AUTO` 알림을 주 Run 에 한 번 보내고, `orch board undo <항목>` 이 마지막 자동 반영을 되돌린다. 압축 뒤 사건 목록은 되돌린 PR 을 머지 사건에서 뺀다.

**범위 외**: 다른 세션 PR 연결(`follow`, `ignore`)은 다음 PR 이다.

## 컨텍스트

- `skills/orch/scripts/loop/steps/board.ts` 의 `syncBoard` 가 board-sync 뒤 `notifyUnmatched(ctx.repo, ctx.primary)` 를 부른다. 알림은 이 뒤에 붙인다.
- 맡는 저장소 규칙은 `skills/orch/scripts/lib/wait-events.ts` 의 `waitLines` 와 같다. dispatch 있는 worker 줄이 있으면 `boardOwnership` 의 `ownItems`, 없으면 보드 파일이 든 저장소(`boardRepo`)가 이 저장소일 때다.
- 알림 전송은 `lib/run-notice.ts` 의 `sendNotice(kind, pr, text, run)` 이다. 실패하면 던진다.
- 머신 폴더는 `lib/machine.ts` 의 `machineDir()` 다.
- `orch board` 의 편집 동사는 `skills/orch/scripts/board/board-edit.ts` 가 board.ts 명령으로 바꾸고, `lib/commands.ts` 의 board 목록이 동사를 등록한다.
- 사건 함수 `lib/board-events.ts` 의 `collectEvents` 는 `reflected = prNumbers(item['merged-pr'])` 로 반영한 PR 을 뺀다.

**요구사항**: REQ9, REQ10

**근거 문서**: `docs/features/board-follow/spec.md`, `docs/features/board-follow/design.md`

## 의도 메모

- 알림은 보드 기록에서 만든다. finish-pr 이 루프 밖에서 쓴 반영도 다음 틱에 받는다. 보낸 뒤에 시각을 적어, 잃는 것보다 한 번 더 받는 쪽을 택한다.
- 맡는 저장소가 정해지지 않는 항목(보드가 git 저장소 밖이고 띄운 저장소도 없다)은 알리지 않는다.
- `sendNotice` 는 실패하면 스스로 `NOTICE-FAIL` 을 내고 던진다. 항목마다 잡고 다음 항목으로 넘어간다.
- 알림 줄: `BOARD-AUTO <id> <종류> PR #<N> <끝낸 단계> -> <더한 단계>, 되돌리기: orch board undo <id>`. 끝낸 단계는 `before` 에서 끝나지 않았고 `after` 에서 끝난 줄, 더한 단계는 `before` 에 없던 줄이다. 여럿이면 `; ` 로 연결하고 없으면 `-` 다. 줄은 단계 줄 글 그대로 쓴다. 예: `BOARD-AUTO a merge PR #77 1. 기능 technical-design -> 2. [ask] 기능 implementation 1/1, 되돌리기: orch board undo a`.

## 작업 항목

### 1. 새 `skills/orch/scripts/lib/board-auto-notice.ts`

- `autoNoticeLine(id, record)`: 위 꼴의 한 줄. 순수 함수.
- `notifyAuto(repo, board, run, send = sendNotice)`: 보드를 읽고 맡는 저장소인 항목 가운데 `auto-undo.at` 이 `<머신 폴더>/board-auto-notified.json` 의 `<보드 실경로>#<id>` 보다 새로운 항목마다 보내고 시각을 적는다. 기록 파일 쓰기는 파일 옆 잠금(`modules/file-lock.ts`)과 rename 이다. 보드에 없는 항목의 기록은 쓸 때 지운다. 전송 실패는 `NOTICE-FAIL BOARD-AUTO` 로 남기고 기록하지 않는다.

### 2. `skills/orch/scripts/loop/steps/board.ts`

board-sync 가 0 으로 끝난 뒤 `notifyAuto(ctx.repo, boardPath(ctx.repo), ctx.primary)` 를 부른다. 머리 주석에 한 줄 적는다.

### 3. `orch board undo`

- `board-edit.ts`: 동사 `undo <항목>` 을 board.ts `undo <항목>` 으로 바꾼다. 성공하면 `BOARD-UNDO <id> <종류> PR #<N>` 와 종료 코드 0, 거절하면 `BOARD-UNDO-REFUSED <id>: <이유>` 와 종료 코드 1 이다. 사용법과 머리 주석에 적는다.
- `lib/commands.ts` 의 board 편집 동사 목록에 `['undo', '<항목>']` 을 더한다.

### 4. `skills/orch/scripts/lib/board-events.ts`

머지 사건이 빼는 PR 에 `auto-undone` 을 더한다. 배포 단계 판정(마지막 머지 고르기)은 `merged-pr` 그대로 둔다. 머리 주석의 "PR 2 가 더한다" 줄에서 되돌린 PR 부분을 지금 동작으로 고친다.

### 5. 문서

- `skills/orch/references/board.md` 의 "기능 항목" 절에 자동 반영 기록, `BOARD-AUTO` 알림, `orch board undo` 와 거절 조건을 짧게 적는다.
- `skills/orch/changes/board-undo.minor.md` 를 더한다.

### 6. 테스트

- 새 `skills/orch/tests/board-auto-notice.spec.ts`: 기록 있는 항목에 한 번 알리고 다시 불러도 보내지 않는다. 기록의 `at` 이 바뀌면 다시 보낸다. 전송 실패면 기록하지 않아 다음에 다시 보낸다. 다른 저장소가 띄운 항목은 보내지 않는다. 줄 꼴(끝낸 단계, 더한 단계, 되돌릴 명령).
- `skills/orch/tests/board-edit.spec.ts`: `orch board undo` 의 성공 출력과 거절 출력, 종료 코드.
- `skills/orch/tests/lib-board-events.spec.ts`: `auto-undone` 의 PR 은 머지 사건에 나오지 않는다.
- `skills/orch/tests/loop-steps.spec.ts`: 보드 단계가 board-sync 뒤 반영 알림을 부른다(기록 있는 보드에서 알림 한 번).

## 검증

```bash
node scripts/run-tests.ts skills/orch/tests/board-auto-notice.spec.ts skills/orch/tests/board-edit.spec.ts skills/orch/tests/lib-board-events.spec.ts skills/orch/tests/loop-steps.spec.ts
node scripts/run-tests.ts --tsc-only
claude plugin test .
```

## 변경 파일

| 파일 | 변경 |
|---|---|
| `skills/orch/scripts/lib/board-auto-notice.ts` | 신규 |
| `skills/orch/scripts/loop/steps/board.ts` | 수정 |
| `skills/orch/scripts/board/board-edit.ts` | 수정 |
| `skills/orch/scripts/lib/commands.ts` | 수정 |
| `skills/orch/scripts/lib/board-events.ts` | 수정 |
| `skills/orch/references/board.md` | 수정 |
| `skills/orch/changes/board-undo.minor.md` | 신규 |
| `skills/orch/tests/board-auto-notice.spec.ts` | 신규 |
| `skills/orch/tests/board-edit.spec.ts` | 수정 |
| `skills/orch/tests/lib-board-events.spec.ts` | 수정 |
| `skills/orch/tests/loop-steps.spec.ts` | 수정 |
