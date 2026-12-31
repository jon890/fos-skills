// 가짜 gh 의 상태 JSON 을 GitHub 포트의 메모리 모델로 옮긴다.
// 머지 전 검사 테스트가 지금의 상태 꾸밈을 그대로 쓰면서 gh 실행 파일 없이 돌게 하려는 것이다. gh 명령줄은 모른다.
//
// 칸마다 옮길 곳:
//   <번호> 의 PR 필드, files, files_rest, issue_comments, reviews_rest, review_comments, bot_review  -> PR 사실과 글, 봇 리뷰 노드
//   _rules, _user, _visibility, _url, _head_runs, _runs, _jobs, _check_runs, _job_logs, _workflow_runs, _quota_api -> 저장소 사실과 Actions 상태
//   _rules_error, _view_fails, body_view_fails, files_fail, comments_fail, _visibility_fails, _workflow_runs_fail, _api_fails -> 그 호출의 실패
//   appear, after_rerun, bot_review.appear, _workflow_runs_left -> 호출마다 상태를 바꾼다
//   error({at, stderr, once}), transition({after, pr}), resources -> fb-gate-wait-state.spec.ts 의 가짜 gh 가 더한 칸. 호출 실패, 체크 조회마다 바뀌는 PR, 한도 초기화 시각
//   _based, _list_fails, _edit_fails, _behind, _behind_after_update, merge_delay(merge_pending), update_fails, after_update*, pending_head, head_from
//     -> 머지 큐 동작(PR2). 머지, 쌓인 PR 의 base 옮기기, base 비교, 브랜치 갱신과 그 뒤 조회를 가짜 gh 와 같게 바꾼다
//   limits([{at, skip?, reset_at?, secondary?, pr?}]) -> at 메서드(pulls.view 는 `pulls.view <필드>` 로도 고른다)의 다음 호출을 GitHub API 한도로 거절한다. 항목 하나가 한 번이고, skip 이 있으면 그 수만큼 보내고
//     적은 차례대로 쓴다. pr 은 거절한 뒤 PR 1 에 덮을 칸이다. 기다리는 동안 바뀐 상태를 꾸민다
//   _reject_escape_flag 는 옮기지 않는다. gh CLI 의 동작이라 gh-port.spec.ts 가 본다.
// 호출마다 가짜 상태를 가짜 gh 와 같은 차례로 바꾼 뒤 메모리 모델의 상태를 다시 만든다.
// 끝난 뒤 바뀐 가짜 상태는 fakeStateFromMemory 로 받아 상태 파일에 되돌려 쓴다.

