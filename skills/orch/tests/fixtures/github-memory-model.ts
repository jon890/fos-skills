// GitHub 포트의 메모리 모델. 테스트가 저장소와 PR 사실을 꾸며 놓으면 포트 메서드가 그 상태에서 답한다.
// 실패는 failNext 로 꾸민다. 꾸민 실패의 뒤처리는 gh() 의 ghDirect 와 같다.
//   - 틱에 연결 실패가 표시돼 있으면 실행 없이 건너뛴다(skipped).
//   - 결과를 틱에 알린다(recordGhNetworkResult). 연결 실패면 다음 호출부터 건너뛴다.
//   - 머지 전 검사(withGhRetryableErrors) 안이면 연결 실패는 GhOffline, 한도는 GhRateLimit 으로 던진다. 머지 큐(withGhRateLimitErrors) 안이면 한도만 던진다.
// 응답 캐시는 흉내 내지 않는다. 실패 값의 command 는 gh 구현이 부를 명령줄(ghArgv)이다.
// 테스트만 이 파일을 import 한다(tests/structure/github-port-static.spec.ts 가 본다).

import { GH_TICK_SKIPPED, ghRateLimitOnly, ghResource, ghRetryable, GhOffline, throwOnGhRateLimit, throwOnGhReserve } from '../../scripts/lib/github/gh-call.ts'
import { automaticCaller, ghCaller } from '../../scripts/lib/github/gh-caller.ts'
import { reservedResult } from '../../scripts/lib/github/gh-counters.ts'
import type { ReserveHold } from '../../scripts/lib/github/gh-rate-limit.ts'
import { ghTickOffline, ghTransportFailed, recordGhNetworkResult } from '../../scripts/lib/github/gh-tick.ts'
import type { RunResult } from '../../scripts/lib/proc.ts'
import { ghArgv } from '../../scripts/lib/github/gh-port.ts'
import type { Invocation } from '../../scripts/lib/github/gh-port.ts'
import { createHash } from 'node:crypto'
import type { CheckSnapshot, GhFailure, GitHub, Got, ProtectionQuery, RepoRef, IssueComment, PrFacts, PrListQuery, PrRow, PrText, PrTextKind, RateLimits } from '../../scripts/lib/github/types.ts'
import { CONNECTIONS, readReviewPages, withCause } from '../../scripts/lib/github/review-pages.ts'
import { CLOSED_FIELDS, CLOSED_PAGE } from '../../scripts/lib/github/pr-queries.ts'
import type { Connection, ReviewPageRequest } from '../../scripts/lib/github/review-pages.ts'

export type MemoryMethod =
  | 'pulls.protection'
  | 'repos.requiredChecks' | 'repos.currentUser' | 'repos.permission' | 'repos.info'
  | 'repos.behindBy' | 'repos.rest' | 'repos.urlAsync' | 'repos.createBranch' | 'repos.deleteBatchBranch'
  | 'pulls.byHeads' | 'pulls.closedByHeads' | 'pulls.byNumbers' | 'pulls.refsByNumbers' | 'pulls.replyRows' | 'pulls.titlesAsync'
  | 'pulls.view' | 'pulls.files' | 'pulls.texts' | 'pulls.reviews' | 'pulls.unresolvedThreads' | 'pulls.updateBranch'
  | 'pulls.viewJson' | 'pulls.list' | 'pulls.merge' | 'pulls.editBase' | 'pulls.setDraft' | 'pulls.comment' | 'pulls.create' | 'pulls.edit' | 'pulls.close'
  | 'checks.rollup' | 'checks.headRuns' | 'checks.run' | 'checks.job' | 'checks.runJobs' | 'checks.commitStatuses'
  | 'checks.checkRun' | 'checks.jobLog' | 'checks.reviewRuns' | 'checks.rerunFailed' | 'checks.cancelRun' | 'checks.rateLimitReset' | 'checks.rateLimitHeaders'
  | 'repos.permissionText'
  | 'issues.view' | 'issues.byCreator' | 'issues.create' | 'issues.editBody' | 'issues.comments' | 'issues.comment'
  | 'issues.editComment' | 'issues.assign' | 'issues.close' | 'issues.file'

// 이슈 하나. 열쇠는 "<owner/repo 소문자>#<번호>" 다. author 는 만든 계정, reason 은 닫은 이유다
export type MemoryIssue = {
  title: string
  body?: string
  state?: string
  reason?: string
  author?: string
  comments: IssueComment[]
  assignees: string[]
  pull_request?: object
}

// 꾸밀 실패. offline 은 연결 실패, rateLimit 은 API 한도다. resetAt 은 초기화 시각(밀리초)이다
export type MemoryFailure =
  | { kind: 'exit'; code?: number; stderr?: string; stdout?: string }
  | { kind: 'timeout' }
  | { kind: 'offline' }
  | { kind: 'rateLimit'; resource?: string; resetAt?: number; secondary?: boolean }

// 봇 리뷰 GraphQL 의 PR 노드. 연결마다 노드를 모두 두고 쪽 크기(기본 50)로 잘라 준다
export type MemoryReviews = {
  pr: Record<string, unknown>
  comments?: Record<string, unknown>[]
  reviews?: Record<string, unknown>[]
  reviewThreads?: Record<string, unknown>[]
  timelineItems?: Record<string, unknown>[]
  pageSize?: number
}

