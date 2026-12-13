# Phase 04. 머지 큐 동작 영역의 테스트를 메모리 모델로 바꾸기

**Execution profile**: standard

## 목표

PR2 영역 테스트가 이 PR 이 옮긴 호출을 가짜 gh 대신 메모리 모델로 받게 하고, PR1 이 리뷰 요청 댓글 사례용으로 남긴 `tests/fixtures/queue-gate-run.ts` 를 지운다.

**범위 외**: 상주 루프, 정리, 보드 동기화, 띄우기, 이슈와 분배가 gh 를 직접 부르는 경로(PR3, PR4). `FAKE_GH` 원본 삭제와 그것을 실행 파일로 띄우는 프로세스 경계 사례(PR4).

## 컨텍스트

**요구사항**: REQ5

**근거 문서**: `docs/features/github-port/design.md` 의 "테스트 옮기기", "PR2 머지 큐의 동작", DECISION8

- PR1 은 머지 전 검사 테스트를 `tests/fixtures/gate-memory-run.ts` 로 바꿨다. 가짜 gh 의 상태 JSON(`FAKE_STATE`)을 `tests/fixtures/github-memory.ts` 의 `FakeStateGitHub` 로 옮겨 테스트 본문의 상태 꾸밈을 그대로 쓴다. 이 클래스는 호출마다 상태를 가짜 상태에서 다시 만들고(`step()` 끝) `reviewRuns`, `updated`, `reruns` 만 남긴다.
- 머지 큐 테스트(`merge-queue.spec.ts`, `merge-queue-overlap.spec.ts`, `merge-queue-runner.spec.ts`, `queue-gate.spec.ts`, `queue-gate-integration.spec.ts`, `queue-migrations.spec.ts` 의 머지 큐 사례)는 `tests/fixtures/merge-queue-run.ts` 의 `statefulRun` 으로 가짜 gh 본문(`FAKE_GH`)을 같은 프로세스 함수로 평가한다. 이 테스트들은 `FAKE_LOG` 의 gh 명령줄로 "머지했다", "base 를 옮겼다", "update-branch 를 불렀다" 를 본다.
- 가짜 gh 의 상태 칸과 동작은 `tests/fixtures/merge-queue-fakes.ts` 머리 주석과 `FAKE_GH` 본문이 원본이다. `_api_fails` 는 REST 의 댓글, 바뀐 파일, 규칙, base 비교보다 먼저 본다.

## 영역이 섞인 명령의 테스트 규칙

한 명령이 PR2 영역 코드와 아직 옮기지 않은 영역(PR3, PR4)의 직접 호출을 함께 지난다. 아래 규칙으로 나눈다.

- 같은 프로세스 실행기는 포트 호출을 메모리 모델로 받는다. 포트를 거치지 않은 gh 호출만 `withRun` 의 실행기로 온다.
- 실행기는 그 gh argv 를 `FAKE_GH_CALLS` 에 적는다. 이 PR 이 옮긴 명령(`pr merge`, `pr edit`, `compare/`, `issues/<n>/comments` POST, `update-branch`, PR2 호출부의 `pr view`, `pr list`)이 거기 나오면 테스트가 실패한다(`tests/fixtures/github-memory.ts` 의 `assertNoPortedGh`).
- 옮기지 않은 영역의 gh argv 는 지금 테스트가 쓰는 가짜의 같은 프로세스 함수(`statefulRun` 의 `FAKE_GH` 본문이나 그 테스트의 지역 규칙)가 답한다. 실행 파일은 띄우지 않는다. 그 호출은 그 영역 PR 이 옮긴다.
- 대부분의 gh 호출이 PR3 영역인 명령의 테스트(`finish-pr.spec.ts` 의 보드, 직전 PR, 라우팅 기록 경로, `notify-conflicts.spec.ts` 의 `lib/conflicts.ts` 경로)는 지금 꼴로 두고 PR3 로 미룬다. 이 PR 이 옮긴 `finish-pr.ts` 의 두 조회는 phase 1 의 `finish/merged` 고정 입력 기록과 옛 가짜 gh 가 그대로 답하는 기존 테스트로 확인한다.
- 실제로 프로세스를 띄워 신호와 종료 경계를 보는 사례(`merge-queue.spec.ts` 의 신호 경계, `merge-queue-overlap.spec.ts` 의 실행 파일 사례, `merge-with-finish.spec.ts` 의 진짜 머지 큐 사례)는 `FAKE_GH` 를 실행 파일로 쓴다. 가짜 gh 를 지우는 PR4 가 GitHub 에 닿지 않는 사례로 바꾼다(설계 DECISION8).

## 의도 메모

- 단언은 설계 "테스트 옮기기" 대로 gh 명령줄 대신 메모리 모델의 호출 기록을 본다. 실행기가 포트 호출마다 `<메서드> <인자>` 한 줄(인자는 글자와 숫자는 그대로, 객체는 JSON)을 `FAKE_LOG` 에 적고, 테스트의 `has(c.log(), 'pr merge 1 ...')` 를 `has(c.log(), 'pulls.merge 1 ...')` 꼴로 바꾼다. git 줄(`git push ...`)은 그대로다.
- 머지 성공 출력(`merged`)은 메모리 모델의 성공 출력 칸(phase 2)으로 꾸민다. `failNext` 는 실패만 꾸민다.
- `_based` 행은 `{ number, author, url }` 이라 PR 사실이 아니다. 메모리 모델의 목록 답을 바꿔 넣는 자리(`listRows`, phase 2)를 `FakeStateGitHub` 가 덮어 `_based` 를 돌려준다.

