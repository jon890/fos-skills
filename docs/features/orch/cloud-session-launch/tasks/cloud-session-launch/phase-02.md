# Phase 02. 지시서 표시와 검사

**Execution profile**: standard

## 목표

지시서에 `cloud: true` 를 더하고, 넘길 수 없는 지시서의 표시를 검사에서 막는다. 도는 클라우드 작업과 겹치는 지시서도 막는다.

**범위 외**: 대기열에 표시를 옮기는 일은 뒤 phase 가 맡는다.

## 컨텍스트

- 프론트매터 스키마는 `lib/spec/spec-frontmatter.ts` 의 `buildSchema`, 검사는 `spec/spec-lint.ts` 의 `lint` 가 소유한다.
- 꺼 둔 저장소에서는 표시를 무시한다.
- 코드 경로는 따로 적지 않으면 `skills/orch/scripts/` 기준이다.

**요구사항**: REQ2, REQ6

**근거 문서**: `docs/features/orch/cloud-session-launch/spec.md`, `docs/features/orch/cloud-session-launch/design.md`

## 의도 메모

- 클라우드 작업에는 워크트리가 없어 고친 파일을 볼 수 없다. 선언한 경로만으로 막고, 같은 브랜치를 이어받는 지시서와는 비교하지 않는다.

## 작업 항목

### 1. 표시와 막는 이유

기능 루프, Claude 가 아닌 에이전트, `pr-create` 없음, `work` 가 아닌 유형, 번호 예약, 독립 검증, 기본 브랜치가 아닌 `pr_base` 를 막는다. 본문의 `~/`, `/Users/`, `.orch/` 경로는 경고한다.

### 2. 겹침

끝나지 않은 기록의 지시서를 활성 지시서로 넣는다.

### 3. 테스트 `skills/orch/scripts/spec/spec-lint-cloud.spec.ts`

막는 이유마다 하나, 꺼 둔 저장소, 겹침과 같은 브랜치 예외를 확인한다.

## 검증

```bash
node scripts/run-tests.ts skills/orch/scripts/spec/spec-lint-cloud.spec.ts
node scripts/run-tests.ts --tsc-only
npx -y oxlint@1.97.0 --deny-warnings
npx -y oxfmt@0.82.0 --check
```

모두 종료 코드 0 이다.

## 변경 파일

| 파일 | 변경 |
|---|---|
| `skills/orch/scripts/lib/spec/spec-frontmatter.ts` | 수정 |
| `skills/orch/scripts/spec/spec-lint.ts` | 수정 |
| `skills/orch/scripts/spec/spec-lint-cloud.spec.ts` | 신규 |