export type MemoryState = {
  protection?: (ref: RepoRef, query: ProtectionQuery) => unknown
  // base 별 필수 체크. plan-limited 는 무료 플랜이라 규칙을 읽지 못하는 저장소다
  requiredChecks: Record<string, string[] | 'plan-limited'>
  user: string | null
  permissions: Record<string, string>
  repo: { visibility?: string; url?: string; api?: unknown }
  prs: Record<string, PrFacts>
  threads: Record<string, string>
  files: Record<string, unknown[]>
  texts: Record<string, Partial<Record<PrTextKind, PrText[]>>>
  reviews: Record<string, MemoryReviews>
  headRuns: Record<string, unknown>
  runs: Record<string, unknown>
  jobs: Record<string, unknown>
  runJobs: Record<string, unknown>
  commitStatuses: Record<string, unknown>
  checkRuns: Record<string, unknown>
  jobLogs: Record<string, string>
  reviewRuns: Record<string, unknown>
  rateLimits: RateLimits | null
  // 실제 조회 응답 헤더의 남은 한도. 없으면 헤더를 얻지 못한 것이다
  rateLimitHeaders: Record<string, { remaining: number; limit: number; reset: number }>
  updated: { n: number; expectedHead?: string }[]
  reruns: string[]
  // 번호 없는 pr view 가 고를 PR(gh 가 지금 브랜치에서 고르는 PR)
  currentPr?: string
  // base...head 마다 base 가 앞선 커밋 수
  behind: Record<string, string>
  // 머지 성공 때 gh 가 내는 출력
  mergeStdout: string
  merges: { n: string; method: string }[]
  edits: { n: string; base: string }[]
  comments: { n: string; body: string }[]
  // PR 번호와 댓글 종류(<n>:comments, <n>:lineComments)마다 [작성자, 쓴 시각, 주소] 줄
  replies: Record<string, [string, string, string][]>
  // REST 읽기의 답. 열쇠는 endpoint 그대로다. 쪽 읽기면 쪽 배열을 둔다
  rest: Record<string, unknown>
  // 이슈와 다음 댓글 id
  issues: Record<string, MemoryIssue>
  nextId: number
  // owner/repo(소문자)마다 api repos/<slug> 의 답. 없으면 repo.api 를 쓴다
  repoFacts: Record<string, unknown>
  // "<owner/repo>:<브랜치>:<경로>" 마다 파일 글
  contents: Record<string, string>
  // pulls.create 가 새 PR 의 headRefOid 로 쓸 브랜치별 커밋. repos.createBranch 가 더하고 repos.deleteBatchBranch 가 지운다
  heads: Record<string, string>
  // 취소한 Actions 실행
  cancelled: string[]
}

export function emptyMemoryState(): MemoryState {
  return {
    requiredChecks: {}, user: null, permissions: {}, repo: {}, prs: {}, threads: {}, files: {}, texts: {}, reviews: {},
    headRuns: {}, runs: {}, jobs: {}, runJobs: {}, commitStatuses: {}, checkRuns: {}, jobLogs: {}, reviewRuns: {},
    rateLimits: null, rateLimitHeaders: {}, updated: [], reruns: [], behind: {}, mergeStdout: '', merges: [], edits: [], comments: [], replies: {}, rest: {},
    issues: {}, nextId: 100, repoFacts: {}, contents: {}, heads: {}, cancelled: [],
  }
}

// 메모리에 없는 사실을 물으면 gh 가 404 로 끝난 것처럼 답한다
const NOT_FOUND: MemoryFailure = { kind: 'exit', code: 1, stderr: 'HTTP 404: Not Found' }

// 한도 카운터의 남은 수가 다른 서비스의 몫보다 적은 때를 꾸민다. gh() 처럼 자동 조회의 읽기만 쉬고, 쓰기와 그 밖의 조회는 그대로 답한다. null 이면 푼다.
// only 를 주면 그것이 참인 읽기만 쉰다(카운터 하나만 모자란 때)
type MemoryReserve = { until: number; only?: (method: MemoryMethod, command: string) => boolean }
let memoryReserve: MemoryReserve | null = null
export function setMemoryReserve(reserve: MemoryReserve | null): void {
  memoryReserve = reserve
}
const WRITES = new Set<MemoryMethod>([
  'repos.createBranch', 'repos.deleteBatchBranch', 'pulls.updateBranch', 'pulls.merge', 'pulls.editBase', 'pulls.setDraft', 'pulls.comment', 'pulls.create', 'pulls.edit', 'pulls.close',
  'checks.rerunFailed', 'checks.cancelRun', 'issues.create', 'issues.editBody', 'issues.comment', 'issues.editComment', 'issues.assign', 'issues.close', 'issues.file',
])
function memoryHold(method: MemoryMethod, args: readonly string[]): ReserveHold | null {
  if (!memoryReserve || memoryReserve.until <= Date.now() || WRITES.has(method) || !automaticCaller(ghCaller())) return null
  if (memoryReserve.only && !memoryReserve.only(method, args.join(' '))) return null
  const { until } = memoryReserve
  return { resource: ghResource(args), remaining: 900, limit: 5000, reserve: 1000, reset: Math.floor(until / 1000), until }
}

