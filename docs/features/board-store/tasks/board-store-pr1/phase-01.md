# Phase 01. 보드 동작 적용을 출력 없는 ops.ts 로 옮긴다

**Execution profile**: standard

## 목표

`extensions/work-board/bin/board.ts` 의 `apply` 와 그 도우미를 `modules/work-board/ops.ts` 로 옮기고, stdout 과 stderr 에 직접 쓰던 것을 결과 값, 경고 값, 거절 값으로 돌려주게 바꾼다. board.ts 의 `main` 은 그 값을 지금과 같은 글로 내보낸다.
보드 동작이 파일과 출력 없이 메모리 보드만으로 돌아야 다음 phase 의 저장소가 그 위에 트랜잭션을 만들 수 있다.

**범위 외**: 잠금, 파일 읽기와 저장, 다시 계산(phase 2). `main(argv, io)` 내보내기와 머리 주석 나누기(phase 3). 기존 CLI 테스트 수정(phase 4, 5). orch 호출부(PR2, PR3).

## 컨텍스트

**요구사항**: REQ3

**근거 문서**: `docs/features/board-store/spec.md`, `docs/features/board-store/design.md`, `docs/adr/044-board-store-transaction.md`

설계의 "책임과 경계" 와 "인터페이스와 데이터" 절이 ops.ts 의 책임과 `BoardOp`, `Refusal`, `Warning`, `OpOutcome` 의 꼴을 정한다. 이름은 바꿀 수 있지만 꼴과 뜻은 따른다.

지금 코드(2026-12-13, 이 계획을 쓴 기준 `origin/main` c97c42a1):

- `board.ts` 는 1956줄이다. `apply(a: Args, board: Board)` 가 1134-1849줄이고, 그 앞 148-1133줄이 상수, 타입, 도우미다(`normalizeItem`, `parseStep`, `progressOf`, `clearDone`, `snapshot`, `recordAuto`, `restoreAuto`, `itemObject`, `itemView` 따위).
- `apply` 는 `new Refused(...)` 를 던져 거절한다. `Refused` 를 던지는 곳은 파일 전체에 98곳이다(설계를 쓸 때 63곳으로 셌다. 위치가 늘었을 뿐 뜻은 같다).
- `apply` 와 도우미가 stderr 에 경고를 쓰는 곳: `warnHandLine`(416줄), `dropStaleProgress`(836줄), `warnStageTextChanged`(856줄), `warnMissingEvent`(869줄), step-add 경로(1705, 1710줄). 경고를 쓴 뒤 거절하는 명령도 있다.
- `apply` 가 stdout 에 직접 쓰는 곳: `items`(1139줄), `list`(1146-1160줄), 지울 것이 없는 `del-done --all`(1166줄)과 `clear-done`(1187줄), `item`(1598줄), `get`(1605줄), `view`(1611줄), `steps`(1622, 1628줄).
- `main`(1851줄)은 `apply` 가 객체를 돌려주면 그 JSON 한 줄을 stdout 에, `false` 면 쓰지 않고 0 으로 끝낸다. 되돌린 PR 의 `--auto` 거절(1892줄), `snapshot`, `recordAuto`, `stepKey` 로 `stepAt` 찍기, 사본 결정(1902줄)이 `main` 에 있다.
- `Args`(535-586줄)는 parse 결과다. `prRows`, `links`, `facts` 는 JSON 글이고 `apply` 안에서 항목을 찾은 뒤 해석한다(`parseTable` 324줄, `parseLinks` 338줄, `pr-row-sync` 1328줄). 해석 실패는 `Refused` 로 "--pr-rows 는 JSON 목록이다", "--links 는 JSON 목록이다", "--facts 는 JSON 객체다" 를 내고 1 이다. `--pr-rows` 는 설계 커밋이 다를 때만 해석한다(`applyDesign` 370줄, 1299줄). `board-pr-rows.spec.ts:565` 가 "비지 않은 목록" 글을 본다.
- `step`, `mark` 는 이미 끝낸 단계여도 `true` 를 돌려줘 저장한다(1649-1652줄). `false` 를 돌려주는 쓰기는 맞는 줄이 없는 `worker-set`(1417줄), 이미 반영했거나 되돌린 PR 의 `pr-row-merge`(1314줄) 같은 것이다.
- `get`(1596-1606줄)은 `get <id> step <n>` 이면 `findStep`(810-815줄)으로 단계 줄을 찾아 없으면 거절하고, 값이 `null` 이면 결과 JSON 을 낸 뒤 종료 코드 4 다.
- `ops.ts` 가 import 할 것: `modules/work-board/item.ts`, `pr-rows.ts`, `priority.ts`, `extensions/work-board/hooks/event-tags.js`, `step-marks.js`, `line-rules.js`, `skills/orch/scripts/core/feature-stages.ts`(설계 "의존 방향" 이 이 역방향을 그대로 옮기라고 정했다).

