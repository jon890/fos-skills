# Phase 02. 상주 루프와 정리의 포트 메서드와 두 구현

**Execution profile**: standard

## 목표

PR3 호출부가 쓸 포트 메서드를 옛 호출과 같은 인자와 옵션으로 더하고, gh 구현과 메모리 모델, 계약 시나리오를 함께 맞춘다.
포트 밖으로 남는 배포 실행 목록과 base workflow 실패 조회는 `lib/github/outside.ts` 에 둔다.

**범위 외**: 호출부 옮기기(phase 3), 영역 테스트 옮기기(phase 4).

## 컨텍스트

**요구사항**: REQ4

**근거 문서**: `docs/features/github-port/design.md` 의 "포트 (PR1)", "메모리 모델 (PR1)", "녹화", DECISION3, DECISION4, DECISION11

- 포트 타입은 `skills/orch/scripts/lib/github/types.ts`, gh 구현은 `gh-port.ts`(`ghArgv` 의 순수 함수가 인자와 옵션을 만든다), 메모리 모델은 `memory.ts` 다.
- 계약 시나리오는 `skills/orch/tests/fixtures/github-record.ts` 의 `synthetic()` 가 `github-recorded/synthetic-*.json` 으로 쓰고 `github-contract.spec.ts` 가 두 구현에 돌린다.
- 대부분의 `pr view`, `pr list` 는 PR2 의 `pulls.viewJson`, `pulls.list` 로 덮인다. 모자란 것은 아래 표다(코드에서 읽었다).

| 호출부 | 옛 인자 | 옛 옵션 | 모자란 것 |
|---|---|---|---|
| `lib/pr-lookup.ts` 이름별 | `pr list --head <b> --state all --limit 5 --json <F>` | `{ cwd }` | 인자 차례 |
| `board/board-follow.ts` | `pr list --state merged --base <b> --search <sha> --limit 5 --json <F>` | `{ cwd, prHistory: false }` | `--search` |
| `cleanup/steps/remote-branches.ts` | `pr list --state closed --author <a> --limit 100 --json <F>` | `{ cwd, cache: !apply }` | `--author`, `cache: true` |
| `cleanup/steps/prs.ts` | `pr list --state open --base <b> --json number --jq length` | `{ cwd, cache: false }` | `--jq` |
| `lib/last-pr.ts` | `pr list --state <s> [--head <b>] --json <F> --limit <n>` | `{ cwd, cache: !fresh }`(true 도 넘긴다) | 인자 차례, `cache: true` |
| `lib/questions.ts` | `pr list --state all --head <b> --json <F> --limit 100` | `{ cwd }` | 인자 차례 |
| `board/board-follow.ts` 목록 | `pr list --state merged --base <b> --limit <n> --json <F>` | `{ cwd, cacheKey: 'board-follow:<tip>', ttlSeconds: () => 60 }` | 캐시 옵션 |
| `board/board-sync.ts` 상태 | `pr view <n> --json state,isDraft` | `{ cwd, killSignal: 'SIGKILL', cache }`(기본 true) | `cache: true`, 출력이 JSON 이 아니면 글 그대로 읽는다 |
| `board/board-sync.ts` 머지 커밋 | `pr view <n> --json mergeCommit --jq .mergeCommit.oid` | `{ cwd, killSignal: 'SIGKILL' }` | `.mergeCommit.oid` 꼴 |
| `loop/steps/pr-rows.ts` | `pr view <n> --json state --jq .state` | `{ cwd }` | 없음(`viewJson` 의 `.state` 꼴, 메모리 모델도 이미 안다) |
| `loop/steps/ci.ts` 머지 보류 본문 | `pr view <n> --repo <host>/<slug> --json body,headRefOid` | `{ cwd, cache: false }` | `--repo` 가 `--json` 앞 |
| `lib/routing-log.ts` | `pr list --head <b> --state closed --limit 1000 --json <F>` | `{ cwd, timeoutMs, cacheKey, ttlSeconds }` | 인자 차례, 캐시 옵션 |
| `loop/steps/prs.ts` | `pr list --state open --limit 200 --json <F>` | `{ cwd, repoFromCwd: <bool> }` | `repoFromCwd: false` |
| `lib/feedback-loop.ts` | `pr view <n> --json state,mergeCommit` | `{ cwd, host, repoFromCwd, cache: false, timeoutMs }` | `host` |
| `lib/pr-lookup.ts` 묶음 | `api graphql --hostname <h> -f query=<head 별칭 질의>` | `{ cwd }` | 새 메서드 |
| `lib/pr-lookup.ts` 번호 묶음 | `api graphql --hostname <h> -f query=<번호 별칭 질의>` | `{ cwd, refresh: true }` | 새 메서드 |
| `loop/steps/external-prs.ts` | `api --hostname <h> --paginate <path>?per_page=100 --jq '.[] \| [.user.login, .created_at, .html_url] \| @tsv'` | `{ cwd, cache: false }` | 새 메서드 |
| `lib/routing-log.ts` 쪽 읽기 | `api --hostname <h> <endpoint> --paginate --slurp` | `{ cwd, timeoutMs: 10000, cache: false }` | 새 메서드 |
| `lib/routing-log.ts` 실행 시도 | `api --hostname <h> repos/<slug>/actions/runs/<id>/attempts/<n>` | `{ cwd, timeoutMs: 10000, cache: false }` | 새 메서드(쪽 읽기와 같은 메서드의 한 쪽 꼴) |
| `lib/dashboard-pr-titles.ts` | `repo view --json url`, `api graphql --hostname <h> -f owner= -f name= -f query=` | `execFile`, 2.5초, SIGKILL, `GH_REPO`/`GH_HOST` 제거 | 비동기 메서드 |
| `board/board-sync.ts`, `lib/followups.ts` 배포 | `run list --branch <b> --workflow <w> --limit 15 --json headSha,status,conclusion` | `{ cwd }` | 포트 밖(`timeoutMs` 없음) |
| `lib/gh.ts` 의 `baseWorkflowFailed` | `api --hostname <h> repos/<slug>/actions/runs/<id>`, `.../workflows/<id>/runs?branch=..&event=push&status=completed&per_page=1` | `{ cwd }` | 포트 밖 |