## 작업 항목

### 1. `tests/fixtures/github-memory.ts` 의 머지 큐 동작

`FakeStateGitHub.step()` 에 가짜 gh 의 머지 큐 동작을 같은 차례로 옮기고, 끝의 상태 다시 만들기에서 phase 2 가 더한 칸(`merges`, `edits`, `comments`)과 성공 출력 칸을 남긴다.
- `pulls.merge`: `--match-head-commit` 이 HEAD 와 같으면 가짜 상태의 `state` 를 `MERGED`, `merge_delay` 면 `merge_pending`. 성공 출력은 `merged`, 불일치는 종료 코드 1 과 stdout `head mismatch`.
- `pulls.list`: `_list_fails` 면 실패, 아니면 `listRows` 가 `_based` 를 돌려준다. `pulls.editBase`: `_edit_fails` 면 실패, 아니면 `_based` 에서 뺀다.
- `repos.behindBy`: `_api_fails` 면 실패, 아니면 `_behind`(기본 0).
- `pulls.updateBranch`: `update_fails`(글이면 stderr), `after_update_delay`(`pending_head`), `after_update_heads`, `after_update_head`, `after_update`, `after_update_left`, `_behind_after_update`, `_remote_head` 를 가짜 gh 와 같게 바꾼다.
- `pulls.comment`: `_api_fails` 나 `comments_fail` 이면 실패, 아니면 `bot_review.comments` 에 더한다.
- `pulls.view`, `pulls.viewJson`: `merge_pending`, `pending_head`, `head_from` 을 가짜 gh 와 같게 본다.
- `assertNoPortedGh(calls)` 를 내보낸다. 위 규칙의 옮긴 명령이 있으면 그 줄을 보여 주며 던진다.

### 2. `tests/fixtures/merge-queue-run.ts` 를 메모리 모델로

- `serve()` 와 직접 실행 갈래가 `withGitHub(memoryFromFakeState(...), () => main(argv, runner))` 로 돌고, 끝나면 바뀐 상태를 `FAKE_STATE` 에 되돌려 쓴다. 호출 기록은 위 의도 메모의 줄 꼴로 `FAKE_LOG` 에 적는다.
- `runner` 의 gh 갈래는 argv 를 `FAKE_GH_CALLS` 에 적은 뒤 지금처럼 `FAKE_GH` 본문 함수가 답한다(영역 밖 호출). git 갈래는 그대로다.
- `gate-memory-run.ts` 도 같은 줄 꼴 도우미를 쓴다.

### 3. `queue-gate-run.ts` 지우기

- `fb-rereview-rule.spec.ts` 와 `queue-gate.spec.ts` 의 재리뷰 요청 사례를 `gate-memory-run.ts` 로 바꾸고 `tests/fixtures/queue-gate-run.ts` 를 지운다. 댓글은 메모리 모델의 `comments` 와 `bot_review.comments` 로 본다.

### 4. 같은 프로세스 실행기와 작업 보고, 훅, 스펙 리뷰 테스트

- `tests/fixtures/github-memory-main.ts`(신규): `node github-memory-main.ts <스크립트> [인자]`. `GITHUB_MEMORY` 파일의 `{ state, failures?, currentPr? }` 로 `MemoryGitHub` 를 만들고(`failures` 는 메서드마다 `failNext` 차례), 스크립트의 `main(argv)` 를 `withRun(gh 가둠 실행기, () => withGitHub(memory, ...))` 안에서 부른다. 가둠 실행기는 gh argv 를 `FAKE_GH_CALLS` 에 적고 97 로 끝내며 다른 명령은 실제로 실행한다. 끝나면 메모리 호출 기록을 `GITHUB_MEMORY_CALLS` 에 쓰고 종료 코드를 main 의 값으로 둔다.
- `worker/worker-report.ts`, `hooks/block-worker-done.ts`, `hooks/block-review-cap-comment.ts`, `queue/reserve-migration.ts` 는 종료 코드를 돌려주는 `main` 을 내보내고 `import.meta.main` 일 때만 스스로 돈다. 훅의 `process.exit(0)` 는 스스로 돌 때의 마지막 줄로 옮긴다.
- 바꿀 테스트: `worker-report.spec.ts`, `review-spec.spec.ts`, `block-worker-done.spec.ts`, `block-review-cap-comment.spec.ts`, `reserve-migration.spec.ts`, `fb-merge-before-fix.spec.ts`(작업 보고와 보류 확인 경로), `launch-worker-review.spec.ts`(리뷰 띄우기의 PR 조회). 프로세스로 띄우던 사례는 `github-memory-main.ts` 를 띄우고, GitHub 에 닿지 않는 사례(사용법, 인자 오류)는 지금처럼 스크립트를 직접 띄운다.
- 같은 프로세스 함수를 부르는 `review-request.spec.ts`, `review-round-cap.spec.ts`, `review-cap-coordinator.spec.ts` 는 `withGitHub(new MemoryGitHub(...), ...)` 로 감싸고 댓글 POST 규칙을 메모리 모델의 `comments` 와 실패 꾸미기로 바꾼다. 이 테스트의 봇 리뷰 GraphQL 같은 PR1 메서드도 메모리 모델로 꾸민다.
- `merge-with-finish.spec.ts`: 머지 큐 자식을 띄우는 사례 중 진짜 `merge_queue.ts` 를 가짜 gh 로 돌리는 사례는 위 규칙대로 PR4 로 미룬다. `withLaunch` 는 이 PR 에서 자리만 두고 바꿔 넣는 테스트(`merge-with-finish.spec.ts` 의 대기열 사례 하나)를 하나 더한다.

