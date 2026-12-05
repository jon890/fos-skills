# Phase 01. 확인 명령 허용 판정과 보드에 확인 붙이기

**Execution profile**: standard

## 목표

확인 명령을 셸 없이 돌릴 인자 목록으로 바꾸는 순수 함수와, 보드 단계에 확인을 붙이고 보이는 보드 명령을 만든다.
루프 실행(phase 2) 없이도 붙인 확인이 `show`, `list`, 보드 창에 보이고, 루프가 돌리지 않을 명령은 붙일 때 경고가 나온다.

**범위 외**: 루프의 확인 실행, 재시도, 알림, 배포 뒤 할 일과 사건 목록(phase 2).

## 컨텍스트

**요구사항**: REQ11, REQ13

**근거 문서**: `docs/features/board-follow/spec.md` 의 DECISION5, DECISION23, `docs/features/board-follow/design.md` 의 "배포 뒤 확인"

- 보드 쓰기와 잠금은 `extensions/work-board/bin/board.ts` 의 `apply`, `main` 이다. 명령 목록 `COMMANDS`, 인자 검사 `parse`, 출력 칸 `itemObject` 가 있다.
- 자동 반영 기록과 되돌리기는 같은 파일의 `recordAuto`, `restoreAuto`, `apply` 의 `undo` 분기다. 지금 `check` 종류는 받기만 하고 되돌릴 때 확인을 지우지 않는다.
- `clear-done` 은 `clearDone` 이 단계 번호를 다시 매기고 `remapStages` 로 stages 칸을 맞춘다.
- `orch board` 진입점은 `skills/orch/scripts/board/board-edit.ts` 와 `skills/orch/scripts/lib/commands.ts` 의 board 행 묶음이다.
- 등록 도구 목록은 설정 `worker.readonly_tools`(`core/config.ts` 의 `WORKER_KEYS`, `section`)다.
- 보드 창의 단계 줄은 `extensions/work-board/hooks/register.js` 의 `stepRows`, `stepLine` 이 그린다.

## 의도 메모

- 허용 목록은 `checkCommand` 하나가 가진다(설계 "명령 허용"). 루프와 board.ts 가 같은 함수를 부른다.
- board.ts 는 orch 를 import 해 왔다(`featureStageLineHead`). 같은 방식으로 `core/step-check.ts` 를 import 한다.
  board.ts 는 설정을 읽지 않으므로, 붙일 때의 경고는 진입점(board-edit)이 설정을 읽어 `checkCommand` 로 판정해 낸다. board.ts 는 형식만 검사한다.
- 셸 연결 거절: 따옴표 밖의 `|`, `;`, `&`, `<`, `>`, 백틱, `$`, 줄바꿈과 어디든 백슬래시를 거절한다. 따옴표 안의 이 기호는 글로 둔다. 다만 작은따옴표 안에서도 셸을 쓰지 않으므로 해석 차이가 없다.
- 닫히지 않은 따옴표는 거절한다.

## 작업 항목

### 1. `skills/orch/scripts/core/step-check.ts` 신규

- `splitWords(text): { ok: true; words: string[] } | { ok: false; reason: string }`.
- `checkCommand(text, readonlyTools): { ok: true; argv: string[] } | { ok: false; reason: string }`.
  - 첫 낱말이 `readonlyTools` 에 정확히 있으면 허용한다(설계 DECISION41).
  - `gh` 는 둘째, 셋째 낱말이 `pr view|list|checks|diff`, `run view|list`, `release view|list`, `issue view|list`, `repo view` 일 때만 허용한다. `gh api` 는 따로 이유를 둔다.
- `checkPassed(code, output, expect): boolean` 은 종료 코드 0 이고 출력에 `expect` 가 들어 있을 때 참이다(DECISION13).
- 재시도 시간 계산 `checkWindow({ deployedAt, attachedAt, now })` 은 phase 2 가 쓰도록 여기 둔다. 늦은 때부터 30분(`STEP_CHECK_WINDOW_MS`)이 지났는지, 재실행 간격 60초(`STEP_CHECK_INTERVAL_MS`)가 지났는지 낸다.

### 2. board.ts 의 `checks` 칸과 `step-check` 명령

