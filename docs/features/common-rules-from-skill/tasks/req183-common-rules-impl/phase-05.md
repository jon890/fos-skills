# Phase 05. 안내 문서와 변경 조각

**Execution profile**: standard

## 목표

사본을 만들고 맞추라는 안내를 값과 고유 규칙을 적는 방법으로 바꾸고, 바꾸는 날의 절차와 되돌리기를 남긴다.

**범위 외**: 설치본과 다른 저장소의 실제 정리.

## 컨텍스트

**요구사항**: REQ5, REQ9

**근거 문서**: `docs/features/common-rules-from-skill/spec.md`, `docs/features/common-rules-from-skill/design.md`

대상과 바꿀 내용은 설계의 "함께 바꿀 것" 표가 소유한다.

## 의도 메모

- 기록으로 남은 CHANGELOG 와 지난 결정의 근거는 고치지 않는다.
- 같은 절차를 두 문서에 적지 않는다. 바꾸는 날의 절차는 `overlay.md` 가 갖고 나머지는 링크한다.

## 작업 항목

### 1. orch references 와 SKILL.md

### 2. 무거운 검사 안내를 DECISION6 에 맞춘다

### 3. 데이터 스키마, 코드 구조, 관련 기능 스펙과 설계

### 4. 변경 조각

## 검증

```bash
node --test skills/orch/tests/structure/docs-contract.spec.ts skills/orch/tests/structure/config-docs.spec.ts
node export-only-skills/korean-check/scripts/check.ts --diff origin/main -- skills/orch docs
```

## 변경 파일

| 파일 | 변경 |
|---|---|
| `skills/orch/SKILL.md` | 수정 |
| `skills/orch/references/*.md` | 수정 |
| `skills/orch/changes/common-rules-from-skill.minor.md` | 신규 |
| `skills/orch/tests/structure/docs-contract.spec.ts` | 수정 |
| `docs/data-schema.md` | 수정 |
| `docs/code-architecture.md` | 수정 |
| `docs/features/spec-frontmatter/spec.md` | 수정 |
| `docs/features/orch-onboarding/*.md` | 수정 |
| `docs/features/orch-cli/*.md` | 수정 |
