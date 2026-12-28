# Phase 02. 체크 줄 바꾸기와 기준 시각

**Execution profile**: deep

## 목표

본문의 체크 하나만 바꾸는 함수를 만들고, 사람이 체크를 뺀 때보다 앞선 근거와 답을 목록에서 뺀다.

**범위 외**: GitHub 에 쓰는 일은 phase 03 이 한다.

## 컨텍스트

조건은 `skills/orch/scripts/core/issue-text.ts` 가 읽고, 판정은 `skills/orch/scripts/lib/board/issue-conditions.ts` 가 한다. GitHub 의 편집 기록은 최근 것이 앞이고 `diff` 는 그 개정의 본문 전체다. `editedAt` 은 초 단위다.

**요구사항**: REQ8, REQ9

**근거 문서**: `docs/features/board/board-refresh/design.md` 의 "되돌리기"

## 의도 메모

- 편집 기록이 20건을 넘거나 지워졌거나 맨 앞 개정이 지금 본문과 다르면 기준 시각을 모르는 것으로 본다. 한 번도 고치지 않은 이슈는 기록이 비어 있고, 이때는 체크를 뺀 적이 없는 것이다.

## 작업 항목

### 1. `skills/orch/scripts/core/issue-text.ts`

원문의 줄을 그대로 두고 고른 조건의 체크 글자 하나만 바꾸는 함수를 더한다. 바꾼 뒤 조건을 다시 읽어 고른 것만 달라졌는지 확인한다. 편집 기록에서 조건마다 체크가 마지막으로 빠진 때와 들어간 때를 읽는 함수를 더한다.

### 2. `skills/orch/scripts/lib/github/condition-query.ts`

댓글을 읽을 때 편집 기록을 함께 읽는다. 이슈 하나를 새로 읽는 조회를 더한다.

### 3. `skills/orch/scripts/lib/board/issue-conditions.ts`

기준 시각보다 먼저 머지된 PR 의 표식과 답을 쓰지 않는다. 그런 쌍은 메인 세션에 묻지도 않는다.

### 4. `skills/orch/scripts/core/issue-text.spec.ts` 와 `skills/orch/scripts/lib/board/issue-conditions.spec.ts` 의 테스트

CRLF, 코드 블록, 같은 글, 여러 줄 조건, 끝의 빈 줄에서 다른 글자가 그대로인지 본다. 사람이 체크를 뺀 경우, 21건, 지워진 기록을 본다.

## 검증

```bash
node scripts/run-tests.ts skills/orch/scripts/core/issue-text.spec.ts skills/orch/scripts/lib/board/issue-conditions.spec.ts skills/orch/scripts/lib/board/issue-compare.spec.ts
node scripts/run-tests.ts --tsc-only
```

## 변경 파일

| 파일 | 변경 |
|---|---|
| `skills/orch/scripts/core/issue-text.ts` | 수정 |
| `skills/orch/scripts/core/issue-text.spec.ts` | 수정 |
| `skills/orch/scripts/lib/github/condition-query.ts` | 수정 |
| `skills/orch/scripts/lib/board/issue-conditions.ts` | 수정 |
| `skills/orch/scripts/lib/board/issue-conditions.spec.ts` | 수정 |
| `skills/orch/tests/helpers/conditions-world.ts` | 수정 (편집 기록) |
