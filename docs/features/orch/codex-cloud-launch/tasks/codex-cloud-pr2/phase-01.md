# Phase 01. Codex 클라우드의 대상 확장과 클라우드 전용 대기

**Execution profile**: standard

## 목표

구현 단계 지시서와 `cloud: only` 지시서를 Codex 클라우드의 대상으로 받고, 전용 작업의 대기와 거절을 나눈다.

**범위 외**: 보낼 본문과 원격 기준 커밋의 문서 확인(phase 02), 실행 결과와 PR(phase 03). `lib/accounts/codex-cap.ts` 는 다른 작업이 고치므로 건드리지 않는다.

## 컨텍스트

Claude 클라우드의 `cloud: only` 처리(`lib/launch/launch-queue.ts` 의 `markOnly`, `lib/cloud/dispatch.ts` 의 `onlyAgain`)는 제공자와 상관없이 돈다. Codex 를 막는 곳은 `cloudSpecProblems`, `onlyRefusal`, `cloudWish` 셋이다.

**요구사항**: REQ1, REQ2

**근거 문서**: `docs/features/orch/codex-cloud-launch/spec.md`, `docs/features/orch/codex-cloud-launch/design.md`

## 의도 메모

- 기다리면 풀리는 이유(자리, 사용량, 사용량과 계정 목록의 읽기 실패)에는 `fix` 를 두지 않는다. 사람이 고칠 이유(설정이 꺼짐, 맥 설정의 환경과 계정 누락, 없는 계정, 잘못된 설정 파일)에만 `fix` 를 둔다.
- `cloud: only` 는 맥에서 띄우지 않으므로, 맥의 Codex 한도로 실행 담당을 바꾼 결과를 적용하지 않고 지시서의 제공자를 유지한다. 그러지 않으면 대기 항목이 띄우기를 끝없이 다시 거친다.
- `codexEnabled` 는 `records.ts` 로 옮긴다. `gate.ts` 가 `records.ts` 를 불러오므로 반대 방향 import 는 순환이 된다.

## 작업 항목

### 1. `lib/cloud/gate.ts`, `lib/cloud/records.ts`

- `cloudSpecProblems` 의 Codex 분기는 `push` 허락만 더 본다.
- 계정과 환경 확인을 함수 하나로 뽑아 `codexRoom` 과 `cloudOnlyProblem` 이 함께 쓴다. 고칠 이유에는 `fix` 를 붙인다.
- `onlyRefusal` 은 Codex 일 때 `cloud.codex.enabled` 와 맥 설정 `cloud.codex.repos` 를 보고, Claude 계정은 보지 않는다.

### 2. `worker/launch-worker.ts`

- `cloudWish` 는 Codex 가 꺼진 저장소만 뺀다. `cloud: only` 는 `changedAgent` 로 보지 않는다.

### 3. `lib/cloud/codex-run.ts`

종료 코드 2 이고 출력 없이 `error: unexpected argument` 로 시작하면 요청 전 거절이라 `failCloud` 로 끝낸다.

### 4. 테스트

`lib/cloud/gate.spec.ts` 에서 대상 판정, 대기와 거절의 구분을, `lib/cloud/dispatch.spec.ts` 에서 상한에 이른 전용 작업, 세션 없는 실패의 재시도 횟수, 세션 유무를 모르는 실패를, `worker/launch-worker-cloud.spec.ts` 에서 맥 한도와 전용 작업을 확인한다.

## 검증

```bash
node scripts/run-tests.ts skills/orch/scripts/lib/cloud/gate.spec.ts skills/orch/scripts/lib/cloud/dispatch.spec.ts skills/orch/scripts/worker/launch-worker-cloud.spec.ts
node scripts/run-tests.ts --tsc-only
```

## 변경 파일

| 파일 | 변경 |
|---|---|
| `skills/orch/scripts/lib/cloud/gate.ts` | 수정 |
| `skills/orch/scripts/lib/cloud/records.ts` | 수정 |
| `skills/orch/scripts/worker/launch-worker.ts` | 수정 |
| `skills/orch/scripts/core/config-keys.ts` | 수정 (설정 설명) |
| `skills/orch/scripts/lib/cloud/codex-run.ts` | 수정 |
| `skills/orch/tests/helpers/cloud-world.ts` | 수정 |
| `skills/orch/scripts/lib/cloud/gate.spec.ts` | 수정 |
| `skills/orch/scripts/lib/cloud/dispatch.spec.ts` | 수정 |
| `skills/orch/scripts/worker/launch-worker-cloud.spec.ts` | 수정 |
