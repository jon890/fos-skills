// 로컬 대시보드(orch dashboard)의 탭마다 JSON 을 만든다(smart-routing 스펙 REQ8~REQ15, REQ21). 계약은 docs/features/smart-routing/design.md 의 「화면 API」 다.
// 로컬 기록을 읽기만 한다. 화면 서버가 스냅샷과 옛 PR 제목 조회를 맡는다.
//
// 저장소: ORCH_DASHBOARD_REPOS(줄로 나눈 경로)가 있으면 그것, 없으면 `orca repo list` 의 경로(DECISION2). 경로가 없으면 그 저장소는 "기록 없음" 이다.
//     orch 루트는 저장소마다 <주 checkout>/.orch 다. 서버를 띄운 저장소(home)만 그 셸의 ORCH_DIR 을 따른다.
// 기간(DECISION27): this-week(로컬 월요일 0시부터), last-week, 4-weeks, all. 끝난 작업은 머지나 닫힌 시각으로 넣고 진행 중인 작업은 늘 넣는다(DECISION33).
//     바로 앞 기간은 같은 길이의 앞 구간이고, all 이면 "앞 기간 없음" 이다.
// 진행 중인 작업: state/launched-workers 가운데 completion 이 none 이 아닌 dispatch. 같은 dispatch 가 실측 기록에 있으면(정리 전 머지) 빼서 두 번 나오지 않는다.
//     토큰은 띄운 때부터 지금까지 세션 판독(lib/usage/session-tokens.ts), 한도 비율은 지금 닫힌 작업으로 보고 같은 계산(core/limit-share.ts)에 넣는다.
// 빈 값은 {value: null, reason} 이다(REQ15). 합계와 평균은 값이 있는 작업만으로 내고 빠진 수(missing)를 함께 낸다.
// 손상 줄: 실측 기록의 형식 오류 줄은 건너뛰고 저장소마다 corrupt 수로 낸다.
// 로컬 테스트 기록은 작업 브랜치가 같고 시각이 첫 dispatch 와 끝 사이인 줄을 그 작업 몫으로 더한다.
// 한도 멈춤 뒤 이어 받음: limit-stops 의 dispatch 가 작업에 있고 그 뒤 다른 후보 dispatch 가 있으면, 그 앞 dispatch 들의 비용이 더 든 비용이다.
// 추천(smart-routing PR 3): recommendation 이 후보 값(core/routing-candidates.ts)에 점수와 판정(core/routing-score.ts)을 붙인다.
//     추천 탭, orch routing recommend, 지시서 검사, 띄우기가 같은 함수를 쓴다. 한도 판독은 Context.limits 가 주고, 없으면 모든 후보가 "한도 모름" 이다.
// 작업 줄의 reason: dispatch 가 띄울 때의 1등(recommended)과 다른 후보로 떴으면 그 dispatch 의 이유(지시서 worker.reason)를 보인다(REQ20).
import { existsSync, readFileSync } from 'node:fs'
import { basename, join, resolve } from 'node:path'
import { mainCheckout } from '../git.ts'
import { orcaJson } from '../orca.ts'
import { pathOf } from '../paths.ts'
import { real } from '../fs.ts'
import { accountsOf, launchNote, liveEvents, routingRecords, segmentsOf, type RoutingRecord } from './routing-log.ts'
import { accountSwitches, type AccountSwitch } from './account-switches.ts'
import { launchHistory, type LaunchHistory } from '../launch/launch-history.ts'
import { allLaunches, type Launch } from '../launch/launched.ts'
import { combineCycles, readLimitCycles, type LimitCycle } from './limit-cycles.ts'
import { readCodexFactor } from './codex-token-factor.ts'
import { readModelPrices } from './model-prices.ts'
import { readSelectionTable } from '../accounts/limit-table.ts'
import { modelPolicies } from '../spec/selection.ts'
import { SLACK_MS, sessionTokens } from './session-tokens.ts'
import { createCoordinatorReader, type CoordinatorTurns, type Turn } from './coordinator-tokens.ts'
import type { SessionFileReader } from './session-files.ts'
import { canonicalModel, sameCandidate, sameWorker } from '../../core/model-names.ts'
import { NO_PRICE, NO_TOKENS, recordCost, recordTokens, tokenCost, type Prices, type Tokens } from '../../core/task-cost.ts'
import { COORDINATOR_NOTE, isRatioCycle, LIMIT_UNKNOWN, limitShareBreakdown, limitTaskShares, resetCuts, type Cycle, type PendingShareWindow, type ShareRecord } from '../../core/limit-share.ts'
import { candidateValues, median, mergeMinutes, workerOf, type CandidateRecord, type Value } from '../../core/routing-candidates.ts'
import { timeline, type Step } from '../../core/task-timeline.ts'
import { rankCandidates, workerName, type LimitState, type Ranked } from '../../core/routing-score.ts'
import type { Worker } from '../../core/routing-candidates.ts'
import { exhaustedWindows } from '../../core/model-limits.ts'
import { launchLimits } from '../accounts/launch-limits.ts'
import { diagnose, type DiagTask } from '../../core/token-diagnosis.ts'