export class MemoryGitHub implements GitHub {
  state: MemoryState
  // 별도 API 응답을 꾸민 테스트는 실제 페이지 판정과 권한 조회를 거친다.
  writeDecision: GitHub['writeDecision'] = ({number,branch}) => {
    if (this.state.protection || this.failures.get('pulls.protection')?.length) return undefined
    const rows = Object.entries(this.state.prs).filter(([n,p])=>Number(n)===number || (branch && p.headRefName===branch))
    for(const [,p] of rows){
      if(Array.isArray(p.labels) && p.labels.some(l=>String(l?.name ?? l).toLowerCase()==='orch:review-only'))return {status:'켜짐',reason:'점검 전용 PR이다'}
    }
    return {status:'꺼짐'}
  }
  readonly calls: { method: MemoryMethod; args: unknown[] }[] = []
  private readonly failures = new Map<MemoryMethod, MemoryFailure[]>()
  private readonly changes = new Map<string, (state: MemoryState) => void>()
  private readonly counts = new Map<MemoryMethod, number>()
  private readonly everyCall: ((method: MemoryMethod, args: unknown[]) => void)[] = []

  constructor(state: Partial<MemoryState> = {}) {
    this.state = { ...emptyMemoryState(), ...state }
  }

  // 다음 호출 하나를 이 실패로 끝낸다. 여러 번 부르면 차례로 쓴다
  failNext(method: MemoryMethod, failure: MemoryFailure): this {
    this.failures.set(method, [...(this.failures.get(method) ?? []), failure])
    return this
  }

  // n 번째(1부터) 호출 직전에 상태를 바꾼다. 기다리는 동안 체크가 끝나는 것 같은 시간에 따른 변화를 꾸민다
  onCall(method: MemoryMethod, n: number, change: (state: MemoryState) => void): this {
    this.changes.set(`${method}#${n}`, change)
    return this
  }

  // 모든 호출 직전에 부른다. 조회할 때마다 줄어드는 대기처럼 호출 수에 따라 바뀌는 상태를 꾸민다(onCall 의 일반형)
  onEveryCall(change: (method: MemoryMethod, args: unknown[]) => void): this {
    this.everyCall.push(change)
    return this
  }

  // 봇 리뷰 GraphQL 한 쪽. 저장한 노드를 쪽 크기로 잘라 준다. 테스트 도우미가 다른 쪽 나누기를 흉내 낼 때 덮어쓴다
  protected reviewPage(n: number | string, request: ReviewPageRequest): Record<string, unknown> | undefined {
    const stored = this.state.reviews[String(n)]
    return stored ? reviewPage(stored, request) : undefined
  }

  // 넣어 둔 실패(failNext)가 없을 때 이 호출을 실패시킬지. 테스트 도우미가 명령줄 조각으로 실패를 꾸밀 때 덮어쓴다
  protected failureOf(_method: MemoryMethod, _call: Invocation): MemoryFailure | undefined {
    return undefined
  }

  // 호출을 기록하고 꾸민 실패가 있으면 gh() 와 같게 뒤처리한 실패 값을 돌려준다.
  // viaGh 가 false 면 gh() 를 거치지 않는 호출(스레드 명령)이라 틱 오프라인, 연결 기록, 재시도 예외를 건너뛴다
  private enter(method: MemoryMethod, args: unknown[], call: Invocation, host: string, viaGh = true): GhFailure | null {
    this.calls.push({ method, args })
    const count = (this.counts.get(method) ?? 0) + 1
    this.counts.set(method, count)
    this.changes.get(`${method}#${count}`)?.(this.state)
    for (const change of this.everyCall) change(method, args)
    const command = `gh ${call.args.join(' ')}`
    if (!viaGh) {
      const failure = this.failures.get(method)?.shift() ?? this.failureOf(method, call)
      if (!failure) return null
      const { code, stdout, stderr, timedOut } = failedResult(failure)
      return { kind: timedOut ? 'timeout' : 'exit', code, stdout, stderr, command }
    }
    const hold = memoryHold(method, call.args)
    if (hold) {
      throwOnGhReserve(hold, host)
      const { code, stdout, stderr } = reservedResult(hold)
      return { kind: 'exit', code, stdout, stderr, command }
    }
    if (ghTickOffline()) return { kind: 'skipped', code: 1, stdout: '', stderr: GH_TICK_SKIPPED, command }
    const failure = this.failures.get(method)?.shift() ?? this.failureOf(method, call)
    const result = failure ? failedResult(failure) : { code: 0, stdout: '', stderr: '', timedOut: false }
    recordGhNetworkResult(result, host)
    if (!failure) return null
    if (ghRetryable() || ghRateLimitOnly()) {
      if (ghRetryable() && ghTransportFailed(result)) throw new GhOffline()
      throwOnGhRateLimit(result, host, failure.kind === 'rateLimit' && failure.resource ? failure.resource : ghResource(call.args))
    }
    return { kind: result.timedOut ? 'timeout' : 'exit', code: result.code, stdout: result.stdout, stderr: result.stderr, command }
  }

  private notFound(call: Invocation): { ok: false; failure: GhFailure } {
    const result = failedResult(NOT_FOUND)
    return { ok: false, failure: { kind: 'exit', code: result.code, stdout: '', stderr: result.stderr, command: `gh ${call.args.join(' ')}` } }
  }

  // 사실이 있으면 값, 없으면 404 실패다. 테스트 도우미가 메서드 답을 바꿀 때도 이것으로 호출을 기록하고 실패를 꾸민다
  protected answer<T>(method: MemoryMethod, args: unknown[], call: Invocation, host: string, value: () => T | undefined): Got<T> {
    const failure = this.enter(method, args, call, host)
    if (failure) return { ok: false, failure }
    const found = value()
    if (found !== undefined) return { ok: true, value: found }
    const result = failedResult(NOT_FOUND)
    return { ok: false, failure: { kind: 'exit', code: result.code, stdout: '', stderr: result.stderr, command: `gh ${call.args.join(' ')}` } }
  }

