# Phase 02. 이슈 포트 메서드와 두 구현

**Execution profile**: standard

## 목표

이슈와 맡음이 쓰는 GitHub 호출을 포트 메서드로 더한다. gh 구현은 옛 호출과 같은 인자와 옵션으로 `gh()` 를 부르고, 메모리 모델은 이슈 상태에서 답한다.

**범위 외**: 호출부 옮기기(phase 3).

## 컨텍스트

**요구사항**: REQ4

**근거 문서**: `docs/features/github-port/design.md` 의 "포트 (PR1)" 의 `Issues`, "메서드 하나는 gh 호출 하나다"

- 포트 타입은 `skills/orch/scripts/lib/github/types.ts`, gh 구현은 `gh-port.ts` 의 `ghArgv` 와 `ghPort`, 메모리 모델은 `skills/orch/tests/fixtures/github-memory-model.ts`, 계약 테스트는 `skills/orch/scripts/lib/github/github-contract.spec.ts` 다.
- 옛 호출은 `lib/board/issues.ts`(스펙 읽기, 만든 이슈 찾기, 만들기, 상태, 본문 읽기와 고치기, 완료 댓글 달기와 고치기, 닫기), `lib/distribution/claims.ts`(로그인, 댓글 읽기와 달기와 고치기, 담당자, 제목, 권한), `lib/distribution/distribute.ts`(이슈 상태) 다.

## 의도 메모

- 같은 사실을 옛 호출부마다 다른 인자로 읽던 곳(이슈 조회의 `--jq .title`, 권한의 `--jq .permission`)은 메서드 옵션으로 옛 인자를 만든다.
- 옵션(`cwd`, `cache`, `timeoutMs`)은 호출부가 `CallRead` 로 그대로 넘긴다. 같은 메서드를 다른 옵션으로 부르는 곳이 있어서다.
- Project 넣기는 설계대로 `outside().projectItemAdd` 다.

## 작업 항목

### 1. `types.ts` 에 `issues` 묶음

`view`, `byCreator`, `create`, `editBody`, `comments`, `comment`, `editComment`, `assign`, `close`, `file` 와 `repos.permission` 의 옛 꼴 옵션, `repos.currentUser` 의 옵션.

### 2. `gh-port.ts` 의 `ghArgv` 와 구현, `outside.ts` 의 `projectItemAdd`

### 3. 메모리 모델의 이슈 상태(이슈, 댓글, 담당자, 저장소별 사실, 파일 글)와 메서드

### 4. 계약 시나리오

`github-contract.spec.ts` 에 새 메서드마다 옛 리터럴 `(args, opts)` 와 결과를 두 구현에 돌린다. 실패(404, 종료 코드) 사례 하나를 넣는다.

## 검증

```bash
node scripts/run-tests.ts skills/orch/scripts/lib/github/github-contract.spec.ts skills/orch/scripts/lib/github/gh-port.spec.ts
node scripts/run-tests.ts --tsc-only
```

## 변경 파일

| 파일 | 변경 |
|---|---|
| `skills/orch/scripts/lib/github/types.ts` | 수정 |
| `skills/orch/scripts/lib/github/gh-port.ts` | 수정 |
| `skills/orch/scripts/lib/github/outside.ts` | 수정 |
| `skills/orch/tests/fixtures/github-memory-model.ts` | 수정 |
| `skills/orch/scripts/lib/github/github-contract.spec.ts` | 수정 |
