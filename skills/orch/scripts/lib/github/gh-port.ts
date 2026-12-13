// GitHub 포트의 gh 구현. 메서드마다 옮기기 전 호출부와 같은 인자와 옵션으로 gh() 를 한 번 부르고 응답을 사실로 읽는다.
// 인자와 옵션은 ghArgv 의 순수 함수가 만든다. 옛 값은 고정 입력 기록(tests/golden/gate)의 ghCalls 가 원본이다.
// 캐시, 틱 건너뛰기, 연결 실패와 한도는 gh() 가 처리한다. 여기서는 결과를 실패 종류로 나누고 출력을 해석한다.
// 이 파일은 port.ts 에서 타입만 가져온다. port.ts 가 기본 포트로 이 파일을 import 해서다.

import { AsyncLocalStorage } from 'node:async_hooks'
import { currentChecks, judgeChecks } from '../../core/checks.ts'
import { gh, parseNames, RULES_JQ, rulesPlanLimited, throwOnGhRateLimit } from './gh-call.ts'
import type { GhOptions, GhResult } from './gh-call.ts'
import { commentRows } from '../private-words.ts'
import { NO_LIMIT_MS, runAsync } from '../proc.ts'
import type { CallRead, CheckSnapshot, GhFailure, GitHub, Got, PrFacts, PrFilesShape, PrListQuery, PrTextKind, PrViewRead, Read, RepoInfoShape, RepoRef } from './types.ts'
import { readReviewPages } from './review-pages.ts'
import type { ReviewPageRequest } from './review-pages.ts'

export type GhCall = (args: string[], opts: GhOptions) => GhResult
export type Invocation = { args: string[]; opts: GhOptions }

const calls = new AsyncLocalStorage<GhCall>()

// 테스트가 gh() 대신 녹화를 돌려주는 자리
export function withGhCall<T>(call: GhCall, action: () => T): T {
  return calls.run(call, action)
}

function ghCall(args: string[], opts: GhOptions): GhResult {
  return (calls.getStore() ?? gh)(args, opts)
}

const BOT_REVIEW_QUERY = `
query($owner:String!, $repo:String!, $number:Int!,
    $readComments:Boolean!, $readReviews:Boolean!, $readThreads:Boolean!,
    $readTimeline:Boolean!, $commentsAfter:String, $reviewsAfter:String, $threadsAfter:String, $timelineBefore:String) {
  repository(owner:$owner, name:$repo) {
    pullRequest(number:$number) {
      headRefOid
      headRefName
      files(first:100) { totalCount nodes { path } }
      author { __typename login }
      commits(last:100) { nodes { commit { oid } } }
      reactionGroups { content reactors(first:20) { nodes { __typename ... on Bot { login } ... on User { login } } } }
      state
      isDraft
      comments(first:50, after:$commentsAfter) @include(if:$readComments) {
        pageInfo { hasNextPage endCursor }
        nodes { id author { __typename login } body createdAt updatedAt }
      }
      reviews(first:50, after:$reviewsAfter) @include(if:$readReviews) {
        pageInfo { hasNextPage endCursor }
        nodes { id author { __typename login } body submittedAt state commit { oid } comments(first:1) { totalCount } }
      }
      timelineItems(last:50, before:$timelineBefore, itemTypes:[ISSUE_COMMENT,PULL_REQUEST_REVIEW,PULL_REQUEST_COMMIT,HEAD_REF_FORCE_PUSHED_EVENT,REVIEW_REQUESTED_EVENT,REVIEW_REQUEST_REMOVED_EVENT]) @include(if:$readTimeline) {
        pageInfo { hasPreviousPage startCursor }
        nodes {
          __typename
          ... on IssueComment { id }
          ... on PullRequestReview { id }
          ... on PullRequestCommit { commit { oid } }
          ... on HeadRefForcePushedEvent { afterCommit { oid } }
          ... on ReviewRequestedEvent { requestedReviewer { __typename ... on Bot { login } } }
          ... on ReviewRequestRemovedEvent { requestedReviewer { __typename ... on Bot { login } } }
        }
      }
      reviewThreads(first:50, after:$threadsAfter) @include(if:$readThreads) {
        pageInfo { hasNextPage endCursor }
        nodes {
          id isResolved
          comments(first:1) { nodes { id author { __typename login } createdAt body originalCommit { oid } pullRequestReview { id } } }
          replies: comments(last:20) { nodes { author { __typename login } pullRequestReview { commit { oid } } } }
        }
      }
    }
  }
}`