export const NO_RECORD = '기록 없음'
export const PERIODS = ['this-week', 'last-week', '4-weeks', 'all'] as const
export type Period = (typeof PERIODS)[number]
type Range = { from: number; until: number }
type Repo = { path: string; name: string; home: boolean; exists: boolean }
type Missing = { value: null; reason: string }
const DAY = 86400_000
const KEYS = ['input', 'output', 'cache_read', 'cache_write'] as const

// 로컬 시간 월요일 0시
export function weekStart(now: number): number {
  const d = new Date(now)
  d.setHours(0, 0, 0, 0)
  d.setDate(d.getDate() - ((d.getDay() + 6) % 7))
  return d.getTime()
}
export function periodRange(period: Period, now: number): { current: Range; previous: Range | null } {
  const week = weekStart(now)
  const back = (t: number, days: number) => {
    const d = new Date(t)
    d.setDate(d.getDate() - days)
    return d.getTime()
  }
  if (period === 'this-week') return { current: { from: week, until: now }, previous: { from: back(week, 7), until: back(now, 7) } }
  if (period === 'last-week') return { current: { from: back(week, 7), until: week }, previous: { from: back(week, 14), until: back(week, 7) } }
  if (period === '4-weeks') return { current: { from: now - 28 * DAY, until: now }, previous: { from: now - 56 * DAY, until: now - 28 * DAY } }
  return { current: { from: -Infinity, until: now }, previous: null }
}

// 저장소마다 orch 루트를 고른다. home 만 그 셸의 ORCH_DIR 을 쓴다(머리 주석)
function inRepo<T>(repo: Repo, fn: () => T): T {
  const saved = process.env.ORCH_DIR
  if (!repo.home) delete process.env.ORCH_DIR
  try {
    return fn()
  } finally {
    if (saved === undefined) delete process.env.ORCH_DIR
    else process.env.ORCH_DIR = saved
  }
}

export function listRepos(home: string | null, ctx?: Context): Repo[] {
  const fixed = process.env.ORCH_DASHBOARD_REPOS
  let rows: Array<{ path: string; name: string }>
  if (fixed !== undefined)
    rows = fixed
      .split('\n')
      .map((s) => s.trim())
      .filter(Boolean)
      .map((p) => ({ path: p, name: basename(p) }))
  else {
    const left = ctx?.deadline === undefined ? 5_000 : Math.min(5_000, ctx.deadline - Date.now())
    if (left <= 0) throw new Error('저장소 목록을 읽을 시간이 남지 않았다')
    const got = orcaJson<{ repos?: Array<{ path?: unknown; displayName?: unknown }> }>(['repo', 'list'], { timeoutMs: left })
    rows =
      got.ok && Array.isArray(got.data.repos)
        ? got.data.repos.filter((r) => typeof r.path === 'string').map((r) => ({ path: r.path as string, name: typeof r.displayName === 'string' ? r.displayName : basename(r.path as string) }))
        : []
  }
  const homeReal = home ? real(home) : null
  const seen = new Set<string>()
  return rows.flatMap((r) => {
    const exists = existsSync(r.path)
    // 새 스냅샷에서 등록 목록을 다시 읽는다. 주 checkout 풀이는 기억한다.
    const path = exists ? remember(ctx?.memo, `checkout\t${r.path}`, Infinity, () => real(mainCheckout(r.path))) : resolve(r.path)
    if (seen.has(path)) return []
    seen.add(path)
    return [{ path, name: r.name, home: path === homeReal, exists }]
  })
}

function jsonLines<T>(file: string): T[] {
  let text: string
  try {
    text = readFileSync(file, 'utf8')
  } catch {
    return []
  }
  return text.split('\n').flatMap((line) => {
    try {
      return line.trim() ? [JSON.parse(line) as T] : []
    } catch {
      return []
    }
  })
}

type LocalCheck = { at: string; branch: string | null; ran_sec: number }
type Active = { launch: Launch; rows: LaunchHistory[]; at: string }
type RepoData = {
  repo: Repo
  records: RoutingRecord[]
  corrupt: number
  active: Active[]
  checks: LocalCheck[]
  stops: Set<string>
  cycles: Record<string, LimitCycle>
  factor: number | null
  hasRecords: boolean
  switches: AccountSwitch[]
}

