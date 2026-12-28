// GitHub 포트 계약 테스트(scripts/lib/github/github-contract.spec.ts)의 시나리오를 github-recorded/<이름>.json 으로 쓴다.
//   node skills/orch/tests/fixtures/github-record.ts            합성 시나리오만 다시 쓴다(네트워크 없음)
//   node skills/orch/tests/fixtures/github-record.ts --record   공개 저장소에서 읽기 응답을 녹화하고 합성 시나리오도 쓴다
// 녹화는 공개 저장소 jon890/fos-skills 의 머지된 PR 과 그 HEAD 의 Actions 실행을 읽기만 한다.
// 실패(종료 코드, 시간 초과, 건너뜀, 연결 실패, 한도)와 쓰기는 실제 GitHub 를 바꾸거나 일으킬 수 없어 합성한다.
// 저장 전에 계정 이름과 메일을 정해진 값으로 바꾸고, 비공개 낱말 검사(lib/private-words.ts 의 textFindings)를 지나야 쓴다.
//
// 시나리오의 memory 는 메모리 모델이 시작할 상태다. gh 구현이 녹화를 읽은 결과(expected)에서 만든다.

import { createHash } from 'node:crypto'
import { mkdirSync, readdirSync, rmSync, writeFileSync } from 'node:fs'
import { dirname, join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { gh } from '../../scripts/lib/github/gh.ts'
import type { GhOptions, GhResult } from '../../scripts/lib/github/gh.ts'
import { ghPort, withGhCall } from '../../scripts/lib/github/gh-port.ts'
import type { MemoryFailure, MemoryMethod, MemoryReviews, MemoryState } from './github-memory-model.ts'
import type { GitHub, Got, RepoRef } from '../../scripts/lib/github/port.ts'
import { readPrivateWords, textFindings } from '../../scripts/lib/private-words.ts'

export type RecordedCall = { args: string[]; opts: Record<string, unknown>; result: GhResult }
export type Scenario = {
  name: string
  source: 'recorded' | 'synthetic'
  method: MemoryMethod
  params: unknown[]
  calls: RecordedCall[]
  memory: Partial<MemoryState>
  // 메모리 모델에 꾸밀 실패. 합성 실패 시나리오에만 있다
  failure?: MemoryFailure
  // 머지 전 검사(withGhRetryableErrors) 안에서 부른다. 연결 실패와 한도는 값 대신 이 이름의 예외로 끝난다
  retryable?: true
  throws?: 'GhOffline' | 'GhRateLimit'
  expected?: unknown
}

const HERE = dirname(fileURLToPath(import.meta.url))
export const RECORDED_DIR = join(HERE, 'github-recorded')
const OWNER = 'jon890'
const ANON_OWNER = 'octo-owner'
const PR = 1107
const REF: RepoRef = { host: 'github.com', slug: `${OWNER}/fos-skills` }
const ANON_REF: RepoRef = { host: 'github.com', slug: `${ANON_OWNER}/fos-skills` }
const CWD = '<REPO>'

// 함수 옵션(ttlSeconds)은 '<fn>' 으로 적는다
export function plainOpts(opts: GhOptions): Record<string, unknown> {
  return Object.fromEntries(Object.entries(opts).filter(([, value]) => value !== undefined)
    .map(([key, value]) => [key, typeof value === 'function' ? '<fn>' : value]))
}

// 메서드 이름으로 포트 메서드를 부른다
export function callPort(port: GitHub, method: MemoryMethod, params: unknown[]): unknown {
  const [area, name] = method.split('.') as [keyof GitHub, string]
  const fn = (port[area] as unknown as Record<string, (...args: unknown[]) => unknown>)[name]
  return fn(...params)
}

// 실패 값의 원래 예외는 비교하지 않는다. Map 값(묶음 조회)은 JSON 으로 남도록 { map: [열쇠, 값] 목록 } 으로 바꾼다
export function comparable(value: unknown): unknown {
  if (value && typeof value === 'object' && 'failure' in value) {
    const { error: _error, ...failure } = (value as { failure: Record<string, unknown> }).failure
    return { ...value, failure }
  }
  if (value && typeof value === 'object' && 'value' in value && (value as { value: unknown }).value instanceof Map) {
    return { ...value, value: { map: [...((value as { value: Map<unknown, unknown> }).value)] } }
  }
  return value
}

// 계정 이름과 메일을 정해진 값으로 바꾼다. 메일이 있는 객체는 이름도 바꾼다
function anonymize(text: string): string {
  const swapped = text.split(OWNER).join(ANON_OWNER)
  const scrub = (value: unknown): unknown => {
    if (Array.isArray(value)) return value.map(scrub)
    if (!value || typeof value !== 'object') return value
    const row = Object.fromEntries(Object.entries(value).map(([key, item]) => [key, scrub(item)]))
    if (typeof row.email === 'string') {
      row.email = 'owner@example.com'
      if (typeof row.name === 'string') row.name = 'Octo Owner'
    }
    return row
  }
  const lines = swapped.split('\n')
  try {
    return JSON.stringify(scrub(JSON.parse(swapped))) + (swapped.endsWith('\n') ? '\n' : '')
  } catch {
    if (lines.length > 1 && lines.filter(Boolean).every((line) => { try { JSON.parse(line); return true } catch { return false } })) {
      return lines.map((line) => line ? JSON.stringify(scrub(JSON.parse(line))) : line).join('\n')
    }
    return swapped
  }
}

function anonymizeCall(call: RecordedCall, cwd: string): RecordedCall {
  const opts = Object.fromEntries(Object.entries(call.opts).map(([key, value]) => [key, key === 'cwd' && value === cwd ? CWD : value]))
  const args = call.args.map((arg) => arg.split(OWNER).join(ANON_OWNER))
  if (typeof opts.cacheKey === 'string') opts.cacheKey = opts.cacheKey.split(OWNER).join(ANON_OWNER)
  return { args, opts, result: { ...call.result, stdout: anonymize(call.result.stdout), stderr: call.result.stderr.split(OWNER).join(ANON_OWNER) } }
}

// 녹화한 호출을 차례로 돌려준다. 인자나 옵션이 녹화와 다르면 던진다
export function replay(calls: readonly RecordedCall[]): { call: (args: string[], opts: GhOptions) => GhResult; left: () => number } {
  let at = 0
  return {
    call(args, opts) {
      const want = calls[at++]
      if (!want) throw new Error(`녹화에 없는 gh 호출: ${JSON.stringify(args)}`)
      const got = JSON.stringify({ args, opts: plainOpts(opts) })
      const recorded = JSON.stringify({ args: want.args, opts: want.opts })
      if (got !== recorded) throw new Error(`gh 호출이 녹화와 다르다\n받음: ${got}\n녹화: ${recorded}`)
      return want.result
    },
    left: () => calls.length - at,
  }
}

// gh 구현에 녹화를 돌려 결과를 얻는다. params 의 '<REPO>' 는 녹화 때의 cwd 자리다
function expectedOf(method: MemoryMethod, params: unknown[], calls: RecordedCall[]): unknown {
  const played = replay(calls)
  return comparable(withGhCall(played.call, () => callPort(ghPort, method, params)))
}

function value<T>(got: unknown): T {
  const done = got as Got<T>
  if (!done.ok) throw new Error(`녹화한 호출이 실패했다: ${JSON.stringify(done.failure)}`)
  return done.value
}

// 녹화 결과에서 메모리 모델의 시작 상태를 만든다
function memoryFor(method: MemoryMethod, params: unknown[], expected: unknown, calls: RecordedCall[]): Partial<MemoryState> {
  const n = String(PR)
  switch (method) {
    case 'repos.requiredChecks': {
      const got = value<{ names: string[]; planLimited?: true }>(expected)
      return { requiredChecks: { [String(params[1])]: got.planLimited ? 'plan-limited' : got.names } }
    }
    case 'repos.currentUser': return { user: value<string>(expected) }
    case 'repos.permission': return { permissions: { [String(params[1])]: value<string>(expected) } }
    case 'repos.info': return { repo: params[1] === 'api' ? { api: value(expected) } : { [String(params[1])]: (value<Record<string, unknown>>(expected))[String(params[1])] } }
    case 'pulls.view': {
      const facts = value<Record<string, unknown>>(expected)
      return { prs: { [n]: facts } }
    }
    case 'pulls.files': return { files: { [n]: value<unknown[]>(expected) } }
    case 'pulls.texts': return { texts: { [n]: { [String(params[2])]: value(expected) } } }
    case 'pulls.reviews': {
      const pages = expected as { ok: true; data: Record<string, unknown[]> }
      const first = (JSON.parse(calls[0].result.stdout) as { data: { repository: { pullRequest: Record<string, unknown> } } }).data.repository.pullRequest
      const pr = Object.fromEntries(Object.entries(first).filter(([key]) => !['comments', 'reviews', 'reviewThreads', 'timelineItems'].includes(key)))
      const stored: MemoryReviews = { pr, comments: pages.data.comments as Record<string, unknown>[], reviews: pages.data.reviews as Record<string, unknown>[], reviewThreads: pages.data.reviewThreads as Record<string, unknown>[], timelineItems: pages.data.timelineItems as Record<string, unknown>[] }
      return { reviews: { [n]: stored } }
    }
    case 'checks.rollup': return { prs: { [n]: value<Record<string, unknown>>(expected) } }
    case 'checks.headRuns': return { headRuns: { [String(params[1])]: value(expected) } }
    case 'checks.run': return { runs: { [String(params[1])]: value(expected) } }
    case 'checks.job': return { jobs: { [String(params[1])]: value(expected) } }
    case 'checks.runJobs': return { runJobs: { [String(params[1])]: value(expected) } }
    case 'checks.commitStatuses': return { commitStatuses: { [String(params[1])]: value(expected) } }
    case 'checks.checkRun': return { checkRuns: { [String(params[1])]: value(expected) } }
    case 'checks.reviewRuns': {
      const q = params[1] as { workflow: string; status: string; page: number }
      return { reviewRuns: { [`${q.workflow}:${q.status}:${q.page}`]: value(expected) } }
    }
    case 'checks.rateLimitReset': return { rateLimits: value(expected) }
    default: throw new Error(`녹화하지 않는 메서드: ${method}`)
  }
}

// params 안의 '<REPO>' 를 실제 cwd 로 바꾼다
export function withCwd(params: unknown[], cwd: string): unknown[] {
  return JSON.parse(JSON.stringify(params).split(JSON.stringify(CWD).slice(1, -1)).join(cwd)) as unknown[]
}

type Plan = { name: string; method: MemoryMethod; params: unknown[] }

function recordedPlans(head: string, runId: number, jobId: number): Plan[] {
  const cwd = CWD
  return [
    { name: 'required-checks', method: 'repos.requiredChecks', params: [REF, 'main', {}] },
    { name: 'current-user', method: 'repos.currentUser', params: ['github.com', { cwd }] },
    { name: 'permission', method: 'repos.permission', params: [REF, OWNER, { cwd }] },
    { name: 'info-visibility', method: 'repos.info', params: [null, 'visibility', { cwd }] },
    { name: 'info-url', method: 'repos.info', params: [null, 'url', { cwd, cache: false }] },
    { name: 'view-all', method: 'pulls.view', params: [PR, 'state,headRefOid,headRefName,baseRefName,mergeable,mergeCommit', {}] },
    { name: 'view-field', method: 'pulls.view', params: [PR, 'mergeable', { shape: '.mergeable' }] },
    { name: 'view-cross', method: 'pulls.view', params: [PR, 'isCrossRepository', { shape: '.isCrossRepository' }] },
    { name: 'view-merge-commit', method: 'pulls.view', params: [PR, 'mergeCommit', { shape: '.mergeCommit.oid // ""' }] },
    { name: 'view-summary', method: 'pulls.view', params: [PR, 'title,author,isDraft', { shape: '{title, author: .author.login, isDraft} | tojson' }] },
    { name: 'view-body', method: 'pulls.view', params: [PR, 'body', { shape: '.body' }] },
    { name: 'files-lines', method: 'pulls.files', params: [REF, PR, 'lines'] },
    { name: 'texts-comments', method: 'pulls.texts', params: [REF, PR, 'comments'] },
    { name: 'texts-reviews', method: 'pulls.texts', params: [REF, PR, 'reviews'] },
    { name: 'texts-line-comments', method: 'pulls.texts', params: [REF, PR, 'lineComments'] },
    { name: 'reviews', method: 'pulls.reviews', params: [REF, PR, head, { cwd }] },
    { name: 'rollup', method: 'checks.rollup', params: [String(PR), head, { cwd }] },
    { name: 'head-runs', method: 'checks.headRuns', params: [REF, head, { cwd }] },
    { name: 'run', method: 'checks.run', params: [REF, runId, { cwd }] },
    { name: 'run-jobs', method: 'checks.runJobs', params: [REF, runId, { cwd }] },
    { name: 'job', method: 'checks.job', params: [REF, jobId, { cwd, cache: false }] },
    { name: 'check-run', method: 'checks.checkRun', params: [REF, jobId, { cwd, cache: false }] },
    { name: 'commit-statuses', method: 'checks.commitStatuses', params: [REF, head, { cwd, cache: false }] },
    { name: 'review-runs', method: 'checks.reviewRuns', params: [REF, { workflow: 'ci.yml', status: 'completed', perPage: 1, page: 1 }, { cwd }] },
  ]
}

function anonParams(params: unknown[]): unknown[] {
  return JSON.parse(JSON.stringify(params, (_key, item) => item === undefined ? '<undefined>' : item).split(OWNER).join(ANON_OWNER),
    (_key, item) => item === '<undefined>' ? undefined : item) as unknown[]
}

function record(cwd: string): Scenario[] {
  process.env.ORCH_GH_CACHE = '0'
  const viewed = JSON.parse(gh(['pr', 'view', String(PR), '--json', 'headRefOid'], { cwd, cache: false }).stdout) as { headRefOid: string }
  const head = viewed.headRefOid
  const runs = JSON.parse(gh(['api', `repos/${REF.slug}/actions/runs?head_sha=${head}&per_page=100`], { cwd, cache: false }).stdout) as { workflow_runs: { id: number }[] }
  const runId = runs.workflow_runs[0].id
  const jobs = JSON.parse(gh(['api', `repos/${REF.slug}/actions/runs/${runId}/jobs?per_page=100`], { cwd, cache: false }).stdout) as { jobs: { id: number }[] }
  const jobId = jobs.jobs[0].id
  const words = readPrivateWords()
  return recordedPlans(head, runId, jobId).map((plan) => {
    const calls: RecordedCall[] = []
    const live = withCwd(plan.params, cwd)
    withGhCall((args, opts) => {
      const result = gh(args, opts)
      calls.push({ args, opts: plainOpts(opts), result })
      return result
    }, () => callPort(ghPort, plan.method, live))
    const anon = calls.map((call) => anonymizeCall(call, cwd))
    const text = JSON.stringify(anon)
    if (/[\w.+-]+@[\w-]+\.[\w.]+/.test(text.replaceAll('owner@example.com', '').replaceAll('noreply@github.com', ''))) throw new Error(`${plan.name}: 녹화에 메일 주소가 남았다`)
    const found = textFindings(text, words, plan.name)
    if (found.length > 0) throw new Error(`${plan.name}: 녹화에 비공개 낱말이 있다`)
    const params = anonParams(plan.params).map((item) => item && typeof item === 'object' && 'slug' in item ? ANON_REF : item)
    const expected = expectedOf(plan.method, withCwd(params, CWD), anon)
    return { name: plan.name, source: 'recorded', method: plan.method, params, calls: anon, memory: memoryFor(plan.method, params, expected, anon), expected }
  })
}

const SYN_REF: RepoRef = { host: 'github.com', slug: 'octo-owner/fos-skills' }
const ok = (stdout: string): GhResult => ({ code: 0, stdout, stderr: '', timedOut: false })

// 합성 시나리오. calls 의 args 와 opts 는 gh 구현이 만들 값을 그대로 적는다(계약 테스트가 대조한다)
function synthetic(): Scenario[] {
  const cwd = CWD
  const scenarios: Scenario[] = []
  const add = (name: string, method: MemoryMethod, params: unknown[], calls: RecordedCall[], memory: Partial<MemoryState>, extra: Partial<Scenario> = {}) =>
    scenarios.push({ name, source: 'synthetic', method, params, calls, memory, ...extra })
  const rulesCall = (result: GhResult): RecordedCall => ({
    args: ['api', '--hostname', 'github.com', 'repos/octo-owner/fos-skills/rules/branches/main', '--jq',
      '[.[] | select(.type == "required_status_checks") | .parameters.required_status_checks[].context] | unique | tojson'],
    opts: { cache: false }, result,
  })
  add('plan-limited', 'repos.requiredChecks', [SYN_REF, 'main', {}],
    [rulesCall({ code: 1, stdout: '', stderr: 'gh: Upgrade to GitHub Pro or make this repository public to enable this feature. (HTTP 403)\n', timedOut: false })],
    { requiredChecks: { main: 'plan-limited' } })
  add('info-api', 'repos.info', [SYN_REF, 'api', { cwd }],
    [{ args: ['api', 'repos/octo-owner/fos-skills'], opts: { cwd }, result: ok('{"visibility":"public","private":false,"owner":{"login":"octo-owner","type":"User"},"default_branch":"main"}\n') }],
    { repo: { api: { visibility: 'public', private: false, owner: { login: 'octo-owner', type: 'User' }, default_branch: 'main' } } })
  const logArgs = (escapes: boolean) => ['api', ...(escapes ? ['--allow-escape-sequences'] : []), '--hostname', 'github.com', 'repos/octo-owner/fos-skills/actions/jobs/7/logs']
  add('job-log-old-gh', 'checks.jobLog', [SYN_REF, 7, { cwd }], [
    { args: logArgs(true), opts: { cwd, cache: false }, result: { code: 1, stdout: '', stderr: 'unknown flag: --allow-escape-sequences\n', timedOut: false } },
    { args: logArgs(false), opts: { cwd, cache: false }, result: ok('2026-12-13T00:00:00Z step 1\n') },
  ], { jobLogs: { 7: '2026-12-13T00:00:00Z step 1\n' } })
  add('update-branch', 'pulls.updateBranch', [{ slug: 'octo-owner/fos-skills', host: 'github.com' }, 5, 'a'.repeat(40)], [
    { args: ['api', '--hostname', 'github.com', '-X', 'PUT', 'repos/octo-owner/fos-skills/pulls/5/update-branch', '-f', `expected_head_sha=${'a'.repeat(40)}`], opts: { timeoutMs: 2 ** 31 - 1 }, result: ok('{"message":"Updating pull request branch.","url":""}\n') },
  ], { prs: { 5: { headRefOid: 'a'.repeat(40) } } })
  add('rerun-failed', 'checks.rerunFailed', [SYN_REF, 10, { cwd }], [
    { args: ['api', '--hostname', 'github.com', '-X', 'POST', 'repos/octo-owner/fos-skills/actions/runs/10/rerun-failed-jobs'], opts: { cwd, cache: false }, result: ok('') },
  ], {})
  // 묶음 PR(docs/features/merge/batch-merge). 실제 저장소에 쓰지 않아 응답은 GitHub REST 문서의 꼴을 줄여 적었다
  const batchBranch = 'orch/batch/b1-1'
  const write = (verb: string, path: string, fields: string[], stdout: string): RecordedCall =>
    ({ args: ['api', '--hostname', 'github.com', '-X', verb, `repos/octo-owner/fos-skills/${path}`, ...fields.flatMap((field) => ['-f', field])], opts: { cwd, cache: false }, result: ok(stdout) })
  add('create-branch', 'repos.createBranch', [SYN_REF, batchBranch, 'a'.repeat(40), { cwd }], [write('POST', 'git/refs', [`ref=refs/heads/${batchBranch}`, `sha=${'a'.repeat(40)}`], '{}\n')], {})
  add('delete-batch-branch', 'repos.deleteBatchBranch', [SYN_REF, batchBranch, { cwd }], [write('DELETE', `git/refs/heads/${batchBranch}`, [], '')], { heads: { [batchBranch]: 'a'.repeat(40) } })
  add('close-pr', 'pulls.close', [SYN_REF, 5, { cwd }], [write('PATCH', 'pulls/5', ['state=closed'], '{}\n')], { prs: { 5: { state: 'OPEN' } } })
  add('cancel-run', 'checks.cancelRun', [SYN_REF, 10, { cwd }], [write('POST', 'actions/runs/10/cancel', [], '{}\n')], {})
  // 머지 큐 동작(PR2). calls 는 옛 호출부의 리터럴(queue/steps/merge.ts, update.ts, lib/review/review-request.ts, queue/finish-pr.ts, hooks/*)에서 옮겼다
  const head = 'a'.repeat(40)
  const slug = 'octo-owner/fos-skills'
  const pr5 = { headRefOid: head, url: `https://github.com/${slug}/pull/5`, state: 'OPEN', headRefName: 'feat', baseRefName: 'main', isCrossRepository: false }
  add('behind-by', 'repos.behindBy', [SYN_REF, 'main', head], [
    { args: ['api', '--hostname', 'github.com', `repos/${slug}/compare/main...${head}`, '--jq', '.behind_by'], opts: { cache: false }, result: ok('2\n') },
  ], { behind: { [`main...${head}`]: '2' } })
  add('view-json', 'pulls.viewJson', [5, 'headRefOid,url', { cwd }], [
    { args: ['pr', 'view', '5', '--json', 'headRefOid,url'], opts: { cwd }, result: ok(JSON.stringify({ headRefOid: head, url: pr5.url }) + '\n') },
  ], { prs: { 5: pr5 } })
  add('view-json-shape', 'pulls.viewJson', [5, 'state', { cwd, timeoutMs: 300_000, shape: '.state' }], [
    { args: ['pr', 'view', '5', '--json', 'state', '--jq', '.state'], opts: { cwd, timeoutMs: 300_000 }, result: ok('MERGED\n') },
  ], { prs: { 5: { ...pr5, state: 'MERGED' } } })
  add('view-json-current', 'pulls.viewJson', [null, 'headRefOid,url,number', { repo: slug, cwd, cache: false, timeoutMs: 1000 }], [
    { args: ['pr', 'view', '--json', 'headRefOid,url,number', '--repo', slug], opts: { cwd, cache: false, timeoutMs: 1000 }, result: ok(JSON.stringify({ headRefOid: head, url: pr5.url, number: 5 }) + '\n') },
  ], { prs: { 5: pr5 }, currentPr: '5' })
  add('list-head-first', 'pulls.list', [{ state: 'open', head: 'feat', fields: 'number,headRefName,isCrossRepository', order: 'head-first' }, { cwd, timeoutMs: 1000, killSignal: 'SIGKILL', cache: false, repoFromCwd: true }], [
    { args: ['pr', 'list', '--head', 'feat', '--state', 'open', '--json', 'number,headRefName,isCrossRepository'], opts: { cwd, timeoutMs: 1000, killSignal: 'SIGKILL', cache: false, repoFromCwd: true }, result: ok(JSON.stringify([{ number: 5, headRefName: 'feat', isCrossRepository: false }]) + '\n') },
  ], { prs: { 5: pr5 } })
  add('list-state-first', 'pulls.list', [{ state: 'open', base: 'feat', fields: 'number,author,url' }, { cache: false }], [
    { args: ['pr', 'list', '--state', 'open', '--base', 'feat', '--json', 'number,author,url'], opts: { cache: false }, result: ok(JSON.stringify([{ number: 6, author: { login: 'octo-owner' }, url: `https://github.com/${slug}/pull/6` }]) + '\n') },
  ], { prs: { 6: { state: 'OPEN', baseRefName: 'feat', author: { login: 'octo-owner' }, url: `https://github.com/${slug}/pull/6` } } })
  const mergeCall = (result: GhResult): RecordedCall => ({ args: ['pr', 'merge', '5', '--merge', '--match-head-commit', head], opts: { timeoutMs: 2 ** 31 - 1 }, result })
  add('merge', 'pulls.merge', [5, { method: 'merge', matchHead: head }], [mergeCall(ok('✓ Merged pull request #5\n'))], { prs: { 5: pr5 }, mergeStdout: '✓ Merged pull request #5\n' })
  add('merge-head-mismatch', 'pulls.merge', [5, { method: 'merge', matchHead: head }],
    [mergeCall({ code: 1, stdout: '', stderr: 'GraphQL: Head branch was modified. Review and try the merge again. (mergePullRequest)\n', timedOut: false })],
    { prs: { 5: { ...pr5, headRefOid: 'b'.repeat(40) } } })
  add('edit-base', 'pulls.editBase', [5, 'main'], [
    { args: ['pr', 'edit', '5', '--base', 'main'], opts: { timeoutMs: 2 ** 31 - 1 }, result: ok('') },
  ], { prs: { 5: { ...pr5, baseRefName: 'feat' } } })
  add('comment', 'pulls.comment', [SYN_REF, 5, '@codex review', { cwd }], [
    { args: ['api', '--hostname', 'github.com', '-X', 'POST', `repos/${slug}/issues/5/comments`, '-f', 'body=@codex review'], opts: { cwd, cache: false }, result: ok('{}\n') },
  ], { prs: { 5: pr5 } })
  // 상주 루프와 정리(PR3). calls 는 옛 호출부의 리터럴(lib/pr-lookup.ts, board/board-follow.ts, board/board-sync.ts, cleanup/steps/*.ts,
  // loop/steps/ci.ts, loop/steps/external-prs.ts, lib/routing-log.ts)에서 옮겼다
  const open5 = { ...pr5, number: 5, title: 'example', createdAt: '2026-12-01T00:00:00Z' }
  add('list-head-state-limit', 'pulls.list', [{ state: 'all', head: 'feat', limit: 5, fields: 'number,state', order: ['head', 'state', 'limit', 'json'] }, { cwd }], [
    { args: ['pr', 'list', '--head', 'feat', '--state', 'all', '--limit', '5', '--json', 'number,state'], opts: { cwd }, result: ok(JSON.stringify([{ number: 5, state: 'OPEN' }]) + '\n') },
  ], { prs: { 5: pr5 } })
  add('list-search', 'pulls.list', [{ state: 'merged', base: 'main', search: head, limit: 5, fields: 'number,state' }, { cwd, prHistory: false }], [
    { args: ['pr', 'list', '--state', 'merged', '--base', 'main', '--search', head, '--limit', '5', '--json', 'number,state'], opts: { cwd, prHistory: false }, result: ok(JSON.stringify([{ number: 5, state: 'MERGED' }]) + '\n') },
  ], { prs: { 5: { ...pr5, state: 'MERGED' } } })
  add('list-author-closed', 'pulls.list', [{ state: 'closed', author: 'octo-owner', limit: 100, fields: 'number,state' }, { cwd, cache: true }], [
    { args: ['pr', 'list', '--state', 'closed', '--author', 'octo-owner', '--limit', '100', '--json', 'number,state'], opts: { cwd, cache: true }, result: ok(JSON.stringify([{ number: 5, state: 'MERGED' }]) + '\n') },
  ], { prs: { 5: { ...pr5, state: 'MERGED', author: { login: 'octo-owner' } } } })
  add('list-jq-length', 'pulls.list', [{ state: 'open', base: 'main', fields: 'number', jq: 'length' }, { cwd, cache: false }], [
    { args: ['pr', 'list', '--state', 'open', '--base', 'main', '--json', 'number', '--jq', 'length'], opts: { cwd, cache: false }, result: ok('1\n') },
  ], { prs: { 5: pr5 } })
  add('view-json-repo-first', 'pulls.viewJson', [5, 'body,headRefOid', { repo: `github.com/${slug}`, repoFirst: true, cwd, cache: false }], [
    { args: ['pr', 'view', '5', '--repo', `github.com/${slug}`, '--json', 'body,headRefOid'], opts: { cwd, cache: false }, result: ok(JSON.stringify({ body: 'hold', headRefOid: head }) + '\n') },
  ], { prs: { 5: { ...pr5, body: 'hold' } } })
  add('view-json-merge-oid', 'pulls.viewJson', [5, 'mergeCommit', { cwd, killSignal: 'SIGKILL', shape: '.mergeCommit.oid' }], [
    { args: ['pr', 'view', '5', '--json', 'mergeCommit', '--jq', '.mergeCommit.oid'], opts: { cwd, killSignal: 'SIGKILL' }, result: ok(`${'d'.repeat(40)}\n`) },
  ], { prs: { 5: { ...pr5, mergeCommit: { oid: 'd'.repeat(40) } } } })
  add('view-json-cache-true', 'pulls.viewJson', [5, 'state,isDraft', { cwd, killSignal: 'SIGKILL', cache: true }], [
    { args: ['pr', 'view', '5', '--json', 'state,isDraft'], opts: { cwd, killSignal: 'SIGKILL', cache: true }, result: ok(JSON.stringify({ state: 'OPEN', isDraft: false }) + '\n') },
  ], { prs: { 5: { ...pr5, isDraft: false } } })
  const node = { number: 5, state: 'OPEN', headRefOid: head, headRefName: 'feat', baseRefName: 'main', isCrossRepository: false, title: 'example', author: { login: 'octo-owner' }, isDraft: false, url: pr5.url, body: '' }
  const headsText = `query { repository(owner: "octo-owner", name: "fos-skills") { h0: pullRequests(headRefName: "feat", first: 5, states: [OPEN, CLOSED, MERGED], orderBy: {field: CREATED_AT, direction: DESC}) { nodes { number state headRefOid headRefName baseRefName isCrossRepository title author { login } isDraft url body } } } }`
  add('by-heads', 'pulls.byHeads', [SYN_REF, ['feat'], { cwd }], [
    { args: ['api', 'graphql', '--hostname', 'github.com', '-f', `query=${headsText}`], opts: { cwd }, result: ok(JSON.stringify({ data: { repository: { h0: { nodes: [node] } } } }) + '\n') },
  ], { prs: { 5: { ...open5, ...node } } })
  const closedNode = { number: 5, url: pr5.url, headRefName: 'feat', headRefOid: head, createdAt: '2026-12-01T00:00:00Z', closedAt: '2026-12-02T00:00:00Z', mergedAt: '2026-12-02T00:00:00Z', state: 'MERGED' }
  const closedText = `query { repository(owner: "octo-owner", name: "fos-skills") { h0: pullRequests(headRefName: "feat", first: 100, states: [CLOSED, MERGED], orderBy: {field: CREATED_AT, direction: DESC}) { pageInfo { hasNextPage } nodes { number url headRefName headRefOid createdAt closedAt mergedAt state } } } }`
  add('closed-by-heads', 'pulls.closedByHeads', [SYN_REF, ['feat'], { cwd }], [
    { args: ['api', 'graphql', '--hostname', 'github.com', '-f', `query=${closedText}`], opts: { cwd, timeoutMs: 30_000, cache: false }, result: ok(JSON.stringify({ data: { repository: { h0: { pageInfo: { hasNextPage: false }, nodes: [closedNode] } } } }) + '\n') },
  ], { prs: { 5: { ...pr5, ...closedNode } } })
  const numbersText = 'query { repository(owner: "octo-owner", name: "fos-skills") { n0: pullRequest(number: 5) { state headRefName } } }'
  add('by-numbers', 'pulls.byNumbers', [SYN_REF, [5], true, { cwd }], [
    { args: ['api', 'graphql', '--hostname', 'github.com', '-f', `query=${numbersText}`], opts: { cwd, refresh: true }, result: ok(JSON.stringify({ data: { repository: { n0: { state: 'MERGED', headRefName: 'feat' } } } }) + '\n') },
  ], { prs: { 5: { ...pr5, state: 'MERGED' } } })
  const factFields = 'state headRefOid baseRefName changedFiles baseRef { target { oid } } files(first: 100) { totalCount nodes { path changeType } } commits(last: 11) { nodes { commit { oid } } } tip: commits(last: 1) { nodes { commit { oid checkSuites(first: 50) { nodes { workflowRun { databaseId event workflow { databaseId } } } } } } }'
  const factNode = {
    state: 'OPEN', headRefOid: head, baseRefName: 'main', changedFiles: 1, baseRef: { target: { oid: 'b'.repeat(40) } },
    files: { totalCount: 1, nodes: [{ path: 'src/a.ts', changeType: 'ADDED' }] },
    commits: { nodes: [{ commit: { oid: head } }] },
    tip: { nodes: [{ commit: { oid: head, checkSuites: { nodes: [{ workflowRun: { databaseId: 9, event: 'pull_request', workflow: { databaseId: 3 } } }, { workflowRun: null }] } } }] },
  }
  add('head-facts', 'pulls.headFacts', [SYN_REF, [5], { cwd }], [
    { args: ['api', 'graphql', '--hostname', 'github.com', '-f', `query=query { repository(owner: "octo-owner", name: "fos-skills") { n0: pullRequest(number: 5) { ${factFields} } } }`], opts: { cwd, cache: false }, result: ok(JSON.stringify({ data: { repository: { n0: factNode } } }) + '\n') },
  ], {
    prs: { 5: { ...open5, headRefOid: head, baseRefName: 'main', baseRefOid: 'b'.repeat(40), commits: [{ oid: head }] } },
    files: { 5: [{ filename: 'src/a.ts', status: 'added' }] },
    headRuns: { [head]: { workflow_runs: [{ id: 9, event: 'pull_request', workflow_id: 3 }] } },
  })
  const refFields = '__typename ... on PullRequest { state isDraft headRefName } ... on Issue { issueState: state }'
  const refsText = `query { repository(owner: "octo-owner", name: "fos-skills") { n0: issueOrPullRequest(number: 5) { ${refFields} } n1: issueOrPullRequest(number: 7) { ${refFields} } } }`
  const refNodes = { n0: { __typename: 'PullRequest', state: 'MERGED', isDraft: false, headRefName: 'feat' }, n1: { __typename: 'Issue', issueState: 'CLOSED' } }
  add('refs-by-numbers', 'pulls.refsByNumbers', [SYN_REF, [5, 7], { cwd }], [
    { args: ['api', 'graphql', '--hostname', 'github.com', '-f', `query=${refsText}`], opts: { cwd, refresh: true }, result: ok(JSON.stringify({ data: { repository: refNodes } }) + '\n') },
  ], { prs: { 5: { ...pr5, state: 'MERGED' } }, issues: { [`${slug}#7`]: { title: '기능 A', state: 'closed', comments: [], assignees: [] } } })
  add('reply-rows', 'pulls.replyRows', [SYN_REF, 5, 'lineComments', { cwd }], [
    { args: ['api', '--hostname', 'github.com', '--paginate', `repos/${slug}/pulls/5/comments?per_page=100`, '--jq', '.[] | [.user.login, .created_at, .html_url] | @tsv'], opts: { cwd, cache: false }, result: ok('octo-owner\t2026-12-01T00:00:00Z\thttps://github.com/x\n') },
  ], { replies: { '5:lineComments': [['octo-owner', '2026-12-01T00:00:00Z', 'https://github.com/x']] } })
  add('rest-pages', 'repos.rest', ['github.com', `repos/${slug}/pulls/5/commits?per_page=100`, { cwd, timeoutMs: 10_000, cache: false }, true], [
    { args: ['api', '--hostname', 'github.com', `repos/${slug}/pulls/5/commits?per_page=100`, '--paginate', '--slurp'], opts: { cwd, timeoutMs: 10_000, cache: false }, result: ok(JSON.stringify([[{ sha: head }]]) + '\n') },
  ], { rest: { [`repos/${slug}/pulls/5/commits?per_page=100`]: [[{ sha: head }]] } })
  add('rest-one', 'repos.rest', ['github.com', `repos/${slug}/actions/runs/9/attempts/1`, { cwd, timeoutMs: 10_000, cache: false }, false], [
    { args: ['api', '--hostname', 'github.com', `repos/${slug}/actions/runs/9/attempts/1`], opts: { cwd, timeoutMs: 10_000, cache: false }, result: ok(JSON.stringify({ id: 9, run_attempt: 1 }) + '\n') },
  ], { rest: { [`repos/${slug}/actions/runs/9/attempts/1`]: { id: 9, run_attempt: 1 } } })
  // 이슈와 맡음, 분배(PR4). calls 는 옛 호출부의 리터럴(lib/board/issues.ts, lib/distribution/claims.ts, lib/distribution/distribute.ts)에서 옮겼다
  const claimRead = { cwd, cache: false, timeoutMs: 30_000 } as const
  const noLimit = { cwd, cache: false, timeoutMs: 2 ** 31 - 1 } as const
  const issue7 = { title: '기능 A', body: 'body', state: 'open', author: 'octo-owner', comments: [{ id: 101, login: 'octo-owner', body: '맡음' }], assignees: [] }
  const issues = { issues: { [`${slug}#7`]: issue7 }, nextId: 102, user: 'octo-owner' }
  add('current-user-claims', 'repos.currentUser', [undefined, claimRead], [
    { args: ['api', 'user', '--jq', '.login'], opts: claimRead, result: ok('octo-owner\n') },
  ], { user: 'octo-owner' })
  add('permission-text', 'repos.permissionText', [slug, 'octo-owner', claimRead], [
    { args: ['api', `repos/${slug}/collaborators/octo-owner/permission`, '--jq', '.permission'], opts: claimRead, result: ok('admin\n') },
  ], { permissions: { 'octo-owner': 'admin' } })
  add('permission-text-missing', 'repos.permissionText', [slug, 'stranger', claimRead], [
    { args: ['api', `repos/${slug}/collaborators/stranger/permission`, '--jq', '.permission'], opts: claimRead, result: { code: 1, stdout: '', stderr: 'HTTP 404: Not Found', timedOut: false } },
  ], {})
  add('issue-view', 'issues.view', [slug, 7, { cwd }], [
    { args: ['api', `repos/${slug}/issues/7`], opts: { cwd }, result: ok(JSON.stringify({ number: 7, title: '기능 A', state: 'open', body: 'body' }) + '\n') },
  ], issues)
  add('issue-view-title', 'issues.view', [slug, 7, claimRead, 'title'], [
    { args: ['api', `repos/${slug}/issues/7`, '--jq', '.title'], opts: claimRead, result: ok('기능 A\n') },
  ], issues)
  add('issues-by-creator', 'issues.byCreator', [slug, 'octo-owner', '2026-12-01T00:00:00Z', { cwd, cache: false }], [
    { args: ['api', `repos/${slug}/issues?creator=octo-owner&since=2026-12-01T00%3A00%3A00Z&state=all&per_page=100`, '--paginate', '--jq', '.[] | {html_url, body}'], opts: { cwd, cache: false },
      result: ok(JSON.stringify({ html_url: `https://github.com/${slug}/issues/7`, body: 'body' }) + '\n') },
  ], issues)
  add('issue-create', 'issues.create', [slug, '기능 B', '본문', noLimit], [
    { args: ['issue', 'create', '--repo', slug, '--title', '기능 B', '--body', '본문'], opts: noLimit, result: ok(`https://github.com/${slug}/issues/8\n`) },
  ], issues)
  add('issue-edit-body', 'issues.editBody', [slug, 7, '새 본문', noLimit], [
    { args: ['api', '-X', 'PATCH', `repos/${slug}/issues/7`, '-f', 'body=새 본문'], opts: noLimit, result: ok('{}\n') },
  ], issues)
  add('issue-comments', 'issues.comments', [slug, 7, claimRead], [
    { args: ['api', `repos/${slug}/issues/7/comments`, '--paginate', '--jq', '.[] | {id, login: .user.login, body}'], opts: claimRead, result: ok(JSON.stringify({ id: 101, login: 'octo-owner', body: '맡음' }) + '\n') },
  ], issues)
  add('issue-comment', 'issues.comment', [slug, 7, '놓음', claimRead], [
    { args: ['api', `repos/${slug}/issues/7/comments`, '-f', 'body=놓음', '--jq', '.id'], opts: claimRead, result: ok('102\n') },
  ], issues)
  add('issue-edit-comment', 'issues.editComment', [slug, 101, '양보', claimRead, true], [
    { args: ['api', '-X', 'PATCH', `repos/${slug}/issues/comments/101`, '-f', 'body=양보', '--jq', '.id'], opts: claimRead, result: ok('101\n') },
  ], issues)
  add('issue-edit-comment-plain', 'issues.editComment', [slug, 101, '완료', noLimit], [
    { args: ['api', '-X', 'PATCH', `repos/${slug}/issues/comments/101`, '-f', 'body=완료'], opts: noLimit, result: ok('{}\n') },
  ], issues)
  add('issue-assign', 'issues.assign', [slug, 7, 'octo-owner', false, claimRead], [
    { args: ['api', '-X', 'DELETE', `repos/${slug}/issues/7/assignees`, '-f', 'assignees[]=octo-owner', '--jq', '.number'], opts: claimRead, result: ok('7\n') },
  ], issues)
  add('issue-close', 'issues.close', [`https://github.com/${slug}/issues/7`, 'not planned', noLimit], [
    { args: ['issue', 'close', `https://github.com/${slug}/issues/7`, '--reason', 'not planned'], opts: noLimit, result: ok('') },
  ], issues)
  const specText = '# 기능 A\n'
  add('repo-file', 'issues.file', [slug, 'docs/features/a/spec.md', 'main', { cwd, cache: false }], [
    { args: ['api', `repos/${slug}/contents/docs/features/a/spec.md?ref=main`], opts: { cwd, cache: false },
      result: ok(JSON.stringify({ content: Buffer.from(specText).toString('base64'), sha: createHash('sha1').update(specText).digest('hex') }) + '\n') },
  ], { contents: { [`${slug}:main:docs/features/a/spec.md`]: specText } })
  add('repo-file-missing', 'issues.file', [slug, 'docs/features/b/spec.md', 'main', { cwd, cache: false }], [
    { args: ['api', `repos/${slug}/contents/docs/features/b/spec.md?ref=main`], opts: { cwd, cache: false }, result: { code: 1, stdout: '', stderr: 'HTTP 404: Not Found', timedOut: false } },
  ], {})
  // 실패 다섯 가지. 같은 PR 필드 읽기에 꾸민다
  const viewCall = (result: GhResult): RecordedCall => ({ args: ['pr', 'view', '5', '--json', 'mergeable', '--jq', '.mergeable'], opts: { cache: false }, result })
  const viewParams = [5, 'mergeable', { shape: '.mergeable' }]
  const pr = { prs: { 5: { mergeable: 'MERGEABLE' } } }
  add('fail-exit', 'pulls.view', viewParams, [viewCall({ code: 1, stdout: '', stderr: 'GraphQL: Could not resolve to a PullRequest\n', timedOut: false })], pr,
    { failure: { kind: 'exit', code: 1, stderr: 'GraphQL: Could not resolve to a PullRequest\n' } })
  add('fail-timeout', 'pulls.view', viewParams, [viewCall({ code: 124, stdout: '', stderr: '', timedOut: true })], pr, { failure: { kind: 'timeout' } })
  const offline: GhResult = { code: 1, stdout: '', stderr: 'error connecting to api.github.com\ncheck your internet connection or https://githubstatus.com\n', timedOut: false }
  add('fail-offline', 'pulls.view', viewParams, [viewCall(offline)], pr, { failure: { kind: 'offline' } })
  add('fail-offline-retryable', 'pulls.view', viewParams, [viewCall(offline)], pr, { failure: { kind: 'offline' }, retryable: true, throws: 'GhOffline' })
  const reset = Date.UTC(2030, 0, 1)
  const limited: GhResult = { code: 1, stdout: '', stderr: `HTTP 403: API rate limit exceeded\nx-ratelimit-remaining: 0\nx-ratelimit-reset: ${reset / 1000}\nx-ratelimit-resource: graphql\n`, timedOut: false }
  add('fail-rate-limit', 'pulls.view', viewParams, [viewCall(limited)], pr, { failure: { kind: 'rateLimit', resource: 'graphql', resetAt: reset } })
  add('fail-rate-limit-retryable', 'pulls.view', viewParams, [viewCall(limited)], pr,
    { failure: { kind: 'rateLimit', resource: 'graphql', resetAt: reset }, retryable: true, throws: 'GhRateLimit' })
  return scenarios.map((scenario) => scenario.throws ? scenario : { ...scenario, expected: expectedOf(scenario.method, scenario.params, scenario.calls) })
}

function write(scenarios: Scenario[], source: Scenario['source']): void {
  mkdirSync(RECORDED_DIR, { recursive: true })
  for (const file of readdirSync(RECORDED_DIR)) if (file.startsWith(`${source}-`)) rmSync(join(RECORDED_DIR, file))
  for (const scenario of scenarios) writeFileSync(join(RECORDED_DIR, `${source}-${scenario.name}.json`), JSON.stringify(scenario, null, 2) + '\n')
}

if (import.meta.url === `file://${process.argv[1]}`) {
  write(synthetic(), 'synthetic')
  if (process.argv.includes('--record')) write(record(process.cwd()), 'recorded')
}
