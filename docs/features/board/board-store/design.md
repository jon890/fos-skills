# work-board: 보드 저장소 기술 설계

스펙은 [spec.md](spec.md), 용어는 루트 [`GLOSSARY.md`](../../../../GLOSSARY.md), 장기 결정은 [ADR-044](../../../adr/044-board-store-transaction.md) 다.
잠금 규약 자체(5초 대기, 30초 넘은 잠금 넘겨받기, 권리 파일)는 [ADR-029](../../../adr/029-board-write-lock.md) 와 [보드 명령 설계의 "잠금"](../orch-board-cli/design.md#잠금-pr1) 이 그대로 소유한다.

## 요구사항 연결

| ID | 해결 방법 |
| --- | --- |
| REQ1 | 보드 저장소의 `transact` 가 잠금 한 번 안에서 동작 목록을 메모리의 보드에 차례로 적용한다. 하나라도 거절되면 파일을 쓰지 않고 거절 값을 돌려준다(PR1). board-sync 는 항목마다 명령을 따로 띄우던 것을 그 항목의 동작 묶음 하나의 트랜잭션으로 바꾼다(PR2) |
| REQ2 | 호출부는 보드를 받아 동작 목록을 돌려주는 동기 함수(계획 함수)를 넘기고, 저장소가 잠금 안에서 읽은 보드로 그 함수를 부른다. 저장 직전에 파일이 읽은 뒤 바뀌었으면 다시 읽어 계획 함수를 다시 부른다(PR1). orch 쪽 지문 옵션과 `staleBoardWrite` 는 PR2, PR3 에서 사라진다 |
| REQ3 | board.ts 는 인자 해석, 동작 하나로 옮기기, 결과를 stdout 과 stderr 문구로 바꾸기, 종료 코드만 맡는다. PR1 의 첫 커밋 묶음은 기존 CLI 테스트를 고치지 않고 통과시킨다 |
| REQ4 | PR2 가 board-sync, board-follow 를, PR3 이 나머지 호출부를 저장소 import 로 옮긴다. PR3 끝에 정적 테스트가 `skills/orch/scripts` 에 board.ts 경로와 `staleBoardWrite` 가 없음을 본다 |
| REQ5 | `orch-loop-step-ready.spec.ts` 가 띄우는 board-sync, board-follow(PR2)와 루프 단계(PR3)가 board.ts 를 띄우지 않게 되면서 따라온다. PR3 이 `BOARD_BIN` 덮어쓰기를 지운다 |

## 설계 단계 실측

2026-12-13 에 이 워크트리(`origin/main` 7b071803)에서 읽은 사실이다. 스펙의 "조사한 사실" 에 더한다.

| 대상 | 사실 | 근거 |
| --- | --- | --- |
| 보드 창의 잠금 | 창(`register.js`)은 보드 파일을 잠금 없이 읽기만 하고 잠금 규약을 다시 구현하지 않았다. 창의 쓰기는 node 스크립트(승인 버튼의 `bin/approvals.ts`)를 거치고 그 파일도 보드가 아니다 | `extensions/work-board/hooks/register.js` 의 `$.fs.read`, [승인 버튼 설계의 "잠금"](../board-approval/design.md) |
| 저장 방법 | 쓰기는 임시 파일에 쓴 뒤 이름을 바꾼다. 쓰기 직전에 잠금 표지를 다시 본다 | `board.ts` 의 `saveBoard` |
| 쓰기 경계 | `main` 이 잠금 안에서 읽기, 자동 반영 기록(`--auto`), `apply`, `updatedAt`과 `stepAt` 찍기, 사본(`.bak`) 결정, 저장을 한다. `apply` 는 63곳에서 `Refused` 를 던지고 일부 명령은 경고를 stderr 에 먼저 쓴 뒤 거절한다 | `board.ts:1851-1925` |
| 의존 방향 | 명령 핵심은 `hooks/event-tags.js`, `step-marks.js`, `line-rules.js` 의 순수 함수와 orch 의 `core/feature-stages.ts` 를 import 한다. 창 코드(`register.js`)는 import 하지 않는다 | `board.ts:136-146` |
| orch 읽기 | `readBoard` 를 부르는 파일이 32개다. orch 쪽은 `items` 가 객체인 옛 꼴도 받고, board.ts 는 목록만 받는다 | `git grep -l "readBoard("`, `lib/board.ts:45` |
| 출력 전달 | `orch board` 는 board.ts 의 stderr(경고와 거절 이유)를 그대로 넘기고 stdout JSON 으로 짧은 줄을 만든다 | `board/board-edit.ts:170`, `:324` |
| 테스트의 가짜 명령 | `--board-bin` 과 `BOARD_BIN` 으로 가짜 board 명령을 끼워 읽은 뒤의 글 수정을 재현한다 | `tests/fixtures/board-race.ts`, `finish-pr.spec.ts`, `board-attach.spec.ts` |

## 책임과 경계

```mermaid
---
config:
  look: handDrawn
---
flowchart LR
  cli["board.ts<br/>CLI adapter"]:::adapter
  orch["orch 호출부<br/>board-sync, board-follow, lib"]:::caller
  store["보드 저장소<br/>store.ts"]:::store
  ops["보드 동작<br/>ops.ts"]:::core
  lock["잠금<br/>file-lock.ts"]:::core
  file[("board.json")]:::file
  pane["보드 창<br/>register.js"]:::caller
  cli --> store
  orch --> store
  store --> ops
  store --> lock
  store --> file
  pane -. 읽기만 .-> file
  classDef adapter fill:#fde2b3,stroke:#c77d00
  classDef caller fill:#d7e8fb,stroke:#2f6db5
  classDef store fill:#c9f0d1,stroke:#2e8b57
  classDef core fill:#ece1f7,stroke:#7a4fb0
  classDef file fill:#f3f3f3,stroke:#666
```

- **`modules/work-board/store.ts`(새 파일, PR1)**: 보드 저장소. 보드 파일 읽기와 정규화, 트랜잭션, 저장, 읽기 전용 조회를 맡는다. 보드 파일을 쓰는 코드는 이 파일 하나다([ADR-029](../../../adr/029-board-write-lock.md) 의 "board.ts 하나" 를 이 파일로 옮긴다).
- **`modules/work-board/ops.ts`(새 파일, PR1)**: 보드 동작의 타입과 적용. 지금 `board.ts` 의 `apply` 와 그 도우미(줄 규칙, 단계, PR 줄, worker 줄, 자동 반영 기록, clear-done)를 옮긴다. 파일과 잠금을 모르고, 출력하지 않는다. 메모리의 보드를 바꾸고 결과 값이나 거절 값을 돌려준다. 이미 `modules/work-board/` 에 있는 `item.ts`, `pr-rows.ts` 는 그대로 이 파일이 쓴다.
- **`extensions/work-board/bin/board.ts`(PR1 에서 줄어든다)**: CLI adapter. 인자 해석과 사용법, 인자를 보드 동작 하나로 옮기기, 결과를 stdout JSON 이나 표 글로, 경고와 거절을 stderr 로, 종료 코드. 테스트용으로 `main(argv, io)` 를 내보낸다. PR1 의 첫 커밋 묶음은 테스트가 board.ts 에서 가져오는 `saveBoard`, `parseEventTag` 의 다시 내보내기를 남기고, 그 테스트(`board-lock.spec.ts`, `board-del.spec.ts`, `event-tags.spec.ts`)를 옮긴 뒤 지운다. orch 는 board.ts 를 import 하지 않는다(PR3 의 정적 테스트).
- **`modules/file-lock.ts`**: 바뀌지 않는다. 저장소가 `withFileLock` 을 부른다.
- **orch 호출부**: 잠금 밖에서 외부 사실(gh, git, 설정)을 읽고, 저장소에 계획 함수를 넘긴다. 결과 값의 종류(`kind`)로만 갈래를 나누고 문구를 해석하지 않는다.
- **의존 방향**: `skills/orch` → `modules/work-board/store.ts` → `ops.ts` → `item.ts`, `pr-rows.ts`, `hooks/*.js` 의 순수 규칙. `ops.ts` 가 `skills/orch/scripts/core/feature-stages.ts` 를 읽는 역방향은 지금 board.ts 에 있던 것을 그대로 옮긴다. 기능 단계 규칙을 `modules/` 로 옮기는 일은 이 기능의 범위 밖이다.
- **보드 창**: 바뀌지 않는다. 창은 잠금 없이 읽고, 저장소가 이름 바꾸기로 저장하므로 반쯤 쓴 파일을 읽지 않는다. 저장 꼴(`JSON.stringify(board, null, 1)`, 끝 줄바꿈 없음)도 그대로다.

## 인터페이스와 데이터

### 보드 저장소 (PR1)

이름은 plan 이 바꿀 수 있지만, 아래 꼴과 뜻은 이 설계가 정한다.

```ts
// 읽기. 잠그지 않는다. 파일이 없으면 예외다(지금 orch 의 readBoard 와 같다)
readBoard(file: string): Board
// 파일이 없으면 빈 보드다(지금 board.ts 의 읽기 명령과 같다). CLI 의 읽기 명령만 쓴다
readBoardOrEmpty(file: string): Board
// 정규화: details 와 next 의 줄은 {text, done} 으로. 옛 형식(items 객체, status 'goal')은 안내와 함께 예외다(2026-12-14, DECISION6 을 바꿈)

// 트랜잭션
transact(file: string, plan: (board: Board) => Plan, opts?: TxOptions): TxResult
type Plan = BoardOp[] | { refuse: Refusal }        // 계획 함수가 스스로 그만둘 수도 있다
type TxOptions = { waitMs?: number; recompute?: boolean; now?: () => Date }   // recompute 기본값 true, CLI 는 false

type TxResult =
  | { ok: true; saved: boolean; outcomes: OpOutcome[]; warnings: Warning[] }
  | { ok: false; refusal: Refusal; warnings: Warning[] }

type OpOutcome = { op: BoardOp; changed: boolean; value?: OpValue }   // value 는 지금 stdout JSON 과 같은 자료
type Refusal = { kind: RefusalKind; message: string; at?: number }    // at 은 거절된 동작의 순번
type Warning = { kind: WarningKind; message: string; at?: number }

// 읽기 전용 조회(지금의 steps, view, item, get, items, list 의 자료)
stepsOf(item: Item): { steps: Step[]; outside: { mark: number; line: Line }[] }   // outside 는 단계 밖 줄과 그 mark 번호
itemView(item: Item, was?: unknown): ItemView
itemObject(item: Item): ItemObject          // item, items 의 자료
fieldOf(item: Item, field: GetField, step?: number): { ok: true; value: unknown; number?: number } | { ok: false; refusal: Refusal }   // get 의 자료
```

- **보드 동작(`BoardOp`)**: 지금 쓰기 명령 하나가 동작 하나다(`set`, `step`, `mark`, `detail-edit`, `step-add`, `worker-add`, `pr-row-sync` 따위). `{ kind: 'set', id, status?, fields, detail?, next?, ... }` 처럼 명령 이름을 `kind` 로 둔 판별 합집합이다. 문자열 인자가 아니라 타입이 있는 값이라 orch 가 argv 를 조립하지 않는다. `--if-task-ref`, `--if-handoff`, `--create-only`, `--fill` 처럼 "조건이 맞을 때만 쓴다" 는 뜻의 옵션은 동작의 필드로 남는다. 자동 반영 표시(`--auto`, `--auto-extend`)도 동작의 필드다. 지금처럼 동작마다 직전 모습을 남기고 기록하므로, 여러 항목을 묶은 트랜잭션에서도 동작별 뜻이 그대로다.
- **지문 필드**: 지문 옵션(`--if-rev`, `--if-pr-rev`, `--if-design`)은 동작의 선택 필드(`guard`)로 둔다. 지금 `apply` 는 지문을 명령마다 다른 자리에서 본다. 이미 머지된 PR 이면 지문을 보기 전에 0 으로 끝나고(`feature-advance`), 항목이 없으면 지문 불일치가 아니라 "항목이 없다" 를 낸다. 계획 함수가 먼저 지문을 보면 이 순서가 바뀌어 CLI 결과가 달라진다. 그래서 검사 자리는 옮기지 않고, 스펙 DECISION4 의 "지문은 CLI 에만" 은 orch 가 `guard` 를 쓰지 않는다는 PR3 의 정적 테스트로 지킨다.
- **거절과 경고의 종류**: `RefusalKind` 는 호출부가 갈래를 나누는 데 쓰는 닫힌 목록이다. 처음 목록은 `no-item`, `exists`(`--create-only`), `condition`(`--if-task-ref`, `--if-handoff` 불일치), `line-rule`, `needs-status`, `needs-progress`(`orch board` 가 항목 만들기 안내를 고르는 두 경우), `invalid`(그 밖의 규칙 위반), `stale`(지문 불일치), `retry-later`(계획 함수가 잠금 밖에서 읽은 사실과 지금 보드가 맞지 않아 다음 실행으로 넘긴다), `busy`(잠금 5초 초과), `lost`(잠금을 넘겨받혀 저장하지 못함), `conflict`(다시 계산 한도 초과)다. 지금 stderr 정규식으로 거절을 나누는 호출부(`staleBoardWrite`, `board-edit.ts` 의 `createHint`, board-follow 의 다시 판정과 보류)가 각자 종류 하나로 옮겨 갈 수 있게 나눴다. `message` 는 지금 stderr 에 나가는 한국어 글 그대로이고 사람에게 보이는 글일 뿐 계약이 아니다(스펙 DECISION6). 호출부와 테스트는 `kind` 로 판정한다. 글을 바꿔도 호출부가 깨지지 않는다.
- **경고 순서**: 지금 일부 명령은 경고를 stderr 에 쓴 뒤 거절한다. 거절 결과에도 그때까지의 `warnings` 를 담아 CLI 가 같은 순서로 내보낸다.
- **트랜잭션 안의 순서**: 동작 목록을 앞에서부터 같은 메모리 보드에 적용한다. 뒤 동작은 앞 동작의 결과를 본다. 지금 board-sync 가 명령을 차례로 띄우던 것과 같은 결과다.
- **`changed`**: 지금 `apply` 가 `false` 를 돌려주던 동작(바뀐 것 없음)은 `changed: false` 다. 모든 동작이 `changed: false` 면 저장하지 않고 `saved: false` 다. `del --done` 이나 `clear-done` 처럼 바뀐 것이 없어도 결과 JSON 을 내던 명령은 `value` 를 함께 돌려준다.

### 잠금 안의 차례 (PR1)

`transact` 한 번은 아래 차례로 돈다. 1에서 7까지가 `withFileLock` 안이다.

1. 잠금을 잡는다. 5초 안에 못 잡으면 `{ ok: false, refusal: { kind: 'busy' } }` 다. 기다리는 한도는 `opts.waitMs`, CLI 는 지금처럼 `BOARD_LOCK_WAIT_MS` 를 넘긴다.
2. 파일 바이트를 읽어 해시를 남기고 정규화한다.
3. `plan(structuredClone(board))` 를 부른다. 계획 함수가 받은 보드를 고쳐도 저장소의 보드와 다음 시도에 남지 않는다. 계획 함수가 `{ refuse }` 를 돌려주면 쓰지 않고 그 거절을 돌려준다.
4. 동작을 차례로 적용한다. 자동 반영 표시가 있는 동작은 적용 직전에 대상 항목의 모습을 남기고(지금 `main` 의 `snapshot`), 되돌린 PR 이면 거절한다. 거절이 나오면 메모리 보드를 버리고 거절을 돌려준다. 파일은 그대로다.
5. 자동 반영 표시가 있는 동작마다 그 동작 뒤 기록을 남긴다(지금 `recordAuto`).
6. 바뀐 것이 있으면 자동 반영 기록, `updatedAt`, 바뀐 항목의 `stepAt` 을 찍고, 동작 가운데 사본을 남기는 것(`set` 의 `detail`, `next`, `del`, `clear-done`)이 있으면 사본을 남기기로 한다.
7. 저장 직전에 파일 바이트를 다시 읽어 2의 해시와 비교한다. 같으면 지금 `saveBoard` 와 같게 임시 파일, 표지 확인, 이름 바꾸기로 저장한다. 다르면 아래 "다시 계산" 이다. 표지가 사라졌으면(잠금을 넘겨받혔다) 같은 "다시 계산" 으로 간다.

계획 함수는 동기 함수이고 같은 트랜잭션에서 두 번 이상 불릴 수 있다. 그래서 바깥 상태를 바꾸지 않아야 한다(gh 호출, 파일 쓰기, 카운터 증가 금지). 이 제약은 store.ts 머리 주석과 타입 이름에 적고, 테스트가 두 번 불러도 같은 결과인지 본다.

### 다시 계산 (PR1)

잠금을 지키는 쓰기끼리는 잠금이 순서를 정하므로 3에서 읽은 보드가 언제나 최신이다. 잠금 안에서도 보드가 바뀌는 경우는 둘이다. 하나는 이 프로세스가 30초 넘게 멈춰 다른 프로세스가 잠금을 넘겨받은 경우이고, 다른 하나는 잠금을 모르는 쓰기(갱신 전에 띄운 루프의 옛 board.ts, 사람이 직접 고친 파일)다.

- 7에서 바이트가 다르거나 표지가 사라졌으면, 잠금을 풀고(표지가 남아 있을 때만) 처음부터 다시 한다. 앞 시도의 경고는 버린다. 다시 잡은 잠금 안에서 새로 읽은 보드로 계획 함수를 다시 부른다. 그래서 그 사이의 변경 위에 다시 계산한 결과를 저장한다(스펙 REQ2).
- 다시 하기는 두 번까지다. 세 번째에도 다르면 `conflict` 로 거절하고 쓰지 않는다. 사람이 파일을 계속 고치는 중이라는 뜻이라 기다리지 않는다.
- CLI 는 `recompute: false` 로 부른다. 바이트 비교를 하지 않고, 표지가 사라지면 지금처럼 `lost` 로 "보드 잠금을 다른 프로세스가 넘겨받아 쓰지 않았다" 와 종료 코드 1 이다. 스펙 REQ3 이 CLI 의 출력과 종료 코드를 그대로 두라고 정해서다. 다시 계산은 orch 호출부가 받는다.

### CLI adapter 가 지키는 것 (PR1)

| 지금 동작 | PR1 뒤 |
| --- | --- |
| 사용법 오류는 사용법과 오류를 stderr, 종료 코드 2 | 그대로. `parse` 는 board.ts 에 남는다 |
| `--progress`, `--stages` 꼴 오류는 종료 코드 1 | 그대로. adapter 가 동작을 만들기 전에 본다 |
| `list`, `steps`, `view`, `get`, `item`, `items` 는 잠그지 않고, 비면 종료 코드 4 | adapter 가 `readBoard` 와 조회 함수로 자료를 얻고 글을 만든다. `list` 의 칸 맞춤, `steps` 의 `pyJson`, 단계 밖 줄의 stderr 는 adapter 의 글 만들기다 |
| 쓰기 성공은 결과 JSON 한 줄을 stdout, 종료 코드 0 | `outcomes[0].value` 를 같은 꼴로 낸다 |
| 거절은 이유를 stderr, 종료 코드 1 | `warnings` 를 차례로 낸 뒤 `refusal.message` 를 낸다. 잠금 시간 초과의 "파일 잠금을" → "보드 잠금을" 바꾸기도 adapter 가 한다 |
| 쓰기 성공 중 경고 | `warnings` 를 차례로 stderr 에 낸다 |
| 저장하지 않은 쓰기가 만든 빈 폴더를 지운다 | 저장소가 한다. orch 호출부에도 같은 뜻이 필요하다 |
| 저장 뒤 사본 옮기기 실패는 stderr 경고, 종료 코드 0 | 저장소가 `Warning { kind: 'backup' }` 로 돌려주고 adapter 가 같은 글을 낸다 |
| `--if-rev`, `--if-pr-rev`, `--if-design` 불일치는 정해진 글로 종료 코드 1 | adapter 가 지문을 동작의 `guard` 로 넘기고, 동작 적용이 지금과 같은 자리에서 `stale` 로 거절한다. 글과 검사 순서가 지금과 같다 |
| 표지가 사라져 저장하지 못하면 종료 코드 1 | `recompute: false` 라 그대로다 |

### orch 호출부가 바뀌는 꼴 (PR2, PR3)

- 지금: 항목을 읽고, 외부 사실을 읽고, argv 를 만들고, `--if-rev` 를 붙이고, board.ts 를 띄우고, 거절 글을 `staleBoardWrite` 로 알아본다.
- 뒤: 외부 사실을 잠금 밖에서 읽어 값으로 모은다. `transact(file, (board) => decide(board, facts))` 를 부른다. `decide` 는 지금 argv 를 만들던 함수를 `BoardOp[]` 를 만드는 함수로 바꾼 것이다. 결과의 `refusal.kind` 로 갈래를 나눈다.
- 계획 함수 안에서 사실이 모자라면(예: 잠금 밖에서 읽은 뒤 항목에 새 PR 이 붙었다) 외부를 부르지 않고 `{ refuse: { kind: 'retry-later' } }` 로 그 항목을 다음 실행에 넘긴다. 지금 `staleBoardWrite` 뒤 "다음 틱에 다시 읽는다" 와 같은 결과를 글 대신 값으로 받는다.

### board-sync 와 board-follow 의 계획 함수 (PR2)

board-sync 의 항목 루프는 판정 중에 외부를 그때그때 부르고(열린 PR 목록, 브랜치의 머지 PR, 마지막 PR 판정, 배포 조회, worker 생존 확인, 기능 단계 진행 안의 gh 와 설계 표 읽기), 로그와 알림 기록과 항목 직접 수정을 같은 자리에서 한다. 그래서 지금 함수를 그대로 계획 함수로 넘길 수 없다. 아래 셋으로 나눈다.

1. **조회표**: 외부 조회를 하는 함수들을 "조회표" 객체 하나 뒤로 모은다. 잠금 밖의 첫 판정은 조회표를 채우면서 돈다(값이 없으면 실제로 부르고 기록한다). 잠금 안의 계획 함수는 같은 판정 코드를 "기록된 값만 돌려주는" 조회표로 다시 돈다. 기록에 없는 질문이 나오면 `retry-later` 로 그 항목을 다음 틱에 넘긴다. 판정 코드는 한 벌이고, 조회 방식만 바뀐다.
2. **부수 효과는 결과 뒤로**: 로그 줄(`out`, `brief`), 알림 기록(`notified`), 못 맞춘 머지 기록(`recordUnmatched`)은 계획 함수가 돌려줄 값에 담고, 저장 결과(`ok`, `refusal.kind`)를 받은 뒤 호출부가 쓴다. 계획 함수는 두 번 불릴 수 있으므로 그 안에서 쓰지 않는다.
3. **항목 직접 수정 금지**: 판정 중 항목을 직접 고치던 곳은 받은 사본 위에서만 고치거나 동작으로 바꾼다. 저장소가 매번 깊은 사본을 주므로 남지는 않지만, 저장하려던 변경이면 동작으로 바꿔야 반영된다.

그 결과 통째 저장(`set --detail`)도 잠금 안에서 읽은 줄로 다시 계산되므로 `--if-rev` 없이 오래된 쓰기가 생기지 않는다. board-follow 는 `--if-design`, `--if-rev` 를 붙이던 두 쓰기(설계 반영과 기능 연결)를 계획 함수로 옮긴다. 계획 함수는 잠금 안의 항목을 판정 때 읽은 줄 지문, 설계 커밋과 직접 비교하고 동작의 지문 칸은 쓰지 않는다(DECISION7). 다만 board.ts 가 지문을 보기 전에 바뀐 것 없이 끝내던 경우(이미 붙은 PR, 되돌린 PR, 같은 설계 커밋)는 먼저 보고 동작을 그대로 넘겨, 옛 순서와 결과를 지킨다. 지문이 다르면 `retry-later` 로 다음 틱에 다시 판정하고, 그 밖의 거절은 지금처럼 보류다.

동작을 만드는 함수는 `skills/orch/scripts/lib/` 에 둔다. `core/` 는 core 밖을 type 으로도 import 하지 않는다는 경계 테스트(`core-boundary.spec.ts`)가 있어 보드 동작 타입을 읽을 수 없다. core 의 argv 함수(`detailArgs`, `intermediateCommands`, `guardedCommands`)와 `lib/feature-advance.ts`, `core/feature-link.ts`, `core/milestones.ts` 의 명령 조립은 PR3 의 호출부(finish-pr 등)가 아직 argv 로 쓴다. 그래서 PR2 는 동작을 만드는 함수를 따로 두지 않고, argv 를 동작으로 옮기는 변환 함수(`lib/board-file.ts` 의 `boardOp`, `boardOps`)를 둔다. 변환 함수는 지문 옵션(`--if-rev` 등)을 버리고, board.ts CLI 와 같은 동작으로 옮기며, 모르는 옵션은 거절한다. PR3 이 호출부를 동작으로 바꾸면서 argv 함수와 이 변환 함수를 지운다.
- board.ts 를 띄워 진행률을 읽던 `boardSteps`, `taggedBoardSteps` 는 저장소의 `stepsOf` 를 부른다. 프로세스를 띄우지 않으므로 board-sync 한 번에 수십 번 띄우던 비용이 사라진다.

## 실패와 일관성

- **전부 또는 전무**: 한 트랜잭션의 동작은 메모리에서만 적용되고 마지막에 한 번 저장된다. 중간 거절, 계획 함수의 예외, 잠금 시간 초과 모두 파일을 바꾸지 않는다. 계획 함수나 동작이 예상하지 못한 예외를 던지면 저장소는 잠금을 풀고 그 예외를 그대로 던진다(지금 `main` 이 `Refused` 와 `LockTimeout` 밖의 예외를 던지는 것과 같다).
- **트랜잭션 묶음의 단위**: 저장소는 여러 항목을 한 트랜잭션에 받을 수 있다(스펙 DECISION3). 어떤 동작을 한 묶음에 넣을지는 호출부가 정한다. board-sync 는 항목 하나의 동작을 한 트랜잭션으로 묶는다. 한 항목의 거절이 다른 항목의 반영을 막지 않는 지금 동작("그 항목은 다음 틱에")을 지키기 위해서다. 마무리(`finish-pr`)처럼 한 PR 이 여러 항목을 함께 바꾸는 곳은 한 트랜잭션으로 묶는다.
- **오래된 쓰기**: orch 의 쓰기는 모두 잠금 안에서 읽은 보드로 계산하므로 "읽고 한참 뒤 통째 저장" 이 생기지 않는다. 사람이 CLI 로 `set --detail` 을 쳐 통째로 바꾸는 경우만 남는데, 그 사람이 가진 목록이 낡았는지는 CLI 의 지문 옵션이 계속 막는다.
- **긴 계획 함수**: 계획 함수는 동기이고 외부를 부르지 않으므로 잠금을 쥐는 시간은 지금 board.ts 한 번과 비슷한 밀리초 단위다. board-sync 가 항목마다 잠금을 잡는 횟수는 지금(명령마다 하나)보다 줄거나 같다.
- **옛 번들과 섞일 때**: 플러그인은 work-board 와 orch 를 같은 커밋으로 배포한다([ADR-006](../../../adr/006-work-board-in-plugin.md), [ADR-022](../../../adr/022-extension-directory-layout.md)). PR1 은 board.ts 의 인자와 출력을 바꾸지 않으므로 PR1 뒤의 옛 orch 도 그대로 돈다. 갱신 전에 띄운 루프가 옛 board.ts 를 띄우는 경우는 잠금 규약이 같으므로 순서가 지켜지고, 잠금을 모르는 더 옛 쓰기는 "다시 계산" 이 받아 준다. 보드 파일 형식은 바뀌지 않는다.
- **배포 순서**: PR1 → PR2 → PR3. PR2 와 PR3 은 PR1 의 저장소를 import 하므로 앞 PR 이 머지돼야 한다. 각 PR 은 혼자 머지돼도 사용자 동작이 그대로다.
- **보드 창과의 호환**: 창은 보드 파일을 잠금 없이 읽는다. 저장소가 지금처럼 임시 파일에 쓴 뒤 이름을 바꾸므로 창은 앞 내용이나 새 내용 하나를 읽는다. 창은 보드 잠금을 잡지 않으므로 잠금 규약을 맞출 대상이 없다. 창이 언젠가 보드를 직접 쓰게 되면 [ADR-029](../../../adr/029-board-write-lock.md) 의 "창은 같은 규약을 따로 구현한다" 와 이 설계의 "다시 계산" 이 함께 적용된다.

## 검증 전략

| 요구사항 | 확인하는 경계 |
| --- | --- |
| REQ1 | 저장소 interface 테스트가 임시 보드 파일에 동작 셋을 넘기고 셋째를 거절되게 만든 뒤 파일 바이트가 같은지 본다. 계획 함수가 거절을 돌려줄 때, 예외를 던질 때, 잠금이 바쁠 때도 같은 것을 본다. PR2 는 board-sync 가 한 항목의 둘째 동작이 거절될 때 첫째도 남지 않는지 본다 |
| REQ2 | 저장소 테스트의 계획 함수가 첫 호출에서 보드 파일을 직접 고친다(잠금을 모르는 쓰기). 저장소가 계획 함수를 다시 부르고 저장된 파일에 그 변경과 이번 동작이 함께 있는지 본다. 계속 고치면 `conflict` 로 거절되고 파일이 마지막 변경 그대로인지 본다. 잠금 표지를 바꿔 넘겨받힘을 흉내 낸 경우도 같다. PR2 는 `board-race.ts` 로 하던 재현을 가짜 gh 가 불릴 때 보드 글을 고치는 꼴로, PR3 는 아래 쓰기 자리(`boardWriteSeam`)로 옮겨 사람이 고친 글이 남는지 본다 |
| REQ3 | PR1 의 첫 커밋 묶음은 `extensions/work-board/tests/` 의 CLI 테스트를 고치지 않은 채 통과한다. 그 커밋 SHA 와 결과를 PR 본문에 적는다. 그 뒤 같은 PR 에서 테스트를 아래 "테스트 옮기기" 대로 나눈다 |
| REQ4 | PR3 이 정적 테스트를 더한다. `skills/orch/scripts` 아래에 `bin/board.ts` 경로, `BOARD_BIN`, `staleBoardWrite`, `--if-rev` 가 없고 board.ts 를 import 하지 않는지 본다 |
| REQ5 | PR3 뒤 `NODE_OPTIONS=--import` 로 프로세스 띄우기를 세는 실측(스펙 "조사한 사실" 과 같은 방법)을 다시 돌려 `orch-loop-step-ready.spec.ts` 에서 board.ts 가 0번인지 PR 본문에 적는다. 정적 테스트가 그 파일이 `BOARD_BIN` 을 주지 않는지도 본다 |

### 테스트 옮기기 (스펙 DECISION9)

테스트 하나를 그 테스트가 확인하는 것으로 나눈다. 확인하던 동작 수는 줄이지 않는다.

| 테스트가 확인하는 것 | 옮길 곳 |
| --- | --- |
| 보드 상태가 어떻게 바뀌는지(규칙, 거절, 단계 번호, PR 줄, worker 줄, 자동 반영 기록) | 저장소 interface 테스트. `transact` 에 동작을 넘기고 돌려받은 값과 파일을 본다 |
| 출력 글의 꼴(`list` 의 칸, 결과 JSON 의 키, 경고와 거절의 글, 종료 코드) | adapter 테스트. board.ts 의 `main(argv, io)` 를 프로세스 안에서 부르고 io 에 모인 글을 본다 |
| 프로세스로서의 계약(`--help` 와 종료 코드 0, 사용법 오류 2, 거절 1, 빈 조회 4, `import.meta.main` 밖에서 돌지 않음, 설치 테스트의 `--help`) | adapter 테스트. 종료 코드는 `main` 의 반환값으로 보고, `import.meta.main` 블록은 소스의 꼴로 본다. 테스트에서 프로세스를 띄우지 않는 규칙(test-speed 스펙 DECISION20, [기여 안내](../../../contributing.md))을 따른다 |
| 잠금 경쟁(여러 프로세스가 함께 쓰기, 넘겨받기) | `board-lock.spec.ts`, `file-lock.spec.ts`. 잠금을 기다리는 함수(`TxOptions.pause`)를 주입해 기다리는 사이에 다른 쓰기가 끼어드는 순서를 한 프로세스 안에서 만든다 |

orch 쪽(PR2, PR3)은 가짜 board 명령(`--board-bin`, `BOARD_BIN`, `board-race.ts`, `board.py`)을 쓰던 테스트를 실제 저장소와 임시 보드 파일로 바꾼다. 가짜 명령이 흉내 내던 "읽은 뒤의 수정" 과 "일반 쓰기 실패" 는 PR3 부터 `lib/board-file.ts` 의 테스트용 쓰기 자리(`boardWriteSeam.before`)로 재현한다.
그 자리는 `writeBoard` 가 저장소에 쓰기 직전에 불러, 테스트가 보드 파일을 고치거나 거절 결과를 돌려준다. 자식 프로세스에서는 `NODE_OPTIONS=--import` 로 켠다.
가짜 gh 방식은 읽기와 쓰기 사이에 gh 를 부르는 경로에서만 재현된다. 묶음 단계 보류(`fix-hold`), 항목 등록(`registerBoard`), 줄에 PR 을 연결하는 쓰기(`worker-link`)의 실패는 그 사이에 gh 호출이 없어 이 자리를 쓴다.
운영 코드는 이 자리를 비워 두고, `board-store-boundary.spec.ts` 가 운영 스크립트에서 채우는 코드가 없는지 본다.

## 결정

| 결정 | 종류 | ADR 또는 필요 없음의 이유 | 현재 규칙의 원본 |
| --- | --- | --- | --- |
| 보드 쓰기를 계획 함수를 받는 트랜잭션으로 바꾸고 지문은 CLI 에만 둔다 | architecture | [ADR-044](../../../adr/044-board-store-transaction.md). [ADR-029](../../../adr/029-board-write-lock.md) 의 기각 항목 하나를 대신한다 | 이 설계와 `modules/work-board/store.ts` 의 머리 주석 |

| ID | 결정 | 답 | 누가 | 근거 |
| --- | --- | --- | --- | --- |
| DECISION1 | 동작 적용과 저장소의 파일 나누기 | 동작 적용은 `ops.ts`, 파일과 잠금과 트랜잭션은 `store.ts` | 작성자 | 동작 적용은 파일 없이 메모리 보드만으로 테스트할 수 있다. 저장소 interface 테스트와 규칙 테스트를 나눠 둘 수 있다 |
| DECISION2 | 거절과 경고의 꼴 | 닫힌 종류 목록(`kind`)과 사람에게 보이는 글(`message`)을 함께 돌려준다 | 작성자 | 스펙 DECISION6 은 문구가 interface 가 되는 것을 막는다. 호출부는 종류로만 갈래를 나누고, 글은 CLI 와 `orch board` 가 지금과 같은 stderr 를 내는 데만 쓴다. 63곳의 글을 종류마다 다시 만드는 비용 없이 같은 효과를 얻는다 |
| DECISION3 | 잠금 안에서 보드가 바뀐 경우 | 저장 직전에 바이트를 비교하고, 다르거나 표지가 사라졌으면 처음부터 다시 한다. 두 번까지. CLI 는 끈다 | 작성자 | 스펙 REQ2 의 "바뀐 보드로 다시 계산" 을 잠금을 모르는 쓰기와 넘겨받힘 둘 다에 적용한다. 계속 바뀌는 파일에서 끝없이 돌지 않게 한도를 둔다. CLI 는 REQ3 이 종료 코드를 그대로 두라고 해 지금 동작을 지킨다 |
| DECISION4 | board-sync 의 트랜잭션 묶음 | 항목 하나의 동작을 한 트랜잭션으로 | 작성자 | 항목 안의 부분 반영(스펙 "조사한 사실")을 없애면서, 한 항목의 거절이 다른 항목을 막지 않는 지금 동작을 지킨다. 스펙 DECISION3 은 저장소가 여러 항목을 받을 수 있어야 한다는 뜻이고 호출부의 묶음을 정하지 않는다 |
| DECISION5 | adapter 테스트의 입구 | board.ts 가 `main(argv, io)` 를 테스트용으로 내보낸다. orch 는 board.ts 를 import 하지 않는다 | 작성자 | 출력 꼴 테스트를 프로세스 없이 돌린다. 스펙 DECISION2 의 걱정(CLI 파일이 라이브러리를 겸한다)은 orch 의 import 를 정적 테스트로 막아 지킨다 |
| DECISION6 | 읽기 정규화의 범위 | 저장소의 읽기가 옛 `items` 객체 꼴, `goal` 상태, 문자열 줄을 모두 받는다. 파일이 없을 때는 예외를 내는 읽기와 빈 보드를 주는 읽기를 따로 둔다 | 작성자 | orch 와 board.ts 의 정규화를 합친 것이다. 지금 board.ts 는 객체 꼴에서 예외로 끝나므로 받게 되는 쪽만 달라진다. 파일이 없을 때 예외에 기대 종료 코드를 정하는 호출부(board-follow, `orch board`, board-relink)가 있어 그 갈래는 그대로 둔다 |
| DECISION7 | 지문의 자리 | 지문은 동작의 선택 필드로 두고 지금과 같은 자리에서 검사한다. orch 는 쓰지 않는다 | 작성자 | 지문 검사를 계획 함수로 앞당기면 `feature-advance` 의 머지된 PR 과 없는 항목에서 CLI 결과가 바뀐다(REQ3). 스펙 DECISION4 의 "지문은 CLI 에만" 은 orch 쪽 정적 테스트로 지킨다 |
| DECISION8 | 자동 반영 표시의 자리 | 트랜잭션 옵션이 아니라 동작의 필드 | 작성자 | 지금 `--auto` 와 `--auto-extend` 는 명령마다 붙고 직전 모습도 명령마다 남긴다. 여러 항목을 묶은 트랜잭션에서도 같은 뜻을 지킨다 |
| DECISION9 | 테스트용 가짜 board 명령 | `--board-bin` 옵션과 `BOARD_BIN` 덮어쓰기를 지운다 | 작성자 | 사람이 쓰는 옵션이 아니라 테스트 seam 이었다. 스펙 REQ4 가 board.ts 를 띄우는 코드를 없애므로 seam 도 함께 없어진다 |

## PR 나눔

| 번호 | 이름 | 맡는 요구사항 | 앞 PR |
| --- | --- | --- | --- |
| 1 | 보드 저장소와 CLI adapter | REQ1, REQ2, REQ3 | - |
| 2 | board-sync 와 board-follow 옮기기 | REQ1, REQ2, REQ4 | 1 |
| 3 | 나머지 호출부와 읽기 통일 | REQ4, REQ5 | 2 |

### PR1 보드 저장소와 CLI adapter

- 새로: `modules/work-board/store.ts`, `modules/work-board/ops.ts`.
- 바뀜: `extensions/work-board/bin/board.ts` (머리 주석의 사용법과 출력 설명은 adapter 에 남고, 잠금과 저장 설명은 store.ts 로 옮긴다), `docs/adr/029-board-write-lock.md` 의 "현재 규칙의 원본" 줄, `docs/code-architecture.md` 의 work-board 설명이 있으면 그 줄.
- 호출부: 바뀌지 않는다. orch 는 계속 board.ts 를 띄운다.
- 테스트: 새 저장소 interface 테스트(REQ1, REQ2). `extensions/work-board/tests/` 의 board.ts 를 띄우는 테스트(`board-run.ts` 를 쓰는 파일들)는 첫 커밋 묶음에서 그대로 통과시킨 뒤, 위 "테스트 옮기기" 대로 나눈다. 지울 테스트는 옮긴 뒤 같은 것을 두 번 보는 CLI 사례다.

### PR2 board-sync 와 board-follow 옮기기

- 바뀜: `skills/orch/scripts/board/board-sync.ts`(위 "board-sync 와 board-follow 의 계획 함수" 의 조회표, 부수 효과 옮기기, 항목마다 한 트랜잭션, `--board-bin` 제거, `boardSteps` 대신 `stepsOf`), `skills/orch/scripts/board/board-follow.ts`(`--if-design`, `--if-rev` 를 붙인 명령을 계획 함수로). 동작을 만드는 함수를 `lib/` 에 새로 두고, `core/board.ts`, `core/feature-link.ts`, `core/milestones.ts`, `lib/feature-advance.ts` 의 argv 를 만드는 함수는 PR3 의 호출부를 위해 남긴다.
- 테스트: `board-sync-world.ts` 와 그것을 쓰는 `board-sync*.spec.ts`, board-follow 테스트, `board-path-callers.spec.ts` 의 sync 사례, `board-pr-rows-flow.spec.ts`. `--board-bin` 을 주던 사례와 `board-race.ts` 의 sync 사용을 위 REQ2 방식으로 바꾼다.

### PR3 나머지 호출부와 읽기 통일

- 바뀜: `BOARD_BIN` 을 쓰는 나머지 파일 전부(`board-edit.ts`, `board-handoff.ts`, `board-release.ts`, `lib/auto-advance.ts`, `lib/board-relink.ts`, `lib/board.ts`, `lib/claims.ts`, `lib/fix-hold.ts`, `lib/followups.ts`, `lib/issues.ts`, `lib/relay.ts`, `lib/requests.ts`, `lib/step-checks.ts`, `lib/task-links.ts`, `lib/test-times.ts`, `lib/wait-events.ts`, `lib/workers.ts`, `loop/model-watch.ts`, `loop/steps/pr-rows.ts`, `queue/finish-pr.ts`). PR2 가 남긴 argv 를 만드는 함수(`core/board.ts`, `core/feature-link.ts`, `core/milestones.ts`, `lib/feature-advance.ts`)을 지운다. `lib/board-file.ts` 에서 `BOARD_BIN`, `staleBoardWrite` 와 PR2 의 변환 함수 `boardOp`, `boardOps` 를 지운다. orch 의 `readBoard` 는 저장소의 `readBoard` 를 부르고, 줄을 문자열로 다루던 호출부를 `{text, done}` 에 맞춘다(`detailText` 가 이미 두 꼴을 받는 곳은 그대로).
- 문서: `docs/features/board/orch-board-cli/design.md` 의 "실패와 일관성" 에서 "명령 묶음의 부분 반영" 줄을 이 기능 설계로 가리키게 고친다. `skills/orch/references/board.md` 의 `--if-rev` 로 다시 읽는 동작 설명을 새 동작으로 고친다. [ADR-029](../../../adr/029-board-write-lock.md) 의 "확인 방법" 에 적힌 테스트 가운데 옮기거나 지운 것은 [ADR-044](../../../adr/044-board-store-transaction.md) 의 확인 방법을 가리키는 줄을 그 아래에 더한다. `extensions/work-board/README.md` 와 `references/behavior.md` 의 사람용 `$BOARD_BIN` 안내는 CLI 경로 안내라 그대로 둔다.
- 테스트: `BOARD_BIN`, `--board-bin`, `board-race.ts`, `board.py` 를 쓰는 orch 테스트(위 "설계 단계 실측" 의 표와 `git grep -l "BOARD_BIN\|board-bin"` 이 원본)를 실제 저장소로 바꾸고 `fixtures/board-race.ts` 를 지운다. REQ4, REQ5 의 정적 테스트를 더한다.