const TEXT_PATHS: Record<PrTextKind, string> = { comments: 'issues', reviews: 'pulls', lineComments: 'pulls' }
const TEXT_TAILS: Record<PrTextKind, string> = { comments: 'comments', reviews: 'reviews', lineComments: 'comments' }
const VIEW_SHAPES = { mergeCommit: '.mergeCommit.oid // ""', summary: '{title, author: .author.login, isDraft} | tojson' } as const
const BOOLEAN_FIELDS = new Set(['isCrossRepository', 'isDraft'])

const api = (ref: RepoRef, ...rest: string[]) => ['api', '--hostname', ref.host, ...rest]
const readOpts = (read: Read = {}): GhOptions => ({ ...read })
// 준 칸만 호출부가 적은 차례 그대로 옮긴다. shape 와 repo 는 gh 인자라 옵션이 아니다
const CALL_KEYS = new Set(['cwd', 'cache', 'timeoutMs', 'killSignal', 'repoFromCwd', 'prHistory'])
const callOpts = (read: CallRead = {}): GhOptions =>
  Object.fromEntries(Object.entries(read).filter(([key, value]) => CALL_KEYS.has(key) && value !== undefined)) as GhOptions

function listArgs(q: PrListQuery): string[] {
  const head = q.head === undefined ? [] : ['--head', q.head]
  const limit = q.limit === undefined ? [] : ['--limit', String(q.limit)]
  if (q.order === 'head-first') return ['pr', 'list', ...head, '--state', q.state, '--json', q.fields, ...limit]
  return ['pr', 'list', '--state', q.state, ...head, ...(q.base === undefined ? [] : ['--base', q.base]), ...limit, '--json', q.fields]
}