  // PR 번호의 사실. 테스트 도우미가 다른 꼴의 상태에서 답할 때 덮어쓴다
  protected pr(n: number | string): PrFacts | undefined {
    return this.state.prs[String(n)]
  }

  // pr list 의 답. state 는 all, open, merged, closed 이고 PR 의 state 칸과 대소문자 없이 비교한다. 테스트 도우미가 다른 목록을 줄 때 덮어쓴다
  // closed 는 gh 처럼 MERGED 와 CLOSED 를 함께 준다. search 는 PR 사실의 글에 그 낱말이 든 것, author 는 작성자 로그인이다. jq 'length' 면 행 수다
  protected listRows(query: PrListQuery): PrFacts[] | number | undefined {
    const matches = (state: unknown) => {
      const value = String(state ?? 'OPEN').toLowerCase()
      return query.state === 'all' || value === query.state || (query.state === 'closed' && value === 'merged')
    }
    const picked = Object.entries(this.state.prs)
      .filter(([, pr]) => matches(pr.state))
      .filter(([, pr]) => query.head === undefined || pr.headRefName === query.head)
      .filter(([, pr]) => query.base === undefined || pr.baseRefName === query.base)
      .filter(([, pr]) => query.author === undefined || (pr.author as { login?: unknown } | undefined)?.login === query.author)
      .filter(([, pr]) => query.search === undefined || JSON.stringify(pr).includes(query.search))
      .map(([n, pr]) => pick({ number: Number(n), ...pr }, query.fields))
    const rows = query.limit === undefined ? picked : picked.slice(0, query.limit)
    if (query.jq === undefined) return rows
    if (query.jq === 'length') return rows.length
    throw new Error(`메모리 모델이 모르는 pr list --jq: ${query.jq}`)
  }

  // head 이름으로 고른 PR(만든 시각 역순 5개)의 GraphQL 노드 칸(lib/github/pr-queries.ts 의 headsQuery).
  // 테스트 도우미가 덮어써 undefined 를 주면 묶음 응답에 그 이름의 별칭이 없는 것으로 답한다
  protected byHead(head: string): PrRow[] | undefined {
    return Object.entries(this.state.prs)
      .filter(([, pr]) => pr.headRefName === head)
      .sort(([, a], [, b]) => String(b.createdAt ?? '').localeCompare(String(a.createdAt ?? '')))
      .slice(0, 5)
      .map(([n, pr]) => {
        const author = pr.author as { login?: unknown } | null | undefined
        return { ...pick({ number: Number(n), ...pr, state: String(pr.state ?? 'OPEN') }, HEAD_NODE_FIELDS), author: author ? { login: author.login ?? null } : null } as unknown as PrRow
      })
  }

  repos: GitHub['repos'] = {
    behindBy: (ref, base, head) => this.answer('repos.behindBy', [ref, base, head], ghArgv.behindBy(ref, base, head), ref.host,
      () => { const n = this.state.behind[`${base}...${head}`]; return n === undefined ? undefined : `${n}\n` }),
    requiredChecks: (ref, base, opts = {}) => this.answer('repos.requiredChecks', [ref, base, opts], ghArgv.requiredChecks(ref, base), ref.host, () => {
      const names = this.state.requiredChecks[base]
      if (names === 'plan-limited') return { names: [], planLimited: true as const }
      return names === undefined ? undefined : { names: names.filter((name) => name) }
    }),
    currentUser: (host, read) => this.answer('repos.currentUser', [host, read], ghArgv.currentUser(host, read), host ?? 'github.com', () => this.state.user ?? undefined),
    permission: (ref, login, read) => this.answer('repos.permission', [ref, login, read], ghArgv.permission(ref, login, read), ref.host,
      () => this.state.permissions[login] ?? null),
    rest: (host, endpoint, read, paginate) => this.answer('repos.rest', [host, endpoint, read, paginate], ghArgv.rest(host, endpoint, read, paginate), host,
      () => this.state.rest[endpoint]),
    // 같은 이름이 있으면 GitHub 처럼 실패다
    createBranch: (ref, branch, sha, read) => this.answer('repos.createBranch', [ref, branch, sha, read], ghArgv.createBranch(ref, branch, sha, read), ref.host, () => {
      if (this.state.heads[branch] !== undefined) return undefined
      this.state.heads[branch] = sha
      return '{}\n'
    }),
    deleteBatchBranch: (ref, branch, read) => this.answer('repos.deleteBatchBranch', [ref, branch, read], ghArgv.deleteBatchBranch(ref, branch, read), ref.host, () => {
      if (this.state.heads[branch] === undefined) return undefined
      delete this.state.heads[branch]
      return ''
    }),
    urlAsync: async (cwd) => {
      this.calls.push({ method: 'repos.urlAsync', args: [cwd] })
      return typeof this.state.repo.url === 'string' ? this.state.repo.url : null
    },
    permissionText: (slug, login, read) => this.answer('repos.permissionText', [slug, login, read], ghArgv.permissionText(slug, login, read), 'github.com', () => {
      const permission = this.state.permissions[login]
      return permission === undefined ? undefined : `${permission}\n`
    }),
    info: (ref, shape, read) => this.answer('repos.info', [ref, shape, read], ghArgv.info(ref, shape, read), ref?.host ?? 'github.com', () => {
      if (shape === 'api') return (ref ? this.state.repoFacts[ref.slug.toLowerCase()] : undefined) ?? this.state.repo.api
      const value = this.state.repo[shape]
      return value === undefined ? undefined : { [shape]: value }
    }),
  }