function loadRepo(repo: Repo): RepoData {
  const empty: RepoData = { repo, records: [], corrupt: 0, active: [], checks: [], stops: new Set(), cycles: {}, factor: null, hasRecords: false, switches: [] }
  if (!repo.exists) return empty
  return inRepo(repo, () => {
    let corrupt = 0
    const byPr = new Map<string, RoutingRecord>()
    let raw: RoutingRecord[] = []
    try {
      raw = routingRecords(repo.path, () => {
        corrupt++
      })
    } catch {
      return empty
    }
    for (const r of raw) {
      if (!Array.isArray(r.dispatches) || !r.dispatches.length) {
        corrupt++
        continue
      }
      const key = `${r.repo}#${r.pr}`
      const prev = byPr.get(key)
      if (!prev || (prev.outcome !== 'merged' && r.outcome === 'merged')) byPr.set(key, r)
    }
    const records = [...byPr.values()]
    const recorded = new Set(records.flatMap((r) => r.dispatches.map((d) => d.dispatch)))
    let history: LaunchHistory[] = []
    try {
      history = launchHistory(repo.path)
    } catch {
      /* 이력이 없으면 진행 중 작업도 띄운 기록만 본다 */
    }
    let launches: Launch[] = []
    try {
      launches = allLaunches(repo.path)
    } catch {
      /* 폴더를 못 읽으면 진행 중 작업이 없다 */
    }
    const active = launches
      .filter((l) => l.completion !== 'none' && !recorded.has(l.dispatch))
      .flatMap((l) => {
        const row = history.find((h) => h.dispatch === l.dispatch)
        if (!row) return []
        const rows = history.filter((h) => h.worktree === l.worktree && Date.parse(h.at) <= Date.parse(row.at) && !recorded.has(h.dispatch) && (!l.branch || !h.branch || h.branch === l.branch))
        return [{ launch: l, rows: rows.length ? rows : [row], at: row.at }]
      })
    // 같은 워크트리의 이어 띄우기는 가장 최근 dispatch 하나로 묶는다
    const latest = new Map<string, Active>()
    for (const a of active) {
      const prev = latest.get(a.launch.worktree)
      if (!prev || Date.parse(prev.at) < Date.parse(a.at)) latest.set(a.launch.worktree, a)
    }
    const state = pathOf('state', repo.path)
    const factor = readCodexFactor(repo.path)?.factor ?? null
    return {
      repo,
      records,
      corrupt,
      active: [...latest.values()],
      checks: jsonLines<LocalCheck>(join(state, 'local-checks.jsonl')),
      stops: new Set(jsonLines<{ dispatch: string }>(join(state, 'limit-stops.jsonl')).map((s) => s.dispatch)),
      cycles: readLimitCycles(repo.path),
      factor,
      hasRecords: records.length > 0 || active.length > 0,
      switches: (() => {
        try {
          return accountSwitches(repo.path)
        } catch {
          return []
        }
      })(),
    }
  })
}

const endOf = (r: RoutingRecord) => Date.parse(r.merged_at ?? r.closed_at ?? '')
const within = (t: number, range: Range) => t >= range.from && t < range.until
const missing = (reason: string): Missing => ({ value: null, reason })

function addTokens(list: Array<Tokens | null>): { tokens: Tokens; missing: number } {
  const total: Tokens = { input: 0, output: 0, cache_read: 0, cache_write: 0 }
  let miss = 0
  for (const t of list) {
    if (!t) {
      miss++
      continue
    }
    for (const k of KEYS) total[k]! += t[k] ?? 0
  }
  return { tokens: total, missing: miss }
}
function sumValues(list: Value[]): { value: number | null; missing: number; reason?: string } {
  const known = list.flatMap((v) => (v.value === null ? [] : [v.value]))
  const miss = list.length - known.length
  if (!known.length) return { value: null, missing: miss, reason: list.length ? (list.find((v) => v.value === null) as Missing).reason : NO_RECORD }
  return { value: known.reduce((a, b) => a + b, 0), missing: miss }
}

export type Context = {
  now: number
  prices: Prices
  home: string | null
  coordinator: ReturnType<typeof createCoordinatorReader>
  table?: string
  // 주 checkout 풀이와 진행 중 작업의 파일 판독은 서버에서 스냅샷 사이에 다시 쓴다.
  memo?: Map<string, { at: number; value: unknown }>
  readSessionFile?: SessionFileReader
  // 스냅샷마다 저장소별 코디네이터 판독을 한 번 모아 작업 목록과 진단에서 함께 쓴다.
  coordinatorTurns?: Map<string, CoordinatorTurns>
  // 후보 하나의 한도 상태. 없으면 모든 후보가 "한도 모름" 이다
  limits?: (w: Worker) => LimitState
  // 이 시각(ms)이 지나면 저장소 목록을 읽지 않고 실패한다. 지시서 검사와 띄우기의 1등 계산(topFor)이 쓴다
  deadline?: number
}
const LIVE_TOKEN_BUDGET_MS = 5_000
export const READING = '읽는 중'
function remember<T>(memo: Context['memo'], key: string, ttl: number, fn: () => T): T {
  const got = memo?.get(key)
  if (got && Date.now() - got.at < ttl) return got.value as T
  const value = fn()
  memo?.set(key, { at: Date.now(), value })
  return value
}

