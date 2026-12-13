# Phase 01. orch 쪽 동작 변환과 단계 조회, 저장소의 칸 형식 검사

**Execution profile**: standard

## 목표

orch 가 만든 board.ts 명령 인자(argv)를 보드 동작(`BoardOp`)으로 옮기는 함수와, board.ts 를 띄우지 않는 단계 조회 함수를 만든다. 저장소가 `--progress`, `--stages` 꼴을 직접 거절하게 한다.
phase 02, 03 이 board-sync 와 board-follow 를 저장소 트랜잭션으로 옮길 때 이 함수들을 쓴다.

**범위 외**: board-sync, board-follow 본문 변경(phase 02, 03). argv 를 만드는 함수(`core/milestones.ts`, `core/board-workers.ts`, `core/feature-link.ts`, `lib/feature-advance.ts`)는 고치지 않는다(PR3). `extensions/work-board/bin/board.ts` 의 꼴 검사는 그대로 둔다(이 PR 의 파일이 아니다. 같은 글을 먼저 내므로 CLI 결과는 같다).

## 컨텍스트

**요구사항**: REQ1

**근거 문서**: `docs/features/board-store/spec.md`, `docs/features/board-store/design.md` 의 "board-sync 와 board-follow 의 계획 함수", "인터페이스와 데이터"

- 저장소: `modules/work-board/store.ts` 의 `transact(file, plan, opts)`, `readBoard`, `stepsOf`. 동작 타입 `BoardOp` 은 `modules/work-board/ops.ts` 40행 근처의 판별 합집합이다.
- board.ts CLI 의 argv 해석은 `extensions/work-board/bin/board.ts` 의 `parse` 와 `toOp` 이다. orch 는 board.ts 를 import 하지 않는다(설계 DECISION5). 그래서 orch 가 실제로 만드는 argv 꼴만 받는 작은 변환을 `lib/board-file.ts` 에 둔다.
- orch(board-sync, board-follow)가 만드는 argv 꼴. 첫 낱말이 명령, 둘째가 id 다.
  - `set <id> [상태] [--worktree V] [--branch V] [--pr V] [--merged-pr V] [--fill] [--task-ref V | --task-ref=V] [--detail V]... [--auto K:P | --auto-extend K:P] [--if-rev R]`
  - `step <id> <번호>`, `step-edit <id> <번호> <글>`
  - 머지를 반영하는 틱에는 `withAuto`(`core/board.ts`)가 묶음의 모든 명령 끝에 `--auto merge:<PR>` 를 붙이므로, 아래 모든 명령이 `--auto K:P` 나 `--auto-extend K:P` 를 받는다
  - `worker-add <id> <역할> --worktree W --dispatch D`
  - `worker-end <id> done|lost (--dispatch D | --worktree W) [--clear]`
  - `worker-link <id> --worktree W --pr N`
  - `feature-advance <id> (--pr N | --report D) --done 1,2 --status S [--add T] [--final] [--feature F --feature-repo R] [--pr-rows J --design C] [--pr-row N --repo R] [--if-rev R] [--if-pr-rev R] [--auto K:P]`
  - `pr-row-merge <id> --pr N --repo R [--if-pr-rev R]`
  - `pr-rows-apply <id> --pr-rows J --design C --pr N [--if-design D] [--auto K:P]`
- 단계 목록: board.ts `steps` 는 정규화한 항목에 `stepsOf(item).steps` 를 낸다(`board.ts` 의 `read`). orch 의 `readBoard`(`lib/board.ts`)는 줄을 정규화하지 않으므로, 단계 조회는 항목 사본을 `normalizeItem`(`modules/work-board/ops.ts`)으로 정규화한 뒤 `stepsOf` 를 부른다.
- board.ts 의 꼴 검사 글(그대로 쓴다):
  - `--progress 는 끝낸단계/전체단계 (예: 2/5) 나 auto 다: <값>`
  - `--stages 는 사건=단계번호를 쉼표로 이은 값이다(예: pr=1,merge=2). 사건은 pr, merge, deploy, release 다: <값>`

## 의도 메모

- argv 를 동작으로 옮기는 변환은 PR2 동안의 이음새다. 설계는 PR2 가 동작을 만드는 함수를 `lib/` 에 두라고 했다. argv 를 만드는 함수들이 이 PR 범위 밖 파일(core, `lib/feature-advance.ts`)에 있고 finish-pr 이 아직 argv 로 쓰므로, 같은 결과를 내는 변환 하나를 두고 PR3 이 argv 함수와 함께 지운다(index 의 deferred).
- 지문 옵션(`--if-rev`, `--if-pr-rev`, `--if-design`)은 변환에서 버린다. orch 는 잠금 안에서 읽은 보드로 계획 함수를 다시 부르므로 지문이 필요 없고, 설계 DECISION7 이 "orch 는 guard 를 쓰지 않는다" 고 정했다.
- 모르는 명령이나 옵션은 예외로 던진다. 조용히 버리면 동작이 빠진 채 저장된다.
- 꼴 검사는 `applyOp` 앞에서 `set`, `worker-add` 동작의 `fields.progress`, `fields.stages` 에만 한다(CLI 가 보는 자리와 같다. `pr-row` 의 progress 는 다른 뜻이라 뺀다). 거절 종류는 `invalid` 다.