  pulls: GitHub['pulls'] = {
    protection: (ref, query, cwd) =>
      this.answer('pulls.protection', [ref, query, cwd], ghArgv.protection(ref, query, cwd), ref.host, () => this.state.protection?.(ref, query)),
    view: (n, fields, opts = {}) => this.answer('pulls.view', [n, fields, opts], ghArgv.view(n, fields, opts.shape, opts.cwd), 'github.com', () => {
      const pr = this.pr(n)
      if (!pr) return undefined
      return Object.fromEntries(fields.split(',').map((field) => [field, pr[field] ?? null]))
    }),
    files: (ref, n, shape, read) => this.answer('pulls.files', [ref, n, shape, read], ghArgv.files(ref, n, shape, read), ref.host, () => {
      const files = this.state.files[String(n)]
      if (!files) return undefined
      return shape === 'lines'
        ? files.map((file) => {
          const row = file as Record<string, unknown>
          return { filename: row.filename, previous_filename: row.previous_filename ?? null, status: row.status ?? null }
        })
        : files
    }),
    texts: (ref, n, kind) => this.answer('pulls.texts', [ref, n, kind], ghArgv.texts(ref, n, kind), ref.host, () => this.state.texts[String(n)]?.[kind] ?? []),
    reviews: (ref, n, head, read) => {
      let failure: GhFailure | null = null
      const pages = readReviewPages((request) => {
        failure = this.enter('pulls.reviews', [ref, n, head, request], ghArgv.reviewPage(ref, n, request, read), ref.host)
        return failure ? undefined : this.reviewPage(n, request)
      }, head)
      return withCause(pages, failure ?? undefined)
    },
    unresolvedThreads: async (ref, pr, command) => {
      // gh 구현처럼 스레드 명령의 한도 오류는 늘 GhRateLimit 으로 던지고 stderr 는 그대로 흘린다
      const args = [ref, pr, command]
      const failure = this.enter('pulls.unresolvedThreads', args, { args: ['bash', '-c', command], opts: {} }, ref.host, false)
      if (failure) {
        throwOnGhRateLimit({ code: failure.code, stdout: failure.stdout, stderr: failure.stderr, timedOut: failure.kind === 'timeout' }, ref.host, 'graphql')
        if (failure.stderr) process.stderr.write(failure.stderr)
        return { ok: false, failure: { ...failure, command: `bash -c ${command}` } }
      }
      const value = this.state.threads[String(pr.number)]
      if (value !== undefined) return { ok: true, value }
      return { ok: false, failure: { kind: 'exit', code: 1, stdout: '', stderr: '', command: `bash -c ${command}` } }
    },
    updateBranch: (ref, n, expectedHead) => this.answer('pulls.updateBranch', [ref, n, expectedHead], ghArgv.updateBranch(ref, n, expectedHead), ref.host ?? 'github.com', () => {
      const pr = this.pr(n)
      if (!pr) return undefined
      if (expectedHead && pr.headRefOid !== expectedHead) return undefined
      this.state.updated.push({ n, ...(expectedHead ? { expectedHead } : {}) })
      return '{"message":"Updating pull request branch.","url":""}\n'
    }),
    viewJson: (n, fields, read = {}) => this.answer('pulls.viewJson', [n, fields, read], ghArgv.viewJson(n, fields, read), 'github.com', () => {
      const key = n === null ? this.state.currentPr : String(n)
      const pr = key === undefined ? undefined : this.pr(key)
      if (!pr) return undefined
      const facts = pick({ number: Number(key), ...pr }, fields)
      const shape = read.shape
      if (shape === undefined) return facts
      const name = /^\.([A-Za-z]\w*)$/.exec(shape)?.[1]
      if (shape === '.mergeCommit.oid') {
        const oid = (facts.mergeCommit as { oid?: unknown } | null | undefined)?.oid
        return { mergeCommit: typeof oid === 'string' && oid ? { oid } : null }
      }
      if (!name) throw new Error(`메모리 모델이 모르는 PR 필드 꼴: ${shape}`)
      return { [name]: facts[name] ?? null }
    }),
    byHeads: (ref, heads, read) => this.answer('pulls.byHeads', [ref, heads, read], ghArgv.byHeads(ref, heads, read), ref.host,
      () => new Map(heads.flatMap((head) => {
        const rows = this.byHead(head)
        return rows ? [[head, rows] as const] : []
      }))),
    // 브랜치마다 MERGED, CLOSED 인 PR 을 만든 시각 역순으로 별칭 h<i> 에 담는다. 쪽 크기를 넘으면 다음 쪽이 있다고 답한다
    closedByHeads: (ref, heads, read) => this.answer('pulls.closedByHeads', [ref, heads, read], ghArgv.closedByHeads(ref, heads, read), ref.host,
      () => ({ data: { repository: Object.fromEntries(heads.map((head, i) => {
        const rows = Object.entries(this.state.prs)
          .filter(([, pr]) => pr.headRefName === head && ['MERGED', 'CLOSED'].includes(String(pr.state ?? 'OPEN').toUpperCase()))
          .sort(([, a], [, b]) => String(b.createdAt ?? '').localeCompare(String(a.createdAt ?? '')))
          .map(([n, pr]) => pick({ number: Number(n), ...pr }, CLOSED_FIELDS))
        return [`h${i}`, { pageInfo: { hasNextPage: rows.length > CLOSED_PAGE }, nodes: rows.slice(0, CLOSED_PAGE) }]
      })) } })),
    byNumbers: (ref, numbers, withHead, read) => this.answer('pulls.byNumbers', [ref, numbers, withHead, read], ghArgv.byNumbers(ref, numbers, withHead, read), ref.host,
      () => new Map(numbers.flatMap((n) => {
        const pr = this.pr(n)
        return pr ? [[n, { state: pr.state ?? 'OPEN', ...(withHead ? { headRefName: pr.headRefName ?? null } : {}) }] as const] : []
      }))),
    refsByNumbers: (ref, numbers, read) => this.answer('pulls.refsByNumbers', [ref, numbers, read], ghArgv.refsByNumbers(ref, numbers, read), ref.host,
      () => new Map(numbers.flatMap((n): [number, Record<string, unknown>][] => {
        const pr = this.pr(n)
        if (pr) return [[n, { __typename: 'PullRequest', state: pr.state ?? 'OPEN', isDraft: pr.isDraft === true, headRefName: pr.headRefName ?? null }]]
        const issue = this.state.issues[`${ref.slug.toLowerCase()}#${n}`]
        return issue ? [[n, { __typename: 'Issue', issueState: String(issue.state ?? 'open').toUpperCase() }]] : []
      }))),
    replyRows: (ref, n, kind, read) => this.answer('pulls.replyRows', [ref, n, kind, read], ghArgv.replyRows(ref, n, kind, read), ref.host,
      () => (this.state.replies[`${n}:${kind}`] ?? []).map((row) => row.join('\t') + '\n').join('')),
    titlesAsync: async (ref, keys, cwd) => {
      this.calls.push({ method: 'pulls.titlesAsync', args: [ref, keys, cwd] })
      return keys.map((key) => {
        const pr = typeof key === 'number' ? this.pr(key) : this.byHead(key)?.find((row) => String(row.state).toUpperCase() === 'OPEN')
        if (!pr) return null
        return { number: typeof key === 'number' ? key : (pr as PrRow).number, title: pr.title ?? null }
      })
    },
    list: (query, read) => this.answer('pulls.list', [query, read], ghArgv.list(query, read), 'github.com', () => this.listRows(query)),
    merge: (n, how) => {
      const call = ghArgv.merge(n, how)
      const failure = this.enter('pulls.merge', [n, how], call, 'github.com')
      if (failure) return { ok: false, failure }
      const pr = this.pr(n)
      if (!pr) return this.notFound(call)
      if (pr.headRefOid !== how.matchHead) {
        return { ok: false, failure: { kind: 'exit', code: 1, stdout: '', stderr: 'GraphQL: Head branch was modified. Review and try the merge again. (mergePullRequest)\n', command: `gh ${call.args.join(' ')}` } }
      }
      pr.state = 'MERGED'
      this.state.merges.push({ n: String(n), method: how.method })
      return { ok: true, value: { stdout: this.state.mergeStdout, stderr: '' } }
    },
    editBase: (n, base) => this.answer('pulls.editBase', [n, base], ghArgv.editBase(n, base), 'github.com', () => {
      const pr = this.pr(n)
      if (pr) pr.baseRefName = base
      this.state.edits.push({ n: String(n), base })
      return ''
    }),
    setDraft: (ref, n, draft, context) => {
      const call = ghArgv.setDraft(ref, n, draft, context)
      const failure = this.enter('pulls.setDraft', [ref, n, draft, context], call, ref.host)
      if (failure) return { ok: false, failure }
      const pr = this.pr(n)
      if (!pr || (pr.state ?? 'OPEN') !== 'OPEN') return this.notFound(call)
      pr.isDraft = draft
      return { ok: true, value: '' }
    },
    // 다음 번호로 OPEN PR 을 만든다. head 커밋은 state.heads 에 테스트가 둔 값이다(없으면 비운다)
    create: (ref, pr, read) => this.answer('pulls.create', [ref, pr, read], ghArgv.createPr(ref, pr, read), ref.host, () => {
      const n = Math.max(0, ...Object.keys(this.state.prs).map(Number).filter(Number.isFinite)) + 1
      const url = `https://${ref.host}/${ref.slug}/pull/${n}`
      this.state.prs[String(n)] = { state: 'OPEN', headRefName: pr.head, baseRefName: pr.base, title: pr.title, body: pr.body, url, headRefOid: this.state.heads[pr.head] ?? '', createdAt: new Date().toISOString(), ...(pr.labels?.length ? { labels: pr.labels.map((name) => ({ name })) } : {}) }
      return `${url}\n`
    }),
    close: (ref, n, read) => this.answer('pulls.close', [ref, n, read], ghArgv.closePr(ref, n, read), ref.host, () => {
      const pr = this.pr(n)
      if (!pr) return undefined
      pr.state = 'CLOSED'
      return '{}\n'
    }),
    edit: (ref, n, text, read) => this.answer('pulls.edit', [ref, n, text, read], ghArgv.editPr(ref, n, text, read), ref.host, () => {
      const pr = this.pr(n)
      if (!pr) return undefined
      if (text.title !== undefined) pr.title = text.title
      pr.body = text.body
      return `${String(pr.url ?? '')}\n`
    }),
    comment: (ref, n, body, read) => this.answer('pulls.comment', [ref, n, body, read], ghArgv.comment(ref, n, body, read), ref.host, () => {
      this.state.comments.push({ n: String(n), body })
      const texts = this.state.texts[String(n)] ?? (this.state.texts[String(n)] = {})
      texts.comments = [...(texts.comments ?? []), { id: String(9000 + this.state.comments.length), body }]
      return '{}\n'
    }),
  }

