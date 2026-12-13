# orch: GitHub 포트 기술 설계

스펙은 [spec.md](spec.md), 용어는 루트 [`GLOSSARY.md`](../../../GLOSSARY.md), 장기 결정은 [ADR-046](../../adr/046-github-port-boundary.md) 이다.
gh 응답 캐시와 호출 예산의 기본값은 [`skills/orch/references/gh-call-budget.md`](../../../skills/orch/references/gh-call-budget.md) 가 그대로 소유한다.

## 요구사항 연결

| ID | 해결 방법 |
| --- | --- |
| REQ1 | 옮긴 영역의 파일은 `github()` 가 돌려주는 포트만 부른다. 영역 PR 마다 정적 테스트가 그 영역 파일에서 `lib/gh.ts` 의 `gh`, `ghJson`, `ghBin` import 와 gh 실행 파일 이름을 막는다. PR4 에서 이 검사가 범위 밖 목록을 뺀 `skills/orch/scripts` 전체로 넓어진다 |
| REQ2 | 포트의 실제 gh 구현(`lib/github/gh-port.ts`)과 메모리 모델(`lib/github/memory.ts`)을 같은 계약 테스트 시나리오로 돌린다. gh 구현 쪽은 `withRun` 으로 녹화한 gh 응답을 인자로 찾아 돌려주므로 GitHub 인증과 네트워크가 없어도 돈다. 받은 인자가 녹화와 다르면 실패하므로 만드는 gh 인자도 같이 확인된다 |
| REQ3 | gh 구현은 메서드마다 옮기기 전 호출부와 같은 인자와 옵션으로 `gh()` 를 부르고, 실패 글도 같은 명령줄로 만든다. 영역 PR 마다 그 영역 명령의 고정 입력 기록(`tests/golden`)을 옮기기 전에 남기고, 옮긴 뒤 같은 입력이 같은 글자, 종료 코드, 상태 파일을 내는지 본다 |
| REQ4 | 운영 처리는 모두 포트 아래 `lib/gh.ts` 의 `gh()` 에 그대로 둔다. 포트는 캐시나 재시도를 새로 두지 않는다. 고정 입력 기록을 돌릴 때 gh 실행 수와 캐시에 맞지 않은 호출 수를 자원(core, graphql, search)별로 세어 옮기기 전과 비교한다 |
| REQ5 | 옮긴 영역의 테스트는 `withGitHub(memory, ...)` 안에서 명령의 `main` 을 같은 프로세스로 부른다. PR4 가 `tests/fixtures/merge-queue-fakes.ts` 의 `FAKE_GH` 와 그것을 쓰는 실행기를 지우고, 정적 테스트가 남은 직접 호출이 범위 밖 목록뿐인지 본다 |

## 설계 단계 실측

2026-12-13 에 이 워크트리(`origin/main` 772668be)에서 읽은 사실이다.

| 대상 | 사실 | 근거 |
| --- | --- | --- |
| 운영 처리의 자리 | 응답 캐시와 호출 기록(`budgetGh`), 열린 PR 목록 묶기(`openPrSelection`), 이번 틱에 닿지 못하면 건너뛰기(`ghTickOffline`), 머지 전 검사의 연결 실패와 한도 예외(`GhOffline`, `GhRateLimit`), 호스트 고르기(`networkHost`), `GH` 실행 파일 바꾸기(`ghBin`)가 모두 `gh(args, opts)` 한 함수 아래에서 인자를 보고 동작한다 | `lib/gh.ts:98-140`, `lib/gh-budget.ts`, `lib/gh-tick.ts`, `lib/gh-open-prs.ts` |
| 캐시 열쇠 | 캐시 열쇠는 실행 파일, 저장소, origin, 인증 환경 변수와 gh 인자 전체다. 인자가 한 글자만 달라도 다른 항목이 되고, 열린 PR 묶기는 `pr list` 의 정해진 옵션 꼴만 알아본다 | `lib/gh.ts:122`, `lib/gh-open-prs.ts:11` |
| 호출부 | `lib/gh.ts` 를 import 하는 파일이 65개다. 하위 명령은 `pr view`, `pr list`, `pr merge`, `pr edit`, `issue create`, `issue close`, `api`(REST, graphql), `run list`, `run view`, `run download`, `project item-add`, `repo view` 다 | `git grep "lib/gh.ts"`, 아래 "옮길 파일" |
| 주입 자리 | 머지 전 검사(`queue/gate.ts`)와 머지 큐는 `main(argv, runner)` 로 실행기를 받아 `withRun` 으로 감싼다. 지금 테스트는 이 자리에 `FAKE_GH` 원본을 같은 프로세스에서 평가하는 함수 가짜(`statefulRun`)를 넣고, 가짜는 `--jq` 를 진짜 `jq` 로 평가한다 | `tests/fixtures/merge-queue-run.ts:20`, `merge-queue-fakes.ts:38` |
| 머지 전 검사의 읽기 | 읽을 값은 `core/merge-readiness.ts` 가 정하고, `lib/merge-readiness.ts` 의 `READERS` 가 값마다 gh 를 부른다. 같은 함수들을 머지 큐 단계(`queue/steps/pr.ts`, `checks.ts`)와 함께 쓴다 | `lib/merge-readiness.ts:311-530` |
| 리뷰 스레드 수 | 머지 전 검사는 스레드 수를 review-fix 스킬의 `review_threads.ts` 를 `bash -c` 로 띄워 읽는다. 명령은 `--threads-cmd` 로 바꿀 수 있다 | `lib/merge-readiness.ts:43-48`, `:341` |
| 저장소 사실 | 필수 체크 이름(`rules/branches`), 지금 사용자(`api user`), 협업자 권한, 공개 여부와 URL 과 기본 브랜치를 네 영역이 판단에 쓴다. 가짜 gh 는 이를 `_rules`, `_user`, `_visibility`, `_url` 칸으로 흉내 낸다 | `lib/gh.ts:154-318`, `lib/review-bot.ts:592`, `lib/claims.ts:146`, `lib/issues.ts:935` |
| 자식 프로세스 | 상주 루프는 board-sync 같은 명령을 프로세스로 띄우고, 틱의 연결 실패 표시를 환경 변수로 넘긴다 | `loop/steps/board.ts:30`, `lib/gh-tick.ts:21` |
| 타입 검사 범위 | 루트 `tsconfig.json` 은 `skills/orch/scripts` 를 보고 `skills/orch/tests` 는 보지 않는다 | `tsconfig.json` 의 `include` |
| 가짜 gh 를 쓰는 테스트 | `skills/orch/tests` 에서 가짜 gh(`FAKE_GH`, `GH=`, `claims-fake-gh.ts`)를 쓰는 파일이 77개다 | `git grep -l "FAKE_GH\|claims-fake-gh\|GH: \|GH="` |

