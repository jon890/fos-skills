# Phase 03. 머지 전 검사의 읽기를 포트로 옮긴다

**Execution profile**: standard

## 목표

설계 "옮길 파일" 1번 줄의 gh 호출을 `github()` 의 메서드로 바꾼다. phase 1 의 고정 입력 기록이 바꾸지 않은 채 통과해 출력과 `gh()` 호출 차례가 같음을 보인다.

**범위 외**: 테스트를 메모리 모델로 바꾸기(phase 4). 머지, base 옮기기, 댓글을 쓰는 호출(PR2).

## 컨텍스트

**요구사항**: REQ1, REQ3, REQ4

**근거 문서**: `docs/features/github-port/design.md` 의 "옮길 파일", "PR1 포트와 두 구현, 머지 전 검사의 읽기", "검증 전략" REQ1 행

옮길 호출(경로는 `skills/orch/scripts/` 기준)과 포트 메서드:

| 호출부 | 옛 gh 호출 | 메서드 |
|---|---|---|
| `lib/gh.ts` `checkSnapshot` | `pr view N --json statusCheckRollup,headRefOid --jq .` 공유 캐시 | `checks.rollup` |
| `lib/gh.ts` `ruleChecks` | `api --hostname H repos/S/rules/branches/B --jq RULES_JQ` | `repos.requiredChecks` |
| `lib/gh.ts` `currentUser` | `api user --jq .login` | `repos.currentUser` |
| `lib/gh.ts` `ghRepoVisibility`, `ghRepoFacts` | `repo view --json visibility`, `api repos/S` | `repos.info` |
| `lib/gh.ts` `rateLimitReset` | `api --hostname H rate_limit` | `checks.rateLimitReset` |
| `lib/gh.ts` `updateBranch` | `api ... -X PUT .../update-branch` | `pulls.updateBranch` |
| `core/checks.ts` `headRuns` | `api ... actions/runs?head_sha=` | `checks.headRuns`(core 에는 해석 함수 `parseHeadRuns` 만 남는다) |
| `lib/merge-readiness.ts` READERS | `pr view` 여러 꼴, files, 댓글 글, check-runs, runs, jobs, commits status | `pulls.view`, `pulls.files`, `pulls.texts`, `checks.*` |
| `lib/action-job-log.ts` | job 로그 두 번 | `checks.jobLog` |
| `lib/review-bot.ts` | GraphQL 쪽들, 협업자 권한 | `pulls.reviews`, `repos.permission` |
| `lib/review-runs.ts` | 리뷰 워크플로 실행 | `checks.reviewRuns` |
| `lib/pr-files.ts` | `repo view --json url`, `pr view` diffRef, `api --paginate pulls/N/files` | `repos.info`, `pulls.view`, `pulls.files` |
| `queue/steps/pr.ts` `field`, `checkRows` | `pr view N --json F --jq Q`, `checkSnapshot` | `pulls.view` + `renderShape`, `checks.rollup` |
| `queue/steps/checks.ts` | `ruleChecks`, `headRuns`, runs, jobs, rerun POST | `repos.requiredChecks`, `checks.*` |
| `queue/steps/migrations.ts` | `pr view N --json files,state --jq .` | `pulls.view` |
| `queue/gate.ts` | `rateLimitReset` | `checks.rateLimitReset` |

- 호출마다 옵션(cwd 유무, `cache: false`, 공유 캐시, `cacheKey`, `refresh`, `ttlSeconds`, `timeoutMs`)이 다르다. 옮기기 전 값은 phase 1 고정 입력 기록의 `ghCalls` 가 원본이고, 옮긴 뒤 기록이 바뀌지 않아야 한다. 기록이 지나지 않는 호출은 `gh-port.spec.ts` 가 `withGhCall` 로 옛 호출부의 `(args, opts)` 를 그대로 단언한다.
- `queue/steps/pr.ts` 의 `api()` 는 `queue/steps/update.ts`(PR2)만 쓴다. 그 파일로 옮겨 `pr.ts` 에서 gh import 를 없앤다.
- 설정만 읽는 함수(`requiredNames`, `ownAuthors`, `isOwnPr`, `apiTarget`, `RULES_JQ`, `parseNames`, `rulesPlanLimited`)는 `lib/gh.ts` 에 남는다.
- `baseWorkflowFailed`(상주 루프 PR3)는 `lib/gh.ts` 에 그대로 둔다.

## 의도 메모

- 옛 오류 글은 호출부가 `failureText` 와 `GhFailure` 로 만든다. 글이 같은지는 고정 입력 기록의 실패 사례가 본다.
- `lib/gh.ts` 에 남는 이름(`checkSnapshot`, `ruleChecks`, `currentUser`, `ghRepoVisibility`, `ghRepoFacts`, `rateLimitReset`, `updateBranch`)은 포트를 부르는 얇은 함수로 남겨 PR2~4 의 호출부가 그대로 쓴다.