## 의도 메모

- 기각: `apply` 를 감싸 stdout, stderr 를 가로채 돌려준다. 문구가 다시 interface 가 된다(스펙 DECISION6, ADR-044).
- 기각: `BoardOp` 를 parse 결과 `Args` 그대로 둔다. orch 가 PR2 에서 argv 대신 값을 넘기려면 명령 이름을 `kind` 로 둔 판별 합집합이어야 한다(설계 "보드 동작").
- 거절 글(`message`)은 지금 stderr 글 그대로다. 글을 고치지 않는다. 기존 CLI 테스트가 글을 본다.
- 지문 옵션(`--if-rev`, `--if-pr-rev`, `--if-design`)은 동작의 `guard` 필드로 두고 지금과 같은 자리에서 검사한다(설계 DECISION7). 앞당기면 `feature-advance` 의 머지된 PR 과 없는 항목의 결과가 바뀐다.
- `--auto`, `--auto-extend` 는 동작의 필드다(설계 DECISION8).

## 작업 항목

### 1. `modules/work-board/ops.ts` 신규

- 파일 머리 주석: 보드 동작의 타입과 적용을 맡고 파일, 잠금, 출력을 모른다는 것, 메모리 보드를 바꾸고 결과 값이나 거절 값을 돌려준다는 것.
- 타입: `Board`, `Item`(지금 board.ts 249-250줄), `BoardOp`(쓰기 명령 이름을 `kind` 로 둔 판별 합집합. `set`, `detail-edit`, `detail-add`, `step`, `mark`, `del`, `del-done`, `clear-done`, `step-edit`, `step-add`, `step-mark`, `undo`, `step-check`, `worker-add`, `worker-end`, `worker-set`, `worker-link`, `feature-advance`, `pr-rows-apply`, `pr-row`, `pr-row-sync`, `pr-row-merge`). `prRows`, `links`, `facts` 는 `string | unknown` 으로 받는다. 글이면 지금 자리에서 `JSON.parse` 하고 실패하면 지금 글로 `invalid` 거절, 그다음 꼴 검사도 지금 자리에서 한다. 해석한 값을 받으면 꼴 검사만 한다. 해석 자리와 순서를 바꾸지 않아야 CLI 글이 같고(REQ3), PR2 의 orch 는 argv 없이 값을 넘길 수 있다. 조건 옵션(`ifTaskRef`, `ifHandoff`, `createOnly`, `fill`), 지문(`guard`), 자동 반영(`auto`)은 동작의 필드다.
- `RefusalKind` 는 설계의 닫힌 목록(`no-item`, `exists`, `condition`, `line-rule`, `needs-status`, `needs-progress`, `invalid`, `stale`, `retry-later`, `busy`, `lost`, `conflict`)이다. `Refusal = { kind, message, at? }`, `Warning = { kind, message, at? }`. `WarningKind` 는 지금 경고 자리마다 하나(`hand-line`, `progress-dropped`, `stage-text`, `missing-event`, `progress-ahead`, `stages-tag`)와 phase 2 가 쓸 `backup` 이다.
- 거절 자리 98곳에 종류를 붙인다: "항목이 없다" 는 `no-item`, `--create-only` 의 이미 있음은 `exists`, `--if-task-ref` 와 `--if-handoff` 불일치는 `condition`, `lineProblem`, `waitConditionProblem` 거절은 `line-rule`, "새 항목에는 status 가 필요하다" 는 `needs-status`, `MISSING_PROGRESS` 는 `needs-progress`, 지문 불일치("읽은 뒤 … 바뀌어 저장하지 않았다")는 `stale`, 나머지는 `invalid`. 근거: orch 의 `createHint`(`skills/orch/scripts/board/board-edit.ts:407`)와 `staleBoardWrite`(`skills/orch/scripts/lib/board-file.ts:16`)가 글로 알아보던 경우를 종류 하나씩으로 받게 하려는 것이다.
- `applyOp(op: BoardOp, board: Board): OpResult` 를 내보낸다. 거절해도 받은 메모리 보드를 되돌리지 않는다는 것을 머리 주석에 계약으로 적는다. `OpResult = { ok: true; changed: boolean; value?: OpValue; warnings: Warning[] } | { ok: false; refusal: Refusal; warnings: Warning[] }`. 지금 `apply` 가 `false` 를 돌려주던 쓰기는 `changed: false`, 객체를 돌려주던 쓰기는 `changed: true` 와 `value`, 지울 것 없이 결과 JSON 을 내던 `del-done --all` 과 `clear-done` 은 `changed: false` 와 `value` 다. 경고는 함수 안의 목록에 모으고 거절 결과에도 그때까지의 경고를 담는다.
- 자동 반영 도우미(`undonePrs`, `snapshot`, `recordAuto`)와 `stepKey`, `localIso`, 사본을 남기는 동작인지 가리는 함수(`backsUp(op, value)`)를 내보낸다. phase 2 의 저장소가 쓴다.
- 읽기 전용 조회: `stepsOf(item): { steps, outside: { mark: number; line: Line }[] }`(adapter 가 `lineText(mark, line)` 로 지금 stderr 글을 만든다), `itemView(item, was?)`, `itemObject(item)`, `fieldOf(item, field, step?: number): { ok: true; value: unknown; number?: number } | { ok: false; refusal: Refusal }`(지금 `get` 의 갈래 그대로. 단계 줄이 없으면 `findStep` 의 글로 `invalid`, 값이 `null` 이면 adapter 가 결과 JSON 을 낸 뒤 4)를 내보낸다. `list` 와 `items` 의 글 만들기에 쓰는 `progressText`, `lineText`, `allLines`, `checkMark`, `checksOf`, `parseStep`, `stepSource` 도 내보낸다. `rowViews` 는 `pr-rows.ts` 에서 바로 import 한다.
- `normalizeItem` 은 이 phase 에서 ops.ts 로 옮기고 내보낸다. 옛 `items` 객체 꼴은 phase 2 의 저장소 읽기가 맡는다.