## 책임과 경계

```mermaid
---
config:
  look: handDrawn
---
flowchart LR
  callers["네 영역의 호출부<br/>gate, queue, loop, cleanup, distribute"]:::caller
  port["GitHub 포트<br/>lib/github/port.ts"]:::port
  ghport["gh 구현<br/>lib/github/gh-port.ts"]:::adapter
  memory["메모리 모델<br/>lib/github/memory.ts"]:::test
  gh["gh() 한 벌<br/>캐시, 예산, 틱, 한도, 호스트"]:::core
  bin[("gh 실행 파일")]:::file
  direct["범위 밖 호출부<br/>ci log, test-times, 배포 조회"]:::caller
  callers --> port
  port --> ghport
  port -. 테스트 .-> memory
  ghport --> gh
  direct --> gh
  gh --> bin
  memory -. 같은 예외와 틱 표시 .-> gh
  classDef caller fill:#d7e8fb,stroke:#2f6db5
  classDef port fill:#c9f0d1,stroke:#2e8b57
  classDef adapter fill:#fde2b3,stroke:#c77d00
  classDef test fill:#f8d7e3,stroke:#b03a6b
  classDef core fill:#ece1f7,stroke:#7a4fb0
  classDef file fill:#f3f3f3,stroke:#666
```

- **`lib/github/port.ts`(새 파일, PR1)**: 포트 interface 와 사실, 동작 결과의 타입, 실패 값, 포트를 고르는 `withGitHub(port, action)` 과 `github()` 를 둔다. `github()` 는 `withGitHub` 안이면 그 포트를, 밖이면 gh 구현을 돌려준다. 같은 자리의 `withRun`(`lib/proc.ts`)과 `withGhRetryableErrors` 처럼 `AsyncLocalStorage` 로 고른다. 호출부가 깊어(머지 큐 단계, 루프 단계) 인자로 넘기면 수십 개 함수의 꼴이 바뀌기 때문이다.
- **`lib/github/gh-port.ts`(새 파일, PR1)**: 실제 gh 구현이다. 메서드마다 gh 인자를 만드는 순수 함수(`ghArgv`)와 그 인자로 `gh()` 나 `ghJson()` 을 부르는 몸통을 둔다. 인자, `cwd`, `cache`, `refresh`, `cacheKey`, `ttlSeconds`, `timeoutMs` 는 옮기기 전 호출부와 같다. 응답을 타입이 있는 값으로 읽는 일도 여기서 한다. 캐시와 재시도를 따로 두지 않는다.
- **`lib/github/memory.ts`(새 파일, PR1)**: 메모리 모델이다. 저장소, PR, 체크, Actions 실행과 job, 댓글과 리뷰, 이슈를 객체로 갖고, 동작은 그 상태를 바꾼다. 테스트만 import 한다. `skills/orch/tests` 는 타입 검사 밖이라, 포트가 바뀔 때 메모리 모델이 따라오지 못한 것을 CI 가 잡도록 `scripts` 아래에 둔다. 운영 코드가 import 하지 않는지는 정적 테스트가 본다.
- **`lib/gh.ts`**: `gh()`, `ghJson()` 과 운영 처리는 그대로 남는다. 판단에 쓰던 조회 함수(`checkSnapshot`, `ruleChecks`, `currentUser`, `ghRepoVisibility`, `ghRepoFacts`, `rateLimitReset`, `updateBranch` 의 호출 부분)는 gh 구현으로 옮긴다. 설정만 읽는 부분(`requiredNames` 의 `queue.required`, `ownAuthors` 의 `pipeline.authors`, `isOwnPr`, `apiTarget`, `RULES_JQ` 해석)은 `lib/gh.ts` 에 남기고 포트를 부르게 바꾼다. `updateBranch` 의 이유 검사와 stderr 기록도 그대로 남는다.
- **호출부**: `github()` 의 메서드만 부르고 결과 값의 `ok` 와 실패 종류로 갈래를 나눈다. gh 명령줄과 `--jq` 식을 만들지 않는다.
- **의존 방향**: 호출부 → `port.ts` ← `gh-port.ts` → `lib/gh.ts`. `memory.ts` 는 `port.ts` 와 `lib/gh.ts` 의 예외 클래스, `lib/gh-tick.ts` 만 import 한다. `core/` 는 포트를 import 하지 않는다(`core-boundary.spec.ts`). 지금 `core/checks.ts` 의 `headRuns` 처럼 읽는 함수를 인자로 받는 core 함수에는 호출부가 포트 메서드를 감싼 함수를 넘긴다.

