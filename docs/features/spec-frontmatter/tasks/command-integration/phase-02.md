# Phase 02. 작업 경로와 CI 재실행 허락 적용

**Execution profile**: standard

## 목표

작업 경로와 CI 재실행 허락 적용을 적용한다.

**범위 외**: 저장소별 적용과 YAML 의무화.

## 컨텍스트

**요구사항**: REQ3, REQ6, REQ7, REQ8

**근거 문서**: `docs/features/spec-frontmatter/spec.md`, `docs/features/spec-frontmatter/design.md`

## 작업 항목

### 1. 시작과 후속 지시에 경로를 안내하고 직접 지정한 출력 위치를 검사한다

### 2. `fb-ci-log.spec.ts`에서 CI 재실행에 명시 허락을 적용하는지 확인한다

### 3. 공용 작성 틀과 작성 안내를 갱신한다

## 검증

종료 코드 0을 확인한다.

```bash
node scripts/run-tests.ts --changed
```

## 변경 파일

| 파일 | 변경 |
| --- | --- |
| `skills/orch/scripts/lib/spec.ts` | 수정 |
| `skills/orch/scripts/lib/spec-frontmatter.ts` | 수정 |
| `skills/orch/scripts/lib/spec-reserve.ts` | 수정 |
| `skills/orch/scripts/lib/spec-targets.ts` | 수정 |
| `skills/orch/scripts/lib/board.ts` | 수정 |
| `skills/orch/scripts/lib/conflicts.ts` | 수정 |
| `skills/orch/scripts/lib/feature-evidence.ts` | 수정 |
| `skills/orch/scripts/lib/review-spec.ts` | 수정 |
| `skills/orch/scripts/lib/worker-spec-copy.ts` | 수정 |
| `skills/orch/scripts/worker/launch-worker.ts` | 수정 |
| `skills/orch/scripts/worker/send-to-worker.ts` | 수정 |
| `skills/orch/scripts/ci/ci-log.ts` | 수정 |
| `skills/orch/scripts/spec/spec-lint.ts` | 수정 |
| `skills/orch/templates/spec-review.md` | 수정 |
| `skills/orch/templates/spec-verify.md` | 수정 |
| `skills/orch/templates/spec-work.md` | 신규 |
| `skills/orch/references/spec-writing.md` | 수정 |
| `skills/orch/tests/review-spec.spec.ts` | 수정 |
| `skills/orch/tests/spec-frontmatter.spec.ts` | 수정 |
| `skills/orch/tests/spec-lint.spec.ts` | 수정 |
| `skills/orch/tests/launch-worker.spec.ts` | 수정 |
| `skills/orch/tests/fb-ci-log.spec.ts` | 수정 |
| `skills/orch/changes/spec-frontmatter-connect.minor.md` | 신규 |
| `docs/features/spec-frontmatter/design.md` | 수정 |
