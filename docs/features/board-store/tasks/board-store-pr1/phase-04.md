# Phase 04. 단계, 줄, 자동 반영 쪽 CLI 테스트를 저장소 interface 테스트로 옮긴다

**Execution profile**: standard

## 목표

board.ts 를 띄워 보드 상태 변화를 확인하던 테스트 가운데 단계, 줄 규칙, 자동 반영, 정리, 지문, 읽기 쪽 파일을 `transact` 를 부르는 저장소 interface 테스트로 바꾸고, 출력 꼴을 보던 사례는 프로세스 안 adapter 테스트(`runIn`)로 바꾼다. 확인하던 동작은 줄이지 않는다(스펙 DECISION9).

**범위 외**: PR 줄, worker 줄(phase 5), `board.spec.ts`(phase 6). 잠금 경쟁 테스트(`board-lock.spec.ts`, `file-lock.spec.ts`)는 프로세스가 여럿이어야 재현되므로 그대로 둔다(설계 "테스트 옮기기").

## 컨텍스트

**요구사항**: REQ1, REQ3

**근거 문서**: `docs/features/board-store/spec.md`, `docs/features/board-store/design.md`

설계 "테스트 옮기기 (스펙 DECISION9)" 표가 사례를 나누는 기준이다.

| 테스트가 확인하는 것 | 옮길 곳 |
| --- | --- |
| 보드 상태가 어떻게 바뀌는지(규칙, 거절, 단계 번호, 자동 반영 기록) | `transact` 에 동작을 넘기고 돌려받은 값(`refusal.kind`, `outcomes[].value`)과 파일을 본다 |
| 출력 글의 꼴(결과 JSON 의 키, 경고와 거절의 글, 종료 코드) | `runIn`(phase 3 의 `board-main-run.ts`)으로 board.ts 의 `main` 을 프로세스 안에서 부른다 |
| 프로세스 계약 | phase 3 의 `board-cli.spec.ts` 에 이미 있다. 같은 것을 다시 띄우지 않는다 |

이 phase 가 바꿀 파일(2026-12-13 기준 `test(` 수): `board-step-edit.spec.ts`(10), `board-step-mark.spec.ts`(4), `board-step-check.spec.ts`(6), `board-line-rules.spec.ts`(7), `board-auto-undo.spec.ts`(9), `board-clear-done.spec.ts`(6), `board-exact.spec.ts`(6), `board-task-ref.spec.ts`(1), `board-del.spec.ts`(2), `board-read.spec.ts`(3). 모두 `board-run.ts` 의 `run`, `write`, `item`, `tempBoard` 를 쓴다.

- 상태를 보던 사례는 `refusal.kind` 로 거절을 판정한다. 글(`message`)을 단언하지 않는다(설계 "거절과 경고의 종류": 글은 계약이 아니다). 글을 보던 사례는 `runIn` 쪽에 남긴다.
- `board-del.spec.ts` 는 `saveBoard` 를 `../bin/board.ts` 에서 import 한다. `../../../modules/work-board/store.ts` 로 바꾼다.
- `board-exact.spec.ts` 의 지문(`--if-rev`) 사례는 동작의 `guard` 필드로 넘기고 `stale` 을 본다. ADR-029 의 "확인 방법" 이 이 파일을 가리키므로 파일 이름은 그대로 둔다.
- 테스트 시나리오 설명은 지금처럼 `test('…')` 이름에 한국어로 쓴다.

## 의도 메모

- 파일은 지우지 않고 그 자리에서 바꾼다. 테스트 이름과 위치가 그대로여야 리뷰가 옛 사례와 새 사례를 한 화면에서 대조할 수 있다.
- 같은 동작을 상태 쪽과 출력 쪽에서 두 번 보던 사례만 하나로 줄인다. 줄인 사례는 PR 본문의 "테스트 옮기기 대조 표" 에 옛 이름과 새 자리를 한 줄씩 적는다.
- 기각: 모든 사례를 `runIn` 으로만 바꾼다. 빨라지지만 상태 규칙이 출력 글에 묶여 남는다(스펙 DECISION9 의 "저장소 interface 에서 테스트한다").

## 작업 항목

### 1. `extensions/work-board/tests/board-tx.ts` 신규

- `tx(file, ...ops: BoardOp[]): TxResult` 는 `transact(file, () => ops)` 를 부른다.
- `seed(file, ...items)` 는 지금 `board-run.ts` 의 `write` 와 같다. `itemOf(file, id)` 는 `readBoard` 로 읽은 항목이다.

### 2. 위 열 파일 수정

- 사례마다 위 표로 나눠, 상태 사례는 `tx` 와 `itemOf`, 출력 사례는 `runIn` 으로 바꾼다.
- `board-step-edit.spec.ts`: `step-edit` 의 다른 번호, 꼬리표, 자동 진행 표시를 지우는 글 거절은 `line-rule` 이나 `invalid` 종류로 본다. 사건 단계 글이 바뀔 때의 경고는 `warnings[].kind === 'stage-text'` 로 본다.
- `board-auto-undo.spec.ts`: `--auto` 동작의 `auto-undo` 기록, `--auto-extend`, 되돌린 PR 거절, `undo` 를 `transact` 로 본다. 여러 동작을 한 트랜잭션으로 넘겼을 때도 동작별 기록이 지금과 같은 사례를 하나 더한다(설계 DECISION8).
- `board-clear-done.spec.ts`: `clear-done --all` 의 지울 것 없는 경우는 `saved: false` 와 `outcomes[0].value` 를 본다.
- `board-read.spec.ts`: 읽기 명령의 출력 꼴은 `runIn`, 옛 `goal` 보존은 `readBoard` 와 파일 바이트로 본다.

## 검증

```bash
node scripts/run-tests.ts extensions/work-board/tests/board-step-edit.spec.ts extensions/work-board/tests/board-step-mark.spec.ts extensions/work-board/tests/board-step-check.spec.ts extensions/work-board/tests/board-line-rules.spec.ts extensions/work-board/tests/board-auto-undo.spec.ts extensions/work-board/tests/board-clear-done.spec.ts extensions/work-board/tests/board-exact.spec.ts extensions/work-board/tests/board-task-ref.spec.ts extensions/work-board/tests/board-del.spec.ts extensions/work-board/tests/board-read.spec.ts
node scripts/run-tests.ts extensions/work-board/tests
node scripts/run-tests.ts --tsc-only
```

## 변경 파일

| 파일 | 변경 |
|---|---|
| `extensions/work-board/tests/board-tx.ts` | 신규 |
| `extensions/work-board/tests/board-step-edit.spec.ts` | 수정 |
| `extensions/work-board/tests/board-step-mark.spec.ts` | 수정 |
| `extensions/work-board/tests/board-step-check.spec.ts` | 수정 |
| `extensions/work-board/tests/board-line-rules.spec.ts` | 수정 |
| `extensions/work-board/tests/board-auto-undo.spec.ts` | 수정 |
| `extensions/work-board/tests/board-clear-done.spec.ts` | 수정 |
| `extensions/work-board/tests/board-exact.spec.ts` | 수정 |
| `extensions/work-board/tests/board-task-ref.spec.ts` | 수정 |
| `extensions/work-board/tests/board-del.spec.ts` | 수정 |
| `extensions/work-board/tests/board-read.spec.ts` | 수정 |