// 모든 등록 저장소를 한 번에 읽는다. 한도 비율은 모든 저장소 기록으로 나눈다
export function snapshot(ctx: Context, data = listRepos(ctx.home, ctx).map(loadRepo)) {
  const repos = data.map((d) => d.repo)
  const cycles = Object.values(combineCycles(data.map((d) => d.cycles)))
  const factor = data.find((d) => d.factor !== null)?.factor ?? null
  const readDispatches = new Map<LaunchHistory, RoutingRecord['dispatches'][number]>()
  const readActive = (deadline: number) => data.flatMap((d) => d.active.map((a) => activeRecord(d, a, ctx, deadline, cycles, readDispatches)))
  let activeRecords: ReturnType<typeof readActive> | undefined
  const completed: ShareRecord[] = data.flatMap((d) => d.records)
  let taskShares: ReturnType<typeof limitTaskShares> | undefined
  let recommendationShares: ReturnType<typeof limitShareBreakdown>['dispatches'] | undefined
  return {
    repos,
    data,
    cycles,
    factor,
    readActiveRecords(deadline = Date.now() + LIVE_TOKEN_BUDGET_MS) {
      // 읽은 실행 기록은 재사용하고, 건너뛴 기록은 이 스냅샷의 다음 요청에서 이어 읽는다.
      if (!activeRecords || (Date.now() < deadline && activeRecords.some((a) => a.pending.length))) {
        activeRecords = readActive(deadline)
        taskShares = undefined
      }
      return activeRecords
    },
    setActiveRecords(records: ReturnType<typeof readActive>) {
      activeRecords = records
      taskShares = undefined
    },
    readTasks(deadline: number) {
      const active = this.readActiveRecords(deadline)
      const shares = (taskShares ??= limitTaskShares(
        [...completed, ...active.map((a) => a.record)],
        cycles,
        ctx.prices,
        factor,
        active.flatMap((a) => a.pending),
      ))
      return { active, shares }
    },
    get recommendationShares() {
      // CLI 와 화면이 함께 쓰는 추천은 세션 판독 시점에 달라지는 진행 중 토큰을 제외한다.
      return (recommendationShares ??= limitShareBreakdown(completed, cycles, ctx.prices, factor).dispatches)
    },
  }
}
type Snapshot = ReturnType<typeof snapshot>

// 진행 중인 작업을 기록 꼴로 만든다. 지금 닫혔다고 보고 지금까지 토큰을 dispatch 마다 읽는다.
// 끝난 기록을 쓸 때(lib/usage/routing-log.ts)처럼 한도 초기화 시각과 계정 전환 시각에서 기간을 나눠 segments 와 accounts 를 남긴다.
// 그래야 초기화 전 사용량이 지금 주기에, 전환 뒤 사용량이 이전 계정에 붙지 않는다
function activeRecord(d: RepoData, a: Active, ctx: Context, deadline: number, cycles: Cycle[], readDispatches: Map<LaunchHistory, RoutingRecord['dispatches'][number]>) {
  const now = ctx.now
  const rows = [...a.rows].sort((x, y) => Date.parse(x.at) - Date.parse(y.at))
  const pending: PendingShareWindow[] = []
  const dispatches = rows.map((row, i) => {
    const read = readDispatches.get(row)
    if (read) return read
    const agent = row.effective?.agent ?? row.agent ?? null
    const dispatchEnd = i + 1 < rows.length ? Date.parse(rows[i + 1].at) : now
    const until = i + 1 < rows.length ? dispatchEnd - SLACK_MS : dispatchEnd
    const window = { worktree: row.worktree, from: Date.parse(row.at) - SLACK_MS, until }
    const accounts = accountsOf(row, d.switches, window)
    let tokens: Tokens | null = null
    let segments: ReturnType<typeof segmentsOf> | null = null
    const skipped = agent && Date.now() >= deadline
    if (skipped) pending.push({ from: window.from, until, dispatchEnd, provider: agent, account: row.account ?? null, accounts })
    else {
      try {
        tokens = agent ? sessionTokens(agent, window, ctx.readSessionFile) : null
      } catch {
        tokens = null
      }
      if (agent && tokens) {
        const cuts = [...resetCuts(cycles, agent, window.from, until), ...accounts.map((x) => Date.parse(x.at))]
        try {
          if (cuts.length) segments = segmentsOf(agent, window, cuts, ctx.readSessionFile)
        } catch {
          segments = null
        }
      }
    }
    const dispatch = {
      dispatch: row.dispatch,
      at: row.at,
      agent: row.agent ?? null,
      model: row.model ?? null,
      effort: row.effort ?? null,
      effective: row.effective ? { agent: row.effective.agent ?? null, model: row.effective.modelId ?? row.effective.model ?? null, effort: row.effective.effort ?? null } : null,
      experiment: null,
      row: row.row ?? null,
      retry_of: row.retry_of ?? null,
      opened_pr: i === 0,
      tokens,
      account: row.account ?? null,
      accounts,
      segments,
      ...launchNote(row),
    }
    if (!skipped) readDispatches.set(row, dispatch)
    return dispatch
  })
  const all = dispatches.every((x) => x.tokens) ? addTokens(dispatches.map((x) => x.tokens ?? null)).tokens : null
  const record = {
    version: 1,
    recorded_at: new Date(now).toISOString(),
    pr: 0,
    repo: d.repo.name,
    branch: a.launch.branch ?? '',
    merged_at: null,
    closed_at: new Date(now).toISOString(),
    outcome: 'closed',
    dispatches,
    task_row: rows[0]?.row ?? null,
    size_grade: null,
    first_review: null,
    fix_commits_after_review: null,
    ci_failures: null,
    questions: null,
    escalations: null,
    coordinator_messages: null,
    minutes_to_ready: null,
    minutes_waiting_user: null,
    tokens: all,
    tokens_reader: 2,
    tokens_source: all ? 'session' : 'unavailable',
  } as unknown as RoutingRecord & { closed_at: string }
  // 한도 비율 계산이 끝난 작업과 섞지 않도록 작업 열쇠를 dispatch 로 둔다
  ;(record as { repo: string }).repo = `${d.repo.path}`
  ;(record as { pr: number | string }).pr = a.launch.dispatch as unknown as number
  return { repo: d.repo.path, active: a, pending, record }
}