  // 이슈 열쇠의 이슈. 없으면 404 로 답한다
  protected issue(slug: string, n: number | string): MemoryIssue | undefined {
    return this.state.issues[`${slug.toLowerCase()}#${n}`]
  }

  // 지금 계정. 테스트 도우미가 두 맥의 계정을 나눌 때 덮어쓴다
  protected login(): string {
    return this.state.user ?? 'me'
  }

  // 댓글을 달기 직전. 거의 동시의 다른 댓글을 꾸미는 테스트 도우미가 덮어쓴다
  protected beforeComment(_issue: MemoryIssue): void {}

  issues: GitHub['issues'] = {
    view: (slug, n, read, shape) => this.answer('issues.view', [slug, n, read, shape], ghArgv.issueView(slug, n, read, shape), 'github.com', () => {
      const issue = this.issue(slug, n)
      if (!issue) return undefined
      if (shape === 'title') return `${issue.title}\n`
      return { number: n, title: issue.title, state: issue.state ?? 'open', body: issue.body ?? '', ...(issue.pull_request ? { pull_request: issue.pull_request } : {}) }
    }),
    byCreator: (slug, login, since, read) => this.answer('issues.byCreator', [slug, login, since, read], ghArgv.issuesByCreator(slug, login, since, read), 'github.com',
      () => Object.entries(this.state.issues)
        .filter(([key, issue]) => key.startsWith(`${slug.toLowerCase()}#`) && issue.author === login)
        .map(([key, issue]) => ({ url: `https://github.com/${slug}/issues/${key.split('#')[1]}`, body: issue.body ?? '' }))),
    create: (slug, title, body, read) => this.answer('issues.create', [slug, title, body, read], ghArgv.issueCreate(slug, title, body, read), 'github.com', () => {
      const prefix = `${slug.toLowerCase()}#`
      const n = Math.max(0, ...Object.keys(this.state.issues).filter((key) => key.startsWith(prefix)).map((key) => Number(key.slice(prefix.length)))) + 1
      this.state.issues[`${prefix}${n}`] = { title, body, comments: [], assignees: [], state: 'open', author: this.login() }
      return `https://github.com/${slug}/issues/${n}\n`
    }),
    editBody: (slug, n, body, read) => this.answer('issues.editBody', [slug, n, body, read], ghArgv.issueEditBody(slug, n, body, read), 'github.com', () => {
      const issue = this.issue(slug, n)
      if (!issue) return undefined
      issue.body = body
      return '{}\n'
    }),
    comments: (slug, n, read) => this.answer('issues.comments', [slug, n, read], ghArgv.issueComments(slug, n, read), 'github.com',
      () => this.issue(slug, n)?.comments.map((comment) => ({ ...comment }))),
    comment: (slug, n, body, read) => this.answer('issues.comment', [slug, n, body, read], ghArgv.issueComment(slug, n, body, read), 'github.com', () => {
      const issue = this.issue(slug, n)
      if (!issue) return undefined
      this.beforeComment(issue)
      const id = this.state.nextId++
      issue.comments.push({ id, login: this.login(), body })
      return `${id}\n`
    }),
    editComment: (slug, id, body, read, jqId) => this.answer('issues.editComment', [slug, id, body, read, jqId], ghArgv.issueEditComment(slug, id, body, read, jqId), 'github.com', () => {
      const comment = Object.values(this.state.issues).flatMap((issue) => issue.comments).find((c) => c.id === id)
      if (!comment) return undefined
      comment.body = body
      return jqId ? `${id}\n` : '{}\n'
    }),
    assign: (slug, n, login, add, read) => this.answer('issues.assign', [slug, n, login, add, read], ghArgv.issueAssign(slug, n, login, add, read), 'github.com', () => {
      const issue = this.issue(slug, n)
      if (!issue) return undefined
      issue.assignees = add ? [...new Set([...issue.assignees, login])] : issue.assignees.filter((who) => who !== login)
      return `${n}\n`
    }),
    close: (url, reason, read) => this.answer('issues.close', [url, reason, read], ghArgv.issueClose(url, reason, read), 'github.com', () => {
      const m = /^https:\/\/github\.com\/([^/]+\/[^/]+)\/issues\/(\d+)$/.exec(url)
      const issue = m ? this.issue(m[1], m[2]) : undefined
      if (!issue) return undefined
      issue.state = 'closed'
      issue.reason = reason
      return ''
    }),
    file: (slug, path, branch, read) => this.answer('issues.file', [slug, path, branch, read], ghArgv.repoFile(slug, path, branch, read), 'github.com', () => {
      const text = this.state.contents[`${slug}:${branch}:${path}`]
      if (text === undefined) return undefined
      return { content: Buffer.from(text).toString('base64'), sha: createHash('sha1').update(text).digest('hex') }
    }),
  }