// 메서드마다 옛 호출부의 인자와 옵션
export const ghArgv = {
  requiredChecks: (ref: RepoRef, base: string): Invocation =>
    ({ args: api(ref, `repos/${ref.slug}/rules/branches/${base}`, '--jq', RULES_JQ), opts: { cache: false } }),
  currentUser: (host: string | undefined, read: { cwd?: string } = {}): Invocation =>
    ({ args: ['api', 'user', '--jq', '.login'], opts: { host, cwd: read.cwd } }),
  permission: (ref: RepoRef, login: string, read: { cwd: string }): Invocation =>
    ({ args: api(ref, `repos/${ref.slug}/collaborators/${login}/permission`), opts: { cwd: read.cwd, cache: false } }),
  info: (ref: RepoRef | null, shape: RepoInfoShape, read: Read): Invocation => {
    if (shape === 'api') return { args: ['api', `repos/${ref?.slug ?? ''}`], opts: readOpts(read) }
    return { args: ['repo', 'view', '--json', shape], opts: readOpts(read) }
  },
  view: (n: number | string, fields: string, shape = '.', cwd?: string): Invocation =>
    ({ args: ['pr', 'view', String(n), '--json', fields, '--jq', shape], opts: cwd === undefined ? { cache: false } : { cwd, cache: false } }),
  files: (ref: RepoRef, n: number | string, shape: PrFilesShape, read: { cwd?: string } = {}): Invocation => shape === 'lines'
    ? { args: api(ref, `repos/${ref.slug}/pulls/${n}/files?per_page=100`, '--paginate', '--jq', '.[] | {filename, previous_filename, status} | @json'), opts: { cache: false } }
    : { args: api(ref, '--paginate', `repos/${ref.slug}/pulls/${n}/files`), opts: { cwd: read.cwd, cache: false } },
  texts: (ref: RepoRef, n: number | string, kind: PrTextKind): Invocation =>
    ({ args: api(ref, `repos/${ref.slug}/${TEXT_PATHS[kind]}/${n}/${TEXT_TAILS[kind]}?per_page=100`, '--paginate', '--jq', '.[] | [.id, (.body // "")] | @json'), opts: { cache: false } }),
  reviewPage: (ref: RepoRef, n: number | string, request: ReviewPageRequest, read: { cwd: string; timeoutMs?: number }): Invocation => {
    const [owner, name] = ref.slug.split('/')
    const args = ['api', 'graphql', '--hostname', ref.host, '-f', `query=${BOT_REVIEW_QUERY}`,
      '-f', `owner=${owner}`, '-f', `repo=${name}`, '-F', `number=${n}`,
      '-F', `readComments=${request.read.includes('comments')}`, '-F', `readReviews=${request.read.includes('reviews')}`,
      '-F', `readThreads=${request.read.includes('reviewThreads')}`, '-F', `readTimeline=${request.read.includes('timelineItems')}`]
    for (const [key, field] of [['comments', 'commentsAfter'], ['reviews', 'reviewsAfter'], ['reviewThreads', 'threadsAfter'], ['timelineItems', 'timelineBefore']] as const) {
      const cursor = request.cursors[key]
      if (cursor) args.push('-f', `${field}=${cursor}`)
    }
    return { args, opts: { cwd: read.cwd, cache: false, ...(read.timeoutMs === undefined ? {} : { timeoutMs: read.timeoutMs }) } }
  },
  behindBy: (ref: RepoRef, base: string, head: string): Invocation =>
    ({ args: api(ref, `repos/${ref.slug}/compare/${base}...${head}`, '--jq', '.behind_by'), opts: { cache: false } }),
  viewJson: (n: number | string | null, fields: string, read: PrViewRead = {}): Invocation => ({
    args: ['pr', 'view', ...(n === null ? [] : [String(n)]), '--json', fields, ...(read.shape === undefined ? [] : ['--jq', read.shape]), ...(read.repo === undefined ? [] : ['--repo', read.repo])],
    opts: callOpts(read),
  }),
  list: (q: PrListQuery, read: CallRead = {}): Invocation => ({ args: listArgs(q), opts: callOpts(read) }),
  merge: (n: number | string, how: { method: string; matchHead: string }): Invocation =>
    ({ args: ['pr', 'merge', String(n), `--${how.method}`, '--match-head-commit', how.matchHead], opts: { timeoutMs: NO_LIMIT_MS } }),
  editBase: (n: number | string, base: string): Invocation => ({ args: ['pr', 'edit', String(n), '--base', base], opts: { timeoutMs: NO_LIMIT_MS } }),
  comment: (ref: RepoRef, n: number | string, body: string, read: { cwd: string }): Invocation =>
    ({ args: api(ref, '-X', 'POST', `repos/${ref.slug}/issues/${n}/comments`, '-f', `body=${body}`), opts: { cwd: read.cwd, cache: false } }),
  updateBranch: (ref: { slug: string; host?: string }, n: number, expectedHead?: string): Invocation => {
    const args = ['api', ...(ref.host ? ['--hostname', ref.host] : []), '-X', 'PUT', `repos/${ref.slug}/pulls/${n}/update-branch`]
    if (expectedHead) args.push('-f', `expected_head_sha=${expectedHead}`)
    return { args, opts: { timeoutMs: NO_LIMIT_MS } }
  },
  rollup: (n: string, head: string, opts: { cwd: string; refresh?: boolean; required?: readonly string[] }): Invocation => {
    const required = opts.required ?? []
    return {
      args: ['pr', 'view', n, '--json', 'statusCheckRollup,headRefOid', '--jq', '.'],
      opts: { cwd: opts.cwd, cacheKey: JSON.stringify(['checks', n, head, required]), refresh: opts.refresh ?? false, ttlSeconds: (result) => rollupTtl(result.stdout, head, required) },
    }
  },
  headRuns: (ref: RepoRef, head: string, opts: { cwd: string; refresh?: boolean }): Invocation =>
    ({ args: api(ref, `repos/${ref.slug}/actions/runs?head_sha=${head}&per_page=100`), opts: { cwd: opts.cwd, cacheKey: JSON.stringify(['head-runs', ref.host, ref.slug, head]), ttlSeconds: () => 30, refresh: opts.refresh ?? false } }),
  run: (ref: RepoRef, id: number | string, read: Read): Invocation => ({ args: api(ref, `repos/${ref.slug}/actions/runs/${id}`), opts: readOpts(read) }),
  job: (ref: RepoRef, id: number | string, read: Read): Invocation => ({ args: api(ref, `repos/${ref.slug}/actions/jobs/${id}`), opts: readOpts(read) }),
  runJobs: (ref: RepoRef, run: number | string, read: Read): Invocation => ({ args: api(ref, `repos/${ref.slug}/actions/runs/${run}/jobs?per_page=100`), opts: readOpts(read) }),
  commitStatuses: (ref: RepoRef, sha: string, read: Read): Invocation => ({ args: api(ref, `repos/${ref.slug}/commits/${sha}/status`), opts: readOpts(read) }),
  checkRun: (ref: RepoRef, id: number | string, read: Read): Invocation => ({ args: api(ref, `repos/${ref.slug}/check-runs/${id}`), opts: readOpts(read) }),
  jobLog: (ref: RepoRef, job: number | string, read: { cwd: string }, escapes: boolean): Invocation =>
    ({ args: ['api', ...(escapes ? ['--allow-escape-sequences'] : []), '--hostname', ref.host, `repos/${ref.slug}/actions/jobs/${job}/logs`], opts: { cwd: read.cwd, cache: false } }),
  reviewRuns: (ref: RepoRef, q: { workflow: string; status: string; perPage: number; page: number }, read: { cwd: string }): Invocation =>
    ({ args: api(ref, `repos/${ref.slug}/actions/workflows/${encodeURIComponent(q.workflow)}/runs?status=${q.status}&per_page=${q.perPage}&page=${q.page}`), opts: { cwd: read.cwd, cache: false } }),
  rerunFailed: (ref: RepoRef, run: number | string, read: { cwd: string }): Invocation =>
    ({ args: api(ref, '-X', 'POST', `repos/${ref.slug}/actions/runs/${run}/rerun-failed-jobs`), opts: { cwd: read.cwd, cache: false } }),
  rateLimit: (host: string, read: { cwd: string }): Invocation => ({ args: ['api', '--hostname', host, 'rate_limit'], opts: { cwd: read.cwd, cache: false } }),
}

