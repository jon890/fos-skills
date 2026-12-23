# Phase 01. 기록, 설정, 시작 판단

**Execution profile**: standard

## 목표

클라우드 작업의 기록과 맥 전체 동시 수, 계정 한도, 저장소 허용을 판단하는 모듈을 만든다. 뒤 phase 가 모두 이 판단을 쓴다.

**범위 외**: 지시서 검사, 실제 시작, 루프 추적은 뒤 phase 가 맡는다.

## 컨텍스트

- 상태 파일은 `lib/state-layout.ts` 의 `stateFile`, `readState`, `writeState` 로만 다룬다. 콜백은 동기다.
- 계정 한도는 `lib/accounts/claude-limits.ts` 의 `readClaudeLimits` 로 읽는다. 30분이 지난 값과 읽기 실패는 모름이고, 모르면 시작하지 않는다.
- 저장소 허용은 `core/issue-text.ts` 의 `repoAllowed` 로 본다. github.com 이 아니면 거절한다.
- 코드 경로는 따로 적지 않으면 `skills/orch/scripts/` 기준이다.

**요구사항**: REQ3, REQ7

**근거 문서**: `docs/features/orch/cloud-session-launch/spec.md`, `docs/features/orch/cloud-session-launch/design.md`

## 의도 메모

- 맥 공용 기록을 따로 두지 않는다. 머신 폴더에는 orch 루트를 가리키는 줄만 두고 수는 각 기록에서 센다.
- `reserveWorker` 의 반환값에 칸을 더하지 않는다. 대기 항목의 `lastTry` 로 그대로 저장돼 꺼 둔 저장소의 파일이 달라진다. 모자란 자원은 새 함수가 낸다.

## 작업 항목

### 1. 기록 모듈

`lib/cloud/records.ts` 에 기록 형식, 상태 전이, 읽기와 잠금 쓰기를 둔다. 읽지 못하면 빈 값으로 보지 않고 던진다. `STATE_FOLDERS.workers` 에 `cloud-sessions.json` 을 더한다.

### 2. 설정

저장소 설정 `cloud.enabled` 와 머신 설정 `cloud.account`, `cloud.max`, `cloud.weekly_limit`, `cloud.deadline_min` 을 더한다. 허용하지 않는 저장소에서 `cloud.enabled` 를 켜면 설정 명령이 거절한다.

### 3. 시작 판단

`lib/cloud/gate.ts` 에 켜짐, 저장소 허용, 동시 수, 한도 판단을 둔다. `lib/machine/machine-capacity.ts` 에 모자란 자원을 내는 `shortResource` 를 더한다.

### 4. 테스트 `skills/orch/scripts/lib/cloud/records.spec.ts`, `skills/orch/scripts/lib/cloud/gate.spec.ts`, `skills/orch/scripts/core/config-schema.spec.ts`

상태 전이, 깨진 기록, 두 저장소의 동시 수, 없어진 저장소, 5시간과 주간 한도, 모델별 주간 한도와 그 값이 없는 모델, 허용하지 않는 저장소를 확인한다.

## 검증

```bash
node scripts/run-tests.ts skills/orch/scripts/lib/cloud/records.spec.ts skills/orch/scripts/lib/cloud/gate.spec.ts skills/orch/scripts/core/config-schema.spec.ts
node scripts/run-tests.ts --tsc-only
npx -y oxlint@1.97.0 --deny-warnings
npx -y oxfmt@0.82.0 --check
```

모두 종료 코드 0 이다.

## 변경 파일

| 파일 | 변경 |
|---|---|
| `skills/orch/scripts/lib/cloud/records.ts` | 신규 |
| `skills/orch/scripts/lib/cloud/records.spec.ts` | 신규 |
| `skills/orch/scripts/lib/cloud/gate.ts` | 신규 |
| `skills/orch/scripts/lib/cloud/gate.spec.ts` | 신규 |
| `skills/orch/scripts/lib/state-layout.ts` | 수정 |
| `skills/orch/scripts/core/config-keys.ts` | 수정 |
| `skills/orch/scripts/core/machine-config.ts` | 수정 |
| `skills/orch/scripts/lib/machine/machine-config.ts` | 수정 |
| `skills/orch/scripts/lib/machine/machine-capacity.ts` | 수정 |
| `skills/orch/scripts/core/config.ts` | 수정 |
| `skills/orch/scripts/core/config-schema.ts` | 수정 |
| `skills/orch/scripts/core/config-schema.spec.ts` | 수정 |
| `skills/orch/scripts/config/orch-config.ts` | 수정 |
| `skills/orch/scripts/lib/accounts/worker-account.ts` | 수정 |
