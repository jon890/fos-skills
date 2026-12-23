# Phase 03. 옮길 조건과 잠금

**Execution profile**: deep

## 목표

옛 버전이 상태를 쓸 수 있거나 다른 일이 상태를 쥔 동안에는 옮기지 않는다. 하나라도 확인하지 못하면 미룬다.

**범위 외**: 부르는 때와 알림(phase 4).

## 컨텍스트

**요구사항**: REQ4, REQ5, REQ6

**근거 문서**: `docs/features/orch/state-layout/design.md` 의 "옮길 조건" 과 "잠금 순서", `docs/features/orch/state-layout/state-paths.md` 의 "구간보다 오래 쥐는 잠금"

## 의도 메모

- 두 배치를 아는 첫 버전은 0.677.0 이다.
- `node` 나 셸이 감싼 `codex` 는 직접 띄운 세션이 있을 때 세지 않는다. 직접 실행한 `claude` 가 띄운 `codex` 는 둘 다 센다.
- `--repo` 를 알 수 없는 머지 큐 프로세스는 이 저장소의 것으로 보고 미룬다.

## 작업 항목

### 1. `skills/orch/scripts/lib/state-move-check.ts`

- 프로세스 표 하나로 세션 버전, 옛 플러그인 폴더, 머지 큐와 마무리를 본다. 표시를 쓴 시각보다 프로세스가 늦게 시작했으면 표시가 없는 것으로 본다.
- 다시 보는 잠금의 종류마다 쥔 프로세스가 살아 있는지 본다.
- `cleanup.data_ext` 와 `hold.json` 을 본다.
- `takeover.lock`, `loop-runs.lock`, `loop.lock`, `merge-queue.lock` 을 차례로 한 번씩 잡고, 옮긴 뒤 놓는다.

### 2. `skills/orch/scripts/lib/state-move-check.spec.ts`

설계의 "확인할 예외" 가운데 REQ4, REQ5, REQ6 의 조건 줄마다 하나씩 본다. 잠금은 종류마다 본다.

## 검증

```bash
node --test skills/orch/scripts/lib/state-move-check.spec.ts
npx tsc --noEmit
```

## 변경 파일

| 파일 | 변경 |
|---|---|
| `skills/orch/scripts/lib/state-move-check.ts` | 신규 |
| `skills/orch/scripts/lib/state-move-check.spec.ts` | 신규 |
