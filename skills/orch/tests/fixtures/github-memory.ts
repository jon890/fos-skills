// 가짜 gh 의 상태 JSON(merge-queue-fakes.ts 머리 주석의 상태 키)을 GitHub 포트의 메모리 모델로 옮긴다.
// 머지 전 검사 테스트가 지금의 상태 꾸밈을 그대로 쓰면서 gh 실행 파일 없이 돌게 하려는 것이다. gh 명령줄은 모른다.
//
// 칸마다 옮길 곳:
//   <번호> 의 PR 필드, files, files_rest, issue_comments, reviews_rest, review_comments, bot_review  -> PR 사실과 글, 봇 리뷰 노드
//   _rules, _user, _visibility, _url, _head_runs, _runs, _jobs, _check_runs, _job_logs, _workflow_runs, _quota_api -> 저장소 사실과 Actions 상태
//   _rules_error, _view_fails, body_view_fails, files_fail, comments_fail, _visibility_fails, _workflow_runs_fail, _api_fails -> 그 호출의 실패
//   appear, after_rerun, bot_review.appear, _workflow_runs_left -> 호출마다 상태를 바꾼다
//   error({at, stderr, once}), transition({after, pr}), resources -> fb-gate-wait-state.spec.ts 의 가짜 gh 가 더한 칸. 호출 실패, 체크 조회마다 바뀌는 PR, 한도 초기화 시각
//   _reject_escape_flag 는 옮기지 않는다. gh CLI 의 동작이라 gh-port.spec.ts 가 본다.
// 호출마다 가짜 상태를 가짜 gh 와 같은 차례로 바꾼 뒤 메모리 모델의 상태를 다시 만든다.
// 끝난 뒤 바뀐 가짜 상태는 fakeStateFromMemory 로 받아 상태 파일에 되돌려 쓴다.

import { rulesPlanLimited } from '../../scripts/lib/gh.ts'
import { emptyMemoryState, MemoryGitHub } from '../../scripts/lib/github/memory.ts'
import type { MemoryFailure, MemoryMethod, MemoryState } from '../../scripts/lib/github/memory.ts'
import type { PrText } from '../../scripts/lib/github/port.ts'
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
  state.runs = { ...(fake._runs as Json ?? {}) }
  state.jobs = { ...(fake._jobs as Json ?? {}) }
  state.checkRuns = { ...(fake._check_runs as Json ?? {}) }
  state.jobLogs = Object.fromEntries(Object.entries(fake._job_logs as Json ?? {}).map(([id, text]) => [id, `${String(text)}\n`]))
  state.reruns = ((fake._reruns as unknown[]) ?? []).map(String)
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
    state.prs[n] = { ...pr }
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

  constructor(fake: Json, threads: string | null) {
    super(memoryStateFromFake(fake, threads))
    this.fake = fake
    this.threadCount = threads
    this.onEveryCall((method, args) => this.step(method, args))
  }

  protected override reviewPage(n: number | string, request: ReviewPageRequest): Json | undefined {
    const pr = this.fakePr(n)
    return pr ? reviewPage(pr, request) : undefined
  }

  private fakePr(n: unknown): Json | undefined {
    const pr = this.fake[String(n)]
    return isPr(String(n), pr) ? pr : undefined
  }

  private step(method: MemoryMethod, args: unknown[]): void {
    const fail = () => this.failNext(method, FAIL)
    const fake = this.fake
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
    if (fake._api_fails && ['pulls.texts', 'pulls.files', 'repos.requiredChecks', 'repos.permission', 'checks.runJobs', 'checks.commitStatuses'].includes(method)) fail()
    if (method === 'pulls.texts' && this.fakePr(args[1])?.comments_fail) fail()
    if (method === 'pulls.files' && this.fakePr(args[1])?.files_fail) fail()
    if (method === 'repos.info' && fake._visibility_fails) fail()
    if (method === 'repos.requiredChecks' && typeof fake._rules_error === 'string' && !rulesPlanLimited(fake._rules_error)) {
      this.failNext(method, { kind: 'exit', code: 1, stderr: fake._rules_error })
    }
    const updated = memoryStateFromFake(fake, this.threadCount)
    this.state = { ...updated, reviewRuns: this.state.reviewRuns, updated: this.state.updated, reruns: updated.reruns }
  }
}

// fb-gate-wait-state.spec.ts 의 error.at 은 gh 의 --json 필드나 REST 경로다. 그 호출에 맞는 메서드인지 본다
function errorAt(at: string, method: MemoryMethod, args: unknown[]): boolean {
  if (at === 'statusCheckRollup,headRefOid') return method === 'checks.rollup'
  if (/\/pulls\/\d+\/files\?/.test(at)) return method === 'pulls.files'
  return method === 'pulls.view' && args[1] === at
}

export function memoryFromFakeState(fake: Json, threads: string | null): FakeStateGitHub {
  return new FakeStateGitHub(fake, threads)
}

// 끝난 뒤 바뀐 가짜 상태. 상태 파일에 되돌려 쓴다
export function fakeStateFromMemory(memory: FakeStateGitHub): Json {
  return memory.fake
}
