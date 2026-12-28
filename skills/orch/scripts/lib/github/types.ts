// GitHub 포트의 타입. port.ts 가 다시 내보낸다. 구현(gh-port.ts, 메모리 모델 tests/fixtures/github-memory-model.ts)은 port.ts 대신 이 파일에서 타입을 가져와
// port.ts 가 기본 포트로 gh-port.ts 를 import 해도 순환이 생기지 않는다.

import type { HeadRun } from "../../core/checks.ts"
import type { ReviewPages } from "./review-pages.ts"
import type { GhOptions } from "./gh-call.ts"

export type { HeadRun }

// API 를 부를 호스트와 owner/repo
export type RepoRef = { host: string; slug: string }
// 읽기마다 옛 호출부가 준 옵션. cwd 가 없으면 gh 가 지금 폴더에서 돈다. cache 가 false 면 공유 캐시를 건너뛴다(없으면 공유 캐시)
export type Read = { cwd?: string; cache?: false }

// 실패 값. kind 는 건너뜀(틱의 연결 실패 뒤), 시간 초과, 0 아닌 종료 코드, 출력 해석 실패 가운데 하나다.
// command 는 `gh <인자>` 이고 error 는 해석 실패의 원래 예외다
export type GhFailure = {
  kind: "skipped" | "timeout" | "exit" | "parse"
  code: number
  stdout: string
  stderr: string
  command: string
  error?: unknown
}
export type Got<T> = { ok: true; value: T } | { ok: false; failure: GhFailure }

// PR 필드. pr view --json 의 이름과 꼴을 그대로 쓴다
export type PrFacts = Record<string, unknown>
// 머지 큐와 머지 전 검사가 쓰던 --jq 꼴. '.' 은 JSON 전체, '.<필드>' 는 그 값 한 줄이다
export type PrShape = string
export type CheckSnapshot = { headRefOid: string; statusCheckRollup: unknown }
export type RequiredChecks = { names: string[]; planLimited?: true }
export type RepoInfoShape = "visibility" | "url" | "api"
export type PrFilesShape = "lines" | "all"
export type PrTextKind = "comments" | "reviews" | "lineComments"
export type PrText = { id: string; body: string }
export type RateLimits = Record<string, { remaining?: number; limit?: number; reset?: number }>
// 옛 호출부가 gh() 에 그대로 넘기던 옵션. 준 칸만, 준 값 그대로 넘긴다(false 와 true 도 그대로다)
export type CallRead = Pick<GhOptions, "cwd" | "cache" | "timeoutMs" | "killSignal" | "repoFromCwd" | "prHistory" | "refresh" | "host" | "cacheKey" | "ttlSeconds" | "lookup">
// pr view 를 옛 옵션 그대로 부른다. shape 가 있으면 --jq 꼴, repo 가 있으면 --repo 를 붙인다(repoFirst 면 --json 앞에)
export type PrViewRead = CallRead & { shape?: PrShape; repo?: string; repoFirst?: true }
// pr list 의 조건. order 는 옛 호출부의 인자 차례다. 낱말 목록이면 그 차례로 붙이고 값이 없는 낱말은 건너뛴다.
//   state-first: --state, --head, --base, --search, --author, --limit, --json, --jq   head-first: --head, --state, --json, --limit, --jq
// jq 는 --jq 식이다(옛 호출의 'length' 처럼). 열린 PR 묶기와 캐시 열쇠가 인자 꼴에 기대서 차례를 바꾸지 않는다
export type ListFlag = "state" | "head" | "base" | "search" | "author" | "limit" | "json" | "jq"
export type PrListQuery = {
  state: string
  head?: string
  base?: string
  search?: string
  author?: string
  limit?: number
  fields: string
  jq?: string
  order?: "state-first" | "head-first" | readonly ListFlag[]
}
// 묶음 조회(GraphQL 별칭)의 PR 행. gh pr list --json 과 같은 꼴이다
export type PrRow = Record<string, unknown> & { number: number; state: string }
// 묶음 조회의 옵션. lookup 은 호출 기록에 남길 조회 이름이다
export type BatchRead = { cwd: string } & Pick<GhOptions, "lookup">
// PR 번호 묶음 조회의 한 노드. 응답에 없으면 그 번호는 담지 않는다
export type PrNode = Record<string, unknown>
// PR 의 HEAD 가 정하는 값(pr-queries.ts 의 headFactsQuery). 모두 한 응답에서 읽었다.
// files 는 REST 의 파일 목록과 같은 이름으로 맞춘 것이고, 100개를 넘거나 이름을 바꾼 파일이 있으면 null 이다. GraphQL 에는 옛 경로가 없다.
// commits 는 PR 의 최근 커밋이고 마지막이 HEAD 다. runs 는 HEAD 의 Actions 실행 번호에서 그 실행의 event 와 워크플로 번호로 간다
export type HeadFile = { filename: string; status: string; previous_filename?: string }
export type HeadRunFact = { event: string; workflow: number }
export type HeadFacts = { head: string; base: string; baseSha: string; files: HeadFile[] | null; commits: string[]; runs: Record<string, HeadRunFact> }
// 대시보드 제목 조회의 열쇠. 숫자는 PR 번호, 글은 열린 PR 의 head 브랜치다
export type TitleKey = number | string
// 작성자 답글 조회의 대상. comments 는 PR 의 일반 댓글, lineComments 는 줄 댓글이다
export type ReplyKind = "comments" | "lineComments"
export type GhText = { stdout: string; stderr: string }
// 이슈 댓글. 맡음 판정(lib/distribution/claims.ts)이 읽는 칸이다
export type IssueComment = { id: number; login: string; body: string }
// 만든 계정으로 찾은 이슈 한 줄
export type IssueRow = { url: unknown; body: unknown }
// 브랜치의 파일. content 는 base64 다(contents API 응답 그대로)
export type RepoFile = { content?: unknown; sha?: unknown }