## 작업 항목

### 1. `modules/work-board/ops.ts` 의 칸 꼴 검사

`applyOp` 맨 앞에서 `op.kind` 가 `set` 이나 `worker-add` 이면 `op.fields?.progress` 가 빈 글, `auto`, `PROGRESS` 꼴이 아닐 때와 `op.fields?.stages` 가 빈 글이나 `STAGES` 꼴이 아닐 때 위 글로 `{ ok: false, refusal: { kind: 'invalid', message }, warnings: [] }` 를 돌려준다. 글은 끝 줄바꿈 없이 둔다.

`feature-advance` 적용의 줄 지문 검사(`linesRev(item) !== a.ifRev`)는 `a.ifRev !== undefined` 일 때만 한다. CLI 는 `--if-rev` 를 반드시 받으므로(board.ts 의 사용법) CLI 결과는 같고, 지문 없이 넘기는 orch 의 feature-advance 가 `stale` 로 거절되지 않는다.

### 2. `skills/orch/scripts/lib/board-file.ts` 의 변환과 트랜잭션 도우미

- `export function boardOp(argv: string[]): BoardOp`: 위 꼴을 `BoardOp` 으로 옮긴다. 상태 낱말(`decide|doing|wait|done`)은 `set` 의 `status`, `--detail` 은 여러 번 모아 `detail` 목록, `--task-ref=V` 와 `--task-ref V` 둘 다 `fields['task-ref']`, `--worktree`, `--branch`, `--pr`, `--merged-pr` 는 `fields`, `--auto K:P` 는 `auto: { kind: K, pr: P, extend: false }`, `--auto-extend K:P` 는 `extend: true` 다. `feature-advance` 의 `--pr`, `--feature`, `--feature-repo` 는 동작의 `pr`, `feature`, `featureRepo` 다. 지문 옵션은 버린다. `feature-advance` 의 `guard` 는 `{}` 로 둔다.
- `export function boardOps(commands: string[][]): BoardOp[]`
- 모르는 명령이나 옵션은 `Error(\`board 동작으로 옮기지 못했다: ${argv.join(' ')}\`)`.

### 3. `skills/orch/scripts/lib/board.ts` 의 단계 조회

- `export function itemSteps(item: Record<string, unknown>): BoardStep[]`: `structuredClone(item)` 을 `normalizeItem` 으로 정규화하고 `stepsOf(...).steps` 를 돌려준다. 프로세스를 띄우지 않는다.
- `export function taggedItemSteps(item: Record<string, unknown>): BoardStep[]`: `hasEventTags(item)` 가 거짓이면 `[]`, 아니면 `itemSteps(item)` 가운데 `parseEventTag(step.text)` 가 있는 것.
- `boardSteps`, `taggedBoardSteps` 는 PR3 호출부가 쓰므로 남긴다.

### 4. 이 phase 를 검증하는 `skills/orch/tests/board-file-ops.spec.ts`

- 변환: 위 꼴마다 하나씩 넣어 `BoardOp` 이 기대값과 같은지(지문 옵션이 빠지는지 포함). 모르는 옵션은 예외.
- 전부 또는 전무(REQ1): worktree 칸이 있는 항목의 임시 보드에 `boardOps([['set','a','--worktree',''], ['step','a','9']])` 를 `transact` 로 넘기면 9 번 단계가 없어 거절되고 파일 바이트가 그대로다. 둘째를 있는 단계로 바꾸면 둘 다 반영된다.
- 지문 없는 feature-advance: 기능 항목에 `guard: {}` 인 feature-advance 를 넘기면 거절되지 않고 단계가 끝난다.
- `--auto merge:7` 이 붙은 step, worker-end 도 옮긴다.
- 꼴 검사: `set a --progress 2-5` 와 `set a --stages merge` 를 transact 로 넘기면 `invalid` 와 위 글로 거절되고 파일이 그대로다. `--progress auto` 와 `1/2` 는 통과한다.
- 단계 조회: 문자열 줄과 `{text, done}` 줄이 섞인 항목에서 `itemSteps` 가 board.ts `steps` 와 같은 목록을 내는지(같은 보드로 `extensions/work-board/bin/board.ts steps` 를 한 번 띄워 비교). 꼬리표 없는 항목의 `taggedItemSteps` 는 `[]`.

## 검증

```bash
node scripts/run-tests.ts skills/orch/tests/board-file-ops.spec.ts extensions/work-board/tests/board-store.spec.ts
node scripts/run-tests.ts --changed
```

## 변경 파일

| 파일 | 변경 |
|---|---|
| `modules/work-board/ops.ts` | 수정 (set, worker-add 의 칸 꼴 검사) |
| `skills/orch/scripts/lib/board-file.ts` | 수정 (boardOp, boardOps) |
| `skills/orch/scripts/lib/board.ts` | 수정 (itemSteps, taggedItemSteps) |
| `skills/orch/tests/board-file-ops.spec.ts` | 신규 |