// 체크 스냅샷을 얼마나 공유할지. HEAD 가 바뀌었거나 읽지 못하면 0, 끝나지 않은 체크가 있으면 60초, 다 끝났으면 300초다
function rollupTtl(stdout: string, head: string, required: readonly string[]): number {
  try {
    const pr = JSON.parse(stdout) as CheckSnapshot
    if (pr.headRefOid !== head) return 0
    const rows = currentChecks(pr.statusCheckRollup, head)
    const checks = judgeChecks(rows, { required, allowNoChecks: false })
    return checks.none || checks.pending > 0 || checks.missing.length > 0 ? 60 : 300
  } catch { return 0 }
}

// 실패 판별 차례: 건너뜀 표시, 시간 초과, 종료 코드
export function failureOf(args: readonly string[], result: GhResult): GhFailure | null {
  const base = { code: result.code, stdout: result.stdout, stderr: result.stderr, command: `gh ${args.join(' ')}` }
  if (result.skipped) return { kind: 'skipped', ...base }
  if (result.timedOut) return { kind: 'timeout', ...base }
  if (result.code !== 0) return { kind: 'exit', ...base }
  return null
}

function parseFailure(args: readonly string[], result: GhResult, error: unknown): { ok: false; failure: GhFailure } {
  return { ok: false, failure: { kind: 'parse', code: result.code, stdout: result.stdout, stderr: result.stderr, command: `gh ${args.join(' ')}`, error } }
}

