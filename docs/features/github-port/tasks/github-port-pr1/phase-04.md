# Phase 04. 머지 전 검사 테스트를 메모리 모델로 바꾼다

**Execution profile**: standard

## 목표

머지 전 검사 테스트가 가짜 gh 실행 파일 없이 메모리 모델로 GitHub 상태를 꾸미고 `queue/gate.ts` 의 `main` 을 부른다. `tests/fixtures/queue-gate-run.ts` 를 지운다.

**범위 외**: 머지 큐 테스트(PR2). 머지 큐와 결과를 나란히 비교하는 사례의 머지 큐 쪽은 지금 가짜를 그대로 쓴다.

## 컨텍스트

**요구사항**: REQ5

**근거 문서**: `docs/features/github-port/design.md` 의 "테스트 옮기기", "PR1 포트와 두 구현, 머지 전 검사의 읽기" 의 테스트 줄

- 대상: `queue-gate.spec.ts`, `queue-gate-integration.spec.ts`, `fb-gate-wait-state.spec.ts` 의 대기 판단 사례, `queue-migrations.spec.ts`, `lib-merge-readiness.spec.ts`(모두 `skills/orch/tests/`). `mem-gate.spec.ts` 는 메모리 압박 대기 테스트이고 `fb-gate-cancelled.spec.ts` 는 가짜 gh 를 쓰지 않는 단위 테스트라 대상이 아니다(설계 PR1 테스트 줄에 있던 두 이름).
- 리뷰 요청 댓글을 다는 사례(`fb-rereview-rule.spec.ts` 전부(바꾸지 않는다), `queue-gate.spec.ts` 의 재리뷰 요청 사례)는 댓글 쓰기(`lib/review-request.ts`)가 PR2 에서 옮겨진다. 이 사례만 `queue-gate-run.ts` 로 돌리고 그 실행기는 PR2 에서 지운다(코디네이터 확인 2026-12-13).
- 지금 테스트의 PR 상태는 가짜 gh 의 상태 JSON(`tests/fixtures/merge-queue-fakes.ts` 머리 주석의 상태 키)이다. 이 꼴을 메모리 모델 상태로 바꾸는 도우미 `memoryFromFakeState` 를 두어 테스트의 상태 꾸밈을 그대로 쓴다. 이 도우미는 gh 명령줄을 모른다.
- `queue/gate.ts` 는 `process.chdir` 와 표준 출력을 쓰므로 테스트마다 자식 node 프로세스 하나에서 `withGitHub(memory, () => main(argv, runner))` 를 부른다. 자식 안에서 gh 실행 파일을 띄우지 않는다. git 은 지금처럼 함수 가짜(`statefulRun`)다.
- 리뷰 요청 댓글을 다는 사례는 그 동작이 PR2 에서 옮겨지므로 지금 가짜로 남긴다.

## 의도 메모

- 기각: 테스트 프로세스 안에서 `main` 을 바로 부르는 방법. `process.chdir` 와 표준 출력이 전역이라 `concurrency: 4` 의 테스트끼리 섞인다. 자식 하나에서 부르면 gh 실행 파일은 없어지고 테스트 동시 실행은 그대로다.
- 머지 큐와 결과를 비교하는 사례는 두 쪽에 같은 상태를 준다. 머지 큐 쪽은 PR2 에서 메모리 모델로 바뀐다.

## 작업 항목

### 1. `skills/orch/tests/fixtures/github-memory.ts`(신규)

- `memoryFromFakeState(state, threads)`: 가짜 상태 JSON 을 `MemoryGitHub` 로 바꾼다. 칸마다 옮길 곳:

| 가짜 칸 | 메모리 모델 |
|---|---|
| `<번호>` 의 PR 필드, `files`, `files_rest`, `issue_comments`, `reviews_rest`, `review_comments`, `bot_review` | PR 사실과 글, 봇 리뷰 노드 |
| `_rules`, `_user`, `_visibility`, `_url`, `_head_runs`, `_runs`, `_jobs`, `_check_runs`, `_job_logs`, `_workflow_runs` | 저장소 사실과 Actions 상태 |
| `_rules_error`, `_view_fails`, `body_view_fails`, `files_fail`, `comments_fail`, `_visibility_fails`, `_workflow_runs_fail`, `_api_fails` | `failNext` 또는 메서드별 늘 실패 |
| `appear`, `after_rerun`, `bot_review.appear`, `_workflow_runs_left` | `onCall` |
| `_reject_escape_flag` | 옮기지 않는다. gh CLI 의 동작이라 `gh-port.spec.ts` 가 본다 |
| `_quota_api`(별도 러너) | 커밋 상태, 실행의 job 목록, 실행, 쓰기 권한으로 옮긴다. 머지 전 검사 쪽은 `FAKE_NOW` 로 시각을 고정해 새 실행기로 돈다 |
| `error`, `transition`, `resources`(`fb-gate-wait-state.spec.ts` 의 가짜 gh 가 더한 칸) | 그 호출의 실패, 체크 조회마다 바뀌는 PR, 한도 초기화 시각 |
- `fakeStateFromMemory(memory)`: 끝난 뒤 상태를 테스트가 다시 읽는 사례를 위해 상태 파일에 되돌려 쓴다.

