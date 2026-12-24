# Phase 02. 남김 표시

**Execution profile**: standard

## 목표

`orch cleanup keep` 으로 남길 워크트리를 이유와 함께 표시하고, 모든 삭제 경로가 그 표시를 먼저 읽는다.

**범위 외**: 버리는 명령(phase 5).

## 컨텍스트

표시는 `git worktree lock --reason` 이다(설계 DECISION1). 삭제 경로는 `cleanup/steps/worktrees.ts` 의 `sweepWorktree` 와 `cleanup/remove-worktree.ts` 다. 명령 등록은 `lib/commands.ts`, 도움말은 `lib/help/cleanup.ts` 다. 쓰기 명령은 `guardWrite` 를 거친다.

**요구사항**: REQ7

**근거 문서**: `docs/features/orch/orphan-cleanup/spec.md`, `docs/features/orch/orphan-cleanup/design.md`

## 의도 메모

- 다른 도구가 건 lock 도 표시로 본다.
- `--remove-kept` 는 끊긴 worker 의 남김만 넘고 표시는 넘지 않는다.

## 작업 항목

### 1. `cleanup/steps/shared.ts` 에 `lockedWorktrees(repo)`

`git worktree list --porcelain` 의 `locked` 줄(이유가 없으면 `locked` 만 나온다)을 실경로별로 낸다.

### 2. `sweepWorktree` 와 `remove-worktree.ts` 가 맨 앞에서 `남김: 남김 표시` 로 남긴다

### 3. `cleanup/keep-worktree.ts`

`<경로> --reason <이유>`, `--release <경로>`, 인자 없이 목록.

### 4. 도움말 등록

`lib/help/index.ts` 에 올리고 `tests/structure/help-limits.spec.ts` 의 `SCRIPT_OPTIONS` 에 더한다.

### 5. 테스트 `cleanup/keep-worktree.spec.ts`

표시, 풀기, 목록, 이유 없는 lock, 표시한 워크트리가 루프 정리, `--remove-kept`, `cleanup worktree` 에서 남는 것.

## 검증

```bash
node --test skills/orch/scripts/cleanup/keep-worktree.spec.ts
node --test skills/orch/scripts/cleanup/remove-worktree.spec.ts skills/orch/scripts/cleanup/cleanup-sweep-merge.spec.ts
node --test skills/orch/tests/structure/help-limits.spec.ts skills/orch/tests/cli/orch-help.spec.ts
npx -y oxfmt@0.82.0 --check skills/orch/scripts/cleanup/keep-worktree.ts skills/orch/scripts/cleanup/keep-worktree.spec.ts skills/orch/scripts/cleanup/steps/shared.ts skills/orch/scripts/cleanup/steps/worktrees.ts skills/orch/scripts/cleanup/remove-worktree.ts skills/orch/scripts/lib/commands.ts skills/orch/scripts/lib/help/cleanup.ts skills/orch/tests/fixtures/orphan-git.ts
node scripts/run-tests.ts --tsc-only
node scripts/run-tests.ts --changed
```

## 변경 파일

| 파일 | 변경 |
|---|---|
| `skills/orch/scripts/cleanup/keep-worktree.ts` | 신규 |
| `skills/orch/scripts/cleanup/keep-worktree.spec.ts` | 신규 |
| `skills/orch/scripts/cleanup/steps/shared.ts` | 수정 |
| `skills/orch/scripts/cleanup/steps/worktrees.ts` | 수정 |
| `skills/orch/scripts/cleanup/remove-worktree.ts` | 수정 |
| `skills/orch/scripts/lib/commands.ts` | 수정 |
| `skills/orch/scripts/lib/help/cleanup.ts` | 수정 |
| `skills/orch/tests/fixtures/orphan-git.ts` | 수정 |
| `skills/orch/scripts/lib/help/index.ts` | 수정 |
| `skills/orch/tests/structure/help-limits.spec.ts` | 수정 |