// 한 번 부르고 출력을 parse 로 읽는다. parse 가 던지면 해석 실패다
function read<T>({ args, opts }: Invocation, parse: (stdout: string) => T): Got<T> & { result: GhResult } {
  const result = ghCall(args, opts)
  const failure = failureOf(args, result)
  if (failure) return { ok: false, failure, result }
  try {
    return { ok: true, value: parse(result.stdout), result }
  } catch (error) {
    return { ...parseFailure(args, result, error), result }
  }
}

function got<T>(value: Got<T> & { result?: GhResult }): Got<T> {
  return value.ok ? { ok: true, value: value.value } : { ok: false, failure: value.failure }
}

const json = (stdout: string): unknown => JSON.parse(stdout)
const raw = (stdout: string): string => stdout
const lineEnd = (text: string): string => text.endsWith('\n') ? text.slice(0, -1) : text

// pr view --jq 의 옛 꼴 출력을 PR 사실로 읽는다. renderShape(port.ts)가 거꾸로 글을 만든다
export function parseShape(shape: string, stdout: string): PrFacts {
  if (shape === '.') return JSON.parse(stdout) as PrFacts
  const text = lineEnd(stdout)
  if (shape === VIEW_SHAPES.mergeCommit) return { mergeCommit: text ? { oid: text } : null }
  if (shape === VIEW_SHAPES.summary) {
    const summary = JSON.parse(text) as { title?: unknown; author?: unknown; isDraft?: unknown }
    return { title: summary.title, author: summary.author === null || summary.author === undefined ? null : { login: summary.author }, isDraft: summary.isDraft }
  }
  const name = /^\.([A-Za-z]\w*)$/.exec(shape)?.[1]
  if (!name) throw new Error(`알 수 없는 PR 필드 꼴: ${shape}`)
  if (BOOLEAN_FIELDS.has(name) && (text === 'true' || text === 'false')) return { [name]: text === 'true' }
  return { [name]: text }
}