## 인터페이스와 데이터

### 포트 (PR1)

이름은 plan 이 바꿀 수 있지만, 아래 꼴과 뜻은 이 설계가 정한다. 메서드는 지금처럼 동기다. 비동기는 대시보드 제목 하나뿐이다(PR3).

```ts
type RepoRef = { cwd: string; host: string; slug: string }   // cwd 는 gh 를 부를 폴더, host 와 slug 는 PR 주소에서 읽은 대상(apiTarget)
type Read = { fresh?: boolean }                               // 캐시를 건너뛴다. 지금 cache:false 나 refresh 를 주던 호출이다
type GhFailure = { kind: 'exit' | 'timeout' | 'skipped' | 'parse'; code: number; stderr: string; command: string }
type Got<T> = { ok: true; value: T } | { ok: false; failure: GhFailure }

interface GitHub { repo: RepoFacts; pulls: Pulls; checks: Checks; issues: Issues }

interface RepoFacts {          // 사용자 결정 2026-12-13(스펙 DECISION11). 판단에 쓰는 것만
  requiredChecks(ref: RepoRef, base: string): Got<{ names: string[]; planLimited: boolean }>
  currentUser(ref: RepoRef): Got<string>
  permission(ref: RepoRef, login: string): Got<string>
  info(ref: RepoRef): Got<{ visibility: Visibility; url: string | null; owner: string | null; ownerType: string | null; defaultBranch: string | null }>
}
interface Pulls {
  view<F extends PrField>(ref: RepoRef, n: number, fields: F[], read?: Read): Got<Pick<PrFacts, F>>
  list(ref: RepoRef, q: PrQuery, read?: Read): Got<PrRow[]>          // state, head, base, limit, fields
  byHeads(ref: RepoRef, heads: string[]): Got<Map<string, PrRow[]>>  // 정리의 GraphQL 묶음 조회(lib/pr-lookup.ts)
  files(ref: RepoRef, n: number): Got<PrFile[]>                     // REST, 끝 페이지까지
  texts(ref: RepoRef, n: number, kind: 'comment' | 'review' | 'line'): Got<{ id: number; body: string; login?: string }[]>
  reviews(ref: RepoRef, n: number, read?: { timeoutMs?: number }): Got<BotReviewSnapshot>
  unresolvedThreads(ref: RepoRef, pr: { number: number; branch: string }, command?: string): Got<number>
  merge(ref: RepoRef, n: number, how: { method: MergeMethod; matchHead: string }): Got<void>
  editBase(ref: RepoRef, n: number, base: string): Got<void>
  updateBranch(ref: RepoRef, n: number, expectedHead?: string): Got<void>
  comment(ref: RepoRef, n: number, body: string): Got<{ id: number }>
}
interface Checks {             // PR 체크 사실(스펙 DECISION5)
  rollup(ref: RepoRef, n: number, head: string, read?: Read & { required?: readonly string[] }): Got<CheckSnapshot>
  headRuns(ref: RepoRef, head: string, read?: Read): Got<HeadRun[]>
  run(ref: RepoRef, id: number): Got<RunInfo>
  job(ref: RepoRef, id: number): Got<JobInfo>
  checkRun(ref: RepoRef, id: number): Got<CheckRunOutput>
  jobLog(ref: RepoRef, job: number): Got<string>
  reviewRuns(ref: RepoRef, query: ReviewRunQuery): Got<WorkflowRun[]>
  rerunFailed(ref: RepoRef, run: number): Got<void>
  rateLimitReset(ref: RepoRef, limit: GhRateLimit): number | undefined
}
interface Issues {             // 스펙 DECISION7
  view(ref: RepoRef, n: number): Got<IssueFacts>
  byCreator(ref: RepoRef, login: string, since: string): Got<{ url: string; body: string }[]>
  create(ref: RepoRef, title: string, body: string): Got<{ url: string }>
  editBody(ref: RepoRef, n: number, body: string): Got<void>
  comments(ref: RepoRef, n: number): Got<{ id: number; login: string; body: string }[]>
  comment(ref: RepoRef, n: number, body: string): Got<{ id: number }>
  editComment(ref: RepoRef, id: number, body: string): Got<void>
  close(ref: RepoRef, url: string, reason: string): Got<void>
  file(ref: RepoRef, path: string, branch: string): Got<{ sha: string; text: string } | null>   // 스펙 파일 읽기. 없으면 null
}
```