function pick(s: Snapshot, repo: string): RepoData[] {
  return repo === 'all' ? s.data : s.data.filter((d) => d.repo.path === repo)
}
const taskKey = (r: { repo: string; pr: number | string }) => `${r.repo}#${r.pr}`

export function reposJson(s: Snapshot) {
  return s.data.map((d) => ({ path: d.repo.path, name: d.repo.name, has_records: d.hasRecords, status: d.hasRecords ? null : NO_RECORD, corrupt: d.corrupt }))
}

function minutesOf(r: RoutingRecord): Value {
  return mergeMinutes(r as unknown as CandidateRecord)
}

export function overviewJson(s: Snapshot, ctx: Context, repo: string, period: Period) {
  const { current, previous } = periodRange(period, ctx.now)
  const pickRecords = (range: Range) => pick(s, repo).flatMap((d) => d.records.filter((r) => within(endOf(r), range)))
  const records = pickRecords(current)
  const merged = records.filter((r) => r.outcome === 'merged')
  const costs = records.map((r) => recordCost(r, s.factor, ctx.prices))
  const cost = sumValues(costs)
  const mergedCosts = sumValues(merged.map((r) => recordCost(r, s.factor, ctx.prices)))
  const med = (list: RoutingRecord[]) =>
    median(
      list
        .filter((r) => r.outcome === 'merged')
        .map(minutesOf)
        .flatMap((v) => (v.value === null ? [] : [v.value])),
    )
  const now = med(records)
  const before = previous ? med(pickRecords(previous)) : null
  const tokens = addTokens(records.map((r) => recordTokens(r, s.factor)))
  const totalTokens = KEYS.reduce((a, k) => a + (tokens.tokens[k] ?? 0), 0)
  const limits = s.cycles
    .filter((c) => isRatioCycle(c) && Date.parse(c.resets_at) > ctx.now)
    .map((c) => ({ provider: c.provider, account: c.account, label: c.label, used_pct: c.max_used, resets_at: c.resets_at }))
    .sort((a, b) => a.provider.localeCompare(b.provider) || a.account.localeCompare(b.account))
  return {
    merged_prs: merged.length,
    cost_total: cost.value === null ? { ...missing(cost.reason!), missing: cost.missing } : { value: cost.value, missing: cost.missing },
    cost_per_pr:
      mergedCosts.value === null
        ? { ...missing(merged.length ? mergedCosts.reason! : '머지 없음'), missing: mergedCosts.missing }
        : { value: mergedCosts.value / (merged.length - mergedCosts.missing), missing: mergedCosts.missing },
    merge_minutes_median: now === null ? missing(NO_RECORD) : { value: now },
    merge_minutes_previous: previous === null ? missing('앞 기간 없음') : before === null ? missing(NO_RECORD) : { value: before },
    limits: limits.length ? limits : missing(LIMIT_UNKNOWN),
    limits_note: '주간 한도는 계정 전체 값이라 저장소 고르기와 상관없이 같다. ' + COORDINATOR_NOTE,
    cache_read_ratio: totalTokens ? { value: (tokens.tokens.cache_read ?? 0) / totalTokens, missing: tokens.missing } : { ...missing(NO_TOKENS), missing: tokens.missing },
  }
}

