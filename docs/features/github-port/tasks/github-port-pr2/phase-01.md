# Phase 01. 머지 큐 동작의 고정 입력 기록과 gh 호출 차례

**Execution profile**: standard

## 목표

옮기기 전 코드로 머지 큐 동작의 고정 입력 기록을 같은 프로세스 갈래(`inproc`)로 남긴다. 기록에는 출력, 종료 코드, 상태 파일과 `gh()` 에 넘긴 `(args, opts)` 차례가 든다.
phase 3 이 호출을 옮긴 뒤 같은 기록이 그대로 통과하면 출력과 호출 수가 같다는 증거가 된다.

**범위 외**: 포트 메서드(phase 2), 호출부 옮기기(phase 3), 테스트 옮기기(phase 4).

## 컨텍스트

**요구사항**: REQ3, REQ4

**근거 문서**: `docs/features/github-port/spec.md`, `docs/features/github-port/design.md` 의 "PR2 머지 큐의 동작", "검증 전략" 표 REQ3, REQ4 행, "호출 수 비교"

- 같은 프로세스 갈래는 PR1 이 만들었다. `skills/orch/tests/fixtures/golden-run.ts` 의 `Input.inproc` 와 `golden-inproc.ts`, 머지 전 검사 사례는 `golden-gate-cases.ts` 에 있다. 규칙은 `matchRule`(`modules/testkit/fake-bin.ts`)로 위에서부터 고르고, 상태를 바꾸지 않는다.
- 지금 `tests/golden/queue/{merge,ci-failure,conflict}` 는 가짜 gh 실행 파일(`FAKE_GH`)로 프로세스를 띄워 `ghCalls` 가 없다. 이 사례는 PR4 가 가짜 gh 를 지울 때 정리하므로 이 PR 에서는 그대로 둔다.
- 머지 큐(`queue/merge_queue.ts`)와 마무리(`queue/finish-pr.ts`)는 `main(argv, runner)` 를 내보낸다. 머지 전 검사(`queue/gate.ts`)도 같다.

## 의도 메모

- 규칙이 상태를 바꾸지 않으므로 머지 뒤 상태 조회는 `--json state` 만 따로 맞추는 규칙으로 MERGED 를 준다. `matchRule` 은 인자 낱말이 모두 들어 있는지로 고르므로 `state` 낱말 규칙은 여러 필드를 쉼표로 이은 조회에 걸리지 않는다.
- 사례는 이 PR 이 옮기는 호출 경로를 하나 이상씩 지나도록 둔다.

## 작업 항목

### 1. `skills/orch/tests/fixtures/golden-queue-cases.ts`(신규) 머지 큐와 마무리 사례

`golden-gate-cases.ts` 의 꼴을 따른다. `golden-run.ts` 의 `cases()` 가 `gateCases()` 와 함께 합친다.

| 사례 | 명령 | 지나는 호출 | 기대 |
|---|---|---|---|
| `queue-port/merge` | `queue/merge_queue.ts` | pr view, 규칙, `pr merge --match-head-commit`, `pr list --base`(빈 목록), 원격 브랜치 삭제 | `QUEUE-DONE`, 0 |
| `queue-port/head-mismatch` | 같음 | `pr merge` 가 종료 코드 1 과 HEAD 불일치 글 | 머지 실패 줄, 0 아닌 코드 |
| `queue-port/retarget-fails` | 같음(`--keep-branch` 없이) | 머지 성공, `pr list --base` 가 내 PR 하나, `api user`, `pr edit --base` 실패 | "base 를 옮기지 못해 남긴다" 줄 |
| `queue-port/behind` | 같음(`--require-up-to-date`) | `api .../compare/main...<HEAD> --jq .behind_by` 가 0 | `QUEUE-DONE`, 0 |
| `gate/rereview-comment` | `queue/gate.ts` | 믿는 봇 설정, 재리뷰 요청 댓글 POST(`lib/review-request.ts`) | 판정 줄, 댓글 POST 가 `ghCalls` 에 든다 |
| `finish/merged` | `queue/finish-pr.ts` | `pr view --json <PR_FIELDS>`(MERGED). 보드 행이 필요한 `prState` 의 조회는 기존 `finish-pr.spec.ts` 와 계약 시나리오가 본다 | 마무리 줄 |
| `review-request/view-fails` | `queue/review-request.ts` | `pr view --json headRefOid,url` 이 종료 코드 1 과 stderr | `ghJson` 실패 글, 1 |
| `review-request/view-timeout` | 같음 | 같은 조회가 시간 초과(`{ code: 124, timedOut: true }`) | 실패 글, 1 |
| `review-spec/view-fails` | `spec/review-spec.ts` | `pr view --json number,title,url,headRefName,state` 실패 | "PR #N 를 읽지 못했다" 글, 0 아닌 코드 |

