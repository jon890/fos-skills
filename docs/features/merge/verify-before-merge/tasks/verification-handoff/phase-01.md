# Phase 01. PR 번호가 없는 사건을 처음 연 PR 에 연결한다

**Execution profile**: standard

## 목표

브랜치만 적은 검증이 그 브랜치에서 처음 연 PR 을 막고, 닫힌 PR 의 기록은 같은 이름의 새 PR 에 붙지 않게 한다.

**범위 외**: 검증을 등록하는 명령과 자동 등록.

## 컨텍스트

사건 형식과 상태 계산은 `skills/orch/scripts/core/verification.ts`, 읽기와 쓰기는 `skills/orch/scripts/lib/verification/store.ts` 가 갖는다. 지금은 `null` 사건이 하나라도 있으면 그 브랜치의 PR 을 무조건 막는다.

**요구사항**: REQ13

**근거 문서**: `docs/features/merge/verify-before-merge/design.md` 의 "PR 연결"

## 의도 메모

- 같은 `round` 의 사건은 한 PR 에만 연결한다. 사건마다 따로 고르면 첫 PR 이 닫힌 뒤 온 결과만 새 PR 에 붙어, 요청 없는 검증이 새 PR 을 막는다.
- PR 목록은 잠금 밖에서 읽고, 읽기 전에 본 사건만 연결한다. 그 사이 붙은 사건은 다음 판정이 연결한다.
- 목록이 한도까지 차면 첫 PR 을 알 수 없으므로 조회 실패로 본다.

## 작업 항목

### 1. `core/verification.ts` 에 연결 규칙을 둔다

`BranchPull` 타입과 `linkEvents(events, pulls, ids)`. 포크 PR 과 사건 시각에 이미 닫힌 PR 을 빼고 번호가 가장 작은 PR 을 고른다. 번호가 있는 `round` 는 그 번호를 따른다.

### 2. `lib/verification/pulls.ts` 로 PR 을 조회하고 `store.ts` 에 연결 함수를 둔다

`linkVerification(repo, branch)` 는 `null` 사건이 없으면 GitHub 를 부르지 않고 읽은 값을 돌려준다. 있으면 `pulls.list` 를 한 번 읽어 연결해 저장한다.

### 3. `lib/verification/store.ts` 의 등록이 열린 PR 을 찾는다

브랜치만 적은 등록은 파일에 번호가 든 사건이 있을 때만 열린 PR 을 찾고, 조회가 실패하면 등록도 실패한다.

### 4. `lib/pr/merge-readiness.ts` 의 `verification` 값 읽기를 연결 함수로 바꾼다

### 5. `skills/orch/scripts/lib/verification/store.spec.ts`, `core/verification.spec.ts` 테스트

처음 연 PR, 등록 때 이미 열린 PR, 닫힌 PR 뒤의 새 PR, 포크 PR, 조회 실패, 기록이 없을 때 GitHub 호출 0회를 본다.

## 검증

```bash
node scripts/run-tests.ts skills/orch/scripts/core/verification.spec.ts skills/orch/scripts/lib/verification skills/orch/scripts/lib/pr/merge-readiness.spec.ts
node scripts/run-tests.ts --tsc-only
```

모두 통과한다.

## 변경 파일

| 파일 | 변경 |
|---|---|
| `skills/orch/scripts/core/verification.ts` | 수정 |
| `skills/orch/scripts/core/verification.spec.ts` | 수정 |
| `skills/orch/scripts/lib/verification/pulls.ts` | 신규 |
| `skills/orch/scripts/lib/verification/store.ts` | 수정 |
| `skills/orch/scripts/lib/verification/store.spec.ts` | 수정 |
| `skills/orch/scripts/lib/pr/merge-readiness.ts` | 수정 |
| `skills/orch/scripts/lib/pr/merge-readiness.spec.ts` | 수정 |
| `docs/features/merge/verify-before-merge/design.md` | 수정 |