  checks: GitHub['checks'] = {
    rollup: (n, head, opts) => this.answer('checks.rollup', [n, head, opts], ghArgv.rollup(n, head, opts), 'github.com', () => {
      const pr = this.pr(n)
      return pr ? { headRefOid: String(pr.headRefOid ?? ''), statusCheckRollup: pr.statusCheckRollup ?? [] } as CheckSnapshot : undefined
    }),
    headRuns: (ref, head, opts) => this.answer('checks.headRuns', [ref, head, opts], ghArgv.headRuns(ref, head, opts), ref.host, () => this.state.headRuns[head]),
    run: (ref, id, read) => this.answer('checks.run', [ref, id, read], ghArgv.run(ref, id, read), ref.host, () => this.state.runs[String(id)]),
    job: (ref, id, read) => this.answer('checks.job', [ref, id, read], ghArgv.job(ref, id, read), ref.host, () => this.state.jobs[String(id)]),
    runJobs: (ref, run, read) => this.answer('checks.runJobs', [ref, run, read], ghArgv.runJobs(ref, run, read), ref.host, () => this.state.runJobs[String(run)]),
    commitStatuses: (ref, sha, read) => this.answer('checks.commitStatuses', [ref, sha, read], ghArgv.commitStatuses(ref, sha, read), ref.host, () => this.state.commitStatuses[sha]),
    checkRun: (ref, id, read) => this.answer('checks.checkRun', [ref, id, read], ghArgv.checkRun(ref, id, read), ref.host, () => this.state.checkRuns[String(id)]),
    jobLog: (ref, job, read) => this.answer('checks.jobLog', [ref, job, read], ghArgv.jobLog(ref, job, read, true), ref.host, () => this.state.jobLogs[String(job)]),
    reviewRuns: (ref, q, read) => this.answer('checks.reviewRuns', [ref, q, read], ghArgv.reviewRuns(ref, q, read), ref.host,
      () => this.state.reviewRuns[`${q.workflow}:${q.status}:${q.page}`] ?? { total_count: 0, workflow_runs: [] }),
    rerunFailed: (ref, run, read) => this.answer('checks.rerunFailed', [ref, run, read], ghArgv.rerunFailed(ref, run, read), ref.host, () => {
      this.state.reruns.push(String(run))
      return ''
    }),
    cancelRun: (ref, run, read) => this.answer('checks.cancelRun', [ref, run, read], ghArgv.cancelRun(ref, run, read), ref.host, () => {
      this.state.cancelled.push(String(run))
      return '{}\n'
    }),
    rateLimitReset: (host, read) => this.answer('checks.rateLimitReset', [host, read], ghArgv.rateLimit(host, read), host, () => this.state.rateLimits),
    rateLimitHeaders: (host, resource, read) =>
      this.answer('checks.rateLimitHeaders', [host, resource, read], ghArgv.rateLimitHeaders(host, resource, read), host, () => this.state.rateLimitHeaders[resource] ?? null),
  }
}