- `board.ts step-check <id> <번호> --run <명령> --expect <글> --pr <N>` 이 같은 단계의 앞 정의를 바꾸고 `attachedAt` 을 지금 시각으로 쓴다. `--clear` 로 뗀다.
  끝난 단계, 없는 단계, 빈 `--run`, 빈 `--expect`, PR 번호가 아닌 `--pr` 은 거절한다.
- `checks` 는 `set` 으로 쓰지 못한다. `itemObject` 의 출력 칸과 `view` 의 단계 줄(`lines` 의 `check`)에 넣는다.
- `undo` 의 `check` 종류는 기록 `after` 의 단계 번호에 붙은 `checks` 정의를 지운다(설계 "되돌리기" 4).
- `clear-done` 은 `checks` 의 단계 번호를 새 번호로 바꾸고, 지운 단계의 정의는 뺀다.
- `list` 는 확인이 붙은 단계 줄 끝에 `  [확인: <명령> → <기대 출력>]` 을 붙인다.
- 머리 주석과 `HELP` 에 명령과 칸을 적는다.

### 3. `orch board check` 진입점

- `orch board check <항목> <번호> --run <명령> --expect <글> --pr <N>` 과 `orch board check <항목> <번호> --clear`.
- 붙이기 전에 설정의 `worker.readonly_tools` 로 `checkCommand` 를 불러, 거절이면 `CHECK-WARN <id> <번호>: <이유>` 를 stderr 에 내고 저장은 한다.
- 출력은 `BOARD-CHECK <id> <번호> PR #<N>` 이나 `BOARD-CHECK-CLEAR <id> <번호>` 다.
- `show` 는 확인이 붙은 단계 줄 끝에 확인 표시를 붙인다.
- `lib/commands.ts` 의 board 행에 `check` 를 더한다.

### 4. 보드 창 표시

`register.js` 의 단계 줄에 확인이 붙은 단계면 흐린 `확인 대기` 표시를 붙인다. 단계 번호로 `checks` 를 찾는다.

### 5. 테스트

- `skills/orch/tests/core-step-check.spec.ts` 신규 표 테스트. 걸리는 표본: `gh api repos/x`, `gh pr merge 1`, `gh pr view 1 | grep x`, `gh pr view 1; rm x`, `gh pr view 1 && true`, `gh pr view 1 > out`, `gh pr view $(id)`, 백틱, 백슬래시, 줄바꿈, 닫히지 않은 따옴표, 등록하지 않은 도구, 빈 명령.
  걸리지 않는 표본: 등록한 도구(인자 무관), `gh pr view 1 --json state`, `gh run list`, `gh release view v1`, 따옴표 안의 `|`, `;`, `>`(인자 하나로 남는다).
  `checkPassed`, `checkWindow` 의 경계값.
- `extensions/work-board/tests/board-step-check.spec.ts` 신규. 붙이기, 바꾸기, 떼기, 끝난 단계 거절, `item` 과 `view` 출력, `list` 표시, `clear-done` 번호 맞추기, `--auto check:<PR>` 반영 뒤 `undo` 가 단계를 다시 열고 정의를 지우는 것.
- `skills/orch/tests/board-edit.spec.ts` 에 `check` 의 출력, `CHECK-WARN`, `show` 표시를 더한다.

## 검증

```bash
node scripts/run-tests.ts skills/orch/tests/core-step-check.spec.ts extensions/work-board/tests/board-step-check.spec.ts skills/orch/tests/board-edit.spec.ts extensions/work-board/tests/board-auto-undo.spec.ts extensions/work-board/tests/board.spec.ts
node scripts/run-tests.ts --tsc-only
```

## 변경 파일

| 파일 | 변경 |
|---|---|
| `skills/orch/scripts/core/step-check.ts` | 신규 |
| `extensions/work-board/bin/board.ts` | 수정 (`step-check`, `checks` 칸, undo, clear-done, list) |
| `extensions/work-board/hooks/register.js` | 수정 (확인 표시) |
| `extensions/work-board/references/behavior.md` | 수정 |
| `skills/orch/scripts/board/board-edit.ts` | 수정 (`check`, show 표시) |
| `skills/orch/scripts/lib/commands.ts` | 수정 |
| `skills/orch/tests/core-step-check.spec.ts` | 신규 |
| `extensions/work-board/tests/board-step-check.spec.ts` | 신규 |
| `skills/orch/tests/board-edit.spec.ts` | 수정 |
