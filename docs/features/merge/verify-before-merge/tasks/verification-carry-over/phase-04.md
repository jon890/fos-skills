# Phase 04. 큐가 기준 브랜치를 합치고 이어 쓴다

**Execution profile**: deep

## 목표

기준 브랜치만 합치면 이어 쓸 PR 을 큐가 멈추지 않고 합친 뒤 새 CI 로 머지한다.

**범위 외**: 상주 루프의 자동 최신화 설정(`pipeline.refresh_slots`).

## 컨텍스트

차례를 시작할 때 `skills/orch/scripts/queue/steps/merge.ts` 의 `startPr` 가 `refuseMergeHold` 로 검증 보류를 먼저 확인한다. 기준 브랜치는 `queue/steps/update.ts` 의 `bringUpToDate` 가 `mergeBaseOnce` 로 합친다. 앞지르기와 넘겨받은 PR 은 quick 방식이라 합치지 않고 제 차례로 미룬다.
루프의 `loop/steps/verification.ts` 는 `verification-stale` 이 아닌 이유를 확인 실패로 적는다.

**요구사항**: REQ11

**근거 문서**: `docs/features/merge/verify-before-merge/design.md`

## 의도 메모

- 머지 직전의 물음은 합치기 전 상태를 알림으로 바꾸지 않는다. 기준 브랜치가 그 사이 움직였으면 처음부터 다시 판정한다.
- 체크 없는 HEAD 를 허용한 저장소에서도 합친 HEAD 의 CI 가 붙기를 기다린다. 미룬 뒤 PR 을 다시 읽어도 남도록 합친 HEAD 를 `StepState` 에 둔다.
- 다시 돈 횟수는 `readyOnce` 의 `moved` 와 `judgeOnce` 의 `judged` 에 센다. `bringUpToDate` 의 `rounds` 는 호출마다 0 이라 상한이 되지 않는다.

## 작업 항목

### 1. 차례 시작, 최신화, 머지 직전 재판정

설정이 꺼진 저장소에서는 더 묻지 않는다. 이어 쓴 이유는 큐 출력과 `merge` 사건의 `carried` 에 적는다.

### 2. 루프의 보류 알림

합치면 이어 쓸 PR 을 확인 실패로 적지 않는다.

### 3. 이 phase 를 검증하는 `skills/orch/scripts/queue/steps/carry.spec.ts`

큐가 합친 뒤 머지, 합친 HEAD 의 CI 실패, 합친 뒤 붙은 라벨, 머지 직전에 겹친 기준 브랜치, 넘겨받은 PR, 설정이 없는 저장소를 본다.

## 검증

```bash
node scripts/run-tests.ts skills/orch/scripts/queue/steps/carry.spec.ts skills/orch/scripts/queue/merge-queue.spec.ts skills/orch/scripts/loop/steps/verification.spec.ts
node scripts/run-tests.ts --tsc-only
```

## 변경 파일

| 파일 | 변경 |
|---|---|
| `skills/orch/scripts/queue/steps/model.ts` | 수정 |
| `skills/orch/scripts/queue/steps/gate.ts` | 수정 |
| `skills/orch/scripts/queue/steps/checks.ts` | 수정 |
| `skills/orch/scripts/queue/steps/update.ts` | 수정 |
| `skills/orch/scripts/queue/steps/merge.ts` | 수정 |
| `skills/orch/scripts/queue/steps/carry.spec.ts` | 신규 |
| `skills/orch/scripts/queue/merge_queue.ts` | 수정 (머리 주석) |
| `skills/orch/scripts/core/verification.ts` | 수정 |
| `skills/orch/scripts/loop/steps/verification.ts` | 수정 |
| `skills/orch/scripts/loop/steps/verification.spec.ts` | 수정 |