const HEAD_NODE_FIELDS = 'number,state,headRefOid,headRefName,baseRefName,isCrossRepository,title,author,isDraft,url,body'

// fields(쉼표로 이은 이름)의 칸만 고른다. 없는 칸은 gh 처럼 null 이다
function pick(pr: PrFacts, fields: string): PrFacts {
  return Object.fromEntries(fields.split(',').map((field) => [field, pr[field] ?? null]))
}

// 꾸민 실패를 gh 가 냈을 결과로 바꾼다. 연결 실패와 한도의 stderr 는 gh 가 내는 글과 같은 꼴이라 lib/github/gh-tick.ts 와 lib/github/gh.ts 의 판별을 그대로 지난다
function failedResult(failure: MemoryFailure): RunResult {
  switch (failure.kind) {
    case 'exit': return { code: failure.code ?? 1, stdout: failure.stdout ?? '', stderr: failure.stderr ?? '', timedOut: false }
    case 'timeout': return { code: 124, stdout: '', stderr: '', timedOut: true }
    case 'offline': return { code: 1, stdout: '', stderr: 'error connecting to api.github.com\ncheck your internet connection or https://githubstatus.com\n', timedOut: false }
    case 'rateLimit': {
      const headers = failure.resetAt === undefined ? [] : ['x-ratelimit-remaining: 0', `x-ratelimit-reset: ${Math.floor(failure.resetAt / 1000)}`]
      const text = failure.secondary ? 'You have exceeded a secondary rate limit' : 'API rate limit exceeded'
      return { code: 1, stdout: '', stderr: [`HTTP 403: ${text}`, ...headers, ...(failure.resource ? [`x-ratelimit-resource: ${failure.resource}`] : [])].join('\n') + '\n', timedOut: false }
    }
  }
}

// 저장한 노드에서 GraphQL 한 쪽을 만든다. 커서는 노드 위치(숫자 글)다. timelineItems 는 끝에서부터 앞으로 읽는다
function reviewPage(stored: MemoryReviews, request: ReviewPageRequest): Record<string, unknown> {
  const size = stored.pageSize ?? 50
  const page: Record<string, unknown> = { ...stored.pr }
  for (const key of CONNECTIONS) {
    if (!request.read.includes(key)) continue
    const nodes = stored[key as Connection] ?? []
    const cursor = request.cursors[key]
    if (key === 'timelineItems') {
      const end = cursor === undefined ? nodes.length : Number(cursor)
      const start = Math.max(0, end - size)
      page[key] = { pageInfo: { hasPreviousPage: start > 0, startCursor: String(start) }, nodes: nodes.slice(start, end) }
      continue
    }
    const start = cursor === undefined ? 0 : Number(cursor)
    const end = Math.min(nodes.length, start + size)
    page[key] = { pageInfo: { hasNextPage: end < nodes.length, endCursor: String(end) }, nodes: nodes.slice(start, end) }
  }
  return page
}

// 포트 호출 한 줄. 글자와 숫자는 그대로, 객체는 JSON 이다. 테스트가 FAKE_LOG 에서 gh 명령줄 대신 이 줄을 본다
export function portCallLine(call: { method: string; args: unknown[] }): string {
  const parts = call.args.filter((arg) => arg !== undefined).map((arg) => typeof arg === 'string' || typeof arg === 'number' ? String(arg) : JSON.stringify(arg))
  return [call.method, ...parts].join(' ')
}
