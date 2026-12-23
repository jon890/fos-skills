# Phase 04. 상주 루프와 명령

**Execution profile**: standard

## 목표

상주 루프가 쉬는 틈에 스스로 옮기고 결과를 알린다. 사용자는 명령으로 상태를 보고, 되돌리고, 다시 켠다.

**범위 외**: 문서와 양식의 경로(phase 5).

## 컨텍스트

**요구사항**: REQ1, REQ2, REQ6, REQ7

**근거 문서**: `docs/features/orch/state-layout/design.md` 의 "책임과 경계" 와 "검증 전략"

## 의도 메모

- 결과를 알리지 못하면 `last.json` 에 남아 다음 틱이 다시 보낸다. 이어 한 명령이 루프가 아니어도 루프가 나중에 알린다.
- 상태 폴더를 옮기는 명령은 상주 루프가 멈춘 뒤에만 되므로 따로 확인을 묻지 않는다.

## 작업 항목

### 1. `skills/orch/scripts/loop/state-move-tick.ts`, `skills/orch/scripts/loop/lifecycle.ts`

- 느린 틱이 없고 스스로 다시 뜰 일이 없을 때 부른다. 생존 타이머를 멈추고, 로그는 끝난 뒤 쓴다.
- 옛 루프 알림을 먼저 넘긴다. `ORCH_DIR` 을 쓰면 기본 `.orch` 도 따로 옮긴다.
- 24시간 넘게 못 옮기면 이유와 다시 열 세션을 하루 한 번 알린다.

### 2. `skills/orch/scripts/loop/steps/heavy-slot.ts`

저장소의 옛 `heavy-slot` 폴더를 읽지 않는다.

### 3. `skills/orch/scripts/paths/orch_paths.ts`, `skills/orch/scripts/lib/help/tools.ts`, `skills/orch/scripts/lib/commands.ts`, `skills/orch/scripts/lib/help/notices.ts`

`orch paths layout`, `orch paths layout revert`, `orch paths layout enable` 과 알림의 할 일.

### 4. `skills/orch/scripts/loop/state-move-tick.spec.ts`, `skills/orch/scripts/paths/orch_paths.spec.ts`

옮긴 뒤 알림, 하루 한 번 알림, 두 루트, 되돌리기 거절, 되돌린 뒤 자동으로 옮기지 않는지, 다시 켜기.

## 검증

```bash
node --test skills/orch/scripts/loop/state-move-tick.spec.ts skills/orch/scripts/paths/orch_paths.spec.ts
npx tsc --noEmit
```

## 변경 파일

| 파일 | 변경 |
|---|---|
| `skills/orch/scripts/loop/state-move-tick.ts` | 신규 |
| `skills/orch/scripts/loop/state-move-tick.spec.ts` | 신규 |
| `skills/orch/scripts/loop/lifecycle.ts` | 수정 |
| `skills/orch/scripts/loop/steps/heavy-slot.ts` | 수정 |
| `skills/orch/scripts/paths/orch_paths.ts` | 수정 |
| `skills/orch/scripts/paths/orch_paths.spec.ts` | 신규 |
| `skills/orch/scripts/lib/help/tools.ts` | 수정 |
| `skills/orch/scripts/lib/help/notices.ts` | 수정 |
| `skills/orch/scripts/lib/commands.ts` | 수정 |