## 의도 메모

- `pr list` 의 인자 차례를 query 의 `order` 에 낱말 목록(`['head', 'state', 'limit', 'json']` 처럼)으로도 받는다. 옛 문자열 `state-first`, `head-first` 는 그대로 둔다. 열린 PR 묶기와 캐시 열쇠가 인자 꼴에 기대서다(설계 DECISION3).
- `ttlSeconds` 는 옛 호출부의 콜백 그대로 넘긴다. 계약 시나리오의 `opts` 에는 `plainOpts` 처럼 `'<fn>'` 으로 적는다.
- `CallRead` 를 `GhOptions` 의 `cwd`, `cache`, `timeoutMs`, `killSignal`, `repoFromCwd`, `prHistory`, `refresh`, `host`, `cacheKey`, `ttlSeconds` 로 넓힌다. 준 칸만 넘기는 규칙은 그대로다. 옛 호출이 `false` 나 `true` 를 그대로 넘기던 칸도 같은 값을 넘긴다.
- 출력이 JSON 이 아닌 옛 `gh()` 호출(`--jq .mergeCommit.oid`, `--jq length`, 빈 출력)은 실패 값의 `stdout` 으로 호출부가 옛 판단을 다시 한다. 해석 규칙을 포트에 새로 만들지 않는다.
- 대시보드 제목은 지금처럼 캐시 없이 `execFile(ghBin())` 으로 읽는다(설계 "옮길 파일" 아래 줄). 메모리 모델은 상태에서 바로 답한다.
- 배포 실행 목록과 base workflow 조회는 스펙 범위 밖이라 `outside()` 다. `deployRuns` 의 `timeoutMs` 는 준 때만 넘긴다.

## 작업 항목

### 1. `skills/orch/scripts/lib/github/types.ts`

- `CallRead` 를 위 칸으로 넓히고 `PrListQuery` 에 `search?`, `author?`, `jq?`, 낱말 목록 `order` 를 더한다.
- `pulls.byHeads(ref: RepoRef, heads: string[], read: Read): Got<unknown>`(GraphQL 응답 그대로), `pulls.byNumbers(ref: RepoRef, numbers: number[], withHead: boolean, read: Read & { refresh?: true }): Got<unknown>`.
- `pulls.replyRows(ref: RepoRef, n, kind: 'comments' | 'lineComments', read: { cwd }): Got<string>`(tsv 글 그대로).
- `repos.rest(host: string, endpoint: string, read: CallRead, paginate: boolean): Got<unknown>`. `paginate` 면 `--paginate --slurp` 를 붙인다(routing-log 의 쪽 읽기와 실행 시도 읽기).
- `pulls.viewJson` 의 `read` 에 `repoFirst?: true` 를 더한다. 있으면 `--repo` 를 `--json` 앞에 둔다(`loop/steps/ci.ts`).
- `repos.urlAsync(cwd: string): Promise<string | null>`, `pulls.titlesAsync(ref: RepoRef, keys: (number | string)[], cwd: string): Promise<({ number, title } | null)[] | null>`. 실패나 JSON 아님은 null 이다(옛 동작). GraphQL 별칭 질의 글은 `lib/dashboard-pr-titles.ts` 에서 옮겨 온다.

