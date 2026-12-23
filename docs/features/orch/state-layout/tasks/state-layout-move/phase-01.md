# Phase 01. 옮기기가 시작되면 드러날 잠금 문제를 고친다

**Execution profile**: standard

## 목표

상태를 옮기는 동안과 직후에 다른 명령이 필요 없이 오래 기다리지 않게 한다. 옮기기를 켜기 전에 고쳐야 한다.

**범위 외**: 옮기기 자체(phase 2).

## 컨텍스트

**요구사항**: REQ3

**근거 문서**: `docs/features/orch/state-layout/design.md` 의 "상태 구간", `docs/features/orch/state-layout/state-paths.md` 의 "구간보다 오래 쥐는 잠금"

구간을 열지 못해 놓지 못한 잠금은 `skills/orch/scripts/lib/state-layout.ts` 의 `unreleased` 가 기억하고 다음 구간이 놓는다.

## 의도 메모

- 놓지 못한 잠금을 타이머로 놓지 않는다. 동기 코드가 많아 타이머가 돌 때를 정할 수 없다.

## 작업 항목

### 1. `skills/orch/scripts/lib/state-layout.ts`

- `release` 가 한도를 넘긴 루트를 기억하고, 같은 루트의 다음 `release` 는 기다리지 않는다. 구간이 한 번 열리면 기억을 지운다.
- `releaseLeftLocks()` 를 내보낸다. 놓지 못한 잠금이 있는 루트마다 기다리지 않는 구간을 한 번 연다.

### 2. `skills/orch/scripts/lib/github/gh-budget.ts`

`gh/lock` 을 놓을 때 안의 pid 가 자기 것일 때만 지운다.

### 3. `skills/orch/scripts/queue/steps/runtime.ts`

`nap` 이 자기 전과 30초마다 `releaseLeftLocks()` 를 부른다.

### 4. `skills/orch/tests/cli/state-layouts.spec.ts`

남의 `gh/lock` 을 지우지 않는 경우, 잠금 여러 개를 놓아도 한도를 한 번만 기다리는 경우, 대기 중에 잠금을 놓는 경우를 본다.

## 검증

```bash
node --test skills/orch/tests/cli/state-layouts.spec.ts skills/orch/scripts/lib/state-layout.spec.ts
npx tsc --noEmit
```

## 변경 파일

| 파일 | 변경 |
|---|---|
| `skills/orch/scripts/lib/state-layout.ts` | 수정 |
| `skills/orch/scripts/lib/github/gh-budget.ts` | 수정 |
| `skills/orch/scripts/queue/steps/runtime.ts` | 수정 |
| `skills/orch/tests/cli/state-layouts.spec.ts` | 수정 |