- **사실의 꼴**: `PrFacts` 는 지금 `--json` 으로 읽는 칸(`state`, `headRefOid`, `headRefName`, `baseRefName`, `mergeable`, `mergeCommit`, `isDraft`, `body`, `createdAt`, `files`, `statusCheckRollup`, `author`, `url`, `title`, `isCrossRepository`, `mergeStateStatus`)을 그대로 타입으로 둔다. `statusCheckRollup` 은 지금처럼 원본 행을 넘기고, 해석은 `core/checks.ts` 가 계속 한다. 해석 규칙을 포트로 옮기지 않으려는 것이다.
- **gh 인자는 옮기기 전과 같다**: 같은 사실을 호출부마다 다른 `--jq` 로 읽던 곳(`--jq .mergeable` 과 `--jq .`)은 gh 구현이 메서드 옵션으로 옛 인자를 그대로 만든다. 캐시 열쇠와 열린 PR 묶기가 인자 꼴에 기대므로(위 실측), 인자를 하나로 합치는 정리는 이 기능에서 하지 않는다.
- **메서드 하나는 gh 호출 하나다**: 메서드 하나가 옮기기 전 호출부 한 곳의 gh 호출 수와 같은 수를 부른다. 끝 페이지까지 읽는 `--paginate` 와 `--allow-escape-sequences` 를 모르는 gh 의 다시 부르기(`readJobLog`)처럼 지금 한 함수가 여러 번 부르던 것은 그 함수 하나가 메서드 하나다. 호출부가 다시 시도하던 곳(머지 큐의 `field` 반복, `mergeable` 의 UNKNOWN 다시 읽기)은 호출부에 그대로 남는다. 포트가 재시도를 숨기면 호출 수와 대기 시간이 바뀐다.
- **실패 값**: `kind` 는 `exit`(0 이 아닌 종료), `timeout`(시간 초과), `skipped`(이번 틱에 닿지 못해 건너뜀), `parse`(JSON 이 아님)다. `code` 와 `stderr` 는 gh 결과 그대로이고 `command` 는 `gh <인자>` 다. 지금 호출부가 만들던 오류 글(`ghJson` 의 "종료 코드 N 로 끝났다", `ruleChecks` 의 경로가 든 글)은 호출부가 이 값으로 같은 글을 만든다. 스펙 DECISION8 이 실패 글까지 같게 하라고 정해서다.
- **판단이 실패 글을 읽는 곳**: 지금 stderr 를 정규식으로 읽어 판단하는 곳(`rulesPlanLimited` 의 "Upgrade to GitHub Pro", 업데이트 브랜치 거절 글, `unknown flag`)은 gh 구현 안으로 옮겨 값(`planLimited`)으로 돌려주거나, 호출부가 `failure.stderr` 로 지금처럼 읽는다. 메모리 모델은 같은 stderr 를 실패로 꾸며 그 갈래를 재현한다.
- **리뷰 스레드 수**: gh 구현은 지금처럼 `--threads-cmd`(없으면 review-fix 의 `review_threads.ts`)를 `bash -c` 로 띄우고, 같은 환경 변수(`PR`, `BRANCH`, `OWNER`, `REPO`, `GH_HOST`, `ORCH_GH_CACHE=0`)를 준다. review-fix 스킬의 명령은 사람도 쓰는 CLI 라 이 기능에서 고치지 않는다. 메모리 모델은 PR 의 미해결 스레드 수를 바로 돌려준다.
- **저장소 사실**: 판단에 쓰는 네 가지만 넣는다(스펙 DECISION11). `info` 는 지금 `repo view --json visibility`, `repo view --json url`, `api repos/<slug>` 세 꼴이 있어 gh 구현이 호출부의 옛 꼴을 옵션으로 고른다. 공개 여부를 머신 폴더에 기억하는 `repoVisibility`(`lib/private-words.ts`)는 그대로이고, 읽을 함수로 포트 메서드를 넘긴다.

### 포트를 고르는 자리 (PR1)

- 운영: `github()` 는 `withGitHub` 밖이라 gh 구현이다. 명령의 입구는 바뀌지 않는다.
- 테스트: `withGitHub(memory, () => main(argv))` 로 명령을 같은 프로세스에서 부른다. 머지 큐와 머지 전 검사의 `main(argv, runner)` 는 그대로 두고, git 같은 다른 실행 파일은 지금처럼 `runner` 로 꾸민다.
- 자식 프로세스: 메모리 모델은 프로세스를 넘지 못한다. 운영의 상주 루프는 지금처럼 board-sync 같은 명령을 프로세스로 띄운다. 루프 테스트(PR3)는 지금 `statefulRun` 이 실행 파일 이름을 보고 함수 가짜로 돌리듯, orch 스크립트 경로를 보고 그 `main` 을 같은 `withGitHub` 안에서 부르는 실행기를 쓴다. 이 실행기는 `tests/fixtures` 에 둔다.

### 메모리 모델 (PR1)

- **상태**: 저장소마다 사실(필수 체크, 사용자, 권한, 공개 여부), PR 마다 `PrFacts` 와 미해결 스레드 수, 댓글, 리뷰 묶음, 체크 실행과 Actions 실행과 job 과 로그, 이슈마다 본문과 댓글과 상태, 브랜치별 파일 글을 갖는다. 테스트는 만들기 도우미로 필요한 칸만 채운다.
- **동작**: `merge` 는 `matchHead` 가 HEAD 와 같을 때 상태를 `MERGED` 로 바꾸고 다르면 gh 와 같은 거절 stderr 로 실패한다. `editBase`, `updateBranch`, `comment`, `rerunFailed`, `issues.*` 는 상태를 바꾼다. 동작 뒤에 다음 조회가 바뀐 값을 보는지가 스펙 DECISION9 의 "쓰기 뒤 판단은 새로 읽은 값" 의 확인 자리다.
- **시간에 따라 바뀌는 상태**: 지금 가짜 gh 의 `after_update`, `appear`, `after_rerun` 처럼 조회 수나 동작에 따라 바뀌는 상태는 "다음 N 번째 조회에서 이 값으로" 를 등록하는 도우미로 꾸민다. 판정 규칙이 아니라 상태만 꾸미므로 gh 명령줄을 몰라도 된다.
- **실패 꾸미기**: 메서드마다 다음 호출의 실패를 등록한다. 종료 코드와 stderr 를 준 실패, 시간 초과, 연결 실패, API 한도(자원과 초기화 시각) 넷이다. `command` 는 gh 구현의 `ghArgv` 로 만들어 실패 글이 gh 구현과 같다.
- **운영 처리와 같은 결과**: 연결 실패와 API 한도는 `withGhRetryableErrors` 안이면 `lib/gh.ts` 의 `GhOffline`, `GhRateLimit` 을 던지고, 밖이면 실패 값을 돌려준다. 연결 실패는 `recordGhNetworkResult` 로 틱 표시를 남기고, 호출마다 먼저 `ghTickOffline()` 을 봐 `skipped` 로 건너뛴다. gh 구현과 같은 함수를 부르므로 머지 전 검사의 한도 대기와 루프의 건너뛰기를 메모리 모델로 확인할 수 있다. 응답 캐시는 흉내 내지 않는다. 캐시는 호출 수만 바꾸고 판단 결과를 바꾸지 않으며, 호출 수는 아래 "호출 수 비교" 가 gh 구현으로 본다.
- **호출 기록**: 메서드 이름과 인자를 차례로 남긴다. 테스트는 gh 명령줄 대신 "머지를 한 번 불렀다", "rerun 을 부르지 않았다" 를 이 기록으로 본다.

