# Phase 02. 머지 큐 동작의 포트 메서드와 두 구현

**Execution profile**: standard

## 목표

PR2 호출부가 쓸 포트 메서드를 옛 호출과 같은 인자와 옵션으로 더하고, gh 구현과 메모리 모델, 계약 시나리오를 함께 맞춘다.
포트 밖으로 남는 배포 workflow 실행 목록은 `lib/github/outside.ts` 에 둔다.

**범위 외**: 호출부 옮기기(phase 3), 영역 테스트 옮기기(phase 4).

## 컨텍스트

**요구사항**: REQ4

**근거 문서**: `docs/features/github-port/design.md` 의 "포트 (PR1)", "메모리 모델 (PR1)", "녹화", DECISION3, DECISION4, DECISION11

- 포트 타입은 `skills/orch/scripts/lib/github/types.ts`, gh 구현은 `gh-port.ts`(메서드마다 `ghArgv` 의 순수 함수가 인자와 옵션을 만든다), 메모리 모델은 `memory.ts` 다.
- 계약 시나리오는 `skills/orch/tests/fixtures/github-record.ts` 의 `synthetic()` 가 `github-recorded/synthetic-*.json` 으로 쓰고 `github-contract.spec.ts` 가 두 구현에 돌린다.
- 옮길 호출의 옛 인자와 옵션(코드에서 읽었다):

| 호출부 | 옛 인자 | 옛 옵션 |
|---|---|---|
| `queue/steps/merge.ts` 머지 | `pr merge <n> --<method> --match-head-commit <HEAD>` | `{ timeoutMs: NO_LIMIT_MS }` |
| `queue/steps/merge.ts` 쌓인 PR | `pr list --state open --base <branch> --json number,author,url` | `{ cache: false }` |
| `queue/steps/merge.ts` base 옮기기 | `pr edit <n> --base <base>` | `{ timeoutMs: NO_LIMIT_MS }` |
| `queue/steps/update.ts` base 비교 | `api --hostname <host> repos/<slug>/compare/<base>...<HEAD> --jq .behind_by` | `{ cache: false }` |
| `lib/review-request.ts` 댓글 | `api --hostname <host> -X POST repos/<slug>/issues/<n>/comments -f body=<본문>` | `{ cwd, cache: false }` |
| `queue/finish-pr.ts` | `pr view <n> --json <PR_FIELDS>`, `pr view <n> --json state --jq .state` | `{ cwd, timeoutMs: RUN_TIMEOUT_MS }` |
| `queue/finish-pr.ts` 배포 | `run list --branch <b> --workflow <w> --limit 15 --json headSha,status,conclusion` | `{ cwd, timeoutMs }`(포트 밖) |
| `queue/reserve-migration.ts` | `pr list --state all --head <b> --limit 20 --json ...`, `pr list --state open --limit 200 --json ...` | `{ cwd }` |
| `queue/review-request.ts`, `spec/review-spec.ts` | `pr view <n> --json <필드>` | `{ cwd }` |
| `worker/worker-report.ts` | `pr view <n> --json <필드>` | `{ cache: false }` |
| `lib/fix-hold.ts` | `pr view <n> --json <필드>` | `{ cwd, cache: false, repoFromCwd: true }` |
| `lib/review-launch.ts` | `pr view <n> --json headRefName,url` | `{ cwd, repoFromCwd: true, timeoutMs: 10_000 }` |
| `hooks/block-review-cap-comment.ts` | `pr view [<n>] --json headRefOid,url,number [--repo <r>]` | `{ cwd, cache: false, timeoutMs }` |
| `hooks/block-worker-done.ts` | `pr list --head <b> --state open --json number,headRefName,isCrossRepository` | `{ cwd, timeoutMs, killSignal: 'SIGKILL', cache: false, repoFromCwd: true }` |
| `lib/continue-worker.ts` | `pr list --head <b> --state open\|merged --json <필드> --limit 5` | `{ cwd }`, `{ cwd, prHistory: false }` |

## 의도 메모

- PR1 의 `pulls.view` 는 늘 `--jq` 와 `cache: false` 를 붙인다. 옛 호출의 옵션이 제각각이라 `pulls.viewJson(n, fields, read)` 를 따로 둔다. `--jq` 는 `read.shape` 가 있을 때만, `--repo` 는 `read.repo` 가 있을 때만 붙이고, 번호가 null 이면 번호 낱말을 뺀다. 옵션은 `cwd`, `cache`, `timeoutMs`, `killSignal`, `repoFromCwd`, `prHistory` 를 준 것만 호출부가 적은 차례 그대로 넘긴다(계약 테스트가 옵션을 JSON 글로 대조한다).
- `pr list` 는 인자 차례가 둘이다. `state-first`(`--state`, `--head`, `--base`, `--limit`, `--json`)와 `head-first`(`--head`, `--state`, `--json`, `--limit`). 열린 PR 묶기(`lib/gh-open-prs.ts`)와 캐시 열쇠가 인자 꼴에 기대므로 차례를 query 의 `order` 로 고른다(설계 DECISION3).
- `pulls.list` 와 `pulls.viewJson` 은 JSON 을 해석만 하고 꼴을 검사하지 않는다(`ghJson` 과 같다). 배열이 아닐 때의 고유 문구("목록이 아니다")는 호출부가 지금처럼 만든다.
- 번호 없는 `viewJson(null)` 은 gh 가 지금 브랜치의 PR 을 고르는 조회다. 메모리 모델은 상태의 `currentPr`(PR 번호)로 답하고, 없으면 404 실패다.
- 머지는 성공해도 gh 출력의 마지막 줄을 찍으므로 `{ stdout, stderr }` 를 돌려준다.
- 계약 시나리오는 합성으로 둔다. 쓰기는 실제 GitHub 를 바꿀 수 없고, 읽기(`viewJson`, `list`)는 녹화 묶음을 다시 받으면 PR1 녹화가 함께 바뀌어 이 PR 의 차이가 커진다. 합성 시나리오도 gh 구현의 `(args, opts)` 를 녹화 대조와 같은 방법으로 본다.
- 배포 workflow 실행 목록은 스펙 범위 밖이라 포트가 아니라 `outside().deployRuns` 다. 이름과 꼴만 `Outside` 에 더하고 몸통은 지금처럼 `gh()` 를 부른다.