## 작업 항목

### 1. 위 표의 호출부를 포트 메서드로 바꾼다

호출부에 gh 명령줄과 `--jq` 식이 남지 않는다. 인자와 옵션은 gh 구현이 그대로 만든다.

### 2. `skills/orch/tests/github-port-static.spec.ts`(신규) 영역 정적 테스트

- 표의 영역 파일(`lib/merge-readiness.ts`, `lib/action-job-log.ts`, `lib/review-bot.ts`, `lib/review-runs.ts`, `lib/pr-files.ts`, `queue/gate.ts`, `queue/steps/pr.ts`, `queue/steps/checks.ts`, `queue/steps/migrations.ts`, `queue/steps/gate.ts`, `queue/steps/review.ts`, `core/checks.ts`)에 `lib/gh.ts` 의 `gh`, `ghJson`, `ghBin` import 와 `'gh'` 실행 파일 이름이 없다.
- `lib/github/memory.ts` 를 `skills/orch/scripts` 의 다른 파일이 import 하지 않는다.

### 3. `skills/orch/tests/lib-gh.spec.ts` 와 `skills/orch/tests/gh-port.spec.ts`(신규)

- `lib-gh.spec.ts` 의 `checkSnapshot`, `currentUser`, `ruleChecks`, `updateBranch` 사례 가운데 인자와 응답 해석만 보는 것은 gh 구현 테스트(`gh-port.spec.ts`, `withGhCall`)로 옮긴다. TTL 과 캐시 만료 사례(`lib-gh.spec.ts` 의 checkSnapshot 캐시 사례)는 지금처럼 `fakeRun` 위에서 실제 `gh()` 와 예산 처리를 지나게 `lib-gh.spec.ts` 에 남긴다.
- `fb-gate-cancelled.spec.ts` 는 core `headRuns(read, ...)` 대신 `parseHeadRuns` 와 `checks.headRuns` 를 보게 고친다.
- 정적 테스트에는 영역 파일 하나에 `gh(` 직접 호출을 넣은 합성 소스로 검사가 실패하는 단위 사례를 둔다.

### 4. 고정 입력 기록

phase 1 의 `gate/*` 기록과 기존 `queue/*`, `loop/*`, `cleanup/*` 기록을 고치지 않고 통과시킨다.

## 검증

```bash
node scripts/run-tests.ts skills/orch/tests/golden.spec.ts skills/orch/tests/github-port-static.spec.ts skills/orch/tests/gh-port.spec.ts skills/orch/tests/lib-gh.spec.ts skills/orch/tests/core-boundary.spec.ts skills/orch/tests/github-contract.spec.ts
node scripts/run-tests.ts skills/orch/tests/queue-gate.spec.ts skills/orch/tests/merge-queue.spec.ts skills/orch/tests/lib-merge-readiness.spec.ts skills/orch/tests/lib-review-bot.spec.ts skills/orch/tests/fb-gate-cancelled.spec.ts
node scripts/run-tests.ts --changed
node scripts/run-tests.ts --tsc-only
```

## 변경 파일

| 파일 | 변경 |
|---|---|
| `skills/orch/scripts/lib/gh.ts` | 수정 |
| `skills/orch/scripts/core/checks.ts` | 수정 |
| `skills/orch/scripts/lib/merge-readiness.ts` | 수정 |
| `skills/orch/scripts/lib/action-job-log.ts` | 수정 |
| `skills/orch/scripts/lib/review-bot.ts` | 수정 |
| `skills/orch/scripts/lib/review-runs.ts` | 수정 |
| `skills/orch/scripts/lib/pr-files.ts` | 수정 |
| `skills/orch/scripts/lib/github/port.ts` | 수정 |
| `skills/orch/scripts/lib/github/gh-port.ts` | 수정 |
| `skills/orch/scripts/lib/github/memory.ts` | 수정 |
| `skills/orch/scripts/queue/gate.ts` | 수정 |
| `skills/orch/scripts/queue/steps/pr.ts` | 수정 |
| `skills/orch/scripts/queue/steps/checks.ts` | 수정 |
| `skills/orch/scripts/queue/steps/migrations.ts` | 수정 |
| `skills/orch/scripts/queue/steps/update.ts` | 수정 (api 옮김) |
| `skills/orch/scripts/loop/steps/ci.ts` | 수정 (headRuns 호출 꼴) |
| `skills/orch/tests/github-port-static.spec.ts` | 신규 |
| `skills/orch/tests/gh-port.spec.ts` | 신규 |
| `skills/orch/tests/lib-gh.spec.ts` | 수정 |
| `skills/orch/tests/fb-gate-cancelled.spec.ts` | 수정 |
| `skills/orch/changes/github-port-pr1.patch.md` | 신규 |