## 실패와 일관성

- **호환(스펙 DECISION4)**: 운영 처리는 `gh()` 아래 그대로라 포트를 지나도 캐시 열쇠, 호출 기록, 틱 건너뛰기, 한도 예외, 호스트, `GH` 환경 변수가 같다. gh 구현은 옛 인자와 옵션을 그대로 넘긴다.
- **호출 수(스펙 DECISION9)**: 메서드 하나가 옛 호출 하나와 같은 gh 호출을 하므로 gh 실행 수와 한도 소모가 늘지 않는다. 호출을 묶어 줄이는 정리는 하지 않는다. 묶음 GraphQL 은 실행 수를 줄여도 한도 소모가 늘 수 있어서다. 포트는 사실을 기억해 두지 않는다. 지금 있는 기억(머지 전 검사의 `quotaJobs`, `lib/gh.ts` 의 `contexts`)은 호출부나 `gh()` 에 그대로 남고, 쓰기 뒤에는 `budgetGh` 가 지금처럼 저장소 캐시를 비운다.
- **실패 글(스펙 DECISION8)**: gh 구현은 `command` 와 `stderr` 를 그대로 돌려주고 호출부가 옛 글을 만든다. 영역 PR 의 고정 입력 기록에 gh 실패와 시간 초과 사례를 넣어 글이 같은지 본다.
- **옛 번들과 섞일 때**: 포트는 프로세스 안의 구조라 파일 형식, 캐시 폴더(`state/gh`), 출력이 바뀌지 않는다. 갱신 전에 띄운 루프와 새 머지 큐가 같은 캐시 폴더를 함께 써도 인자가 같아 같은 항목을 읽는다.
- **배포 순서**: PR1 → PR2 → PR3 → PR4. 뒤 PR 은 PR1 의 포트를 import 하므로 앞 PR 이 머지돼야 한다. 각 PR 은 혼자 머지돼도 사용자 동작이 그대로다.

## 검증 전략

| 요구사항 | 확인하는 경계 |
| --- | --- |
| REQ1 | 영역 PR 마다 정적 테스트가 그 영역 파일에 `lib/gh.ts` 의 `gh`, `ghJson`, `ghBin` import 와 `'gh'` 실행이 없는지 본다. PR4 는 `skills/orch/scripts` 전체로 넓히고 허용 목록을 아래 "범위 밖으로 남는 직접 호출" 표 그대로 둔다. `lib/github/memory.ts` 를 운영 코드가 import 하지 않는지도 같은 테스트가 본다 |
| REQ2 | 계약 테스트가 시나리오 하나를 두 구현에 돌린다. gh 구현은 녹화한 응답(아래 "녹화")을 `withRun` 실행기로 받고, 메모리 모델은 같은 사실을 담은 상태로 시작한다. 두 결과(사실 값, 동작 결과, 실패 값)가 같은지, gh 구현이 녹화에 없는 인자를 부르지 않았는지 본다. 실패 사례(종료 코드, 시간 초과, 연결 실패, 한도)도 시나리오로 둔다 |
| REQ3 | 영역 PR 의 첫 커밋 묶음이 그 영역 명령의 고정 입력 기록을 `tests/golden` 에 더한다(옮기기 전 코드로 `--record`). 성공 경로와 gh 실패, 시간 초과를 넣는다. 옮긴 뒤 같은 기록이 통과한다. 기록의 gh 응답은 함수 가짜로 주므로 이때 도는 것은 gh 구현이다 |
| REQ4 | 아래 "호출 수 비교" 를 영역 PR 마다 돌려 PR 본문에 적는다. 운영 처리 각각(캐시, 틱 건너뛰기, 한도 대기, Enterprise 호스트, `GH` 환경 변수)은 지금 테스트(`gh-budget.spec.ts`, `loop-tick-failure.spec.ts`, `fb-gate-wait-state.spec.ts`, `lib-gh.spec.ts`)가 `gh()` 를 직접 보므로 그대로 둔다 |
| REQ5 | 영역 PR 마다 그 영역 테스트를 메모리 모델로 바꾼다. 아래 "테스트 옮기기" 를 따른다. PR4 끝에 `FAKE_GH` 가 없고 정적 테스트가 통과한다 |

### 녹화

- 녹화는 `skills/orch/tests/fixtures/github-recorded/<시나리오>.json` 에 `{ argv, code, stdout, stderr }` 차례로 둔다. 실제 GitHub 에서 받은 응답을 그대로 담는다.
- 녹화를 만드는 스크립트는 `--record` 를 명시할 때만 실제 gh 를 부른다(고정 입력 기록의 `--record` 와 같은 관례). 공개 저장소에서 받고, 로그인 이름과 주소를 정해진 값으로 바꾸고, 비공개 낱말 검사를 지나야 저장한다.
- gh 의 출력 꼴이 바뀌어 녹화를 다시 받으면 계약 테스트의 두 결과가 같은지가 메모리 모델을 고칠지 알려 준다.

