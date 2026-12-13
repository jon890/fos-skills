# Phase 03. 머지 큐 동작과 작업 보고, 스펙 리뷰의 호출부 옮기기

**Execution profile**: standard

## 목표

설계 "옮길 파일" 2번 줄의 호출부가 `github()` 의 포트 메서드와 `outside()` 만 부르게 바꾸고, 머지 큐와 마무리 띄우기에 바꿔 넣을 자리(`withLaunch`)를 둔다.
phase 1 의 고정 입력 기록이 그대로 통과해 출력과 gh 호출 차례가 같음을 보인다.

**범위 외**: 테스트를 메모리 모델로 바꾸기(phase 4). 상주 루프와 정리(PR3), 이슈와 분배(PR4)가 부르는 같은 함수의 그 영역 호출.

## 컨텍스트

**요구사항**: REQ1, REQ3, REQ4

**근거 문서**: `docs/features/github-port/design.md` 의 "옮길 파일", "PR2 머지 큐의 동작", DECISION8, DECISION11

- 옛 인자와 옵션은 phase 2 의 표다. 실패 글은 `port.ts` 의 `failureText` 가 `ghJson` 과 같은 글을 만든다.
- `lib/gh.ts` 의 `updateBranch` 는 PR1 에서 포트를 부르게 바뀌었다. `queue/steps/update.ts` 는 base 비교만 옮긴다.
- `queue/notify-conflicts.ts` 는 `lib/gh.ts` 의 설정 함수(`apiTarget`, `isOwnPr`, `ownAuthors`)만 부르고 `queue/steps/setup.ts` 는 `lib/gh.ts` 를 import 하지 않는다. 그래서 두 파일은 코드가 바뀌지 않고 정적 테스트의 영역 목록에만 든다. `notify-conflicts.ts` 가 부르는 `lib/conflicts.ts` 의 PR 목록은 PR3 영역이다.
- `lib/continue-worker.ts` 는 PR 조회 두 곳만 옮긴다. 스펙 파일 읽기는 PR4 다(설계 "한 파일이 둘 이상의 PR 에 걸리면").
- 정적 검사(`skills/orch/tests/github-port-static.spec.ts`)의 `AREA` 는 `scripts` 기준 경로다. 훅은 `../hooks/` 로 적는다.

## 의도 메모

- phase 3 의 검증은 phase 4 가 고치기 전의 기존 테스트를 그대로 돌린다. 포트는 옛 인자와 옵션으로 `gh()` 를 부르므로 기존 가짜 gh 로 그대로 통과해야 한다. 여기서 깨지면 phase 4 의 단언 수정에 회귀가 가려지기 전에 잡는다.
- `ghJson` 의 실패 글은 `failureText(failure)` 로 같게 만든다. `ghJson` 의 `{ ok, data }` 꼴을 쓰는 호출부는 `Got` 의 `value` 로 바꾼다.
- 머지 큐의 `field()` 반복, `mergeable` 다시 읽기 같은 재시도는 호출부에 그대로 둔다(설계 DECISION3).
- `withLaunch` 는 `AsyncLocalStorage` 로 `runInherit` 와 `launch` 두 함수를 바꿔 넣는다. 운영 경로는 지금 함수를 그대로 쓴다. 바꾼 함수는 phase 4 의 테스트가 쓴다.

## 작업 항목

### 1. 머지 큐 단계

- `queue/steps/merge.ts`: 머지는 `github().pulls.merge(n, { method, matchHead: p.ph })`, 쌓인 PR 은 `pulls.list({ state: 'open', base: p.branch, fields: 'number,author,url' }, { cache: false })`, base 옮기기는 `pulls.editBase(pr.number, p.base)`. 머지 결과 줄은 성공과 실패 모두 `stdout + stderr` 의 마지막 줄이다.
- `queue/steps/update.ts`: `api()` 를 지우고 `github().repos.behindBy({ host: p.apiHost, slug: `${p.owner}/${p.repo}` }, p.base, p.ph)` 를 두 곳에서 부른다. 실패면 빈 글로 읽어 지금처럼 "base 와 비교 실패" 로 멈춘다.
- `lib/review-request.ts`: 댓글은 `github().pulls.comment(target, target.number, body, { cwd: repo })`. 실패 글은 `failure.stderr || failure.stdout`.

### 2. 마무리와 큐 명령

