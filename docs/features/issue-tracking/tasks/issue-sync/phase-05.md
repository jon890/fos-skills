# Phase 05. 머지 조건 `issue-ref`

**Execution profile**: standard

## 목표

이슈를 연결한 항목의 PR 은 본문에 그 이슈 링크가 있어야 하고 닫는 낱말로 이슈를 가리키면 안 된다. 머지 조건 표에 조건 하나를 더해 머지 전 검사, 머지 큐, 루프 자동 머지가 함께 막는다.

**범위 외**: 조건 표의 다른 조건.

## 컨텍스트

**요구사항**: REQ6

**근거 문서**: `docs/features/issue-tracking/design.md` 의 "PR 본문의 이슈 참조", `docs/adr/037-orch-merge-readiness.md`

- 조건 표는 `core/merge-readiness.ts` 의 `CONDITIONS` 다. `ConditionKind` 에 `issue` 를 더하고 `Facts` 에 `issueLink: { issue: string | null; linkedAt: string | null; prCreatedAt: string | null }` 을 더한다.
- 조건은 `stage: 'ready'`, `scope: 'light'`(루프 자동 머지가 light 로 묻는다), `needs` 는 `chain(ctx, ['boardItems'], ...)` 로 PR 의 항목에 이슈가 있을 때만 `body`, `issueLink` 를 더한다. `tolerates` 는 두지 않는다.
- PR 의 항목은 같은 파일의 `matchBoardItems(items, pr, branch, null)` 다.
- 값 읽기는 `lib/merge-readiness.ts` 의 `READERS` 와 `READ_ORDER` 다. `issueLink` 는 보드 항목의 `issue`, 이슈 기록(`lib/issues.ts` 의 `readIssues`)의 `linkedAt`, `gh pr view <n> --json createdAt` 이다. 기록 파일을 읽지 못하거나 PR 생성 시각을 읽지 못하면 `fail(...)` 이다.
- 판단은 `core/issue-text.ts` 의 `prIssueProblems` 다. `linkedAt` 이 있고 `prCreatedAt` 이 그보다 이르면 링크가 없어도 된다(닫는 낱말은 여전히 막는다).

## 작업 항목

### 1. `core/merge-readiness.ts` 의 조건과 값 타입

### 2. `lib/merge-readiness.ts` 의 `issueLink` 읽기

### 3. 테스트 `skills/orch/tests/core-merge-readiness.spec.ts` 에 사례 추가

시나리오 이름 예: `test('이슈를 연결한 항목의 PR 본문에 닫는 낱말이 있으면 준비됨을 막는다', ...)`.
- 닫는 낱말이 든 본문, 링크 없는 본문, 다른 번호 `#N`, 이슈보다 먼저 연 PR(링크 없어도 통과, 닫는 낱말은 막음), 바른 본문, 이슈 없는 항목(값을 읽지 않음), 기록 읽기 실패(lookup).

## 검증

```bash
node scripts/run-tests.ts skills/orch/tests/core-merge-readiness.spec.ts skills/orch/tests/lib-merge-readiness.spec.ts
node scripts/run-tests.ts --tsc-only
```

## 변경 파일

| 파일 | 변경 |
|---|---|
| `skills/orch/scripts/core/merge-readiness.ts` | 수정 (조건 `issue-ref`, `issueLink`) |
| `skills/orch/scripts/lib/merge-readiness.ts` | 수정 (`issueLink` 읽기) |
| `skills/orch/tests/core-merge-readiness.spec.ts` | 수정 (사례 추가) |
