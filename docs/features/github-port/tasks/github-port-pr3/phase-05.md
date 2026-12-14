# Phase 05. 정리, 보드 동기화, 진단과 둘레 테스트를 메모리 모델로 돌린다

**Execution profile**: standard

## 목표

설계 "PR3 상주 루프와 정리" 의 테스트 목록 가운데 루프 밖 테스트가 가짜 gh 실행 파일 대신 GitHub 메모리 모델로 돈다.
정리, 보드 동기화, 진단 실행기는 명령의 `main` 을 `withGitHub(memory, ...)` 안에서 부르고, orch 스크립트를 자식으로 띄우는 자리에서는 그 `main` 을 같은 프로세스에서 부른다(설계 DECISION8).

**범위 외**: 루프 테스트(phase 4), 머지 큐의 `FAKE_GH` 와 `claims-fake-gh.ts` 지우기(PR4), 범위 밖 명령의 지역 가짜(`fb-ci-log.spec.ts`, `test-times-loop.spec.ts`).

## 컨텍스트

**요구사항**: REQ5

**근거 문서**: `docs/features/github-port/design.md` 의 "테스트 옮기기", DECISION8

- 정리 테스트는 `fixtures/cleanup-sweep.ts` 의 상태(`prs`, `prViews`, `prCommits`, `closedPrs`, `openBases`, `openHeads`, `prAuthors`, `ghRaw`, `ghFail`, `ghFailOn`, `ghUser`)를 가짜 gh 본문(`FAKES.gh`)이 읽는다. 실행기는 `cleanup-sweep-run.ts` 와 `cleanup-stateful-run.ts` 다.
- 보드 동기화 테스트는 `tests/board-sync-world.ts` 의 `states`(PR 번호, `merge:<n>`, `info:<n>`, `files:<n>`, `evidence:<n>`, `open`, `list`, `runs`, `listFails`, `editOnce`)를 `FAKE_GH` 가 읽는다.
- phase 4 의 `fixtures/github-spec.ts` 를 함께 쓴다.

## 의도 메모

- 정리와 보드 fixture 는 상태 꼴을 그대로 두고 메모리 모델로 옮기는 함수를 둔다(PR1 의 `memoryStateFromFake` 와 같은 방식). 테스트 본문을 덜 바꾸려는 것이다. 옮기는 함수는 gh 명령줄을 모르고 상태 칸만 옮긴다.
- `ghFailOn`(인자 조각으로 실패)은 포트 메서드 이름으로 실패를 꾸미는 칸으로 바꾼다.
- 보드의 `editOnce`(첫 조회 때 보드를 고친다)는 메모리 모델의 `onEveryCall` 첫 호출에서 같은 일을 한다.
- 배포 실행 목록과 base workflow 조회는 `withOutside` 로 값을 준다.

## 작업 항목

### 1. 실행기

- `fixtures/orch-script-inproc.ts`(신규): `run`, `runAsync` 가 orch 스크립트(`node <scripts>/....ts`)를 띄우려 하면 그 모듈의 `main` 을 같은 `withGitHub` 안에서 부르는 runner 를 만든다.
- `fixtures/cleanup-sweep-run.ts`, `cleanup-stateful-run.ts`, `remove-worktree-run.ts`, `board-sync-run.ts`, `orch-doctor-run.ts` 가 `GITHUB_MEMORY` 를 읽어 `withGitHub` 로 감싼다.
- `fixtures/cleanup-sweep.ts`: `save` 가 상태를 메모리 모델 명세로도 쓰고 `GH` 를 없는 경로로 둔다.
- `tests/board-sync-world.ts`: `states` 를 명세로 옮겨 쓰고 실행을 같은 프로세스 실행기로 바꾼다.

### 2. 테스트

