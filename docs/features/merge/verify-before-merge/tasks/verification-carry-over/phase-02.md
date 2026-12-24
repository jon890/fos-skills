# Phase 02. 설정 키 queue.verification_carry_over

**Execution profile**: standard

## 목표

저장소가 앞 통과를 이어 쓸지, 다시 검증할 경로와 라벨이 무엇인지 적는 설정을 받는다.

**범위 외**: 판정. 이 phase 뒤에도 머지 판정의 답은 그대로다.

## 컨텍스트

키의 꼴과 설명은 `skills/orch/scripts/core/config-keys.ts` 의 QUEUE 표, 긴 설명은 `core/config-details.ts`, 엄격한 검사는 `core/config-schema.ts` 가 갖는다. 가장 비슷한 키는 `required_rules` 다.
다른 PR 이 `core/config-schema.ts` 에 새 키 하나를 더하는 중이다. 충돌하면 두 키를 모두 남긴다.

**요구사항**: REQ11

**근거 문서**: `docs/features/merge/verify-before-merge/spec.md` 의 DECISION23

## 의도 메모

- 값은 `{ enabled, reverify_paths, reverify_labels }` 다. `enabled` 가 true 인데 `reverify_paths` 가 없거나 비면 거절한다. 기본 경로를 추측해 채우지 않는다.
- 라벨은 선택이다. 비교할 때 대소문자를 가리지 않는다. GitHub 라벨 이름이 대소문자를 구분하지 않기 때문이다.

## 작업 항목

### 1. 키 정의, 검사, 설명

QUEUE 표, 스키마, 긴 설명, `QUEUE_READINESS_KEYS` 에 키를 더한다. 읽기 함수는 `core/queue-settings.ts` 의 `verificationCarryOverOf` 다. 끄거나 없으면 null 이다.

### 2. 이 phase 를 검증하는 `skills/orch/scripts/core/verification-carry-over.spec.ts`

경로 없이 켠 설정, 빈 목록, 모르는 하위 키, 참거짓이 아닌 값을 거절하고 끈 설정과 없는 설정이 null 인지 본다. 설정 표본과 설명 픽스처를 고친다.

## 검증

```bash
node scripts/run-tests.ts skills/orch/scripts/core/verification-carry-over.spec.ts skills/orch/scripts/core/config-schema.spec.ts skills/orch/scripts/core/config-zone-queue-readers.spec.ts skills/orch/scripts/lib/config-schema-readers.spec.ts
node scripts/run-tests.ts --tsc-only
```

## 변경 파일

| 파일 | 변경 |
|---|---|
| `skills/orch/scripts/core/config-keys.ts` | 수정 |
| `skills/orch/scripts/core/config-schema.ts` | 수정 |
| `skills/orch/scripts/core/config-details.ts` | 수정 |
| `skills/orch/scripts/core/config.ts` | 수정 |
| `skills/orch/scripts/core/queue-settings.ts` | 수정 |
| `skills/orch/scripts/core/verification-carry-over.spec.ts` | 신규 |
| `skills/orch/tests/fixtures/config-samples.ts` | 수정 |
| `skills/orch/tests/fixtures/config-zone-pr5-docs.json` | 수정 |