### 호출 수 비교

같은 고정 입력 기록을 옮기기 전 커밋과 옮긴 커밋에서 돌리며 gh 호출을 센다. 세는 값은 gh 실행 수(함수 가짜가 받은 호출)와, 그 가운데 캐시에 맞지 않고 GitHub 에 닿았을 호출 수를 REST, GraphQL, 검색 자원별로 나눈 것이다. 캐시 적중은 `state/gh/logs` 의 `cacheHit` 으로 본다. 옮긴 쪽이 어느 값도 크지 않아야 한다.

### 테스트 옮기기

| 테스트가 확인하는 것 | 옮길 곳 |
| --- | --- |
| 판단 규칙(체크 판정, 리뷰 판정, 머지 차례, 정리 대상, 분배 대상) | 메모리 모델로 GitHub 상태를 꾸미고 명령의 `main` 을 같은 프로세스에서 부른다. gh 명령줄 대신 메모리 모델의 호출 기록과 상태를 본다 |
| gh 인자와 응답 읽기 | 계약 테스트와 gh 구현 테스트(녹화) |
| 출력 글자, 종료 코드, 상태 파일 | 고정 입력 기록 |
| 운영 처리 | `gh()` 를 직접 보는 지금 테스트를 그대로 둔다 |
| 프로세스로서의 계약(사용법, 종료 코드) | 실제로 띄우는 테스트 몇 개만 남긴다. 이 테스트의 gh 는 녹화를 내는 함수 가짜가 아니라 프로세스이므로, 녹화를 내는 작은 실행 파일 하나를 testkit 에 둔다 |

## 옮길 파일

호출 파일은 아래와 같다. 2026-12-13 에 `lib/gh.ts` 를 import 하거나 gh 를 띄우는 파일을 모두 넣었다. 영역 밖 파일은 스펙 DECISION6 의 "가까운 영역" 을 부르는 쪽으로 정했다.

| PR | 파일 |
| --- | --- |
| 1 | `lib/merge-readiness.ts`, `lib/action-job-log.ts`, `lib/review-bot.ts`, `lib/review-runs.ts`, `lib/pr-files.ts`, `queue/gate.ts`, `queue/steps/gate.ts`, `queue/steps/pr.ts`, `queue/steps/checks.ts`, `queue/steps/review.ts`, `queue/steps/migrations.ts`, `lib/gh.ts` 의 조회 함수 |
| 2 | `queue/steps/merge.ts`, `queue/steps/update.ts`, `queue/steps/setup.ts`, `queue/finish-pr.ts`, `queue/notify-conflicts.ts`, `queue/reserve-migration.ts`, `queue/review-request.ts`, `lib/review-request.ts`, 작업 보고(`worker/worker-report.ts`, `lib/fix-hold.ts`), 스펙 리뷰(`spec/review-spec.ts`), worker 띄우기와 이어 하기(`lib/review-launch.ts`, `lib/continue-worker.ts` 의 PR 조회) |
| 3 | `loop/completion-watch.ts`, `loop/steps/auto-merge.ts`, `loop/steps/ci.ts`, `loop/steps/conflicts.ts`, `loop/steps/external-prs.ts`, `loop/steps/merged.ts`, `loop/steps/movement.ts`, `loop/steps/pr-rows.ts`, `loop/steps/prs.ts`, `loop/steps/queue-turns.ts`, `loop/steps/refresh.ts`, `cleanup/steps/prs.ts`, `cleanup/steps/remote-branches.ts`, `cleanup/handoff-cleanup.ts`, `lib/pr-lookup.ts`, `lib/sessions.ts`, `lib/conflicts.ts`, `lib/main-guard.ts`, 보드 동기화(`board/board-sync.ts`, `board/board-follow.ts`, `board/board-release.ts`, `lib/board.ts`, `lib/board-events.ts`, `lib/auto-advance.ts`, `lib/feature-advance.ts`, `lib/design-table.ts`, `lib/step-checks.ts`, `lib/last-pr.ts`, `lib/review.ts`, `lib/questions.ts`, `lib/routing-log.ts`), 진단(`doctor/orch-doctor.ts`, `lib/feedback-loop.ts`), 대시보드 제목(`lib/dashboard-pr-titles.ts`) |
| 4 | `lib/issues.ts`, `lib/distribute.ts`, `lib/claims.ts`, `lib/continue-worker.ts` 의 스펙 파일 읽기 |

- 대시보드 제목은 지금 캐시를 쓰지 않고 2.5초 제한의 비동기 `execFile` 로 읽는다. 포트에 `pulls.titlesAsync` 하나를 비동기로 두고 gh 구현이 같은 방식으로 부른다. 화면이 gh 를 기다리며 멈추지 않게 한 지금 동작을 지키려는 것이다.
- 한 파일이 둘 이상의 PR 에 걸리면(`lib/continue-worker.ts`) 그 PR 의 호출만 옮긴다.

### 범위 밖으로 남는 직접 호출

PR4 의 정적 테스트가 허용하는 목록이다. 스펙의 범위 밖 줄과 DECISION11 이 원본이다.