- `golden-inproc.ts` 는 `main(args, runner)` 를 `withRun(runner, ...)` 안에서 부른다. `queue/review-request.ts`, `spec/review-spec.ts` 의 `main` 은 runner 를 받지 않아, 감싸지 않으면 gh() 가 실행 파일을 찾는다. 머지 전 검사 사례의 기록은 그대로여야 한다.
- 머지 큐 사례는 orca 규칙(알림 보내기에 빈 응답)을 함께 준다(`golden-run.ts` 의 queue 갈래와 같은 값).
- 규칙의 `times` 칸(그만큼 맞은 뒤 건너뜀)을 `golden-inproc.ts` 에 더해 머지 전 OPEN, 뒤 MERGED 를 꾸민다. 규칙이 상태를 바꾸지 않으므로 머지 전에 `--json state` 한 칸 조회가 있는지 먼저 돌려 본다(`queue/steps/gate.ts` 의 스냅샷 없는 갈래). 있으면 그 사례의 MERGED 규칙을 다른 방법으로 준다.
- gh 응답 규칙은 `golden-gate-cases.ts` 의 `ghRules` 를 내보내 다시 쓰거나 같은 꼴로 둔다. git 규칙은 머지 큐가 부르는 `ls-remote`, `push --delete`, `fetch` 를 0 으로 끝낸다.
- 실제로 돌려 보고 지나는 호출과 기대를 맞춘다. 사례가 기대한 호출을 지나지 않으면 규칙을 고친다(기대 열은 지나야 할 경로다).

### 2. 기록 남기기

옮기기 전 코드에서 사례마다 기록을 남긴다. 기존 사례의 기록은 다시 쓰지 않는다.

```bash
node skills/orch/tests/fixtures/golden-run.ts --record --case queue-port/merge
```

## 검증

```bash
node skills/orch/tests/fixtures/golden-run.ts skills/orch/tests/golden/queue-port
node skills/orch/tests/fixtures/golden-run.ts skills/orch/tests/golden/finish
node skills/orch/tests/fixtures/golden-run.ts skills/orch/tests/golden/review-request
node skills/orch/tests/fixtures/golden-run.ts skills/orch/tests/golden/review-spec
node skills/orch/tests/fixtures/golden-run.ts skills/orch/tests/golden/gate
node skills/orch/tests/fixtures/golden-run.ts --case gate/rereview-comment
node scripts/run-tests.ts skills/orch/tests/golden.spec.ts
```

## 변경 파일

| 파일 | 변경 |
|---|---|
| `skills/orch/tests/fixtures/golden-queue-cases.ts` | 신규 |
| `skills/orch/tests/fixtures/golden-gate-cases.ts` | 수정 (규칙 도우미 내보내기, 재리뷰 댓글 사례) |
| `skills/orch/tests/fixtures/golden-run.ts` | 수정 (사례 합치기) |
| `skills/orch/tests/fixtures/golden-inproc.ts` | 수정 (withRun 으로 감싸기) |
| `skills/orch/tests/golden/review-request/view-fails/input.json` | 신규 |
| `skills/orch/tests/golden/review-request/view-fails/result.json` | 신규 |
| `skills/orch/tests/golden/review-request/view-timeout/input.json` | 신규 |
| `skills/orch/tests/golden/review-request/view-timeout/result.json` | 신규 |
| `skills/orch/tests/golden/review-spec/view-fails/input.json` | 신규 |
| `skills/orch/tests/golden/review-spec/view-fails/result.json` | 신규 |
| `skills/orch/tests/golden/queue-port/merge/input.json` | 신규 |
| `skills/orch/tests/golden/queue-port/merge/result.json` | 신규 |
| `skills/orch/tests/golden/queue-port/head-mismatch/input.json` | 신규 |
| `skills/orch/tests/golden/queue-port/head-mismatch/result.json` | 신규 |
| `skills/orch/tests/golden/queue-port/retarget-fails/input.json` | 신규 |
| `skills/orch/tests/golden/queue-port/retarget-fails/result.json` | 신규 |
| `skills/orch/tests/golden/queue-port/behind/input.json` | 신규 |
| `skills/orch/tests/golden/queue-port/behind/result.json` | 신규 |
| `skills/orch/tests/golden/gate/rereview-comment/input.json` | 신규 |
| `skills/orch/tests/golden/gate/rereview-comment/result.json` | 신규 |
| `skills/orch/tests/golden/finish/merged/input.json` | 신규 |
| `skills/orch/tests/golden/finish/merged/result.json` | 신규 |