### 2. `skills/orch/scripts/lib/github/gh-port.ts`

- 위 표의 인자와 옵션을 `ghArgv` 에 더한다. 묶음 GraphQL 질의 글(`headsQuery`, 번호 질의)은 `lib/pr-lookup.ts` 에서 옮겨 온다.

### 3. `skills/orch/scripts/lib/github/memory.ts`

- `listRows` 가 `closed`(MERGED 와 CLOSED), `author`, `search`(PR 사실의 글에 그 낱말이 있는지), `jq: 'length'`(행 수)를 안다.
- `viewJson` 이 `.mergeCommit.oid` 꼴을 안다.
- `byHeads`, `byNumbers` 는 PR 사실에서 GraphQL 별칭 꼴로 답한다. `replyRows` 는 `state.replies[<n>:<kind>]`, `rest` 는 `state.rest[<endpoint>]`, 비동기 두 메서드는 `state.repo.url` 과 PR 제목으로 답한다.
- `MemoryMethod` 에 새 이름을 더한다.

### 4. `skills/orch/scripts/lib/github/outside.ts`

- `deployRuns` 의 `timeoutMs` 를 선택으로 바꾸고, `baseWorkflowFailed(repo, host, slug, base, checks, read?, now?)` 를 시그니처 그대로 `lib/gh.ts` 에서 옮겨 둔다. `read` 의 기본값은 `gh-call.ts` 의 `ghJson` 이다. `lib/gh.ts` 는 같은 이름과 `BASE_FAILURE_MAX_AGE_MS` 를 다시 내보내 `tests/lib-gh.spec.ts` 와 `core/ci-log.ts` 의 import 가 그대로다.

### 5. 계약 시나리오 `skills/orch/tests/fixtures/github-record.ts`

- 새 동기 메서드마다 합성 시나리오 하나씩을 더한다. 비동기 두 메서드(`urlAsync`, `titlesAsync`)는 `ghCall` 을 지나지 않으므로 gh 구현에 `withGhExecAsync`(execFile 자리를 바꾸는 AsyncLocalStorage)를 두고, `gh-port.spec.ts` 가 그 자리에서 실행 파일, 인자, `cwd`, 2.5초 제한, SIGKILL, `GH_REPO`/`GH_HOST` 제거를 본다. 메모리 모델과의 같은 결과는 `github-contract.spec.ts` 에 비동기 사례 하나로 본다. `calls` 의 `args` 와 `opts` 는 위 표의 옛 호출 리터럴에서 옮겨 적는다. `ghArgv` 에서 옮기면 자기 자신과 비교하게 된다.
- `node skills/orch/tests/fixtures/github-record.ts` 로 `synthetic-*.json` 을 다시 쓴다(녹화 파일은 그대로).
- `gh-port.spec.ts` 에 낱말 목록 `order`, `--search`, `--author`, `--jq` 인자 사례를 더한다.

## 검증

```bash
node skills/orch/tests/fixtures/github-record.ts
node scripts/run-tests.ts skills/orch/tests/github-contract.spec.ts skills/orch/tests/gh-port.spec.ts skills/orch/tests/github-port-static.spec.ts skills/orch/tests/lib-gh.spec.ts
npx tsc --noEmit -p .
```

## 변경 파일

| 파일 | 변경 |
|---|---|
| `skills/orch/scripts/lib/github/types.ts` | 수정 (새 메서드와 옵션) |
| `skills/orch/scripts/lib/github/gh-port.ts` | 수정 (ghArgv 와 몸통) |
| `skills/orch/scripts/lib/github/memory.ts` | 수정 (상태와 답) |
| `skills/orch/scripts/lib/github/outside.ts` | 수정 (deployRuns, baseWorkflowFailed) |
| `skills/orch/scripts/lib/gh.ts` | 수정 (baseWorkflowFailed 다시 내보내기) |
| `skills/orch/tests/fixtures/github-record.ts` | 수정 (합성 시나리오) |
| `skills/orch/tests/fixtures/github-recorded/synthetic-*.json` | 신규 |
| `skills/orch/tests/gh-port.spec.ts` | 수정 (인자 사례) |
| `skills/orch/tests/github-contract.spec.ts` | 수정 (비동기 사례) |
