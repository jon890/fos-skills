# Phase 01. git 가짜가 트리와의 패치 비교를 답한다

**Execution profile**: standard

## 목표

판정이 머지될 결과(`git merge-tree` 가 낸 트리)와 기준 브랜치의 줄을 비교하므로, 테스트용 git 가짜가 그 명령을 실제 git 과 같게 답하게 한다.

**범위 외**: 판정 코드. 이름 변경 유사도.

## 컨텍스트

`modules/testkit/git-memory.ts` 의 `cmdDiff` 는 `diff -U0 [--no-renames] <a> <b> -- <경로>` 를 커밋 둘에만 답한다. 이름 목록 꼴은 이미 트리 id 를 받는다(`this.trees`).
계약 테스트의 기대값은 `scripts/test-runner/record-git-contract.ts` 가 실제 git 에서 기록한다. 스킬 복사본은 `scripts/repo-checks/sync-kit.ts` 가 맞춘다.

**요구사항**: REQ11

**근거 문서**: `docs/features/merge/verify-before-merge/design.md`, `docs/features/repo/git-memory-fake/design.md`

## 의도 메모

- `git commit-tree` 로 임시 커밋을 만들어 비교하지 않는다. 판정이 저장소에 쓰는 객체를 늘린다.
- 사용자의 색, 외부 diff, textconv 설정이 비교를 바꾸지 않게 옵션을 함께 넘기므로 가짜도 그 옵션을 받는다.

## 작업 항목

### 1. 두 커밋 사이의 한 경로 패치

`<a>`, `<b>` 에 트리 id 를 받고 `--no-color`, `--no-ext-diff`, `--no-textconv` 를 받는다. NUL 이 든 내용은 실제 git 처럼 `Binary files … differ` 로 답한다.
가짜는 파일 권한을 기억하지 않는다. 권한이 바뀐 이력은 인수 검증의 실제 git 으로 본다.

### 2. 이 phase 를 검증하는 `modules/testkit/tests/git-memory.spec.ts`

트리와의 패치 비교를 계약 단계에 더하고 실제 git 으로 다시 기록한다. 스킬 복사본을 맞춘다.

## 검증

**테스트 예외**: 테스트 코드는 그대로이고 기대값인 `modules/testkit/tests/git-memory-contract.json` 에 단계를 더한다. 아래 명령이 그 단계를 확인한다.

```bash
node scripts/run-tests.ts modules/testkit/tests/git-memory.spec.ts
node scripts/repo-checks/sync-kit.ts --check
```

## 변경 파일

| 파일 | 변경 |
|---|---|
| `modules/testkit/git-memory.ts` | 수정 |
| `modules/testkit/tests/git-memory-contract.json` | 수정 |
| `scripts/test-runner/record-git-contract.ts` | 수정 |
| `skills/plan/scripts/kit/git-memory.ts` | 수정 |
| `skills/implementation/scripts/kit/git-memory.ts` | 수정 |