| 파일 | 호출 | 이유 |
| --- | --- | --- |
| `ci/ci-log.ts` | 실행 목록, job 로그, 다시 돌리기, PR 조회 | CI 로그 보기 명령 전체가 범위 밖이다(스펙 "범위") |
| `lib/test-times.ts` | `run list`, `run view`, `run download` | 머지 전 검사 밖의 Actions 사용 |
| `board/board-sync.ts`, `queue/finish-pr.ts`, `lib/followups.ts` | 배포 workflow 의 `run list` | 머지 전 검사 밖의 Actions 사용 |
| `lib/gh.ts` 의 `baseWorkflowFailed` | base workflow 의 실행 조회 | 상주 루프의 체크 알림에서 쓰는 Actions 다. 읽는 함수를 인자로 받으므로 테스트는 함수를 넘긴다 |
| `lib/issues.ts` | `project item-add` | 프로젝트 보드 추가 |
| `lib/init-evidence.ts`, `lib/multi-mac-policy.ts`, `lib/private-words.ts` 의 `spawnSync` | 저장소 규칙, 공개 여부 | 판단에 쓰지 않는 저장소 조회(설정 근거, 진단 표시, 훅). 스펙 DECISION11 |
| `lib/guard/`, `lib/events.ts` | 핸들러 PATH 의 gh shim 과 진짜 gh 경로 | orch 가 GitHub 를 부르는 길이 아니라 핸들러 작성자의 호출을 막는 가드다 |
| `lib/gh.ts`, `lib/gh-budget.ts`, `lib/gh-tick.ts`, `lib/gh-open-prs.ts`, `lib/github/gh-port.ts` | `gh()` 와 운영 처리 | 포트 아래 한 벌 |

review-fix 스킬의 `review_threads.ts` 는 orch 밖이라 이 표에 없다. gh 구현이 그 명령을 띄운다.

## 결정

| 결정 | 종류 | ADR 또는 필요 없음의 이유 | 현재 규칙의 원본 |
| --- | --- | --- | --- |
| orch 의 PR 과 이슈 읽기와 쓰기를 `gh()` 위의 포트로 하고, 운영 처리는 포트 아래 한 벌에 둔다 | architecture | [ADR-046](../../adr/046-github-port-boundary.md) | 이 설계와 `lib/github/port.ts` 의 머리 주석 |

| ID | 결정 | 답 | 누가 | 근거 |
| --- | --- | --- | --- | --- |
| DECISION1 | 운영 처리의 자리 | 포트 아래 `gh()` 에 그대로 둔다. 포트와 두 구현은 캐시와 재시도를 갖지 않는다 | 작성자 | 운영 처리가 모두 인자를 보고 동작하므로 gh 구현이 옛 인자로 `gh()` 를 부르면 스펙 REQ4 가 구조로 지켜진다. 포트 위에 다시 만들면 두 벌이 생기고 메모리 모델 테스트가 운영 처리를 다시 흉내 내야 한다 |
| DECISION2 | 포트를 고르는 방법 | `AsyncLocalStorage` 의 `withGitHub` 와 `github()`. 밖이면 gh 구현 | 작성자 | 호출부가 머지 큐 단계, 루프 단계처럼 깊어 인자로 넘기면 수십 개 함수의 꼴이 바뀐다. 같은 일을 하는 `withRun`, `withGhRetryableErrors` 가 이미 같은 방식이다 |
| DECISION3 | 메서드의 크기 | 메서드 하나는 옮기기 전 호출부 한 곳의 gh 호출과 같다. 인자와 `--jq` 도 그대로 만든다 | 작성자 | 스펙 DECISION9 의 호출 수와 한도 소모, 캐시 열쇠와 열린 PR 묶기가 인자 꼴에 기댄다. 인자를 하나로 합치는 정리는 이 기능 뒤의 일이다 |
| DECISION4 | 실패의 꼴 | 종류, 종료 코드, stderr, 명령줄을 가진 값. 옛 오류 글은 호출부가 이 값으로 만든다. 메모리 모델의 명령줄도 `ghArgv` 로 만든다 | 작성자 | 스펙 DECISION8 이 실패 글까지 같게 하라고 했다. 두 구현의 실패 값이 같아야 계약 테스트가 실패 갈래까지 본다 |
| DECISION5 | 메모리 모델의 자리 | `skills/orch/scripts/lib/github/memory.ts`. 운영 코드의 import 는 정적 테스트가 막는다 | 작성자 | `skills/orch/tests` 는 타입 검사 밖이라 포트가 바뀌었을 때 메모리 모델이 어긋나도 CI 가 모른다 |
| DECISION6 | 메모리 모델이 흉내 내는 운영 처리 | 연결 실패, API 한도, 틱 건너뛰기는 `lib/gh.ts` 와 `lib/gh-tick.ts` 의 같은 함수로 낸다. 응답 캐시는 흉내 내지 않는다 | 작성자 | 머지 전 검사의 한도 대기와 루프의 건너뛰기는 판단 결과를 바꿔 메모리 모델 테스트에서 봐야 한다. 캐시는 호출 수만 바꾸므로 gh 구현의 호출 수 비교가 맡는다 |
| DECISION7 | 리뷰 스레드 수 | gh 구현이 `--threads-cmd` 나 review-fix 의 명령을 지금처럼 띄운다 | 작성자 | review-fix 의 명령은 사람도 쓰는 CLI 이고 다른 스킬이다. 같은 질의를 포트에 다시 쓰면 두 벌이 된다 |
| DECISION8 | 자식 프로세스의 테스트 | 운영은 지금처럼 프로세스로 띄우고, 테스트 실행기가 orch 스크립트 경로를 보고 그 `main` 을 같은 `withGitHub` 안에서 부른다 | 작성자 | 메모리 모델은 프로세스를 넘지 못한다. 운영의 프로세스 경계를 바꾸면 스펙 REQ3 의 출력과 시간 제한 동작이 흔들린다 |
| DECISION9 | 영역 밖 파일의 배정 | 부르는 쪽의 영역 PR. worker 띄우기와 이어 하기는 작업 보고와 함께 머지 큐 동작 PR, 대시보드 제목은 상주 루프 PR | 작성자 | 스펙 DECISION6 의 "가까운 영역" 을 부르는 쪽으로 정했다 |
| DECISION10 | 저장소 사실의 범위 | 필수 체크 이름, 지금 사용자, 협업자 권한, 공개 여부와 URL 과 기본 브랜치만 포트에 넣는다 | 사용자 2026-12-13 | 스펙 DECISION11. 범위 밖 줄을 그대로 두면 옮긴 영역 테스트에 가짜가 두 벌 남는다 |

