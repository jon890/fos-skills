# Phase 03. 이슈와 분배의 호출부 옮기기

**Execution profile**: standard

## 목표

`lib/board/issues.ts`, `lib/distribution/claims.ts`, `lib/distribution/distribute.ts` 가 `github()` 와 `outside()` 로만 GitHub 를 부른다. 출력과 실패 글은 그대로다.

**범위 외**: 테스트 옮기기(phase 4).

## 컨텍스트

**요구사항**: REQ1, REQ3, REQ4

**근거 문서**: `docs/features/github-port/design.md` 의 "옮길 파일" 4번 줄, "저장소 사실"

- 분배의 판정 맥락(`lib/distribution/distribute.ts` 의 `ctx`)은 `visibility` 에 포트 값을 넘긴다. `repoVisibility`(`lib/private-words.ts`)의 기억은 그대로 쓰고 읽을 함수로 `github().repos.info(null, 'visibility', ...)` 를 준다. 훅의 `quickVisibility` 는 남는다.
- `lib/worker/continue-worker.ts` 의 스펙 파일 읽기는 지금 로컬 파일 읽기라 옮길 GitHub 호출이 없다. PR 본문에 적는다.
- 맡음의 실패 글(`gh api <인자> 가 실패했다`)은 `failure.command` 에서 `body=` 값을 뺀 꼴로 같게 만든다.

## 작업 항목

### 1. 호출부 옮기기

### 2. 정적 테스트

`skills/orch/tests/structure/github-port-static.spec.ts` 의 영역 목록에 세 파일을 더한다.

## 검증

```bash
node skills/orch/tests/fixtures/golden-run.ts skills/orch/tests/golden/issue-port
node skills/orch/tests/fixtures/golden-run.ts skills/orch/tests/golden/claim-port
node scripts/run-tests.ts skills/orch/tests/structure/github-port-static.spec.ts
node scripts/run-tests.ts --tsc-only
```

## 변경 파일

| 파일 | 변경 |
|---|---|
| `skills/orch/scripts/lib/board/issues.ts` | 수정 |
| `skills/orch/scripts/lib/distribution/claims.ts` | 수정 |
| `skills/orch/scripts/lib/distribution/distribute.ts` | 수정 |
| `skills/orch/tests/structure/github-port-static.spec.ts` | 수정 |
