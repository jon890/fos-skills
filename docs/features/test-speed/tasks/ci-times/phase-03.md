# Phase 03. 문서와 변경 이력

**Execution profile**: standard

## 목표

설정 절, 알림 이름, 명령, 틱 목록을 책임 문서에 반영하고 변경 이력 조각을 더한다.

**범위 외**: 코드 동작.

## 컨텍스트

**요구사항**: REQ1, REQ3, REQ4

**근거 문서**: `docs/features/test-speed/design.md` "다른 기능의 규칙 변경"

## 작업 항목

### 1. `docs/data-schema.md` "config.json 에 더하는 절" 에 `test_times` 행

JUnit 의 전체 시간 뜻 차이를 적는다.

### 2. `skills/orch/references/waiting.md` 알림 표에 `TEST-TIMES-SLOW`(바로), `TEST-TIMES-WEEKLY`(모음)

### 3. `skills/orch/changes/test-times.minor.md`

### 4. 한국어 검사

## 검증

```bash
node scripts/run-tests.ts skills/orch/tests/docs-contract.spec.ts skills/orch/tests/notice-digest.spec.ts
node ~/personal/fos-skills/export-only-skills/korean-check/scripts/korean-style-check.ts docs/data-schema.md skills/orch/references/waiting.md skills/orch/changes/test-times.minor.md
```

**테스트 예외**: 문서만 바꾼다. 기존 문서 계약 테스트를 돈다.

## 변경 파일

| 파일 | 변경 |
|---|---|
| `docs/data-schema.md` | 수정 |
| `skills/orch/references/waiting.md` | 수정 |
| `skills/orch/changes/test-times.minor.md` | 신규 |