export interface GitHub {
  repos: {
    // base 의 저장소 규칙이 정한 필수 체크 이름. detail 이면 출력 끝 줄바꿈만 떼고 읽는다(머지 큐)
    requiredChecks(ref: RepoRef, base: string, opts?: { detail?: boolean }): Got<RequiredChecks>
    // 로그인한 계정. host 를 주면 그 호스트의 계정이다. read 의 cache, timeoutMs 는 준 때만 넘긴다(맡음)
    currentUser(host: string | undefined, read?: { cwd?: string } & Pick<CallRead, "cache" | "timeoutMs">): Got<string>
    // 계정의 저장소 권한(admin, write 같은 것). 응답에 없으면 null 이다
    permission(ref: RepoRef, login: string, read: { cwd: string }): Got<string | null>
    // 같은 권한을 맡음의 옛 꼴(--hostname 없이 --jq .permission)로 읽는다. 출력 글 그대로다
    permissionText(slug: string, login: string, read: CallRead): Got<string>
    // 저장소 정보. visibility 와 url 은 repo view, api 는 api repos/<slug> 다
    info(ref: RepoRef | null, shape: RepoInfoShape, read: Read): Got<unknown>
    // base 에서 head 까지 base 가 앞선 커밋 수(compare 의 behind_by). 출력 글 그대로다
    behindBy(ref: RepoRef, base: string, head: string): Got<string>
    // REST 읽기 한 번. endpoint 는 쿼리까지 든 경로다. paginate 면 끝 쪽까지 쪽마다 읽은 배열이다(--paginate --slurp)
    rest(host: string, endpoint: string, read: CallRead, paginate: boolean): Got<unknown>
    // 원격 브랜치를 sha 에 만든다. sha 는 이미 원격에 있는 커밋이어야 한다. 같은 이름이 있으면 실패다
    createBranch(ref: RepoRef, branch: string, sha: string, read: { cwd: string }): Got<string>
    // 묶음의 임시 브랜치를 지운다. `orch/batch/` 로 시작하지 않는 브랜치면 부르지 않고 던진다
    deleteBatchBranch(ref: RepoRef, branch: string, read: { cwd: string }): Got<string>
    // gh 가 SSH 별칭까지 풀어 준 저장소 주소. 캐시 없이 2.5초 안에 비동기로 읽고, 실패나 JSON 아님은 null 이다(대시보드)
    urlAsync(cwd: string): Promise<string | null>
  }
  pulls: {
    view(n: number | string, fields: string, opts?: { shape?: PrShape; cwd?: string }): Got<PrFacts>
    // lines 는 머지 전 검사의 한 줄씩 JSON(filename, previous_filename, status), all 은 pr-files 의 전체 응답이다
    files(ref: RepoRef, n: number | string, shape: PrFilesShape, read?: { cwd?: string }): Got<unknown>
    texts(ref: RepoRef, n: number | string, kind: PrTextKind): Got<PrText[]>
    reviews(ref: RepoRef, n: number | string, head: string, read: { cwd: string; timeoutMs?: number }): ReviewPages
    // 풀리지 않은 줄 댓글 스레드 수를 세는 명령(--threads-cmd)의 출력. 명령의 stderr 는 그대로 흘린다
    unresolvedThreads(ref: RepoRef, pr: { number: number; branch: string }, command: string): Promise<Got<string>>
    updateBranch(ref: { slug: string; host?: string }, n: number, expectedHead?: string): Got<string>
    // --jq 없이 읽은 JSON(read.shape 가 있으면 그 꼴로 읽은 사실). 번호가 null 이면 gh 가 지금 브랜치의 PR 을 고른다. 꼴은 검사하지 않는다(ghJson 과 같다)
    viewJson(n: number | string | null, fields: string, read?: PrViewRead): Got<PrFacts>
    // pr list 의 JSON. 꼴은 검사하지 않는다
    list(query: PrListQuery, read?: CallRead): Got<unknown>
    // HEAD 가 matchHead 일 때만 머지한다. 성공해도 gh 출력을 돌려준다
    merge(n: number | string, how: { method: string; matchHead: string }): Got<GhText>
    editBase(n: number | string, base: string): Got<string>
    setDraft(ref: RepoRef, n: number | string, draft: boolean, context: { cwd: string }): Got<string>
    // 새 PR 을 연다(gh pr create). 출력 끝 줄이 PR 주소다. labels 는 저장소에 이미 있는 라벨 이름이다.
    // 공개 지식 게시(lib/records/knowledge-public-publish.ts)가 쓴다
    create(ref: RepoRef, pr: { head: string; base: string; title: string; body: string; labels?: readonly string[] }, read: { cwd: string }): Got<string>
    // 머지하지 않고 닫는다. 브랜치는 그대로 둔다
    close(ref: RepoRef, n: number, read: { cwd: string }): Got<string>
    // 열린 PR 의 제목과 본문을 고친다(gh pr edit)
    edit(ref: RepoRef, n: number, text: { title: string; body: string }, read: { cwd: string }): Got<string>
    // PR 의 일반 댓글(issues/<n>/comments)을 단다
    comment(ref: RepoRef, n: number | string, body: string, read: { cwd: string }): Got<string>
    // head 이름마다 그 이름을 head 로 둔 PR(만든 시각 역순 5개). 응답에 없는 이름은 담지 않는다(정리의 묶음 조회)
    byHeads(ref: RepoRef, heads: readonly string[], read: BatchRead): Got<Map<string, PrRow[]>>
    // PR 번호마다 state(withHead 면 headRefName 도). 캐시를 건너뛰고 새로 읽는다.
    // read.draft 면 isDraft 도 읽고 pr view 처럼 공유 캐시를 쓴다(보드 맞추기의 상태 조회)
    byNumbers(ref: RepoRef, numbers: readonly number[], withHead: boolean, read: BatchRead & { draft?: true }): Got<Map<number, PrNode>>
    // PR 번호마다 state 와 HEAD 가 정하는 값. 캐시 없이 한 번에 읽는다. facts 는 응답 안의 값이 서로 맞지 않으면 null 이다(머지 큐)
    headFacts(ref: RepoRef, numbers: readonly number[], read: { cwd: string }): Got<Map<number, { state: string; facts: HeadFacts | null }>>
    // 번호마다 PR 이나 이슈의 상태(pr-queries.ts 의 refsQuery). 캐시를 건너뛰고 새로 읽는다. 없는 번호는 담지 않는다(orch board audit)
    refsByNumbers(ref: RepoRef, numbers: readonly number[], read: BatchRead): Got<Map<number, PrNode>>
    // 브랜치마다 닫힌 PR(pr-queries.ts 의 closedQuery) 응답 JSON 그대로. 별칭 h<i> 가 i 번째 브랜치다. 캐시 없이 30초 안에 읽는다(처리 기록 훑기)
    closedByHeads(ref: RepoRef, heads: readonly string[], read: { cwd: string }): Got<unknown>
    // PR 의 댓글마다 [작성자, 쓴 시각, 주소] 의 tsv 줄. 출력 글 그대로다
    replyRows(ref: RepoRef, n: number | string, kind: ReplyKind, read: { cwd: string }): Got<string>
    // 열쇠마다 { number, title } 이나 null. 캐시 없이 2.5초 안에 비동기로 읽고, 조회가 실패하면 null 이다(대시보드)
    titlesAsync(ref: RepoRef, keys: readonly TitleKey[], cwd: string): Promise<(Record<string, unknown> | null)[] | null>
  }
  // 이슈(이슈 추적 lib/board/issues.ts, 맡음 lib/distribution/claims.ts, 분배 lib/distribution/distribute.ts). slug 는 owner/repo 다.
  // 옵션은 옛 호출부가 준 값 그대로 넘긴다. 같은 메서드를 다른 옵션으로 부르는 호출부가 있어서다
  issues: {
    // api repos/<slug>/issues/<n> 의 JSON. shape 가 title 이면 --jq .title 의 출력 글이다
    view(slug: string, n: number, read: CallRead, shape?: "title"): Got<unknown>
    // 계정이 since 뒤에 만든 이슈(닫힌 것 포함)의 주소와 본문. JSON 이 아닌 줄은 건너뛴다
    byCreator(slug: string, login: string, since: string, read: CallRead): Got<IssueRow[]>
    // gh issue create 의 출력 글. 끝 줄이 이슈 주소다
    create(slug: string, title: string, body: string, read: CallRead): Got<string>
    editBody(slug: string, n: number, body: string, read: CallRead): Got<string>
    comments(slug: string, n: number, read: CallRead): Got<IssueComment[]>
    // 댓글을 달고 --jq .id 의 출력 글을 돌려준다
    comment(slug: string, n: number, body: string, read: CallRead): Got<string>
    // 댓글을 고친다. jqId 면 --jq .id 를 붙인다(맡음)
    editComment(slug: string, id: number, body: string, read: CallRead, jqId?: boolean): Got<string>
    // 담당자에 login 을 더하거나(add) 뺀다
    assign(slug: string, n: number, login: string, add: boolean, read: CallRead): Got<string>
    // gh issue close <주소> --reason <이유>
    close(url: string, reason: string, read: CallRead): Got<string>
    // 브랜치의 파일(contents API). 없으면 404 실패다
    file(slug: string, path: string, branch: string, read: CallRead): Got<RepoFile>
  }
  checks: {
    // HEAD 별 공유 스냅샷. ttl 은 체크가 끝났는지에 따라 정한다(lib/github/gh.ts 의 checkSnapshot)
    rollup(n: string, head: string, opts: { cwd: string; refresh?: boolean; required?: readonly string[] }): Got<CheckSnapshot>
    headRuns(ref: RepoRef, head: string, opts: { cwd: string; refresh?: boolean }): Got<unknown>
    run(ref: RepoRef, id: number | string, read: Read): Got<unknown>
    job(ref: RepoRef, id: number | string, read: Read): Got<unknown>
    runJobs(ref: RepoRef, run: number | string, read: Read): Got<unknown>
    commitStatuses(ref: RepoRef, sha: string, read: Read): Got<unknown>
    checkRun(ref: RepoRef, id: number | string, read: Read): Got<unknown>
    jobLog(ref: RepoRef, job: number | string, read: { cwd: string }): Got<string>
    reviewRuns(ref: RepoRef, query: { workflow: string; status: string; perPage: number; page: number }, read: { cwd: string }): Got<unknown>
    rerunFailed(ref: RepoRef, run: number | string, read: { cwd: string }): Got<string>
    // 도는 Actions 실행을 취소한다. 이미 끝난 실행이면 409 실패다
    cancelRun(ref: RepoRef, run: number | string, read: { cwd: string }): Got<string>
    rateLimitReset(host: string, read: { cwd: string }): Got<RateLimits | null>
    // 자원 하나를 실제로 조회해 응답 헤더의 남은 한도를 읽는다. 헤더가 없으면 null 이다
    rateLimitHeaders(host: string, resource: "core" | "graphql", read: { cwd: string }): Got<{ remaining: number; limit: number; reset: number } | null>
  }
}
