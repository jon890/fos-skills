# Phase 04. 되돌리기와 보이기

**Execution profile**: deep

## 목표

기록 번호로 그 기록이 넣은 체크만 빼고, 바꾼 기록을 명령에 보인다. 회차의 실패 이유를 바르게 적는다.

**범위 외**: 이슈를 다시 여는 일은 다음 PR 이 한다.

## 컨텍스트

되돌리기는 phase 03 의 쓰기와 확인을 그대로 쓴다. 사람이 부르는 명령이라 새로 고침의 시간당 상한에 세지 않는다. worker 로 확인됐을 때만 거절한다.

**요구사항**: REQ3, REQ9

**근거 문서**: `docs/features/board/board-refresh/design.md` 의 "되돌리기"

## 의도 메모

- 그 기록 뒤에 사람이 체크를 뺐다가 다시 넣었으면 사람의 체크라 건드리지 않는다.

## 작업 항목

### 1. `skills/orch/scripts/board/board-conditions.ts`

`undo <기록 번호>` 를 더한다. 설정을 끄거나 답이 없어도 되고, 다른 인스턴스가 맡았으면 거절한다. 글이 바뀐 조건은 건드리지 않고 알린다. 끊긴 쓰기의 기록에 부르면 사람의 글과 남은 맡음 댓글을 먼저 정리한다. 중간에 멈추면 같은 명령이 남은 것만 한다.

### 2. `skills/orch/scripts/board/board-refresh.ts`

`--show` 에 바꾼 기록을 보인다. Orca 가 알림을 거절한 실패는 회차의 시한이 남았으면 시간이 모자랐다고 적지 않는다.

### 3. `skills/orch/scripts/lib/github/refresh-budget.ts`

시간당 상한을 보지 않는 선택 인자만 더한다. 실제 남은 한도와 중단 표시는 그대로 지킨다. 상한 값과 예약 순서, 기존 호출은 바꾸지 않는다.

### 4. 문서와 변경 이력

설계의 구현 상태와 실측, 이슈 추적 설계의 체크 문단, 도움말, 변경 이력 조각을 고친다.

### 5. 테스트

`skills/orch/scripts/lib/board/issue-undo.spec.ts` 에서 되돌린 뒤 다음 회차가 다시 넣지 않는지, 보내기 전에 끊긴 되돌리기를 같은 명령이 마치는지 본다.

## 검증

```bash
node scripts/run-tests.ts skills/orch/scripts/lib/board/issue-undo.spec.ts skills/orch/scripts/lib/board/refresh-summary.spec.ts
node scripts/run-tests.ts --tsc-only
node scripts/docs/render-schema-index.ts --check
```

## 변경 파일

| 파일 | 변경 |
|---|---|
| `skills/orch/scripts/board/board-conditions.ts` | 수정 |
| `skills/orch/scripts/board/board-refresh.ts` | 수정 |
| `skills/orch/scripts/lib/board/issue-check.ts` | 수정 |
| `skills/orch/scripts/lib/github/refresh-budget.ts` | 수정 (시간당 상한에 세지 않는 선택 인자) |
| `skills/orch/scripts/lib/github/refresh-budget.spec.ts` | 수정 |
| `skills/orch/scripts/lib/board/issue-undo.spec.ts` | 신규 |
| `skills/orch/scripts/lib/board/refresh-summary.spec.ts` | 수정 |
| `skills/orch/scripts/lib/help/board.ts` | 수정 |
| `skills/orch/changes/board-conditions-check.minor.md` | 신규 |
| `docs/features/board/board-refresh/design.md` | 수정 |
| `docs/features/orch/issue-tracking/design.md` | 수정 |
| `docs/features/orch/issue-tracking/spec.md` | 수정 (맡음 규칙의 짧은 맡음) |
| `docs/features/orch/multi-mac/design.md` | 수정 (맡음 댓글의 칸) |
| `skills/orch/scripts/lib/github/refresh-budget.schema.ts` | 수정 |
| `skills/orch/scripts/lib/board/issue-check.schema.ts` | 수정 |
| `skills/orch/scripts/lib/board/issue-compare.spec.ts` | 수정 |
| `skills/orch/tests/helpers/conditions-world.ts` | 수정 |