| 파일 | 바꿀 것 |
|---|---|
| `cleanup-sweep-*.spec.ts`, `cleanup-keep-lost.spec.ts`, `cleanup-output-verify.spec.ts`, `cleanup-steps.spec.ts`, `cleanup-wait.spec.ts` | fixture 변경으로 통과하는지 돌리고, `ghFailOn` 을 쓰는 사례를 메서드 실패로 바꾼다 |
| `remove-worktree.spec.ts` | 가짜 gh |
| `board-sync.spec.ts`, `board-sync-events.spec.ts`, `board-sync-feature.spec.ts`, `board-sync-pr.spec.ts`, `board-sync-rows.spec.ts` | world 변경으로 통과하는지 돌린다 |
| `board-follow.spec.ts`, `board-release.spec.ts`, `board-attach.spec.ts`, `board-auto-check.spec.ts`, `compact-board-context.spec.ts` | 가짜 gh |
| `handoff-cleanup.spec.ts`, `completion-watch.spec.ts`, `adopt-sessions.spec.ts`, `main-guard.spec.ts`, `fb-small-checkers.spec.ts` | 가짜 gh |
| `orch-doctor.spec.ts` | 가짜 gh, 멈춘 머지 큐 판정의 PR 상태 조회 |
| `board-path-callers.spec.ts`, `migrate-orch-dir.spec.ts`, `board-unmatched.spec.ts` | 머지 큐 가짜를 import 한다. PR3 호출부를 지나는지 돌려 보고, 지나면 메모리 모델로 바꾼다 |

## 검증

```bash
node scripts/run-tests.ts skills/orch/tests/cleanup-sweep-merge.spec.ts skills/orch/tests/cleanup-sweep-remote.spec.ts skills/orch/tests/cleanup-sweep-launched.spec.ts skills/orch/tests/cleanup-sweep-repos.spec.ts skills/orch/tests/remove-worktree.spec.ts
node scripts/run-tests.ts skills/orch/tests/board-sync.spec.ts skills/orch/tests/board-sync-pr.spec.ts skills/orch/tests/board-follow.spec.ts skills/orch/tests/board-release.spec.ts skills/orch/tests/board-attach.spec.ts skills/orch/tests/compact-board-context.spec.ts skills/orch/tests/board-auto-check.spec.ts
node scripts/run-tests.ts skills/orch/tests/handoff-cleanup.spec.ts skills/orch/tests/completion-watch.spec.ts skills/orch/tests/adopt-sessions.spec.ts skills/orch/tests/main-guard.spec.ts skills/orch/tests/orch-doctor.spec.ts skills/orch/tests/fb-small-checkers.spec.ts
node scripts/run-tests.ts --changed
```

## 변경 파일

| 파일 | 변경 |
|---|---|
| `skills/orch/tests/fixtures/orch-script-inproc.ts` | 신규 |
| `skills/orch/tests/fixtures/cleanup-sweep.ts` | 수정 |
| `skills/orch/tests/fixtures/cleanup-sweep-run.ts` | 수정 |
| `skills/orch/tests/fixtures/cleanup-stateful-run.ts` | 수정 |
| `skills/orch/tests/fixtures/remove-worktree-run.ts` | 수정 |
| `skills/orch/tests/fixtures/board-sync-run.ts` | 수정 |
| `skills/orch/tests/fixtures/orch-doctor-run.ts` | 수정 |
| `skills/orch/tests/board-sync-world.ts` | 수정 |
| `skills/orch/tests/remove-worktree.spec.ts` | 수정 |
| `skills/orch/tests/board-follow.spec.ts` | 수정 |
| `skills/orch/tests/board-release.spec.ts` | 수정 |
| `skills/orch/tests/board-attach.spec.ts` | 수정 |
| `skills/orch/tests/board-auto-check.spec.ts` | 수정 |
| `skills/orch/tests/compact-board-context.spec.ts` | 수정 |
| `skills/orch/tests/handoff-cleanup.spec.ts` | 수정 |
| `skills/orch/tests/completion-watch.spec.ts` | 수정 |
| `skills/orch/tests/adopt-sessions.spec.ts` | 수정 |
| `skills/orch/tests/main-guard.spec.ts` | 수정 |
| `skills/orch/tests/orch-doctor.spec.ts` | 수정 |
| `skills/orch/tests/fb-small-checkers.spec.ts` | 수정 |