## 작업 항목

### 1. `skills/orch/scripts/lib/github/types.ts` 의 메서드

- `repos.behindBy(ref: RepoRef, base: string, head: string): Got<string>` (원래 stdout)
- `pulls.viewJson(n: number | string | null, fields: string, read?: PrViewRead): Got<PrFacts>` 와 `PrViewRead = CallRead & { shape?: PrShape; repo?: string }`, `CallRead = Pick<GhOptions, 'cwd' | 'cache' | 'timeoutMs' | 'killSignal' | 'repoFromCwd' | 'prHistory'>`
- `pulls.list(query: PrListQuery, read?: CallRead): Got<PrFacts[]>`, `PrListQuery = { state: string; head?: string; base?: string; limit?: number; fields: string; order?: 'state-first' | 'head-first' }`
- `pulls.merge(n, how: { method: string; matchHead: string }): Got<{ stdout: string; stderr: string }>`
- `pulls.editBase(n, base: string): Got<string>`
- `pulls.comment(ref: RepoRef, n, body: string, read: { cwd: string }): Got<string>`

### 2. `skills/orch/scripts/lib/github/gh-port.ts`

- 위 표의 인자와 옵션을 `ghArgv` 에 더하고 몸통은 `read()` 로 부른다. `viewJson` 은 `shape` 가 있으면 `parseShape`, 없으면 JSON 으로 읽는다. `list` 는 JSON 배열이 아니면 해석 실패다.

### 3. `skills/orch/scripts/lib/github/memory.ts`

- 상태: `currentPr?: string`, `mergeStdout: string`(머지 성공 출력, 기본 빈 글), `behind: Record<string, string>`(키 `<base>...<head>`), `comments: { n: string; body: string }[]`, `edits: { n: string; base: string }[]`, `merges: { n: string; method: string }[]`.
- `merge` 는 `matchHead` 가 PR 의 `headRefOid` 와 같을 때 `state` 를 `MERGED` 로 바꾸고 `merges` 에 적는다. 다르면 종료 코드 1 과 gh 의 거절 글(`Head branch was modified. Review and try the merge again.`)로 실패한다.
- `editBase` 는 PR 의 `baseRefName` 을 바꾸고 `edits` 에 적는다. `comment` 는 `comments` 에 적고 PR 의 `issue_comments` 글에 더한다.
- `list` 는 `prs` 를 `state`(`all` 이면 모두, `merged` 는 `MERGED`, `open` 은 `OPEN`), `head`, `base` 로 고르고 `limit` 만큼, `fields` 의 칸만 돌려준다. `viewJson` 은 `view` 와 같게 칸을 고르되 `shape` 가 있으면 그 칸만이다.
- `MemoryMethod` 에 새 이름을 더한다.
- 목록 답을 바꿔 넣는 자리 `protected listRows(query): PrFacts[] | undefined` 를 둔다(`reviewPage` 와 같은 방식). 기본은 위의 `prs` 고르기다.

### 4. `skills/orch/scripts/lib/github/outside.ts`

- `Outside` 를 이름 있는 꼴로 바꾸고 `deployRuns(q: { branch: string; workflow: string }, read: { cwd: string; timeoutMs: number }): RunResult` 를 둔다. 몸통은 옛 `gh(['run', 'list', ...])` 그대로다.

### 5. 계약 시나리오 `skills/orch/tests/fixtures/github-record.ts`

- 합성 시나리오의 `calls` 의 `args` 와 `opts` 는 `ghArgv` 가 아니라 위 표의 옛 호출 리터럴에서 옮겨 적는다. `ghArgv` 에서 옮기면 자기 자신과 비교하게 된다.
- 새 메서드마다 합성 시나리오 하나씩과 실패 하나(`merge` HEAD 불일치)를 더하고 `node skills/orch/tests/fixtures/github-record.ts` 로 `synthetic-*.json` 을 다시 쓴다(녹화 파일은 그대로).
- `gh-port.spec.ts` 에 `viewJson` 의 `--repo`, 번호 없는 꼴, `list` 의 두 차례 인자를 확인하는 사례를 더한다.

## 검증

```bash
node skills/orch/tests/fixtures/github-record.ts
node scripts/run-tests.ts skills/orch/tests/github-contract.spec.ts skills/orch/tests/gh-port.spec.ts skills/orch/tests/github-port-static.spec.ts
node scripts/run-tests.ts --tsc-only
```

## 변경 파일

| 파일 | 변경 |
|---|---|
| `skills/orch/scripts/lib/github/types.ts` | 수정 (새 메서드) |
| `skills/orch/scripts/lib/github/gh-port.ts` | 수정 (ghArgv 와 몸통) |
| `skills/orch/scripts/lib/github/memory.ts` | 수정 (상태와 동작) |
| `skills/orch/scripts/lib/github/outside.ts` | 수정 (deployRuns) |
| `skills/orch/tests/fixtures/github-record.ts` | 수정 (합성 시나리오) |
| `skills/orch/tests/fixtures/github-recorded/synthetic-*.json` | 신규 |
| `skills/orch/tests/gh-port.spec.ts` | 수정 (인자 사례) |