export const ghPort: GitHub = {
  repos: {
    requiredChecks(ref, base, opts = {}) {
      const call = ghArgv.requiredChecks(ref, base)
      const done = read(call, (stdout) => ({ names: parseNames(opts.detail ? stdout.replace(/\n+$/, '') : stdout.trim()) }))
      if (!done.ok && done.failure.kind !== 'parse' && rulesPlanLimited(done.result.stderr)) return { ok: true, value: { names: [], planLimited: true } }
      return got(done)
    },
    currentUser(host, readOpt) {
      return got(read(ghArgv.currentUser(host, readOpt), (stdout) => stdout.trim()))
    },
    permission(ref, login, readOpt) {
      return got(read(ghArgv.permission(ref, login, readOpt), (stdout) => {
        const data = JSON.parse(stdout) as { permission?: unknown } | null
        return typeof data?.permission === 'string' ? data.permission : null
      }))
    },
    info(ref, shape, readOpt) {
      return got(read(ghArgv.info(ref, shape, readOpt), json))
    },
    behindBy(ref, base, head) {
      return got(read(ghArgv.behindBy(ref, base, head), raw))
    },
  },
  pulls: {
    view(n, fields, opts = {}) {
      const shape = opts.shape ?? '.'
      return got(read(ghArgv.view(n, fields, shape, opts.cwd), (stdout) => parseShape(shape, stdout)))
    },
    files(ref, n, shape, readOpt) {
      return got(read(ghArgv.files(ref, n, shape, readOpt), (stdout) => shape === 'lines'
        ? stdout.split('\n').filter(Boolean).map((line) => JSON.parse(line) as unknown)
        : JSON.parse(stdout) as unknown))
    },
    texts(ref, n, kind) {
      return got(read(ghArgv.texts(ref, n, kind), (stdout) => {
        const rows = commentRows(stdout)
        if (rows === null) throw new Error('댓글 줄이 JSON 이 아니다')
        return rows
      }))
    },
    reviews(ref, n, head, readOpt) {
      return readReviewPages((request) => {
        const done = read(ghArgv.reviewPage(ref, n, request, readOpt), json)
        const data = done.ok ? done.value as { data?: { repository?: { pullRequest?: Record<string, unknown> } } } | null : undefined
        return data?.data?.repository?.pullRequest ?? undefined
      }, head)
    },
    async unresolvedThreads(ref, pr, command) {
      const [owner, repo] = ref.slug.split('/')
      const env = { PR: String(pr.number), BRANCH: pr.branch, OWNER: owner ?? '', REPO: repo ?? '', GH_HOST: ref.host, ORCH_GH_CACHE: '0' }
      const done = await runAsync(['bash', '-c', command], { env, timeoutMs: NO_LIMIT_MS })
      throwOnGhRateLimit(done, ref.host, 'graphql')
      // 옛 명령은 스레드 명령의 stderr 를 받지 않고 그대로 흘렸다
      if (done.stderr) process.stderr.write(done.stderr)
      const base = { code: done.code, stdout: done.stdout, stderr: done.stderr, command: `bash -c ${command}` }
      if (done.timedOut) return { ok: false, failure: { kind: 'timeout', ...base } }
      if (done.code !== 0) return { ok: false, failure: { kind: 'exit', ...base } }
      return { ok: true, value: done.stdout.trim() }
    },
    updateBranch(ref, n, expectedHead) {
      return got(read(ghArgv.updateBranch(ref, n, expectedHead), raw))
    },
    viewJson(n, fields, readOpt = {}) {
      const shape = readOpt.shape
      return got(read(ghArgv.viewJson(n, fields, readOpt), (stdout) => shape === undefined ? JSON.parse(stdout) as PrFacts : parseShape(shape, stdout)))
    },
    list(query, readOpt) {
      return got(read(ghArgv.list(query, readOpt), json))
    },
    merge(n, how) {
      const done = read(ghArgv.merge(n, how), raw)
      return done.ok ? { ok: true, value: { stdout: done.result.stdout, stderr: done.result.stderr } } : { ok: false, failure: done.failure }
    },
    editBase(n, base) {
      return got(read(ghArgv.editBase(n, base), raw))
    },
    comment(ref, n, body, readOpt) {
      return got(read(ghArgv.comment(ref, n, body, readOpt), raw))
    },
  },
  checks: {
    rollup(n, head, opts) {
      return got(read(ghArgv.rollup(n, head, opts), (stdout) => JSON.parse(stdout) as CheckSnapshot))
    },
    headRuns(ref, head, opts) {
      return got(read(ghArgv.headRuns(ref, head, opts), json))
    },
    run(ref, id, readOpt) {
      return got(read(ghArgv.run(ref, id, readOpt), json))
    },
    job(ref, id, readOpt) {
      return got(read(ghArgv.job(ref, id, readOpt), json))
    },
    runJobs(ref, run, readOpt) {
      return got(read(ghArgv.runJobs(ref, run, readOpt), json))
    },
    commitStatuses(ref, sha, readOpt) {
      return got(read(ghArgv.commitStatuses(ref, sha, readOpt), json))
    },
    checkRun(ref, id, readOpt) {
      return got(read(ghArgv.checkRun(ref, id, readOpt), json))
    },
    // 옛 gh 는 --allow-escape-sequences 를 모른다. 그 오류면 그 옵션 없이 한 번 더 부른다
    jobLog(ref, job, readOpt) {
      const first = read(ghArgv.jobLog(ref, job, readOpt, true), raw)
      if (!first.ok && first.failure.code !== 0 && /^unknown flag: --allow-escape-sequences\s*$/im.test(first.failure.stderr)) {
        return got(read(ghArgv.jobLog(ref, job, readOpt, false), raw))
      }
      return got(first)
    },
    reviewRuns(ref, query, readOpt) {
      return got(read(ghArgv.reviewRuns(ref, query, readOpt), json))
    },
    rerunFailed(ref, run, readOpt) {
      return got(read(ghArgv.rerunFailed(ref, run, readOpt), raw))
    },
    rateLimitReset(host, readOpt) {
      return got(read(ghArgv.rateLimit(host, readOpt), (stdout) => {
        const data = JSON.parse(stdout) as { resources?: Record<string, { remaining?: number; reset?: number }> } | null
        return data?.resources ?? null
      }))
    },
  },
}
