# Phase 01. 끊긴 worker 의 워크트리를 정리에서 남긴다

**Execution profile**: standard

## 목표

에이전트 프로세스가 끝나 failed 로 닫힌 worker(`process_exited`)와 브랜치 없는 워크트리의 끊긴 worker 를 정리 도구가 지우지 않게 한다.

**범위 외**: 남은 프로세스 알림(phase 02).

## 컨텍스트

**요구사항**: REQ10

**근거 문서**: `docs/features/machine-load/spec.md`, `docs/features/machine-load/design.md`, `docs/features/cleanup-keep-lost/spec.md`

- 분류는 `skills/orch/scripts/lib/worker-state.ts` 의 `failedKind` 와 `ERROR_DETAILS` 다. `heldDispatch` 가 lost 와 unknown 을 남긴다.
- 정리는 `skills/orch/scripts/cleanup/steps/worktrees.ts` 의 `sweepWorktree` 다. 브랜치가 있는 경로는 `m.ok` 뒤에 `heldDispatch(rows)` 로 남기지만, `!branch` 경로는 부르지 않고 `sweepDetached` 로 가 검증 워크트리를 지운다(2026-12-06 테스트 감사).
- 테스트 감사의 두 번째 시나리오(PR 없음, 앞선 커밋 0, 가장 최근 dispatch 끊김)는 `terminal_missing` 이면 이미 남긴다. 실제 사고는 `process_exited` 라 REQ10 으로 막힌다.

## 의도 메모

- `process_exited` 를 lost 로 옮긴다. unknown 이 아니라 lost 인 이유는 Orca 의 "Agent process lost" 가 이 detail 이고 사람이 끈 것이 아니어서다.
- PR 이 MERGED 인 경로에서는 `process_exited` 를 남기지 않는다. 사람이 터미널을 닫은 것과 구분하지 못해서다(독립 리뷰 2026-12-06, 보드의 `exitedAfterMerge` 와 같은 기준).
- `unsuccessfulEnd` 는 그대로 둔다(지시서 보존 규칙).
- 브랜치 없는 경로의 남김은 `--remove-kept` 로 넘어설 수 있게 브랜치 경로와 같게 둔다.

## 작업 항목

### 1. worker-state.ts

`ERROR_DETAILS` 에서 `process_exited` 를 빼고 `LOST_DETAILS`(`terminal_missing`, `process_exited`)로 lost 를 판정한다. 머리 주석의 "failed 의 이유" 를 고친다.

### 2. cleanup/steps/worktrees.ts

`!branch` 경로에서 `keepLiveDispatch(rows)` 뒤에 `forced` 가 아니면 `heldDispatch(rows)` 를 보고 `남김 <경로>: <heldReason>` 으로 남긴다. 머리 주석의 "남기는 워크트리" 에서 브랜치 없는 워크트리 제외 문장을 고친다.

### 3. 테스트

`skills/orch/tests/cleanup-keep-lost.spec.ts`: 분류 표의 `process_exited` 를 lost 로 고치고, 오류 failed 정리 사례를 `settled` 로 바꾼다. 새 describe "끊긴 worker 의 워크트리(PR 없음, 브랜치 없음)" 에서 워크트리가 디스크에 남았는지 본다.

### 4. 문서

`docs/features/cleanup-keep-lost/spec.md` 범위 밖 줄에 `process_exited` 가 빠진다는 한 줄을 더한다. `skills/orch/changes/` 조각.

## 검증

```bash
node --test skills/orch/tests/cleanup-keep-lost.spec.ts
node scripts/run-tests.ts --changed
```

## 변경 파일

| 파일 | 변경 |
|---|---|
| `skills/orch/scripts/lib/worker-state.ts` | 수정 |
| `skills/orch/scripts/cleanup/steps/worktrees.ts` | 수정 |
| `skills/orch/tests/cleanup-keep-lost.spec.ts` | 수정 |
| `docs/features/cleanup-keep-lost/spec.md` | 수정 |
| `skills/orch/changes/keep-exited-worker.minor.md` | 신규 |
