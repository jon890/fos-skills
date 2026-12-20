# Phase 03. 초기 설정, 지시서 검사, 저장소 점검을 새 방식으로 바꾸고 사본 맞추기를 지운다

**Execution profile**: standard

## 목표

사본을 만들거나 틀과 비교하던 코드를 없앤다. 값은 설정에서 읽고 쓴다.

**범위 외**: 띄우기와 후속 지시.

## 컨텍스트

**요구사항**: REQ7

**근거 문서**: `docs/features/common-rules-from-skill/spec.md`, `docs/features/common-rules-from-skill/design.md`

- init 의 쓰기는 `lib/setup/init-apply.ts`, 근거 수집은 `lib/setup/init-evidence.ts`, 판정은 `core/init.ts` 다.
- lint 의 공통 비교는 `spec/spec-lint.ts` 의 `staleCommon` 과 `commonHandoff` 다.

## 의도 메모

- lint 는 경고만 낸다. 막는 판단은 띄우기가 한다. lint 가 막으면 허용할 후속 지시까지 멈춘다.
- 옛 `handoff/` 자리 검사는 정리한 파일에서만 오류다.

## 작업 항목

### 1. init 이 검증 명령과 확인받은 값을 `worker.common` 에 쓴다

저장소 파일은 설계의 "처음 설정하는 저장소" 표대로 다룬다.

### 2. lint 가 저장소 상태, 빠진 값, 이름 문제를 경고로 알린다

### 3. doctor 의 안내를 정리 명령으로 바꾼다

### 4. `sync-common.ts` 의 가져오기를 없애고, 그 파일과 테스트, 명령 표의 행, 비교 전용 함수를 지운다

### 5. 바뀐 동작의 테스트 `skills/orch/scripts/lib/setup/init-apply.spec.ts`, `skills/orch/scripts/spec/spec-lint.spec.ts`

빈 값이 있으면 init 이 저장소 파일을 만들지 않고 다른 설정은 적용하는지, 정리하지 않은 파일과 정리한 파일을 바꾸지 않는지 본다.
`feedback-candidates.spec.ts` 는 지우는 모듈 대신 합치기 함수로 확인한다. `init-apply.ts`, `init-evidence.ts` 는 저장소 파일 대신 설정을 읽어 검증 줄 찾기가 필요 없고, `spec-lint.ts` 의 `duplicateRuleHeads` 는 이름 문제 판정으로 대신한다.

## 검증

```bash
node --test skills/orch/scripts/lib/setup/init-apply.spec.ts skills/orch/scripts/init/init-propose.spec.ts skills/orch/scripts/spec/spec-lint.spec.ts skills/orch/scripts/doctor/orch-doctor.spec.ts skills/orch/scripts/feedback/feedback-candidates.spec.ts
node scripts/run-tests.ts --tsc-only
```

## 변경 파일

| 파일 | 변경 |
|---|---|
| `skills/orch/scripts/lib/setup/init-apply.ts` | 수정 |
| `skills/orch/scripts/lib/setup/init-apply.spec.ts` | 수정 |
| `skills/orch/scripts/lib/setup/init-evidence.ts` | 수정 |
| `skills/orch/scripts/init/orch-init.ts` | 수정 |
| `skills/orch/scripts/init/init-propose.spec.ts` | 수정 |
| `skills/orch/scripts/core/init.ts` | 수정 |
| `skills/orch/scripts/spec/spec-lint.ts` | 수정 |
| `skills/orch/scripts/spec/spec-lint.spec.ts` | 수정 |
| `skills/orch/scripts/doctor/orch-doctor.ts` | 수정 |
| `skills/orch/scripts/doctor/orch-doctor.spec.ts` | 수정 |
| `skills/orch/scripts/lib/spec/common-rules.ts` | 수정 |
| `skills/orch/scripts/lib/commands.ts` | 수정 |
| `skills/orch/scripts/feedback/feedback-candidates.spec.ts` | 수정 |
| `scripts/test-runner/shard-times.json` | 수정 |
| `skills/orch/scripts/spec/sync-common.ts` | 삭제 |
| `skills/orch/scripts/spec/sync-common.spec.ts` | 삭제 |
| `skills/orch/scripts/spec/sync-common-verify.spec.ts` | 삭제 |
