# Phase 01. 짧은 맡음과 맡음 잠금

**Execution profile**: deep

## 목표

새로 고침이 쓰는 동안만 이슈를 맡는 표시를 두고, 같은 컴퓨터의 정식 맡음과 섞이지 않게 한다.

**범위 외**: 짧은 맡음을 실제로 다는 일은 phase 03 이 한다.

## 컨텍스트

맡음 판정과 댓글 형식은 `skills/orch/scripts/lib/distribution/claims.ts` 가 갖는다. 맡음 잠금은 이미 있고 놓음, 넘김, 새 근거 닫기만 잡는다.

**요구사항**: REQ2

**근거 문서**: `docs/features/board/board-refresh/design.md` 의 "맡은 쪽이 없는 이슈"

## 의도 메모

- 부르는 곳마다 잠금을 잡게 하지 않고 맡는 함수가 스스로 잡는다. 새 호출 경로가 생겨도 빠지지 않는다. 부르는 쪽은 저장소의 인계 잠금만 쥐고 있어야 한다. 이미 맡음 잠금을 쥔 채 부르면 스스로를 기다린다.
- 잠금이 비동기라 이슈 붙이기와 인계 받기의 호출 경로도 비동기가 된다.

## 작업 항목

### 1. `skills/orch/scripts/lib/distribution/claims.ts`

- 표시에 짧은 맡음 칸 `short`(기록에 남긴 토큰)를 더한다. 판정 결과에 지금 맡음이 짧은 맡음인지 담는다. 같은 쪽의 정식 맡음이 뒤에 있으면 정식 맡음이다. 넘기는 중에는 짧은 맡음이 받는 맡음이 되지 않는다.
- 상대의 짧은 맡음은 넘김을 받았거나 회신한 근거로 쓰지 않는다.
- 자기 컴퓨터의 짧은 맡음을 맡은 쪽 없음으로 바꾸는 함수를 두고 시작 확인, 놓음, 넘김에 쓴다.
- 맡는 함수는 맡음 잠금을 잡고, 자기 짧은 맡음을 만나면 댓글을 고쳐 정식 맡음으로 바꾼다.

### 2. 부르는 경로

맡음 명령, 이슈 만들기와 붙이기, 인계 받기, 분배, PR 담당 판단, 새 근거 닫기를 새 함수에 맞춘다.

### 3. 테스트

`skills/orch/scripts/lib/distribution/claims-short.spec.ts` 에서 옛 판정으로도 양보하는지, 정식 맡음으로 바꾸는지, 시작, 놓음, 넘김이 거절하는지, 맡음 잠금을 기다리는지 본다.

## 검증

```bash
node scripts/run-tests.ts skills/orch/scripts/lib/distribution/claims-short.spec.ts skills/orch/scripts/lib/distribution/claims.spec.ts skills/orch/scripts/board/handoff-verification.spec.ts skills/orch/scripts/board/handoff-transfer.spec.ts skills/orch/scripts/lib/board/issues.spec.ts skills/orch/scripts/lib/board/issue-evidence.spec.ts skills/orch/scripts/loop/pr-ownership.spec.ts skills/orch/scripts/lib/distribution/distribute-tick-receive.spec.ts
node scripts/run-tests.ts --tsc-only
```

## 변경 파일

| 파일 | 변경 |
|---|---|
| `skills/orch/scripts/lib/distribution/claims.ts` | 수정 |
| `skills/orch/scripts/lib/distribution/claims-short.spec.ts` | 신규 |
| `skills/orch/scripts/lib/distribution/claims.spec.ts` | 수정 |
| `skills/orch/scripts/lib/distribution/distribute.ts` | 수정 (짧은 맡음 구분, 비동기) |
| `skills/orch/scripts/loop/pr-ownership.ts` | 수정 (짧은 맡음 구분) |
| `skills/orch/scripts/board/board-claim.ts` | 수정 |
| `skills/orch/scripts/board/board-handoff.ts` | 수정 (비동기) |
| `skills/orch/scripts/lib/board/issues.ts` | 수정 (비동기) |
| `skills/orch/scripts/lib/board/issue-evidence.ts` | 수정 (짧은 맡음 구분) |
| `skills/orch/scripts/lib/board/issue-conditions.ts` | 수정 (짧은 맡음 구분) |