## PR 나눔

| 번호 | 이름 | 맡는 요구사항 | 앞 PR |
| --- | --- | --- | --- |
| 1 | 포트와 두 구현, 머지 전 검사의 읽기 | REQ1, REQ2, REQ3, REQ4, REQ5 | - |
| 2 | 머지 큐의 동작 | REQ1, REQ3, REQ4, REQ5 | 1 |
| 3 | 상주 루프와 정리 | REQ1, REQ3, REQ4, REQ5 | 2 |
| 4 | 이슈와 분배, 가짜 gh 지우기 | REQ1, REQ3, REQ4, REQ5 | 3 |

### PR1 포트와 두 구현, 머지 전 검사의 읽기

- 새로: `lib/github/port.ts`, `lib/github/gh-port.ts`, `lib/github/memory.ts`, 계약 테스트와 녹화, 고정 입력 기록의 머지 전 검사 사례.
- 옮김: 위 "옮길 파일" 의 1번 줄. 머지 큐와 함께 쓰는 단계(`queue/steps/pr.ts`, `checks.ts`)의 읽기도 여기서 옮긴다. 체크 다시 돌리기는 머지 전 검사가 체크를 판단하는 갈래라 이 PR 이다(스펙 DECISION5).
- 테스트: 머지 전 검사 테스트(`queue-gate.spec.ts`, `fb-gate-wait-state.spec.ts`, `mem-gate.spec.ts`, `queue-migrations.spec.ts`, `fb-rereview-rule.spec.ts`)를 메모리 모델로 바꾼다. 리뷰 요청 댓글을 다는 사례는 그 동작이 PR2 에서 옮겨지므로 PR2 에서 바꾼다.
- 확인: 계약 테스트, 머지 전 검사의 고정 입력 기록, 호출 수 비교, 영역 정적 테스트.

### PR2 머지 큐의 동작

- 옮김: "옮길 파일" 의 2번 줄. 머지, base 옮기기, 브랜치 갱신, 리뷰 요청 댓글이 포트 동작이 된다.
- 테스트: `merge-queue*.spec.ts`, `merge-with-finish.spec.ts`, `finish-pr.spec.ts`, `notify-conflicts.spec.ts`, `reserve-migration.spec.ts`, `review-request.spec.ts`, `worker-report.spec.ts`, `review-spec.spec.ts`, PR1 에서 남긴 머지 전 검사 사례. `merge-queue-overlap.spec.ts` 는 진짜 git 과 메모리 모델로 돈다.
- 확인: 머지 큐의 고정 입력 기록(머지 성공, HEAD 불일치 거절, 쌓인 PR 의 base 옮기기 실패), 호출 수 비교, 영역 정적 테스트. 쓰기 뒤 판단은 메모리 모델 테스트가 "머지 뒤 다시 읽은 상태로 다음 PR 을 고르는지" 로 본다.

### PR3 상주 루프와 정리

- 옮김: "옮길 파일" 의 3번 줄. 루프 테스트용으로 orch 스크립트를 같은 프로세스에서 부르는 실행기를 `tests/fixtures` 에 둔다(DECISION8).
- 테스트: `orch-loop-*.spec.ts`, `loop-*.spec.ts`, `cleanup-*.spec.ts`, `board-sync*.spec.ts`, `board-follow.spec.ts`, `board-release.spec.ts`, `handoff-cleanup.spec.ts`, `completion-watch.spec.ts`, `orch-doctor.spec.ts`, `main-guard.spec.ts`.
- 확인: 루프 한 틱과 정리 한 번의 고정 입력 기록, 틱 안 연결 실패 뒤 건너뛰기 사례, 호출 수 비교, 영역 정적 테스트.

### PR4 이슈와 분배, 가짜 gh 지우기

- 옮김: "옮길 파일" 의 4번 줄.
- 지움: `tests/fixtures/merge-queue-fakes.ts` 의 `FAKE_GH`, `claims-fake-gh.ts`, 이것을 쓰던 실행기 갈래. `golden-run.ts` 는 녹화를 내는 함수 가짜로 gh 를 준다.
- 테스트: `issues*.spec.ts`, `distribute-*.spec.ts`, `claims*.spec.ts`, `launch-issue.spec.ts`, `continue-worker.spec.ts`, `handoff-*.spec.ts` 의 이슈 사례. 남은 가짜 gh 사용을 모두 바꾼다.
- 확인: 분배 한 틱의 고정 입력 기록, 호출 수 비교, `skills/orch/scripts` 전체의 정적 테스트(허용 목록은 "범위 밖으로 남는 직접 호출"), `git grep FAKE_GH` 가 비어 있음.
- 문서: `skills/orch/references/gh-call-budget.md` 에 포트가 `gh()` 위에 있다는 한 줄을 더하고, `docs/code-architecture.md` 에 orch 의 GitHub 경계가 있으면 그 줄을 고친다.