// 모델 표 행 하나의 추천. row 가 표에 없으면 표의 첫 행이다. 후보는 점수순이고 1등(top)은 한도가 남은 가장 높은 후보다
export function recommendation(s: Snapshot, ctx: Context, row: string | null): { rows: string[]; row: string | null; candidates: Ranked[]; top: Ranked | null } {
  const policies = modelPolicies(ctx.table ?? readSelectionTable())
  const rows = [...policies.keys()]
  const chosen = row && policies.has(row) ? row : row === null ? (rows[0] ?? null) : null
  const records = s.data.flatMap((d) => d.records) as unknown as CandidateRecord[]
  const values = chosen
    ? candidateValues(
        records,
        policies.get(chosen)!.workers.map((w) => ({ agent: w.agent ?? null, model: w.model ?? null, effort: w.effort ?? null })),
        chosen,
        { now: ctx.now, prices: ctx.prices, factor: s.factor, dispatchShares: s.recommendationShares },
      )
    : []
  const candidates = rankCandidates(values, ctx.limits ?? (() => 'unknown'))
  return { rows, row: chosen, candidates, top: candidates.find((c) => c.top) ?? null }
}

export function candidatesJson(s: Snapshot, ctx: Context, row: string | null) {
  const got = recommendation(s, ctx, row && row.length ? row : null)
  const fallback = got.row === null && got.rows.length ? recommendation(s, ctx, null) : got
  return {
    ...fallback,
    note: '최근 4주 모든 등록 저장소의 기록으로 계산한다. 순위는 PR 하나 비용과 머지까지 시간을 각각 가장 낮은 후보로 나눠 더한 점수순이다. 품질 하한을 넘지 못하거나 표본이 적은 후보는 이유와 함께 순위 없이 보인다',
  }
}

// 띄우기와 같은 한도 판독(lib/accounts/launch-limits.ts)과 소진 기준(exhaustedWindows)으로 후보의 한도 상태를 낸다(DECISION28).
// 판독은 후보 제공자마다 한 번이다. 읽지 못하면 "한도 모름" 이다
export function limitStateReader(usage: Pick<ReturnType<typeof launchLimits>, 'read'>, now: number): (w: Worker) => LimitState {
  const seen = new Map<string, LimitState>()
  return (w) => {
    const key = `${w.agent}\t${w.model}`
    const got = seen.get(key)
    if (got) return got
    let state: LimitState = 'unknown'
    if ((w.agent === 'claude' || w.agent === 'codex' || w.agent === 'grok') && w.model) {
      try {
        const evidence = usage.read(w.agent, w.model)
        state = exhaustedWindows(evidence.windows, now).length ? 'exhausted' : evidence.windows.length || !evidence.unknown ? 'ok' : 'unknown'
      } catch {
        state = 'unknown'
      }
    }
    seen.set(key, state)
    return state
  }
}

// 지시서 검사와 띄우기가 쓰는 1등 한 후보(REQ19, REQ20). 1등이 없거나, 읽기에 실패하거나, budgetMs 를 넘기면 null 이다(design 「실패와 일관성」).
// limits 가 없으면 띄우기와 같은 판독(launchLimits)으로 순위를 받은 후보만 읽는다
//     시간 제한: 저장소 목록 읽기에 남은 시간만 주고, 단계마다 남은 시간을 본다. 넘으면 한도를 더 읽지 않고 null 이다
export function topFor(home: string, row: string, opts: { limits?: Context['limits']; budgetMs?: number; table?: string } = {}): Worker | null {
  const deadline = Date.now() + (opts.budgetMs ?? 5_000)
  const late = () => Date.now() > deadline
  try {
    const now = Date.now()
    const read = opts.limits ?? limitStateReader(launchLimits(false, now), now)
    const ctx: Context = {
      now,
      prices: readModelPrices(),
      home,
      coordinator: createCoordinatorReader(),
      table: opts.table,
      deadline,
      limits: (w) => {
        if (late()) throw new Error('1등 계산 시간 초과')
        return read(w)
      },
    }
    const s = snapshot(ctx)
    if (late()) return null
    const got = recommendation(s, ctx, row)
    if (late() || !got.top || typeof got.top.agent !== 'string' || typeof got.top.model !== 'string') return null
    return { agent: got.top.agent, model: got.top.model, effort: got.top.effort }
  } catch {
    return null
  }
}

// 띄울 때의 1등과 다른 후보로 뜬 dispatch 의 이유. 머리 주석의 「작업 줄의 reason」
export function reasonOf(dispatches: RoutingRecord['dispatches']): string | null {
  const notes = dispatches.flatMap((d) => {
    const rec = (d as { recommended?: Worker | null }).recommended
    const why = (d as { reason?: string | null }).reason
    if (!rec || sameCandidate(workerOf(d), rec)) return []
    return [`${why ?? '이유 없음'} (띄울 때 1등: ${workerName(rec)})`]
  })
  return notes.length ? notes.join('; ') : null
}

function modelsOf(dispatches: RoutingRecord['dispatches']): string[] {
  const out: string[] = []
  for (const d of [...dispatches].sort((a, b) => Date.parse(a.at) - Date.parse(b.at))) {
    const w = workerOf(d)
    const name = [w.agent, w.model, w.effort].filter(Boolean).join(' ')
    if (out.at(-1) !== name) out.push(name)
  }
  return out
}