## 검증

```bash
node scripts/run-tests.ts skills/orch/tests/merge-queue.spec.ts skills/orch/tests/merge-queue-overlap.spec.ts skills/orch/tests/merge-queue-runner.spec.ts skills/orch/tests/queue-gate.spec.ts skills/orch/tests/queue-gate-integration.spec.ts skills/orch/tests/queue-migrations.spec.ts skills/orch/tests/fb-rereview-rule.spec.ts
node scripts/run-tests.ts skills/orch/tests/merge-with-finish.spec.ts skills/orch/tests/finish-pr.spec.ts skills/orch/tests/notify-conflicts.spec.ts skills/orch/tests/reserve-migration.spec.ts skills/orch/tests/fb-merge-before-fix.spec.ts skills/orch/tests/launch-worker-review.spec.ts
node scripts/run-tests.ts skills/orch/tests/review-request.spec.ts skills/orch/tests/review-round-cap.spec.ts skills/orch/tests/review-cap-coordinator.spec.ts skills/orch/tests/worker-report.spec.ts skills/orch/tests/review-spec.spec.ts skills/orch/tests/block-worker-done.spec.ts skills/orch/tests/block-review-cap-comment.spec.ts
test ! -e skills/orch/tests/fixtures/queue-gate-run.ts
```

## 변경 파일

| 파일 | 변경 |
|---|---|
| `skills/orch/tests/fixtures/github-memory.ts` | 수정 (머지 큐 동작, 옮긴 명령 검사) |
| `skills/orch/tests/fixtures/merge-queue-run.ts` | 수정 (메모리 모델) |
| `skills/orch/tests/fixtures/gate-memory-run.ts` | 수정 (호출 줄 도우미) |
| `skills/orch/tests/fixtures/queue-gate-run.ts` | 삭제 |
| `skills/orch/tests/fixtures/github-memory-main.ts` | 신규 |
| `skills/orch/tests/fixtures/review-memory.ts` | 신규 (리뷰 요청과 리뷰 상한 테스트의 메모리 모델) |
| `skills/orch/tests/fixtures/launch-worker-run.ts` | 수정 (메모리 모델로 감싸기) |
| `skills/orch/scripts/worker/worker-report.ts` | 수정 (main 내보내기) |
| `skills/orch/scripts/queue/reserve-migration.ts` | 수정 (main 내보내기) |
| `skills/orch/hooks/block-worker-done.ts` | 수정 (main 내보내기) |
| `skills/orch/hooks/block-review-cap-comment.ts` | 수정 (main 내보내기) |
| `skills/orch/scripts/worker/send-to-worker.ts` | 수정 (main 내보내기, fb-merge-before-fix 가 메모리 실행기로 부른다) |
| `skills/orch/scripts/queue/merge-with-finish.ts` | 수정 (main 내보내기, 직접 실행일 때만 신호 처리기를 둔다) |
| `skills/orch/tests/queue-gate.spec.ts` | 수정 |
| `skills/orch/tests/fb-rereview-rule.spec.ts` | 수정 |
| `skills/orch/tests/merge-queue.spec.ts` | 수정 |
| `skills/orch/tests/merge-queue-overlap.spec.ts` | 수정 |
| `skills/orch/tests/queue-migrations.spec.ts` | 수정 |
| `skills/orch/tests/merge-with-finish.spec.ts` | 수정 (withLaunch 사례) |
| `skills/orch/tests/reserve-migration.spec.ts` | 수정 |
| `skills/orch/tests/review-request.spec.ts` | 수정 |
| `skills/orch/tests/review-round-cap.spec.ts` | 수정 |
| `skills/orch/tests/review-cap-coordinator.spec.ts` | 수정 |
| `skills/orch/tests/worker-report.spec.ts` | 수정 |
| `skills/orch/tests/review-spec.spec.ts` | 수정 |
| `skills/orch/tests/block-worker-done.spec.ts` | 수정 |
| `skills/orch/tests/block-review-cap-comment.spec.ts` | 수정 |
| `skills/orch/tests/fb-merge-before-fix.spec.ts` | 수정 |
| `skills/orch/tests/launch-worker-review.spec.ts` | 수정 |