### 2. `skills/orch/tests/fixtures/gate-memory-run.ts`(신규)

- `FAKE_STATE` 를 읽어 `memoryFromFakeState` 로 만들고 `withGitHub(memory, () => main(argv, runner))` 를 부른다. runner 는 git 만 `statefulRun` 으로 넘기고 `gh` argv 를 받으면 그 호출을 `FAKE_GH_CALLS` 파일에 적고 종료 코드 97 로 실패한다. `--threads-cmd 'echo N'` 의 N 을 PR 의 미해결 스레드 수로 쓴다. 끝나면 상태를 되돌려 쓴다.
- 대상 테스트는 `FAKE_GH_CALLS` 가 비었는지(가짜 gh 호출 0번) 단언한다.
- `echo N` 이 아닌 스레드 명령은 시작할 때 한 번 bash 로 돌려 그 출력이나 실패를 스레드 조회의 답으로 쓴다. `GATE_REAL_GIT=1` 이면 git 은 실제 git 이다(임시 저장소를 쓰는 `fb-gate-wait-state.spec.ts`).
- 메모리 모델에 모든 호출 직전 훅(`onEveryCall`)과 덮어쓸 수 있는 봇 리뷰 한 쪽(`reviewPage`)을 둔다. 가짜 상태의 호출마다 바뀌는 칸을 이 둘로 흉내 낸다.
- 메모리 모델의 스레드 조회는 gh 구현처럼 gh() 를 거치지 않는다. 틱 오프라인과 연결 기록을 건너뛰고 한도 오류만 `GhRateLimit` 으로 던진다. 두 구현이 같은지는 `github-port.spec.ts` 가 본다.

### 3. 대상 테스트를 새 실행기로 바꾼다

- `GATE_RUNNER` 를 `gate-memory-run.ts` 로 바꾸고, gh 가짜 로그(`FAKE_LOG`)로 gh 명령줄을 보던 단언은 메모리 모델 호출 기록(`calls` 파일)으로 바꾼다.
- `lib-merge-readiness.spec.ts` 는 `withGitHub(memory, ...)` 로 `checkReadiness` 를 같은 프로세스에서 부른다. gh 인자 차례를 보던 단언은 메모리 모델의 호출 기록(메서드 이름 차례)으로, fresh 캐시 사례는 `checks.rollup` 에 `fresh` 가 넘어갔는지로 바꾼다.

### 4. `skills/orch/tests/fixtures/queue-gate-run.ts` 의 처리

리뷰 요청 사례만 쓰고 PR2 에서 지운다고 머리 주석에 적는다.

## 검증

```bash
node scripts/run-tests.ts skills/orch/tests/queue-gate.spec.ts skills/orch/tests/queue-gate-integration.spec.ts skills/orch/tests/fb-gate-wait-state.spec.ts skills/orch/tests/queue-migrations.spec.ts skills/orch/tests/fb-rereview-rule.spec.ts skills/orch/tests/lib-merge-readiness.spec.ts
node scripts/run-tests.ts skills/orch/tests/golden.spec.ts skills/orch/tests/github-port-static.spec.ts skills/orch/tests/github-contract.spec.ts
node scripts/run-tests.ts --tsc-only
```

## 변경 파일

| 파일 | 변경 |
|---|---|
| `skills/orch/tests/fixtures/github-memory.ts` | 신규 |
| `skills/orch/tests/fixtures/gate-memory-run.ts` | 신규 |
| `skills/orch/tests/fixtures/queue-gate-run.ts` | 수정 (리뷰 요청 사례 전용 머리 주석) |
| `skills/orch/tests/queue-gate.spec.ts` | 수정 |
| `skills/orch/tests/queue-gate-integration.spec.ts` | 수정 |
| `skills/orch/tests/fb-gate-wait-state.spec.ts` | 수정 |
| `skills/orch/tests/queue-migrations.spec.ts` | 수정 |
| `skills/orch/tests/github-port.spec.ts` | 수정 (스레드 명령 실패를 두 구현이 같게 내는지) |
| `skills/orch/tests/lib-merge-readiness.spec.ts` | 수정 |
| `skills/orch/scripts/lib/github/memory.ts` | 수정 |