const titleText = (title: unknown) => (typeof title === 'string' ? title.trim() || null : null)

function taskRow(s: Snapshot, ctx: Context, d: RepoData, r: RoutingRecord, status: string, minutes: Value, shares: ReturnType<typeof limitTaskShares>) {
  const tokens = recordTokens(r, s.factor)
  const prTitle = titleText(r.pr_title)
  return {
    key: String(r.pr),
    repo: d.repo.path,
    repo_name: d.repo.name,
    title: prTitle ?? (r.branch || `PR ${r.pr}`),
    pr_title: prTitle,
    branch: r.branch,
    pr: typeof r.pr === 'number' && r.pr > 0 ? r.pr : null,
    models: modelsOf(r.dispatches),
    status,
    minutes,
    tokens: tokens ?? missing(NO_TOKENS),
    cost: recordCost(r, s.factor, ctx.prices),
    limit_share: shares.pendingTasks.has(taskKey(r)) ? missing(READING) : (shares.tasks.get(taskKey(r)) ?? missing(LIMIT_UNKNOWN)),
    reason: reasonOf(r.dispatches),
  }
}

export function readCoordinatorTurns(ctx: Context, repo: Repo, deadline: number): CoordinatorTurns {
  if (!repo.exists) return { reason: NO_RECORD }
  let got = ctx.coordinatorTurns?.get(repo.path)
  if (!got) {
    if (Date.now() >= deadline) return { reason: READING }
    got = ctx.coordinator.turns(repo.path, 0, ctx.now, deadline)
    if (!('reason' in got) || got.reason !== READING) ctx.coordinatorTurns?.set(repo.path, got)
  }
  return got
}

function coordinatorPart(ctx: Context, d: RepoData, range: Range, deadline: number) {
  const got = readCoordinatorTurns(ctx, d.repo, deadline)
  if ('reason' in got) return { status: got.reason, turns: 0, tokens: missing(got.reason), cost: missing(got.reason) }
  const turns = got.turns.filter((t) => within(t.at, range))
  const tokens = addTokens(turns.map((t: Turn) => t.tokens)).tokens
  let cost = 0,
    noPrice = 0
  for (const t of turns) {
    const c = tokenCost(t.tokens, canonicalModel(t.model), ctx.prices)
    if (c.value === null) {
      if (c.reason === NO_PRICE) noPrice++
    } else cost += c.value
  }
  // 단가를 아는 턴이 하나도 없으면 0 이 아니라 "단가 없음" 이다(REQ15). missing 은 단가 없는 턴 수다
  const priced = turns.length - noPrice
  return { status: null, turns: turns.length, tokens, cost: turns.length && !priced ? missing(NO_PRICE) : { value: cost, missing_turns: noPrice } }
}

