# Phase 02. 창 전용 스크립트와 요약 조회

**Execution profile**: standard

## 목표

창이 새로 고침 회차를 돌리고 요약 파일을 읽을 수 있게 한다.

**범위 외**: 창의 단추와 줄. `skills/orch/scripts/lib/board/` 와 `skills/orch/scripts/board/` 는 고치지 않는다.

## 컨텍스트

`skills/orch/scripts/board/board-refresh.ts` 의 `main(["--repo", DIR, "--json"])` 은 worker 와 메인 확인(50초)을 거쳐 회차(30초)를 돌고, `skipped` 가 든 결과를 한 줄 JSON 으로 낸다. 확인에서 거절하면 요약 파일을 쓰지 않고 이유를 stderr 에 낸다. 겹친 회차면 `skipped` 가 `겹친 회차` 다.
요약의 형식은 `skills/orch/scripts/lib/board/refresh-summary.schema.ts` 다. 훅은 Node 내장 모듈을 불러올 수 없어 경로만 프로세스로 받는다. `skills/orch/scripts/lib/board-queries/board-approval-view.ts` 와 `board-approvals.ts` 가 같은 방식이다.

**요구사항**: REQ10

**근거 문서**: `docs/features/board/board-refresh/spec.md`, `docs/features/board/board-refresh/design.md`

## 의도 메모

- 회차의 출력 글을 창이 해석하지 않는다. 스크립트가 결과를 `{ own, summary, reason }` 한 줄로 바꾼다. `own` 은 이 실행이 회차를 돌렸는지다.
- `handOverStatePath` 를 쓰는 파일은 `skills/orch/scripts/lib/state-layout.spec.ts` 의 허용 목록에 있어야 한다.

## 작업 항목

### 1. `skills/orch/scripts/lib/board-queries/board-refresh-summary.ts`

`boardSummaryPath(repo)` 와, 그 경로를 한 줄로 내는 `main(argv)`.

### 2. `skills/orch/scripts/lib/board-queries/board-refresh-view.ts`

`boardSummaryReader(ask, files)`. 돌려준 함수는 `{ summary }`, 기록이 없으면 `{ missing: true }`, 읽지 못했거나 형식이 틀리면 `{ error }` 를 준다. 있던 파일이 없어지면 경로를 바로 다시 묻고, 처음부터 없으면 열두 번에 한 번 묻는다. 시각이 날짜가 아니거나 수가 0 이상의 정수가 아니면 형식이 틀린 것이다.

### 3. `extensions/work-board/bin/refresh.ts`

`--repo DIR` 을 받아 회차를 돌고 위 한 줄을 낸다. 회차를 시작하지 못했거나 요약을 읽지 못하면 `reason` 에 이유를 넣는다.

### 4. 테스트

- `board-refresh-view.spec.ts`: 없음, 깨진 JSON, 틀린 형식, 읽기 오류, 옮겨진 경로.
- `extensions/work-board/tests/refresh-bin.spec.ts`: 끝난 회차, 겹친 회차, 거절, 시한, 오류로 끝난 회차, 사용법 오류.

## 검증

```bash
node --test skills/orch/scripts/lib/board-queries/board-refresh-view.spec.ts extensions/work-board/tests/refresh-bin.spec.ts skills/orch/scripts/lib/state-layout.spec.ts
```

## 변경 파일

| 파일 | 변경 |
|---|---|
| `skills/orch/scripts/lib/board-queries/board-refresh-summary.ts` | 신규 |
| `skills/orch/scripts/lib/board-queries/board-refresh-view.ts` | 신규 |
| `skills/orch/scripts/lib/board-queries/board-refresh-view.spec.ts` | 신규 |
| `skills/orch/scripts/lib/state-layout.spec.ts` | 수정 (경로를 넘기는 파일 목록에 한 줄) |
| `extensions/work-board/bin/refresh.ts` | 신규 |
| `extensions/work-board/tests/refresh-bin.spec.ts` | 신규 |