import { existsSync, readFileSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { rulesPlanLimited } from '../../scripts/lib/github/gh.ts'
import { emptyMemoryState, MemoryGitHub } from './github-memory-model.ts'
import type { MemoryFailure, MemoryMethod, MemoryState } from './github-memory-model.ts'
import type { PrFacts, PrListQuery, PrText } from '../../scripts/lib/github/port.ts'
import type { ReviewPageRequest } from '../../scripts/lib/github/review-pages.ts'

type Json = Record<string, unknown>
const FAIL: MemoryFailure = { kind: 'exit', code: 1, stderr: '' }

const isPr = (key: string, value: unknown): value is Json => /^\d+$/.test(key) && Boolean(value) && typeof value === 'object'

function prs(fake: Json): [string, Json][] {
  return Object.entries(fake).filter((entry): entry is [string, Json] => isPr(entry[0], entry[1]))
}

function texts(rows: unknown): PrText[] {
  return (Array.isArray(rows) ? rows : []).map((row: Json) => ({ id: String(row.id), body: typeof row.body === 'string' ? row.body : '' }))
}

// 필수 체크 규칙(rules/branches 응답)에서 이름을 jq 의 unique 처럼 정렬해 뽑는다
function ruleNames(rules: unknown): string[] {
  const names = (Array.isArray(rules) ? rules : []).filter((rule: Json) => rule?.type === 'required_status_checks')
    .flatMap((rule: Json) => ((rule.parameters as Json)?.required_status_checks as Json[] ?? []).map((check) => String(check.context)))
  return [...new Set(names)].sort().filter((name) => name)
}

// 가짜 상태에서 메모리 모델의 상태를 만든다
export function memoryStateFromFake(fake: Json, threads: string | null): MemoryState {
  const state = emptyMemoryState()
  const rules = typeof fake._rules_error === 'string' && rulesPlanLimited(fake._rules_error) ? 'plan-limited' as const : ruleNames(fake._rules)
  state.user = typeof fake._user === 'string' ? fake._user : 'me'
  state.repo = { visibility: String(fake._visibility ?? 'PUBLIC'), url: String(fake._url ?? 'https://git.example.com/owner/repo') }
  state.runs = { ...(fake._runs as Json) }
  state.jobs = { ...(fake._jobs as Json) }
  state.checkRuns = { ...(fake._check_runs as Json) }
  state.jobLogs = Object.fromEntries(Object.entries(fake._job_logs as Json ?? {}).map(([id, text]) => [id, `${String(text)}\n`]))
  state.reruns = ((fake._reruns as unknown[]) ?? []).map(String)
  state.mergeStdout = 'merged\n'
  if (fake.resources) state.rateLimits = fake.resources as MemoryState['rateLimits']
  for (const [key, value] of Object.entries(fake._quota_api as Json ?? {})) {
    const match = /^(commits\/([^/]+)\/status|actions\/runs\/(\d+)\/jobs\?per_page=100|actions\/runs\/(\d+)|collaborators\/([^/]+)\/permission)$/.exec(key)
    if (!match) throw new Error(`메모리 모델로 옮기지 못하는 _quota_api 칸: ${key}`)
    if (match[2]) state.commitStatuses[match[2]] = value
    else if (match[3]) state.runJobs[match[3]] = value
    else if (match[4]) state.runs[match[4]] = value
    else if (match[5]) state.permissions[match[5]] = String((value as Json).permission)
  }
  for (const [n, pr] of prs(fake)) {
    state.prs[n] = { isDraft: false, ...pr }
    if (threads !== null) state.threads[n] = threads
    for (const base of [pr.baseRefName, 'main']) if (typeof base === 'string') state.requiredChecks[base] = rules
    const files = (pr.files_rest as unknown[]) ?? ((pr.files as Json[]) ?? []).map((file) =>
      ({ filename: file.path, status: file.status, ...(file.previous ? { previous_filename: file.previous } : {}) }))
    state.files[n] = files
    state.texts[n] = { comments: texts(pr.issue_comments), reviews: texts(pr.reviews_rest), lineComments: texts(pr.review_comments) }
    if (fake._head_runs) state.headRuns[String(pr.headRefOid)] = { workflow_runs: fake._head_runs }
  }
  return state
}

// 봇 리뷰 GraphQL 한 쪽. 가짜 gh 의 graphql 답과 같은 꼴이다
function reviewPage(pr: Json, request: ReviewPageRequest): Json | undefined {
  const bot = pr.bot_review as Json | undefined
  if (!bot) return undefined
  if (bot.appear) {
    const appear = bot.appear as { left: number; set: Json }
    appear.left -= 1
    if (appear.left <= 0) {
      delete bot.appear
      Object.assign(bot, appear.set)
    }
  }
  const page: Json = {
    state: pr.state, isDraft: pr.isDraft ?? false, headRefOid: bot.headRefOid ?? pr.headRefOid,
    ...(bot.commits ? { commits: { nodes: (bot.commits as string[]).map((oid) => ({ commit: { oid } })) } } : {}),
    ...(bot.reactionGroups ? { reactionGroups: bot.reactionGroups } : {}),
    ...(bot.author ? { author: bot.author } : {}),
    ...(bot.files ? { files: { totalCount: (bot.files as string[]).length, nodes: (bot.files as string[]).map((path) => ({ path })) } } : {}),
  }
  if (request.read.includes('timelineItems')) {
    const pages = (bot.timelinePages as unknown[][]) ?? [(bot.timelineItems as unknown[]) ?? []]
    const index = Number(request.cursors.timelineItems ?? 0)
    page.timelineItems = { nodes: pages[index], pageInfo: { hasPreviousPage: index + 1 < pages.length, startCursor: String(index + 1) } }
  }
  for (const key of ['comments', 'reviews', 'reviewThreads'] as const) {
    if (!request.read.includes(key)) continue
    const nodes = (bot[key] as unknown[]) ?? []
    const next = bot.split === key && !request.cursors[key]
    page[key] = { nodes: next ? [] : nodes, pageInfo: bot.pageInfo ?? { hasNextPage: next, endCursor: next ? 'next' : null } }
  }
  return page
}

// 가짜 gh 가 호출마다 하던 상태 바꾸기와 실패를 메모리 모델 호출 앞에서 한다
export class FakeStateGitHub extends MemoryGitHub {
  readonly fake: Json
  private readonly threadCount: string | null

  // file 이 있으면 호출마다 그 파일에서 가짜 상태를 다시 읽고 바꾼 뒤 되돌려 쓴다. 머지 전 명령처럼 다른 프로세스가 상태 파일을 고치는 테스트용이다
  private readonly file: string | null

  constructor(fake: Json, threads: string | null, file: string | null = null) {
    super(memoryStateFromFake(fake, threads))
    this.fake = fake
    this.threadCount = threads
    this.file = file
    this.onEveryCall((method, args) => this.step(method, args))
    // 브랜치 갱신은 성공한 뒤에 HEAD 와 체크를 바꾼다. 앞에서 바꾸면 메모리 모델이 기대 HEAD 가 다르다고 실패한다
    const updateBranch = this.pulls.updateBranch
    this.pulls = {
      ...this.pulls,
      updateBranch: (ref, n, expectedHead) => {
        const done = updateBranch(ref, n, expectedHead)
        if (done.ok) this.afterUpdate(String(n))
        return done
      },
    }
  }

  // 가짜 gh 의 update-branch 성공 뒤 바꾸기. after_update_heads 가 있으면 그 목록의 다음 HEAD 를 쓰고 원격 브랜치 끝도 그 값으로 둔다
  private afterUpdate(n: string): void {
    const fake = this.fake
    const pr = this.fakePr(n)
    if (!pr) return
    if (pr.after_update_delay) pr.pending_head = { old: pr.headRefOid, left: pr.after_update_delay }
    const heads = Array.isArray(pr.after_update_heads) && pr.after_update_heads.length > 0
    pr.headRefOid = heads ? (pr.after_update_heads as unknown[]).shift() : pr.after_update_head ?? 'new'
    pr.statusCheckRollup = []
    pr.appear = { left: pr.after_update_left ?? 2, checks: pr.after_update ?? [] }
    fake._behind = fake._behind_after_update ?? 0
    fake._remote_head = heads ? pr.headRefOid : 'new'
    this.rebuild()
    this.save()
  }

  private load(): void {
    if (!this.file) return
    const read = JSON.parse(readFileSync(this.file, 'utf8')) as Json
    for (const key of Object.keys(this.fake)) delete this.fake[key]
    Object.assign(this.fake, read)
  }

  private save(): void {
    if (this.file) writeFileSync(this.file, JSON.stringify(this.fake))
  }

  // 쌓인 PR 목록(pr list --base)은 가짜 상태의 _based 다. 다른 목록은 PR 사실에서 고른다
  protected override listRows(query: PrListQuery): PrFacts[] | undefined {
    if (query.base !== undefined) return (this.fake._based as PrFacts[] | undefined) ?? []
    return super.listRows(query)
  }

  // 가짜 상태에서 메모리 모델의 상태를 다시 만든다. 쓰기 기록과 리뷰 실행 목록은 남긴다
  private rebuild(): void {
    const updated = memoryStateFromFake(this.fake, this.threadCount)
    const keep = this.state
    this.state = {
      ...updated, reviewRuns: keep.reviewRuns, updated: keep.updated, reruns: updated.reruns,
      merges: keep.merges, edits: keep.edits, comments: keep.comments,
    }
  }

  protected override reviewPage(n: number | string, request: ReviewPageRequest): Json | undefined {
    const pr = this.fakePr(n)
    const page = pr ? reviewPage(pr, request) : undefined
    // bot_review.appear 를 줄였으면 상태 파일에도 남긴다
    this.save()
    return page
  }

  private fakePr(n: unknown): Json | undefined {
    const pr = this.fake[String(n)]
    return isPr(String(n), pr) ? pr : undefined
  }

  private step(method: MemoryMethod, args: unknown[]): void {
    this.load()
    const fail = () => this.failNext(method, FAIL)
    const fake = this.fake
    // 가짜 gh 의 pr view 가 조회 결과를 정하기 전에 하던 일. 실패와 head_from 은 아래의 공통 처리보다 앞이다
    const viewOverride = method === 'pulls.view' ? this.viewStep(args) : null
    if (method === 'pulls.view' || method === 'checks.rollup') {
      const views = Number(fake._view_fails ?? 0)
      if (views > 0) {
        fake._view_fails = views - 1
        fail()
      } else {
        const pr = this.fakePr(args[0])
        if (method === 'pulls.view' && pr?.body_view_fails && args[1] === 'body') fail()
        const appear = pr?.appear as { left: number; checks: unknown[] } | undefined
        if (pr && appear) {
          appear.left -= 1
          if (appear.left <= 0) {
            (pr.statusCheckRollup as unknown[]).push(...appear.checks)
            delete pr.appear
          }
        }
      }
    }
    if (method === 'checks.rollup' && fake.transition) {
      const transition = fake.transition as { after: number; pr: Json }
      transition.after -= 1
      if (transition.after === 0) {
        Object.assign(fake['1'] as Json, transition.pr)
        delete fake.transition
      }
    }
    const error = fake.error as { at: string; stderr: string; once?: boolean } | undefined
    if (error && errorAt(error.at, method, args)) {
      if (error.once) delete fake.error
      this.failNext(method, { kind: 'exit', code: 1, stderr: `${error.stderr}\n` })
    }
    if (method === 'pulls.merge') {
      const pr = this.fakePr(args[0])
      const how = args[1] as { matchHead: string }
      if (pr && how.matchHead === pr.headRefOid) {
        pr.state = 'MERGED'
        if (pr.merge_delay) pr.merge_pending = pr.merge_delay
      } else this.failNext(method, { kind: 'exit', code: 1, stderr: 'GraphQL: Head branch was modified. Review and try the merge again. (mergePullRequest)\n' })
    }
    this.limit(method, args)
    if (method === 'pulls.list' && fake._list_fails) fail()
    if (method === 'pulls.editBase') {
      if (fake._edit_fails) fail()
      else fake._based = ((fake._based as Json[]) ?? []).filter((pr) => String(pr.number) !== String(args[0]))
    }
    if (method === 'pulls.updateBranch') {
      const pr = this.fakePr(args[1])
      if (pr?.update_fails) this.failNext(method, { kind: 'exit', code: 1, stderr: typeof pr.update_fails === 'string' ? `${pr.update_fails}\n` : '' })
    }
    if (method === 'pulls.comment') {
      const pr = this.fakePr(args[1]) ?? {}
      if (fake._api_fails || pr.comments_fail || !pr.bot_review) fail()
      else {
        const bot = pr.bot_review as Json
        bot.comments = [...((bot.comments as unknown[]) ?? []), { author: null, body: args[2] }]
      }
    }
    if (method === 'checks.reviewRuns') {
      const q = args[1] as { workflow: string; status: string; page: number }
      if (fake._workflow_runs_fail) fail()
      const left = fake._workflow_runs_left as number | undefined
      const active = left === undefined || left > 0
      if (typeof left === 'number' && left > 0 && q.status === 'queued') fake._workflow_runs_left = left - 1
      const rows = (active ? (fake._workflow_runs as Json[]) ?? [] : []).filter((run) => run.status === q.status)
      this.state.reviewRuns[`${q.workflow}:${q.status}:${q.page}`] = { workflow_runs: rows }
    }
    if (method === 'checks.rerunFailed') {
      fake._reruns = [...((fake._reruns as unknown[]) ?? []), Number(args[1])]
      for (const [, pr] of prs(fake)) {
        if (pr.after_rerun) { pr.statusCheckRollup = pr.after_rerun; delete pr.after_rerun }
      }
    }
    if (fake._api_fails && ['pulls.texts', 'pulls.files', 'repos.requiredChecks', 'repos.permission', 'checks.runJobs', 'checks.commitStatuses', 'repos.behindBy'].includes(method)) fail()
    if (method === 'pulls.texts' && this.fakePr(args[1])?.comments_fail) fail()
    if (method === 'pulls.files' && this.fakePr(args[1])?.files_fail) fail()
    if (method === 'repos.info' && fake._visibility_fails) fail()
    if (method === 'repos.requiredChecks' && typeof fake._rules_error === 'string' && !rulesPlanLimited(fake._rules_error)) {
      this.failNext(method, { kind: 'exit', code: 1, stderr: fake._rules_error })
    }
    this.rebuild()
    if (method === 'repos.behindBy') this.state.behind[`${args[1]}...${args[2]}`] = String(fake._behind ?? 0)
    if (viewOverride) Object.assign(this.state.prs[String(args[0])], viewOverride)
    this.save()
  }

  private limit(method: MemoryMethod, args: unknown[]): void {
    const limits = this.fake.limits as { at: string; skip?: number; reset_at?: number; secondary?: boolean; pr?: Json }[] | undefined
    const next = limits?.[0]
    if (!next || (next.at !== method && next.at !== `${method} ${String(args[1])}`)) return
    if (next.skip) {
      next.skip -= 1
      return
    }
    limits.shift()
    this.failNext(method, { kind: 'rateLimit', resource: 'graphql', resetAt: next.reset_at, secondary: next.secondary })
    Object.assign(this.fake['1'] as Json, next.pr)
  }

  // pr view 의 merge_pending(쓰기 뒤 상태가 늦게 보임), pending_head(갱신 뒤 HEAD 가 늦게 보임), head_from(직접 push 한 브랜치 끝).
  // 이번 조회에만 덮을 PR 칸을 돌려준다. 앞의 일시 실패(_view_fails)가 남았으면 가짜 gh 처럼 아무것도 하지 않는다
  private viewStep(args: unknown[]): Json | null {
    if (Number(this.fake._view_fails ?? 0) > 0) return null
    const pr = this.fakePr(args[0])
    if (!pr) return null
    if (typeof pr.head_from === 'string') {
      const real = refOf(pr.head_from, `refs/heads/${String(pr.headRefName)}`)
      if (real && real !== pr.headRefOid) {
        pr.headRefOid = real
        this.fake._behind = 0
      }
    }
    const pending = pr.pending_head as { old: unknown; left: number } | undefined
    if (args[1] === 'state' && Number(pr.merge_pending) > 0) {
      pr.merge_pending = Number(pr.merge_pending) - 1
      return { state: 'OPEN' }
    }
    if (args[1] === 'headRefOid' && pending?.left) {
      pending.left -= 1
      return { headRefOid: pending.old }
    }
    return null
  }
}

// git 폴더에서 참조가 가리키는 커밋. `git rev-parse <참조>` 대신 낱개 참조 파일과 packed-refs 를 읽는다. 없으면 빈 글자다
function refOf(gitDir: string, ref: string): string {
  const loose = join(gitDir, ref)
  if (existsSync(loose)) return readFileSync(loose, 'utf8').trim()
  const packed = join(gitDir, 'packed-refs')
  if (!existsSync(packed)) return ''
  const line = readFileSync(packed, 'utf8').split('\n').find((row) => row.endsWith(` ${ref}`))
  return line ? line.split(' ')[0] : ''
}

// fb-gate-wait-state.spec.ts 의 error.at 은 gh 의 --json 필드나 REST 경로다. 그 호출에 맞는 메서드인지 본다
function errorAt(at: string, method: MemoryMethod, args: unknown[]): boolean {
  if (at === 'statusCheckRollup,headRefOid') return method === 'checks.rollup'
  if (/\/pulls\/\d+\/files\?/.test(at)) return method === 'pulls.files'
  return method === 'pulls.view' && args[1] === at
}

// 이 PR 이 포트로 옮긴 명령. 포트를 거치지 않은 gh argv(FAKE_GH_CALLS 의 줄)에 나오면 옮긴 호출이 아직 gh 를 직접 부르는 것이다
const PORTED_GH = [
  /^pr merge /, /^pr edit /, /\/compare\//, /\/issues\/\d+\/comments.* -X POST|-X POST .*\/issues\/\d+\/comments/, /update-branch/,
  /^pr view /, /^pr list .*--json number,author,url$/, /^api .*repos\/[^ ]+\/rules\/branches\//, /^api graphql .*readThreads=/,
]

// 옮긴 명령이 FAKE_GH_CALLS 에 있으면 그 줄을 보여 주며 던진다
export function assertNoPortedGh(calls: string): void {
  const found = calls.split('\n').filter((line) => line && PORTED_GH.some((pattern) => pattern.test(line)))
  if (found.length) throw new Error(`포트로 옮긴 gh 명령을 직접 불렀다:\n${found.join('\n')}`)
}

// 포트 호출 한 줄. 원본은 github-memory-model.ts 다(프로세스를 띄우지 않는 도우미가 이 파일을 import 하지 않게 옮겼다)
export { portCallLine } from './github-memory-model.ts'

export function memoryFromFakeState(fake: Json, threads: string | null, file: string | null = null): FakeStateGitHub {
  return new FakeStateGitHub(fake, threads, file)
}

// 끝난 뒤 바뀐 가짜 상태. 상태 파일에 되돌려 쓴다
export function fakeStateFromMemory(memory: FakeStateGitHub): Json {
  return memory.fake
}
