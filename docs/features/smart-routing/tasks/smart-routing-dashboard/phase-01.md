# Phase 01. 화면이 읽을 처리 로그 시각과 로컬 테스트, 한도 멈춤 기록

**Execution profile**: standard

## 목표

실측 기록에 처리 로그 시각(`events`)과 머지까지 사용자 대기(`minutes_waiting_user_to_end`)를 남기고, 무거운 검사 실행과 한도 멈춤을 상태 파일에 한 줄씩 남긴다. 처리 로그 탭과 진단 탭이 이 기록을 읽는다.

**범위 외**: 기록을 읽어 화면 값을 계산하는 일(phase 02 이후).

## 컨텍스트

**요구사항**: REQ13, REQ14

**근거 문서**: `docs/features/smart-routing/design.md` 의 "실측 기록 칸", "새 상태 파일", `docs/features/smart-routing/spec.md` DECISION37

- `skills/orch/scripts/lib/routing-log.ts` 의 `messages()` 가 이미 질문과 답, 준비 보고를 읽고 `collect()` 의 CI 조회가 실행마다 판정을 읽는다. 같은 값에서 시각을 모은다.
- `skills/orch/scripts/slot/heavy-slot.ts` 는 `HEAVY_SLOT_HELD` 가 있으면 대기열을 건너뛴다. 그 경우는 쓰지 않는다.
- `skills/orch/scripts/loop/steps/stalls.ts` 는 `sendNotice('WORKER-LIMITED', ...)` 를 dispatch 마다 한 번 쓴다.

## 의도 메모

- 기록 쓰기 실패는 원래 동작을 막지 않는다. 한 줄 경고만 남긴다(design "실패와 일관성").
- `minutes_waiting_user_to_end` 는 준비 뒤의 질문도 넣고 머지나 닫힘까지 잰다. 답이 없는 질문이 있으면 null 이다.

## 작업 항목

### 1. `skills/orch/scripts/lib/routing-log.ts`

- `RoutingRecord` 에 `events?: { ready_at: string | null; questions: Array<{ at: string; answered_at: string | null }>; ci: Array<{ at: string; conclusion: string | null }> } | null` 와 `minutes_waiting_user_to_end?: number | null` 을 더한다.
- `messages()` 가 질문 시각과 첫 답 시각, 준비 시각, 머지까지 대기(겹친 구간 한 번)를 함께 낸다. CI 조회는 실행마다 `{at: created_at, conclusion}` 을 모은다. 읽지 못한 묶음은 null 이다.
- 진행 중인 작업용으로 `liveEvents(rows)` 를 내보낸다. dispatch 메일함을 읽어 같은 꼴(질문, 준비)을 만든다.

### 2. `skills/orch/scripts/slot/heavy-slot.ts`

실행을 마칠 때 그 워크트리 저장소의 `state/local-checks.jsonl` 에 `{at, worktree, branch, ran_sec, waited_sec, code}` 한 줄을 더한다. `HEAVY_SLOT_HELD` 중첩 실행은 쓰지 않는다. 쓰기 실패는 `LOCAL-CHECKS-FAIL` 한 줄이다.

### 3. `skills/orch/scripts/loop/steps/stalls.ts`

`WORKER-LIMITED` 를 보낸 뒤 `state/limit-stops.jsonl` 에 `{at, dispatch, provider}` 한 줄을 더한다. 실패는 `LIMIT-STOPS-FAIL` 한 줄이다.

### 4. 문서

`docs/data-schema.md` 의 orch 루트 파일 표에 두 상태 파일을, `docs/features/orch-routing/spec.md` 의 기록 항목 표에 두 칸을, `skills/orch/references/heavy-checks.md` 에 실행 기록이 남는다는 줄을 더한다.

### 5. 테스트

- `skills/orch/tests/lib-routing-log.spec.ts`: 질문 하나와 답, 준비, 준비 뒤 질문이 있는 메일함에서 `events` 와 `minutes_waiting_user_to_end` 를 본다. 답 없는 질문이면 null 이다.
- `skills/orch/tests/heavy-slot.spec.ts`: 실행 한 번에 한 줄, 중첩 실행에는 줄이 없다.
- `skills/orch/tests/orch-loop-stall.spec.ts`: 한도 알림 때 `limit-stops.jsonl` 에 한 줄이 남는다.

## 검증

```bash
node --test skills/orch/tests/lib-routing-log.spec.ts skills/orch/tests/heavy-slot.spec.ts skills/orch/tests/orch-loop-stall.spec.ts
```

## 변경 파일

| 파일 | 변경 |
|---|---|
| `skills/orch/scripts/lib/routing-log.ts` | 수정 |
| `skills/orch/scripts/slot/heavy-slot.ts` | 수정 |
| `skills/orch/scripts/loop/steps/stalls.ts` | 수정 |
| `skills/orch/tests/lib-routing-log.spec.ts` | 수정 |
| `skills/orch/tests/heavy-slot.spec.ts` | 수정 |
| `skills/orch/tests/orch-loop-stall.spec.ts` | 수정 |
| `docs/data-schema.md` | 수정 |
| `docs/features/orch-routing/spec.md` | 수정 |
| `skills/orch/references/heavy-checks.md` | 수정 |
