# Phase 03. board-follow 의 두 쓰기를 계획 함수로

**Execution profile**: standard

## 목표

board-follow 가 `--if-rev`, `--if-design` 을 붙여 board.ts 를 띄우던 두 쓰기(기능 연결 `feature-advance`, 재설계 `pr-rows-apply`)를 저장소 트랜잭션의 계획 함수로 옮긴다. 단계 목록도 board.ts 를 띄우지 않고 읽는다.

**범위 외**: board-sync(phase 02). `core/feature-link.ts` 의 `featureLinkArgs`, `redesignArgs` 본문(PR3).

## 컨텍스트

**요구사항**: REQ2, REQ4

**근거 문서**: `docs/features/board-store/design.md` 의 "board-sync 와 board-follow 의 계획 함수" 마지막 문단

- 대상: `skills/orch/scripts/board/board-follow.ts` 의 `followTick` 5단계(`work(current)` 안, 연결 기록 잠금 안에서 돈다). 두 쓰기는 `run(scriptCommand(process.env.BOARD_BIN || BOARD_BIN, [...redesignArgs(...), '--file', board]))` 와 `featureLinkArgs(...)` 자리다. 단계 목록은 파일 안 함수 `stepsOf(board, id)` 가 `boardSteps` 로 읽는다.
- 지금 결과 갈래: 성공이면 `linked` 와 `rowChangeLines(id, stdout)`. 재설계의 `/바뀌어 저장하지 않았다/` 와 연결의 `/줄이 바뀌어/` 는 stderr 에 "다음 틱에 다시 판정한다" 를 내고 그 항목을 멈춘다. 그 밖의 거절은 stderr(경고가 있으면 첫 경고)의 첫 줄을 `detail` 로 `held refused` 다.
- phase 01 의 `boardOp`, `itemSteps` 를 쓴다.

## 의도 메모

- 계획 함수는 잠금 안에서 받은 보드의 그 항목이 판정에 쓴 사실과 같은지만 본다. 연결은 `linesRev(item)` 이 판정 때 값과 같은지, 재설계는 `pr-rows-design` 칸이 판정 때 값과 같은지다. 다르면 `{ refuse: { kind: 'retry-later' } }` 이고 지금의 지문 거절과 같은 stderr 줄을 낸다(설계 "지문 거절이던 다시 판정은 retry-later").
- 항목이 없으면 동작을 그대로 넘겨 저장소가 `no-item`("항목이 없다: <id>")으로 거절하게 한다. 지금처럼 `held refused` 가 된다.
- 단계 목록은 그 틱에 읽은 항목(`items`)으로 `itemSteps` 를 부른다. 판정 기준 줄과 지문 기준 줄이 같은 항목에서 나오므로, 그 사이 바뀐 보드는 계획 함수가 `retry-later` 로 받는다.
- `held refused` 의 `detail` 은 지금처럼 경고 글이 있으면 첫 경고, 없으면 거절 글의 첫 줄이다. 잠금 시간 초과 글의 "파일 잠금을" 은 board.ts 와 같게 "보드 잠금을" 으로 바꾼다.

## 작업 항목

### 1. `board-follow.ts` 의 쓰기

- `export function linkPlan(id: string, op: BoardOp, rev: string): PurePlan` 와 `export function redesignPlan(id: string, op: BoardOp, applied: string): PurePlan` 를 둔다(위 의도 메모의 판정).
- 두 쓰기 자리를 `transact(board, plan)` 로 바꾸고, 결과로 위 갈래를 정한다. 성공의 `rowChangeLines` 는 `outcomes` 의 `value` 를 JSON 글로 넘긴다.
- 파일 안 `stepsOf(board, id)` 를 지우고 `itemSteps(item)` 을 쓴다. `BOARD_BIN`, `boardSteps`, `run`, `scriptCommand` import 를 지운다. 머리 주석 5단계의 `(feature-advance --auto link:<PR> --if-rev)` 를 계획 함수 설명으로 고친다.

### 2. 이 phase 를 검증하는 `skills/orch/tests/board-follow.spec.ts`

- 기존 사례는 고치지 않고 통과해야 한다(연결, 보류, 재설계 줄 생성).
- 새 사례: `linkPlan` 에 판정 뒤 줄이 바뀐 보드를 주면 `retry-later` 거절이고, 같은 보드면 동작 하나를 돌려준다. `redesignPlan` 도 `pr-rows-design` 이 바뀌면 `retry-later` 다.
- 새 사례: 계획 함수의 거절 글이 `held refused` 의 detail 로 나간다. 항목이 없으면 `항목이 없다: <id>` 다. 잠금 시간 초과(다른 잠금을 잡아 두고 `BOARD_LOCK_WAIT_MS` 가 아닌 transact 의 `waitMs` 를 짧게 준다)는 detail 이 `보드 잠금을` 으로 시작한다. 이를 위해 대기 시간은 `followTick` 옵션 `lockWaitMs`(기본 5000)로 받는다.
- 새 사례: `followTick` 가 board.ts 를 띄우지 않는다. `BOARD_BIN` 을 없는 경로로 두어도 연결이 끝난다.

## 검증

```bash
node scripts/run-tests.ts skills/orch/tests/board-follow.spec.ts skills/orch/tests/orch-loop-step-ready.spec.ts
node scripts/run-tests.ts --changed
```

## 변경 파일

| 파일 | 변경 |
|---|---|
| `skills/orch/scripts/board/board-follow.ts` | 수정 |
| `skills/orch/tests/board-follow.spec.ts` | 수정 |