### 2. `extensions/work-board/bin/board.ts` 수정

- 옮긴 상수, 타입, 도우미, `apply` 를 지우고 ops.ts 에서 import 한다. `parse`, `USAGE`, `HELP`, `expand`, `pyJson`, `ljust` 같은 인자 해석과 글 만들기는 남긴다.
- `Args` 를 `BoardOp` 로 옮기는 `toOp(a: Args): BoardOp` 를 둔다. `--pr-rows`, `--links`, `--facts` 는 글 그대로 넘긴다. 해석은 ops.ts 가 지금 자리에서 한다.
- 읽기 명령(`list`, `steps`, `view`, `get`, `item`, `items`)은 adapter 가 조회 함수로 자료를 얻고 지금과 같은 글과 종료 코드(빈 조회 4, `items` 의 잘못된 status 1)를 낸다.
- `main` 의 쓰기 경로는 `withFileLock`, `saveBoard` 를 그대로 쓰고 `apply` 대신 `applyOp` 를 부른다. `ok: false` 면 `warnings` 를 차례로, 그다음 `refusal.message` 를 stderr 에 쓰고 1. `ok: true` 면 `warnings` 를 차례로 stderr 에 쓰고, `changed` 면 지금처럼 `stepAt`, `updatedAt`, `recordAuto`, 사본 결정 뒤 저장하고 `value` 가 있으면 그 JSON 한 줄을 stdout 에 낸다. `changed: false` 와 `value` 면 저장하지 않고 `value` 만 낸다.
- 되돌린 PR 의 `--auto` 거절(지금 1892줄)은 글과 순서를 그대로 둔다.

