// GitHub 포트의 타입. port.ts 가 다시 내보낸다. 구현(gh-port.ts, memory.ts)은 port.ts 대신 이 파일에서 타입을 가져와
// port.ts 가 기본 포트로 gh-port.ts 를 import 해도 순환이 생기지 않는다.

import type { HeadRun } from '../../core/checks.ts'
import type { ReviewPages } from './review-pages.ts'

export type { HeadRun }

// API 를 부를 호스트와 owner/repo
export type RepoRef = { host: string; slug: string }
// 읽기마다 옛 호출부가 준 옵션. cwd 가 없으면 gh 가 지금 폴더에서 돈다. cache 가 false 면 공유 캐시를 건너뛴다(없으면 공유 캐시)
export type Read = { cwd?: string; cache?: false }

// 실패 값. kind 는 건너뜀(틱의 연결 실패 뒤), 시간 초과, 0 아닌 종료 코드, 출력 해석 실패 가운데 하나다.
// command 는 `gh <인자>` 이고 error 는 해석 실패의 원래 예외다
export type GhFailure = {
  kind: 'skipped' | 'timeout' | 'exit' | 'parse'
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
export type RepoInfoShape = 'visibility' | 'url' | 'api'
export type PrFilesShape = 'lines' | 'all'
export type PrTextKind = 'comments' | 'reviews' | 'lineComments'
export type PrText = { id: string; body: string }
export type RateLimits = Record<string, { remaining?: number; reset?: number }>
// 옛 호출부가 gh() 에 그대로 넘기던 옵션. 준 칸만 넘긴다
export type CallRead = { cwd?: string; cache?: false; timeoutMs?: number; killSignal?: NodeJS.Signals; repoFromCwd?: true; prHistory?: false }
// pr view 를 옛 옵션 그대로 부른다. shape 가 있으면 --jq 꼴, repo 가 있으면 --repo 를 붙인다
export type PrViewRead = CallRead & { shape?: PrShape; repo?: string }
// pr list 의 조건. order 는 옛 호출부의 인자 차례다.
//   state-first: --state, --head, --base, --limit, --json   head-first: --head, --state, --json, --limit
export type PrListQuery = { state: string; head?: string; base?: string; limit?: number; fields: string; order?: 'state-first' | 'head-first' }
export type GhText = { stdout: string; stderr: string }

export interface GitHub {
  repos: {
    // base 의 저장소 규칙이 정한 필수 체크 이름. detail 이면 출력 끝 줄바꿈만 떼고 읽는다(머지 큐)
    requiredChecks(ref: RepoRef, base: string, opts?: { detail?: boolean }): Got<RequiredChecks>
    // 로그인한 계정. host 를 주면 그 호스트의 계정이다
    currentUser(host: string | undefined, read?: { cwd?: string }): Got<string>
    // 계정의 저장소 권한(admin, write 같은 것). 응답에 없으면 null 이다
    permission(ref: RepoRef, login: string, read: { cwd: string }): Got<string | null>
    // 저장소 정보. visibility 와 url 은 repo view, api 는 api repos/<slug> 다
    info(ref: RepoRef | null, shape: RepoInfoShape, read: Read): Got<unknown>
    // base 에서 head 까지 base 가 앞선 커밋 수(compare 의 behind_by). 출력 글 그대로다
    behindBy(ref: RepoRef, base: string, head: string): Got<string>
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
    // PR 의 일반 댓글(issues/<n>/comments)을 단다
    comment(ref: RepoRef, n: number | string, body: string, read: { cwd: string }): Got<string>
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
    rateLimitReset(host: string, read: { cwd: string }): Got<RateLimits | null>
  }
}