function specTitle(a: Active): string | null {
  const title = a.rows.map((row) => titleText(row.title)).find(Boolean)
  if (title) return title
  if (a.launch.spec) {
    try {
      return titleText(/^#\s+(.+)$/m.exec(readFileSync(a.launch.spec, 'utf8'))?.[1])
    } catch {
      return null
    }
  }
  return null
}

export function tasksJson(s: Snapshot, ctx: Context, repo: string, period: Period, deadline = Date.now() + LIVE_TOKEN_BUDGET_MS) {
  const { current } = periodRange(period, ctx.now)
  const { active: activeRecords, shares } = s.readTasks(deadline)
  return pick(s, repo).map((d) => {
    const active = activeRecords
      .filter((a) => a.repo === d.repo.path)
      .map((a) => ({
        ...taskRow(s, ctx, d, a.record, '진행 중', { value: Math.max(0, (ctx.now - Date.parse(a.record.dispatches[0]?.at ?? '')) / 60_000) }, shares),
        ...(a.pending.length ? { tokens: missing(READING), cost: missing(READING), limit_share: missing(READING) } : {}),
        key: a.active.launch.dispatch,
        title: specTitle(a.active) ?? (a.active.launch.branch || a.active.launch.task || a.active.launch.dispatch),
        pr: null as number | null,
      }))
    const done = d.records
      .filter((r) => within(endOf(r), current))
      .sort((a, b) => endOf(b) - endOf(a))
      .map((r) => taskRow(s, ctx, d, r, r.outcome === 'merged' ? '머지' : '닫힘', minutesOf(r), shares))
    const cost = sumValues(done.map((t) => t.cost))
    const tokens = addTokens(done.map((t) => ('value' in t.tokens ? null : (t.tokens as Tokens))))
    const med = median(done.filter((t) => t.status === '머지').flatMap((t) => (t.minutes.value === null ? [] : [t.minutes.value])))
    const coordinator = coordinatorPart(ctx, d, { from: Math.max(current.from, 0), until: current.until }, deadline)
    return {
      repo: d.repo.path,
      name: d.repo.name,
      status: d.hasRecords ? null : NO_RECORD,
      corrupt: d.corrupt,
      active,
      done,
      coordinator,
      total: {
        prs: done.length,
        cost: cost.value === null ? { ...missing(cost.reason!), missing: cost.missing } : { value: cost.value, missing: cost.missing },
        tokens: done.length && tokens.missing === done.length ? { ...missing(NO_TOKENS), missing: tokens.missing } : { value: tokens.tokens, missing: tokens.missing },
        merge_minutes_median: med === null ? missing(NO_RECORD) : { value: med },
        coordinator_cost: coordinator.cost,
        coordinator_tokens: coordinator.tokens,
      },
    }
  })
}

export function tasksReading(groups: ReturnType<typeof tasksJson>): boolean {
  return groups.some((g) => g.coordinator.status === READING || [...g.active, ...g.done].some((t) => t.limit_share.value === null && t.limit_share.reason === READING))
}

export function taskLogJson(s: Snapshot, repo: string, key: string): { steps: Step[] } | null {
  const d = s.data.find((x) => x.repo.path === repo)
  if (!d) return null
  const record = d.records.find((r) => String(r.pr) === key)
  if (record) return { steps: timeline(record) }
  const active = s.readActiveRecords().find((a) => a.repo === repo && a.active.launch.dispatch === key)
  if (!active) return null
  const events = inRepo(d.repo, () => liveEvents(active.active.rows))
  return { steps: timeline({ ...active.record, closed_at: null, merged_at: null, events }) }
}

export function diagnosisJson(s: Snapshot, ctx: Context, repo: string, period: Period, deadline = Date.now() + 10_000) {
  const { current } = periodRange(period, ctx.now)
  const tasks: DiagTask[] = []
  const shares: Array<{ repo: string; name: string; share: Value; coordinator_tokens: number | null; task_tokens: number }> = []
  for (const d of pick(s, repo)) {
    let taskTokens = 0
    for (const r of d.records.filter((x) => within(endOf(x), current))) {
      const tokens = recordTokens(r, s.factor)
      if (tokens) taskTokens += KEYS.reduce((a, k) => a + (tokens[k] ?? 0), 0)
      const cost = recordCost(r, s.factor, ctx.prices)
      const sorted = [...r.dispatches].sort((a, b) => Date.parse(a.at) - Date.parse(b.at))
      const opener = sorted.find((x) => x.opened_pr) ?? sorted[0]
      const start = Date.parse(sorted[0]?.at ?? ''),
        end = endOf(r)
      const checks = d.checks.filter((c) => c.branch === r.branch && Date.parse(c.at) >= start && Date.parse(c.at) <= end)
      const stopped = sorted.findIndex((x) => d.stops.has(x.dispatch))
      let handoff: number | null | undefined
      if (stopped >= 0 && sorted.slice(stopped + 1).some((x) => !sameWorker(workerOf(x), workerOf(sorted[stopped])))) {
        const before = sorted.slice(0, stopped + 1).map((x) => tokenCost(x.tokens, workerOf(x).model, ctx.prices))
        handoff = before.every((c) => c.value !== null) ? before.reduce((a, c) => a + c.value!, 0) : null
      }
      const rate = ctx.prices.get(canonicalModel(workerOf(opener ?? sorted[0]).model) ?? '')?.cache_read
      tasks.push({
        key: `${d.repo.path}#${r.pr}`,
        cache_read: tokens?.cache_read ?? null,
        cache_read_rate: typeof rate === 'number' ? rate : null,
        cost: cost.value,
        local_test_sec: checks.length ? checks.reduce((a, c) => a + (c.ran_sec ?? 0), 0) : null,
        review_rounds: r.review_rounds ?? null,
        handoff_cost: handoff,
      })
    }
    const c = coordinatorPart(ctx, d, { from: Math.max(current.from, 0), until: current.until }, deadline)
    const coordinatorTokens = 'value' in c.tokens ? null : KEYS.reduce((a, k) => a + ((c.tokens as Tokens)[k] ?? 0), 0)
    shares.push({
      repo: d.repo.path,
      name: d.repo.name,
      coordinator_tokens: coordinatorTokens,
      task_tokens: taskTokens,
      share: coordinatorTokens === null ? missing(c.status ?? NO_RECORD) : coordinatorTokens + taskTokens ? { value: coordinatorTokens / (coordinatorTokens + taskTokens) } : missing(NO_TOKENS),
    })
  }
  const titles = new Map<string, { repo: string; title: string; pr: number }>(
    s.data.flatMap((d) => d.records.map((r) => [`${d.repo.path}#${r.pr}`, { repo: d.repo.name, title: r.branch, pr: r.pr }] as [string, { repo: string; title: string; pr: number }])),
  )
  return { patterns: diagnose(tasks).map((p) => ({ ...p, tasks: p.tasks.map((t) => ({ ...t, ...titles.get(t.key) })) })), coordinator: shares }
}