### 3. `extensions/work-board/tests/board-ops.spec.ts` 신규

메모리 보드로 `applyOp` 를 부르고 값을 본다. 프로세스를 띄우지 않는다.

- 정상: `set` 이 새 항목을 만들면 `ok: true`, `changed: true` 이고 보드에 항목이 생긴다.
- 정상: 맞는 워크트리 줄이 없는 `worker-set` 은 `changed: false` 다. 이미 끝낸 단계의 `step` 은 지금처럼 `changed: true` 다(저장과 `updatedAt` 이 지금과 같아야 한다).
- 실패: 없는 항목의 `step` 은 `refusal.kind === 'no-item'` 이고 보드가 그대로다.
- 실패: 진행률 없는 `doing` 은 `needs-progress`, 줄 규칙 위반 `step-add` 는 `line-rule`, 다른 `--if-rev` 의 `set --detail` 은 `stale` 이다.
- 경고 뒤 거절: `progress` 칸이 없고 `stages` 가 `merge=2` 이며 단계 줄이 `details` 에만 있는 `wait` 항목에 `set <id> doing --detail '참고 줄'` 에 해당하는 동작을 주면 `stage-text` 경고(1843줄) 뒤 `needs-progress`(1847줄) 로 거절된다. 거절 결과의 `warnings` 에 그 경고가 남는다. 보드가 그대로인지는 단언하지 않는다. `applyOp` 는 거절해도 메모리 보드를 되돌리지 않고(지금 `apply` 와 같다), 거절된 메모리 보드는 저장소가 버린다. 파일이 그대로인지는 phase 2 의 저장소 사례와 phase 3 의 CLI 사례가 본다.
- JSON 인자: `pr-row-sync` 의 `facts` 가 `'{'` 이면 `invalid` 이고 `message` 가 "--facts 는 JSON 객체다" 다.
- 조회: `stepsOf` 가 단계 밖 줄 번호를 `outside` 로 돌려준다.

## 검증

기존 CLI 테스트는 고치지 않은 채 모두 통과해야 한다(REQ3). board.ts 를 띄우는 orch 테스트도 `--changed` 가 함께 골라 돈다. 실패하면 이 phase 안에서 고친다. 다른 테스트가 import 하는 `parseEventTag`, `saveBoard` 의 다시 내보내기는 남긴다.

```bash
node scripts/run-tests.ts extensions/work-board/tests/board-ops.spec.ts
node scripts/run-tests.ts extensions/work-board/tests
node scripts/run-tests.ts --tsc-only
node scripts/run-tests.ts --changed
git diff --exit-code --diff-filter=MD origin/main -- extensions/work-board/tests
```

## 변경 파일

| 파일 | 변경 |
|---|---|
| `modules/work-board/ops.ts` | 신규 |
| `extensions/work-board/bin/board.ts` | 수정 (apply 와 도우미를 ops.ts 로 옮기고 결과 값을 글로 바꾼다) |
| `extensions/work-board/tests/board-ops.spec.ts` | 신규 |