- `queue/finish-pr.ts`: `waitMerged` 는 `pulls.viewJson(args.pr, PR_FIELDS, { cwd: repo, timeoutMs: RUN_TIMEOUT_MS })`, `prState` 는 같은 메서드에 `shape: '.state'`. 배포 실행 목록은 `outside().deployRuns(...)`.
- `queue/reserve-migration.ts`, `queue/review-request.ts`: `pulls.list`, `pulls.viewJson` 으로 바꾸고 실패 글은 `failureText`.
- `queue/merge-with-finish.ts`: `withLaunch({ runInherit?, launch? }, action)` 와 `launcher()` 를 더하고, 머지 큐 실행(`runInherit`)과 마무리 띄우기(`launch`)가 `launcher()` 를 거친다.

### 3. 작업 보고, 스펙 리뷰, worker 띄우기, 훅

- `worker/worker-report.ts`, `lib/fix-hold.ts`, `spec/review-spec.ts`, `lib/review-launch.ts`: `pulls.viewJson` 에 옛 옵션 그대로.
- `lib/continue-worker.ts`: 두 `pulls.list` 모두 `order: 'head-first'` 와 `limit: 5` 다. 머지된 PR 조회는 `{ cwd: repo, prHistory: false }` 다.
- `hooks/block-worker-done.ts`: `pulls.list({ state: 'open', head: branch, fields: 'number,headRefName,isCrossRepository', order: 'head-first' }, { cwd, timeoutMs, killSignal: 'SIGKILL', cache: false, repoFromCwd: true })`.
- `hooks/block-review-cap-comment.ts`: `pulls.viewJson(post.pr || null, 'headRefOid,url,number', { ...(post.repo ? { repo: post.repo } : {}), cwd: post.cwd, cache: false, timeoutMs })`. 옛 호출은 빈 번호와 빈 `--repo` 를 인자에서 뺐다.

### 4. 정적 검사와 변경 조각

- `skills/orch/tests/github-port-static.spec.ts` 의 `AREA` 에 위 파일과 `queue/steps/update.ts`, `queue/steps/setup.ts`, `queue/notify-conflicts.ts`, `queue/merge-with-finish.ts` 를 더한다. 머리 주석의 "PR1 영역" 을 PR1, PR2 영역으로 고친다.
- `skills/orch/changes/github-port-pr2.patch.md`(신규): 머지 큐의 동작과 작업 보고, 스펙 리뷰가 GitHub 를 포트로 부르고 출력과 gh 인자는 같다는 한 줄과, 테스트가 메모리 모델로 돈다는 한 줄.

## 검증

```bash
node skills/orch/tests/fixtures/golden-run.ts
node scripts/run-tests.ts skills/orch/tests/merge-queue.spec.ts skills/orch/tests/merge-queue-overlap.spec.ts skills/orch/tests/merge-with-finish.spec.ts skills/orch/tests/finish-pr.spec.ts skills/orch/tests/reserve-migration.spec.ts skills/orch/tests/worker-report.spec.ts skills/orch/tests/review-spec.spec.ts skills/orch/tests/block-worker-done.spec.ts skills/orch/tests/block-review-cap-comment.spec.ts skills/orch/tests/review-request.spec.ts skills/orch/tests/fb-rereview-rule.spec.ts skills/orch/tests/fb-merge-before-fix.spec.ts skills/orch/tests/launch-worker-review.spec.ts skills/orch/tests/continue-worker.spec.ts
node scripts/run-tests.ts skills/orch/tests/github-port-static.spec.ts skills/orch/tests/golden.spec.ts skills/orch/tests/github-contract.spec.ts
node scripts/run-tests.ts --tsc-only
```

## 변경 파일

| 파일 | 변경 |
|---|---|
| `skills/orch/scripts/queue/steps/merge.ts` | 수정 |
| `skills/orch/scripts/queue/steps/update.ts` | 수정 |
| `skills/orch/scripts/lib/review-request.ts` | 수정 |
| `skills/orch/scripts/queue/finish-pr.ts` | 수정 |
| `skills/orch/scripts/queue/reserve-migration.ts` | 수정 |
| `skills/orch/scripts/queue/review-request.ts` | 수정 |
| `skills/orch/scripts/queue/merge-with-finish.ts` | 수정 (withLaunch) |
| `skills/orch/scripts/worker/worker-report.ts` | 수정 |
| `skills/orch/scripts/lib/fix-hold.ts` | 수정 |
| `skills/orch/scripts/spec/review-spec.ts` | 수정 |
| `skills/orch/scripts/lib/review-launch.ts` | 수정 |
| `skills/orch/scripts/lib/continue-worker.ts` | 수정 (PR 조회 두 곳) |
| `skills/orch/hooks/block-worker-done.ts` | 수정 |
| `skills/orch/hooks/block-review-cap-comment.ts` | 수정 |
| `skills/orch/tests/github-port-static.spec.ts` | 수정 (영역 목록) |
| `skills/orch/changes/github-port-pr2.patch.md` | 신규 |
