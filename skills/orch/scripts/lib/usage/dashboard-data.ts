// 로컬 대시보드(orch dashboard)의 탭마다 JSON 을 만든다(model-measurement 스펙 REQ8, REQ9). 계약은 docs/features/routing/model-measurement/design.md 의 「화면 API」 다.
// 로컬 기록을 읽기만 한다. 화면 서버가 스냅샷과 옛 PR 제목 조회를 맡는다.
//
// 저장소: ORCH_DASHBOARD_REPOS(줄로 나눈 경로)가 있으면 그것, 없으면 `orca repo list` 의 경로. 경로가 없으면 그 저장소는 "기록 없음" 이다.
//     orch 루트는 저장소마다 <주 checkout>/.orch 다. 서버를 띄운 저장소(home)만 그 셸의 ORCH_DIR 을 따른다.
// 기간: this-week(로컬 월요일 0시부터), last-week, 4-weeks, all. 끝난 작업은 머지나 닫힌 시각으로 넣고 진행 중인 작업은 늘 넣는다.
//     바로 앞 기간은 같은 길이의 앞 구간이고, all 이면 "앞 기간 없음" 이다.
// 진행 중인 작업: state/launched-workers 가운데 completion 이 none 이 아닌 dispatch. 같은 dispatch 가 실측 기록에 있으면(정리 전 머지) 빼서 두 번 나오지 않는다.
//     띄운 dispatch 가 이력에 없으면, 브랜치가 양쪽 다 있을 때만 아직 기록되지 않은 이력으로 묶는다.
//     resumed.from 은 이력에 있는 dispatch 가 나올 때까지 띄우기 기록을 따라간다. 그래도 없으면 같은 워크트리와 브랜치로 묶는다.
//     파일이 남아 있는 다른 dispatch 의 시각은 쓰지 않는다. 메인이 일을 넘겨받으면 dispatch 만 바뀐다.
//     토큰은 띄운 때부터 지금까지 세션 판독한다(lib/usage/session-tokens.ts).
// 빈 값은 {value: null, reason} 이다. 합계와 평균은 값이 있는 작업만으로 내고 빠진 수(missing)를 함께 낸다.
// 손상 줄: 실측 기록의 형식 오류 줄은 건너뛰고 저장소마다 corrupt 수로 낸다.
// 로컬 테스트 기록은 작업 브랜치가 같고 시각이 첫 dispatch 와 끝 사이인 줄을 그 작업 몫으로 더한다.
// 한도 멈춤 뒤 이어 받음: limit-stops 의 dispatch 가 작업에 있고 그 뒤 다른 후보 dispatch 가 있으면, 그 앞 dispatch 들의 비용이 더 든 비용이다.
//     멈춘 dispatch 가 띄우기 이력에 없으면 dispatch-links 로 기록에 있는 앞 dispatch 를 찾는다. 이력에 있는 dispatch 는 후속 지시일 수 있어 찾지 않는다.
//     지시서 없이 보낸 글의 연결(kind 가 message)은 따라가지 않는다. 이력을 못 읽으면 적힌 dispatch 만 남긴다.
// 모델 카드의 평균 비용: 그 모델이 쓴 비용의 합(다른 모델이 연 PR 의 몫 포함)을 그 모델이 연 PR 가운데 제 비용을 아는 수로 나눈다(스펙 DECISION5).
//     카드 안 작업 줄의 비용은 PR 전체 비용이다.
// 추천은 등록 저장소의 최초 배정과 종료 기록을 같은 시각으로 묶어 읽는다.
// 작업 줄의 reason: dispatch 가 띄울 때의 1등(recommended)과 다른 후보로 떴으면 그 dispatch 의 이유(지시서 worker.reason)를 보인다(스펙 REQ5).
import { existsSync, readFileSync, statSync } from "node:fs"
import { basename, resolve } from "node:path"
import { mainCheckout } from "../git.ts"
import { orcaJson } from "../orca.ts"
import { stateFile } from "../state-layout.ts"
import { real, textOf } from "../fs.ts"
import { dispatchWindow, launchNote, liveEvents, routingRecords, routingSettings, sumTokens } from "./routing-log.ts"
import type { RoutingRecord } from "./routing-log.schema.ts"
import { launchHistory } from "../launch/launch-history.ts"
import type { LaunchHistory } from "../launch/launch-history.schema.ts"
import { allLaunches } from "../launch/launched.ts"
import { dispatchLinks } from "../board/dispatch-links.ts"
import type { Launch } from "../launch/launched-workers.schema.ts"
import { combineCycles, isAccountCycle, readLimitCycles } from "./limit-cycles.ts"
import type { LimitCycle } from "./limit-cycles.schema.ts"
import { parseLimitStops } from "../../loop/steps/limit-stops.schema.ts"
import { parseLocalChecks, type LocalCheck } from "../../slot/local-checks.schema.ts"
import { factorForReading, readCodexFactor } from "./codex-token-factor.ts"
import { modelPrices } from "./model-prices.ts"
import { workAssignments } from "../launch/work-assignment.ts"
import type { WorkAssignment } from "../launch/work-assignments.schema.ts"
import { MODEL_TABLE, type ModelTable } from "../../core/model-table.ts"
import { modelRowIds, rowWorkers } from "../spec/selection.ts"
import { sessionUsage, type SessionUsage } from "./session-tokens.ts"
import { createCoordinatorReader, type CoordinatorTurns, type Turn } from "./coordinator-tokens.ts"
import type { SessionFileReader } from "./session-files.ts"
import { canonicalModel, parseModel, sameCandidate, sameWorker } from "../../core/model-names.ts"
import { dispatchCost, NO_PRICE, NO_TOKENS, recordCost, recordTokens, tokenCost, type Prices, type Tokens } from "../../core/task-cost.ts"
import {
  collectCandidateObservations,
  collectRoutingCohorts,
  executionCosts,
  median,
  mergeMinutes,
  mixedRecord,
  openerOf,
  severeOf,
  totalExecutionCost,
  workerCosts,
  workerOf,
  WINDOW_MS,
  type CohortCandidate,
  type Value,
  type Worker,
} from "../../core/routing-candidates.ts"
import { timeline } from "../../core/task-timeline.ts"
import { MIN_PRS, rankRoutingCohorts, workerName } from "../../core/routing-score.ts"
import { diagnose, type DiagTask } from "../../core/token-diagnosis.ts"

export const NO_RECORD = "기록 없음"
export const PERIODS = ["this-week", "last-week", "4-weeks", "all"] as const
export type Period = (typeof PERIODS)[number]
type Range = { from: number; until: number }
type Repo = { path: string; name: string; home: boolean; exists: boolean }
type Missing = { value: null; reason: string }
const DAY = 86400_000
const KEYS = ["input", "output", "cache_read", "cache_write"] as const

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
  if (period === "this-week") return { current: { from: week, until: now }, previous: { from: back(week, 7), until: back(now, 7) } }
  if (period === "last-week") return { current: { from: back(week, 7), until: week }, previous: { from: back(week, 14), until: back(week, 7) } }
  if (period === "4-weeks") return { current: { from: now - 28 * DAY, until: now }, previous: { from: now - 56 * DAY, until: now - 28 * DAY } }
  return { current: { from: -Infinity, until: now }, previous: null }
}

// 저장소마다 orch 루트를 고른다. home 만 그 셸의 ORCH_DIR 을 쓴다(머리 주석).
export function withRepoEnv<T>(home: boolean, fn: () => T): T {
  const saved = process.env.ORCH_DIR
  if (!home) delete process.env.ORCH_DIR
  try {
    return fn()
  } finally {
    if (saved === undefined) delete process.env.ORCH_DIR
    else process.env.ORCH_DIR = saved
  }
}

function inRepo<T>(repo: Repo, fn: () => T): T {
  return withRepoEnv(repo.home, fn)
}

type RepoLookup = Pick<Context, "memo"> & { deadline?: number }

function checkReadBudget(ctx?: RepoLookup) {
  if (ctx?.deadline !== undefined && Date.now() >= ctx.deadline) throw new Error("추천 자료를 읽을 시간이 남지 않았다")
}

export function listRepos(home: string | null, ctx?: RepoLookup, strict = false): Repo[] {
  const fixed = process.env.ORCH_DASHBOARD_REPOS
  let rows: Array<{ path: string; name: string }>
  if (fixed !== undefined)
    rows = fixed
      .split("\n")
      .map((s) => s.trim())
      .filter(Boolean)
      .map((p) => ({ path: p, name: basename(p) }))
  else {
    const left = ctx?.deadline === undefined ? 5_000 : Math.min(5_000, ctx.deadline - Date.now())
    if (left <= 0) throw new Error("저장소 목록을 읽을 시간이 남지 않았다")
    const got = orcaJson<{ repos?: Array<{ path?: unknown; displayName?: unknown }> }>(["repo", "list"], { timeoutMs: left })
    if (strict && (!got.ok || !Array.isArray(got.data.repos) || got.data.repos.some((repo) => typeof repo?.path !== "string" || !repo.path.trim()))) {
      throw new Error("등록 저장소 목록을 읽지 못했다")
    }
    rows =
      got.ok && Array.isArray(got.data.repos)
        ? got.data.repos.filter((r) => typeof r.path === "string").map((r) => ({ path: r.path as string, name: typeof r.displayName === "string" ? r.displayName : basename(r.path as string) }))
        : []
  }
  const homeReal = home ? real(home) : null
  const seen = new Set<string>()
  return rows.flatMap((r) => {
    checkReadBudget(ctx)
    if (strict && !statSync(r.path).isDirectory()) throw new Error(`등록 저장소 경로가 폴더가 아니다: ${r.path}`)
    const exists = existsSync(r.path)
    // 새 스냅샷에서 등록 목록을 다시 읽는다. 주 checkout 풀이는 기억한다.
    const path = exists ? remember(ctx?.memo, `checkout\t${r.path}`, Infinity, () => real(mainCheckout(r.path))) : resolve(r.path)
    if (seen.has(path)) return []
    seen.add(path)
    return [{ path, name: r.name, home: path === homeReal, exists }]
  })
}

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
  assignments?: Map<string, WorkAssignment>
}

// limit-stops 가 띄우기 이력에 없는 dispatch 를 가리키면, 기록에 있는 앞 dispatch 를 찾는다.
// 이력에 있는 dispatch 는 후속 지시일 수 있어 찾지 않는다. 지시서 없이 보낸 글의 연결은 같은 작업이 아니므로 찾지 않는다.
// 링크나 이력을 못 읽으면 적힌 값만 남긴다
function withOriginDispatches(repo: string, records: RoutingRecord[], stops: Set<string>, history: LaunchHistory[] | null): Set<string> {
  if (!stops.size || !history) return stops
  let links: { before: string; after: string; kind?: "message" }[]
  try {
    links = dispatchLinks(repo).links
  } catch {
    return stops
  }
  const known = new Set(records.flatMap((r) => r.dispatches.map((d) => d.dispatch)))
  const launched = new Set(history.map((h) => h.dispatch))
  const prev = new Map<string, string>()
  for (const { before, after, kind } of links) {
    if (kind === "message" || prev.has(after)) continue
    prev.set(after, before)
  }
  const found: string[] = []
  for (const stop of stops) {
    if (launched.has(stop)) continue
    let cur = stop
    const seen = new Set<string>()
    while (!known.has(cur) && !seen.has(cur)) {
      const before = prev.get(cur)
      if (!before) break
      seen.add(cur)
      cur = before
    }
    if (known.has(cur) && cur !== stop) found.push(cur)
  }
  for (const id of found) stops.add(id)
  return stops
}

// 이력에 없는 실행의 기준 줄. resumed.from 은 이력 줄이 나올 때까지 띄우기 기록을 따라간다.
// 그래도 없으면 같은 워크트리와 브랜치의 최근 줄이다. 브랜치가 한쪽이라도 없으면 묶지 않는다.
// 파일이 남아 있는 다른 실행의 시각은 가져가지 않는다
function historyAnchor(launch: Launch, history: LaunchHistory[], recorded: Set<string>, present: Set<string>, launches: Launch[]): LaunchHistory | undefined {
  const direct = history.find((h) => h.dispatch === launch.dispatch)
  if (direct) return direct
  if (launch.resumed?.from) {
    const byDispatch = new Map<string, Launch>()
    for (const item of launches) if (!byDispatch.has(item.dispatch)) byDispatch.set(item.dispatch, item)
    const seen = new Set<string>([launch.dispatch])
    let from: string | undefined = launch.resumed.from
    while (from && !seen.has(from)) {
      seen.add(from)
      const row = history.find((h) => h.dispatch === from && !recorded.has(h.dispatch))
      if (row) return row
      from = byDispatch.get(from)?.resumed?.from
    }
  }
  return history
    .filter(
      (h) =>
        h.worktree === launch.worktree &&
        !recorded.has(h.dispatch) &&
        !present.has(h.dispatch) &&
        !!launch.branch &&
        !!h.branch &&
        h.branch === launch.branch &&
        (!launch.work_id || !h.work_id || h.work_id === launch.work_id),
    )
    .reduce<LaunchHistory | undefined>((best, h) => (!best || Date.parse(h.at) > Date.parse(best.at) ? h : best), undefined)
}

function loadRepo(repo: Repo): RepoData {
  const empty: RepoData = { repo, records: [], corrupt: 0, active: [], checks: [], stops: new Set(), cycles: {}, factor: null, hasRecords: false }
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
      if (!prev || (prev.outcome !== "merged" && r.outcome === "merged")) byPr.set(key, r)
    }
    const records = [...byPr.values()]
    const recorded = new Set(records.flatMap((r) => r.dispatches.map((d) => d.dispatch)))
    let history: LaunchHistory[] | null = null
    try {
      history = launchHistory(repo.path)
    } catch {
      /* 이력을 못 읽으면 진행 중 작업도 띄운 기록만 보고, 한도 멈춤은 적힌 dispatch 만 남긴다 */
    }
    let launches: Launch[] = []
    try {
      launches = allLaunches(repo.path)
    } catch {
      /* 폴더를 못 읽으면 진행 중 작업이 없다 */
    }
    const open = launches.filter((l) => l.completion !== "none" && !recorded.has(l.dispatch))
    const present = new Set(open.map((l) => l.dispatch))
    const rowsOf = history ?? []
    const active = open.flatMap((l) => {
      const row = historyAnchor(l, rowsOf, recorded, present, launches)
      if (!row) return []
      const rows = rowsOf.filter((h) => h.worktree === l.worktree && Date.parse(h.at) <= Date.parse(row.at) && !recorded.has(h.dispatch) && !!l.branch && !!h.branch && h.branch === l.branch)
      return [{ launch: l, rows: rows.length ? rows : [row], at: row.at }]
    })
    // 같은 워크트리의 이어 띄우기는 가장 최근 dispatch 하나로 묶는다.
    // 기준 시각이 같으면 다른 열린 기록이 resumed.from 으로 가리키는 쪽을 빼고 사슬의 끝을 남긴다.
    const pointed = new Set(open.flatMap((l) => (l.resumed?.from ? [l.resumed.from] : [])))
    const latest = new Map<string, Active>()
    for (const item of active) {
      const prev = latest.get(item.launch.worktree)
      const newer = !prev || Date.parse(prev.at) < Date.parse(item.at)
      const chainEnd = !!prev && Date.parse(prev.at) === Date.parse(item.at) && pointed.has(prev.launch.dispatch) && !pointed.has(item.launch.dispatch)
      if (newer || chainEnd) latest.set(item.launch.worktree, item)
    }
    const factor = readCodexFactor(repo.path)?.factor ?? null
    let assignments: RepoData["assignments"]
    if (latest.size) {
      try {
        assignments = new Map(workAssignments(repo.path).map((assignment) => [assignment.work_id, assignment]))
      } catch {
        // 배정 기록을 못 읽어도 기존 작업 상세는 제공한다.
      }
    }
    return {
      repo,
      records,
      corrupt,
      active: [...latest.values()],
      checks: parseLocalChecks(textOf(stateFile(repo.path, "local-checks.jsonl")) ?? ""),
      stops: withOriginDispatches(repo.path, records, new Set(parseLimitStops(textOf(stateFile(repo.path, "limit-stops.jsonl")) ?? "").map((s) => s.dispatch)), history),
      cycles: readLimitCycles(repo.path),
      factor,
      hasRecords: records.length > 0 || active.length > 0,
      assignments,
    }
  })
}

const endOf = (r: RoutingRecord) => Date.parse(r.merged_at ?? r.closed_at ?? "")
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
  table?: ModelTable
  // 주 checkout 풀이와 진행 중 작업의 파일 판독은 서버에서 스냅샷 사이에 다시 쓴다.
  memo?: Map<string, { at: number; value: unknown }>
  readSessionFile?: SessionFileReader
  // 스냅샷마다 저장소별 코디네이터 판독을 한 번 모아 작업 목록과 진단에서 함께 쓴다.
  coordinatorTurns?: Map<string, CoordinatorTurns>
}
const LIVE_TOKEN_BUDGET_MS = 5_000
export const READING = "읽는 중"

function remember<T>(memo: Context["memo"], key: string, ttl: number, fn: () => T): T {
  const got = memo?.get(key)
  if (got && Date.now() - got.at < ttl) return got.value as T
  const value = fn()
  memo?.set(key, { at: Date.now(), value })
  return value
}

// 모든 등록 저장소를 한 번에 읽는다
export function snapshot(ctx: Context, data = listRepos(ctx.home, ctx).map(loadRepo)) {
  const repos = data.map((d) => d.repo)
  const cycles = Object.values(combineCycles(data.map((d) => d.cycles)))
  const factor = factorForReading(data.map((d) => d.factor))
  const readDispatches = new Map<LaunchHistory, RoutingRecord["dispatches"][number]>()
  const readActive = (deadline: number) => data.flatMap((d) => d.active.map((a) => activeRecord(d, a, ctx, deadline, readDispatches)))
  let activeRecords: ReturnType<typeof readActive> | undefined
  return {
    repos,
    data,
    cycles,
    factor,
    readActiveRecords(deadline = Date.now() + LIVE_TOKEN_BUDGET_MS) {
      // 읽은 실행 기록은 재사용하고, 건너뛴 기록은 이 스냅샷의 다음 요청에서 이어 읽는다.
      if (!activeRecords || (Date.now() < deadline && activeRecords.some((a) => a.pending))) {
        activeRecords = readActive(deadline)
      }
      return activeRecords
    },
    setActiveRecords(records: ReturnType<typeof readActive>) {
      activeRecords = records
    },
  }
}

type Snapshot = ReturnType<typeof snapshot>

// 진행 중인 작업을 기록 꼴로 만든다. 지금 닫혔다고 보고 지금까지 토큰을 dispatch 마다 읽는다.
function activeRecord(d: RepoData, a: Active, ctx: Context, deadline: number, readDispatches: Map<LaunchHistory, RoutingRecord["dispatches"][number]>) {
  const now = ctx.now
  const workId = a.launch.work_id ?? a.rows.find((row) => row.dispatch === a.launch.dispatch)?.work_id
  const assignment = workId ? d.assignments?.get(workId) : undefined
  const rows = a.rows.filter((row) => !workId || row.work_id === workId || assignment?.dispatches.includes(row.dispatch)).sort((x, y) => Date.parse(x.at) - Date.parse(y.at))
  let pending = false
  const dispatches = rows.map((row, i) => {
    const read = readDispatches.get(row)
    if (read) return read
    const agent = row.effective?.agent ?? row.agent ?? null
    const window = dispatchWindow(row, rows, now)
    let usage: SessionUsage | null = null
    const skipped = agent && Date.now() >= deadline
    if (skipped) pending = true
    else {
      try {
        usage = agent ? sessionUsage(agent, window, ctx.readSessionFile) : null
      } catch {
        usage = null
      }
    }
    const dispatch = {
      dispatch: row.dispatch,
      at: row.at,
      ...routingSettings(row),
      experiment: null,
      row: row.row ?? null,
      retry_of: row.retry_of ?? null,
      opened_pr: i === 0,
      tokens: usage?.tokens ?? null,
      ...(usage ? { models: usage.models, model_tokens: usage.model_tokens } : {}),
      account: row.account ?? null,
      ...launchNote(row),
    }
    if (!skipped) readDispatches.set(row, dispatch)
    return dispatch
  })
  const read = dispatches.flatMap((x) => (x.tokens ? [x.tokens] : []))
  const all = read.length === dispatches.length ? sumTokens(read) : null
  const record = {
    version: 1,
    recorded_at: new Date(now).toISOString(),
    pr: 0,
    repo: d.repo.name,
    branch: a.launch.branch ?? "",
    merged_at: null,
    closed_at: new Date(now).toISOString(),
    outcome: "closed",
    dispatches,
    ...(workId ? { work_id: workId } : {}),
    ...(assignment?.allocation ? { allocation: assignment.allocation } : {}),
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
    tokens_source: all ? "session" : "unavailable",
  } as unknown as RoutingRecord & { closed_at: string }
  return { repo: d.repo.path, active: a, pending, record }
}

function pick(s: Snapshot, repo: string): RepoData[] {
  return repo === "all" ? s.data : s.data.filter((d) => d.repo.path === repo)
}

export function reposJson(s: Snapshot) {
  return s.data.map((d) => ({ path: d.repo.path, name: d.repo.name, has_records: d.hasRecords, status: d.hasRecords ? null : NO_RECORD, corrupt: d.corrupt }))
}

function minutesOf(r: RoutingRecord): Value {
  return mergeMinutes(r)
}

export function overviewJson(s: Snapshot, ctx: Context, repo: string, period: Period) {
  const { current, previous } = periodRange(period, ctx.now)
  const pickRecords = (range: Range) => pick(s, repo).flatMap((d) => d.records.filter((r) => within(endOf(r), range)))
  const records = pickRecords(current)
  const merged = records.filter((r) => r.outcome === "merged")
  const costs = records.map((r) => recordCost(r, s.factor, ctx.prices))
  const cost = sumValues(costs)
  const mergedCosts = sumValues(merged.map((r) => recordCost(r, s.factor, ctx.prices)))
  const med = (list: RoutingRecord[]) =>
    median(
      list
        .filter((r) => r.outcome === "merged")
        .map(minutesOf)
        .flatMap((v) => (v.value === null ? [] : [v.value])),
    )
  const now = med(records)
  const before = previous ? med(pickRecords(previous)) : null
  const tokens = addTokens(records.map((r) => recordTokens(r, s.factor)))
  const totalTokens = KEYS.reduce((a, k) => a + (tokens.tokens[k] ?? 0), 0)
  // 한도가 일찍 초기화되면 끝나지 않은 옛 주기가 새 주기와 함께 남는다. 계정의 한도마다 마지막에 읽은 주기만 지금 값이다
  const newest = new Map<string, LimitCycle>()
  for (const c of s.cycles) {
    if (!isAccountCycle(c)) continue
    const key = [c.provider, c.account, c.limit].join("\t")
    const old = newest.get(key)
    if (!old || c.last_at > old.last_at || (c.last_at === old.last_at && c.resets_at > old.resets_at)) newest.set(key, c)
  }
  const limits = [...newest.values()]
    .filter((c) => Date.parse(c.resets_at) > ctx.now)
    .map((c) => ({ provider: c.provider, account: c.account, label: c.label, used_pct: c.max_used, resets_at: c.resets_at }))
    .sort((a, b) => a.provider.localeCompare(b.provider) || a.account.localeCompare(b.account))
  // 한도 기록이 있었던 제공자 가운데 지금 보일 한도가 없는 것. 화면의 한도 카드는 사용률 숫자가 있어야 그려 이름은 limits_note 에 적는다
  const unread = [...new Set(s.cycles.map((c) => c.provider))].filter((p) => !limits.some((l) => l.provider === p)).sort()
  const scope = "사용 한도는 계정 전체 값이라 저장소 고르기와 상관없이 같다."
  return {
    merged_prs: merged.length,
    cost_total: cost.value === null ? { ...missing(cost.reason!), missing: cost.missing } : { value: cost.value, missing: cost.missing },
    cost_per_pr:
      mergedCosts.value === null
        ? { ...missing(merged.length ? mergedCosts.reason! : "머지 없음"), missing: mergedCosts.missing }
        : { value: mergedCosts.value / (merged.length - mergedCosts.missing), missing: mergedCosts.missing },
    merge_minutes_median: now === null ? missing(NO_RECORD) : { value: now },
    merge_minutes_previous: previous === null ? missing("앞 기간 없음") : before === null ? missing(NO_RECORD) : { value: before },
    limits: limits.length ? limits : missing("한도 모름"),
    // 보일 한도가 하나도 없으면 limits 가 이미 "한도 모름" 이라 다시 적지 않는다
    limits_note: limits.length && unread.length ? `한도 모름: ${unread.join(", ")}. ${scope}` : scope,
    cache_read_ratio: totalTokens ? { value: (tokens.tokens.cache_read ?? 0) / totalTokens, missing: tokens.missing } : { ...missing(NO_TOKENS), missing: tokens.missing },
  }
}

type RecommendationContext = Pick<Context, "now" | "home" | "prices" | "table" | "memo"> & RepoLookup

export function recommendationSnapshot(ctx: RecommendationContext) {
  const data = listRepos(ctx.home, ctx, true).map((repo) =>
    inRepo(repo, () => {
      checkReadBudget(ctx)
      const records = routingRecords(repo.path)
      if (records.some((r) => typeof r.repo !== "string" || !Array.isArray(r.dispatches) || !r.dispatches.length)) {
        throw new Error(`종료 PR 기록 형식 오류: ${repo.name}`)
      }
      checkReadBudget(ctx)
      const assignments = workAssignments(repo.path)
      checkReadBudget(ctx)
      const factor = readCodexFactor(repo.path)?.factor ?? null
      return { records, assignments, factor }
    }),
  )
  checkReadBudget(ctx)
  return {
    records: data.flatMap((d) => d.records),
    assignments: data.flatMap((d) => d.assignments),
    factor: factorForReading(data.map((d) => d.factor)),
  }
}

export function recommendation(s: ReturnType<typeof recommendationSnapshot>, ctx: RecommendationContext, row: string | null) {
  const table = ctx.table ?? MODEL_TABLE
  const rows = modelRowIds(table)
  const chosen = row === null ? (rows[0] ?? null) : rows.includes(row) ? row : null
  if (chosen === null) {
    return { rows, row: null, period: { from: ctx.now - WINDOW_MS, until: ctx.now }, size_weights: null, candidates: [], recommendations: [], top: null }
  }
  const workers = [...rowWorkers(table, chosen)]
  const values = collectRoutingCohorts(s.records, s.assignments, workers, chosen, { now: ctx.now, prices: ctx.prices, factor: s.factor })
  const ranked = rankRoutingCohorts(values)
  return { rows, ...ranked, top: ranked.recommendations[0] ?? null }
}

export function candidatesJson(s: ReturnType<typeof recommendationSnapshot>, ctx: RecommendationContext, row: string | null) {
  const got = recommendation(s, ctx, row || null)
  const fallback = got.row === null && got.rows.length ? recommendation(s, ctx, null) : got
  return {
    ...fallback,
    note: "등록 저장소의 최근 4주 기록으로 비교해요. 모든 후보에 같은 입력 크기 비중을 적용해요.",
  }
}

export function topFor(home: string, row: string, opts: { budgetMs?: number; table?: ModelTable } = {}): Worker[] {
  const now = Date.now()
  try {
    const deadline = now + (opts.budgetMs ?? 5_000)
    checkReadBudget({ deadline })
    const ctx: RecommendationContext = { now, deadline, prices: modelPrices(), home, table: opts.table }
    const s = recommendationSnapshot(ctx)
    const got = recommendation(s, ctx, row)
    checkReadBudget(ctx)
    return got.recommendations.map(({ agent, model, effort }) => ({ agent, model, effort }))
  } catch {
    return []
  }
}

// 띄울 때의 1등과 다른 후보로 뜬 dispatch 의 이유. 머리 주석의 「작업 줄의 reason」
export function reasonOf(dispatches: RoutingRecord["dispatches"]): string | null {
  const notes = dispatches.flatMap((d) => {
    const rec = (d as { recommended?: Worker | null }).recommended
    const why = (d as { reason?: string | null }).reason
    if (!rec || sameCandidate(workerOf(d), rec)) return []
    return [`${why ?? "이유 없음"} (띄울 때 1등: ${workerName(rec)})`]
  })
  return notes.length ? notes.join("; ") : null
}

function modelsOf(dispatches: RoutingRecord["dispatches"]): string[] {
  const out: string[] = []
  for (const d of [...dispatches].sort((a, b) => Date.parse(a.at) - Date.parse(b.at))) {
    const w = workerOf(d)
    const name = [w.agent, w.model, w.effort].filter(Boolean).join(" ")
    if (out.at(-1) !== name) out.push(name)
  }
  return out
}

const titleText = (title: unknown) => (typeof title === "string" ? title.trim() || null : null)

function taskRow(s: Snapshot, ctx: Context, d: RepoData, r: RoutingRecord, status: string, minutes: Value, cost: Value = recordCost(r, s.factor, ctx.prices)) {
  const tokens = recordTokens(r, s.factor)
  const prTitle = titleText(r.pr_title)
  return {
    key: String(r.pr),
    repo: d.repo.path,
    repo_name: d.repo.name,
    title: prTitle ?? (r.branch || `PR ${r.pr}`),
    pr_title: prTitle,
    branch: r.branch,
    pr: typeof r.pr === "number" && r.pr > 0 ? r.pr : null,
    models: modelsOf(r.dispatches),
    status,
    minutes,
    tokens: tokens ?? missing(NO_TOKENS),
    cost,
    reason: reasonOf(r.dispatches),
  }
}

export function readCoordinatorTurns(ctx: Context, repo: Repo, deadline: number): CoordinatorTurns {
  if (!repo.exists) return { reason: NO_RECORD }
  let got = ctx.coordinatorTurns?.get(repo.path)
  if (!got) {
    if (Date.now() >= deadline) return { reason: READING }
    got = ctx.coordinator.turns(repo.path, 0, ctx.now, deadline)
    if (!("reason" in got) || got.reason !== READING) ctx.coordinatorTurns?.set(repo.path, got)
  }
  return got
}

type PricedBucket = { model: string | null; amounts: Tokens }

function addPositive(buckets: PricedBucket[], model: string | null, delta: Tokens): void {
  const amounts: Tokens = { input: 0, output: 0, cache_read: 0, cache_write: 0 }
  let any = false
  for (const key of KEYS) {
    const n = delta[key] ?? 0
    if (n > 0) {
      amounts[key] = n
      any = true
    }
  }
  if (any) buckets.push({ model, amounts })
}

function subtractNegative(buckets: PricedBucket[], delta: Tokens): void {
  for (const key of KEYS) {
    let left = delta[key] ?? 0
    if (left >= 0) continue
    left = -left
    for (let i = buckets.length - 1; i >= 0 && left > 0; i--) {
      const have = buckets[i].amounts[key] ?? 0
      const take = Math.min(have, left)
      buckets[i].amounts[key] = have - take
      left -= take
    }
  }
}

// 화면의 토큰 합은 증분을 그대로 더한 값이다. 비용만 세션 안에서 최근 증분부터 음수를 빼고, 남은 음수는 0 으로 자른다
function coordinatorSessionCost(turns: Turn[], prices: Prices): number {
  const groups = new Map<string, Turn[]>()
  let solo = 0
  for (const turn of turns) {
    const key = turn.session ?? `solo-${solo++}`
    const list = groups.get(key)
    if (list) list.push(turn)
    else groups.set(key, [turn])
  }
  const byModel = new Map<string, Tokens>()
  for (const list of groups.values()) {
    const buckets: PricedBucket[] = []
    for (const turn of [...list].sort((a, b) => a.at - b.at)) {
      addPositive(buckets, canonicalModel(turn.model), turn.tokens)
      subtractNegative(buckets, turn.tokens)
    }
    for (const bucket of buckets) {
      const key = bucket.model ?? ""
      const total = byModel.get(key) ?? { input: 0, output: 0, cache_read: 0, cache_write: 0 }
      for (const k of KEYS) total[k] = (total[k] ?? 0) + (bucket.amounts[k] ?? 0)
      byModel.set(key, total)
    }
  }
  let cost = 0
  for (const [key, sum] of byModel) {
    const priced = tokenCost(sum, key || null, prices)
    if (priced.value !== null) cost += priced.value
  }
  return cost
}

function coordinatorPart(ctx: Context, d: RepoData, range: Range, deadline: number) {
  const got = readCoordinatorTurns(ctx, d.repo, deadline)
  if ("reason" in got) return { status: got.reason, turns: 0, tokens: missing(got.reason), cost: missing(got.reason), unread: 0 }
  const turns = got.turns.filter((t) => within(t.at, range))
  const tokens = addTokens(turns.map((t: Turn) => t.tokens)).tokens
  let noPrice = 0
  for (const t of turns) {
    const turnCost = tokenCost(t.tokens, canonicalModel(t.model), ctx.prices)
    if (turnCost.value === null && turnCost.reason === NO_PRICE) noPrice++
  }
  const cost = coordinatorSessionCost(turns, ctx.prices)
  // 단가를 아는 턴이 하나도 없으면 0 이 아니라 "단가 없음" 이다. missing 은 단가 없는 턴 수다
  const priced = turns.length - noPrice
  return { status: null, turns: turns.length, tokens, cost: turns.length && !priced ? missing(NO_PRICE) : { value: cost, missing_turns: noPrice }, unread: got.unread ?? 0 }
}

function specTitle(a: Active): string | null {
  const title = a.rows.map((row) => titleText(row.title)).find(Boolean)
  if (title) return title
  if (a.launch.spec) {
    try {
      return titleText(/^#\s+(.+)$/m.exec(readFileSync(a.launch.spec, "utf8"))?.[1])
    } catch {
      return null
    }
  }
  return null
}

function activeTask(s: Snapshot, ctx: Context, d: RepoData, a: ReturnType<Snapshot["readActiveRecords"]>[number]) {
  return {
    ...taskRow(s, ctx, d, a.record, "진행 중", { value: Math.max(0, (ctx.now - Date.parse(a.record.dispatches[0]?.at ?? "")) / 60_000) }),
    ...(a.pending ? { tokens: missing(READING), cost: missing(READING) } : {}),
    key: a.active.launch.dispatch,
    title: specTitle(a.active) ?? (a.active.launch.branch || a.active.launch.task || a.active.launch.dispatch),
  }
}

export function tasksJson(s: Snapshot, ctx: Context, repo: string, period: Period, deadline = Date.now() + LIVE_TOKEN_BUDGET_MS) {
  const { current } = periodRange(period, ctx.now)
  const activeRecords = s.readActiveRecords(deadline)
  return pick(s, repo).map((d) => {
    const active = activeRecords.filter((a) => a.repo === d.repo.path).map((a) => activeTask(s, ctx, d, a))
    const done = d.records
      .filter((r) => within(endOf(r), current))
      .sort((a, b) => endOf(b) - endOf(a))
      .map((r) => taskRow(s, ctx, d, r, r.outcome === "merged" ? "머지" : "닫힘", minutesOf(r)))
    const cost = sumValues(done.map((t) => t.cost))
    const tokens = addTokens(done.map((t) => ("value" in t.tokens ? null : (t.tokens as Tokens))))
    const med = median(done.filter((t) => t.status === "머지").flatMap((t) => (t.minutes.value === null ? [] : [t.minutes.value])))
    const part = coordinatorPart(ctx, d, { from: Math.max(current.from, 0), until: current.until }, deadline)
    const coordinator = { status: part.status, turns: part.turns, tokens: part.tokens, cost: part.cost }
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
  return groups.some((g) => g.coordinator.status === READING || g.active.some((t) => "reason" in t.tokens && t.tokens.reason === READING))
}

const workerKey = (worker: Worker) => JSON.stringify([worker.agent, worker.model, worker.effort])

function shortWorkerName({ model, effort }: Worker, current: Set<string>) {
  if (!model) return "모델 기록 없음"
  const parsed = parseModel(model)
  const generation = parsed?.generation?.join(".")
  let name = model
  if (parsed?.provider === "claude") name = [parsed.family[0].toUpperCase() + parsed.family.slice(1), generation].filter(Boolean).join(" ")
  if (parsed?.provider === "codex") name = ["Codex", parsed.family, current.has(model) ? null : generation].filter(Boolean).join(" ")
  if (/^grok-\d/.test(model)) name = current.has(model) ? "Grok" : model.replace("grok-", "Grok ")
  return [name, effort].filter(Boolean).join(" ")
}

export function taskCardsJson(s: Snapshot, ctx: Context, repo: string, period: Period, rowFilter: string | null, deadline = Date.now() + LIVE_TOKEN_BUDGET_MS) {
  const row = rowFilter && rowFilter !== "all" ? rowFilter : null
  const { current } = periodRange(period, ctx.now)
  const repos = new Map(pick(s, repo).map((d) => [d.repo.path, d]))
  const done = [...repos.values()].flatMap((d) => d.records.filter((r) => within(endOf(r), current)).map((r) => ({ d, r })))
  done.sort((a, b) => endOf(b.r) - endOf(a.r))
  const running = s.readActiveRecords(deadline).filter((a) => repos.has(a.repo))
  const rows = [...new Set([...done.map(({ r }) => r.task_row), ...running.map(({ record }) => record.task_row)].filter((id): id is string => !!id))].sort()
  const currentModels = new Set((ctx.table ?? MODEL_TABLE).rows.flatMap(({ candidates }) => candidates.flatMap((w) => canonicalModel(w.model) ?? [])))
  const opts = { prices: ctx.prices, factor: s.factor }
  const groups = new Map<
    string,
    {
      worker: Worker
      tasks: Array<ReturnType<typeof taskRow> & { input_size: string | null; row: string | null; ended_at: string }>
      active_count: number
      cohorts: Array<{ row: string | null; by_size: CohortCandidate["by_size"]; insufficient_metrics: Record<string, string[]> }>
    }
  >()
  const cardFor = (worker: Worker) => {
    const key = workerKey(worker)
    let group = groups.get(key)
    if (!group) {
      group = { worker, tasks: [], active_count: 0, cohorts: [] }
      groups.set(key, group)
    }
    return group
  }
  // 토큰을 쓴 모델마다의 비용. 다른 모델이 연 PR 에서 쓴 몫도 그 모델에 더한다
  const ownCosts = new Map<string, { total: number; opened: Value[] }>()
  const byRow = new Map<string | null, RoutingRecord[]>()
  // 모델이 섞인 PR 은 모델 카드의 비교에서 뺀다
  let excludedMixed = 0
  for (const { d, r } of done) {
    const kind = r.task_row || null
    if (row && row !== kind) continue
    if (mixedRecord(r)) {
      excludedMixed++
      continue
    }
    const opener = openerOf(r)
    if (!opener) continue
    const cost = totalExecutionCost(r, executionCosts(r, opts))
    cardFor(workerOf(opener)).tasks.push({
      ...taskRow(s, ctx, d, r, r.outcome === "merged" ? "머지" : "닫힘", minutesOf(r), cost),
      input_size: r.input_size?.bucket ?? null,
      row: kind,
      ended_at: new Date(endOf(r)).toISOString(),
    })
    for (const share of workerCosts(r, opts)) {
      const key = workerKey(share.worker)
      const own = ownCosts.get(key) ?? { total: 0, opened: [] }
      own.total += share.cost.value ?? 0
      if (share.opened) own.opened.push(share.cost)
      ownCosts.set(key, own)
    }
    const batch = byRow.get(kind) ?? []
    // 같은 이름의 별도 저장소에 같은 PR 번호가 있을 수 있다.
    batch.push({ ...r, repo: d.repo.path })
    byRow.set(kind, batch)
  }
  const active = running
    .filter(({ record }) => !row || record.task_row === row)
    .map((a) => {
      const dispatch = a.record.dispatches.at(-1)
      const worker = dispatch ? workerOf(dispatch) : { agent: null, model: null, effort: null }
      cardFor(worker).active_count++
      const task = activeTask(s, ctx, repos.get(a.repo)!, a)
      const cost = a.pending ? task.cost : totalExecutionCost(a.record, executionCosts(a.record, opts))
      return { ...task, cost, worker, model_name: shortWorkerName(worker, currentModels), row: a.record.task_row || null }
    })
  for (const [kind, records] of byRow) {
    for (const candidate of collectCandidateObservations(records, [], opts)) {
      const group = groups.get(workerKey(candidate))
      if (!group) continue
      const insufficientMetrics = Object.fromEntries(
        Object.entries(candidate.by_size).map(([size, cohort]) => [
          size,
          Object.entries(cohort).flatMap(([name, metric]) => (typeof metric === "object" && "observed" in metric && metric.observed < MIN_PRS ? [name] : [])),
        ]),
      )
      group.cohorts.push({ row: kind, by_size: candidate.by_size, insufficient_metrics: insufficientMetrics })
    }
  }
  const cards = [...groups].map(([key, group]) => {
    const own = ownCosts.get(key) ?? { total: 0, opened: [] }
    const opened = sumValues(own.opened)
    const costObserved = own.opened.length - opened.missing
    return {
      ...group,
      key,
      name: shortWorkerName(group.worker, currentModels),
      done_count: group.tasks.length,
      cost_observed: costObserved,
      cost_missing: opened.missing,
      average_cost: opened.value === null ? missing(opened.reason!) : { value: own.total / costObserved },
      insufficient: costObserved < MIN_PRS,
    }
  })
  cards.sort(
    (a, b) => Number(a.insufficient) - Number(b.insufficient) || (a.average_cost.value ?? Infinity) - (b.average_cost.value ?? Infinity) || a.name.localeCompare(b.name) || a.key.localeCompare(b.key),
  )
  const corrupt = [...repos.values()].filter((d) => d.corrupt).map((d) => ({ name: d.repo.name, count: d.corrupt }))
  return { scope: { repo, period, row, rows, min_observations: MIN_PRS }, cards, active, corrupt, excluded_mixed: excludedMixed }
}

function taskExecutions(record: RoutingRecord, s: Snapshot, ctx: Context, pending = false) {
  return executionCosts(record, { factor: s.factor, prices: ctx.prices }).map(({ dispatch, cost }) => {
    const details = record.dispatches.find((entry) => entry === dispatch)
    return {
      dispatch: dispatch.dispatch,
      worker: workerOf(dispatch),
      cost: pending && cost.value === null && cost.reason === NO_TOKENS ? missing(READING) : cost,
      reason: details?.reason ?? null,
      ...(details?.selection_changes ? { selection_changes: details.selection_changes } : {}),
    }
  })
}

// `GET /api/tasks/log?repo=<저장소>&key=<작업 카드의 키>` 의 응답. 처리 단계(steps)와 함께 최초 배정(allocation)과 시도별 배정 변경 사유(executions[].selection_changes)를 담아,
// 최초 선택과 실제 모델과 비용을 한 상세에서 비교하게 한다. 진행 중이면 최초 배정 파일을, 끝났으면 종료 PR 에 복사한 값을 읽는다. 배정과 사유는 기록이 있을 때만 넣는다
export function taskLogJson(s: Snapshot, repo: string, key: string, ctx?: Context, deadline?: number) {
  const d = s.data.find((x) => x.repo.path === repo)
  if (!d) return null
  const record = d.records.find((r) => String(r.pr) === key)
  if (record) {
    const steps = timeline(record)
    if (!ctx) return { steps }
    const executions = taskExecutions(record, s, ctx)
    const cost = totalExecutionCost(record, executionCosts(record, { factor: s.factor, prices: ctx.prices }))
    const first = record.first_review ? [{ source: record.first_review_source ?? "출처 미기록", at: record.first_review_at ?? null, counts: record.first_review }] : []
    const reviews = record.review_observations?.length
      ? record.review_observations
      : (record.first_reviews?.length ? record.first_reviews : first).map((review) => ({
          ...review,
          provider: null,
          relation: "unknown" as const,
        }))
    return {
      steps,
      status: record.outcome,
      ...(record.allocation ? { allocation: record.allocation } : {}),
      input_size: record.input_size ?? null,
      size: record.size ?? null,
      cost,
      tokens: recordTokens(record, s.factor) ?? missing(NO_TOKENS),
      executions,
      reason: reasonOf(record.dispatches),
      reviews,
      follow_up: record.follow_up ?? null,
      exclusions: [
        ...(!record.input_size?.bucket ? ["입력 크기 미기록"] : []),
        ...(cost.value === null ? [cost.reason] : []),
        ...(record.outcome === "closed" ? ["닫힌 PR은 머지 기준 지표에서 제외"] : []),
        ...(record.outcome === "merged" && mergeMinutes(record).value === null ? ["머지 시간 미기록"] : []),
        ...(record.ci_failures == null ? ["CI 실패 횟수 미기록"] : []),
        ...(record.redispatched == null ? ["재실행 여부 미기록"] : []),
        ...(record.human_questions == null ? ["사용자 질문 수 미기록"] : []),
        ...(severeOf(record.first_review) === null ? ["심각 리뷰 지적 수 미기록"] : []),
        ...(record.outcome === "merged" && record.follow_up?.state !== "complete"
          ? [`재수정 ${record.follow_up?.state === "observing" ? "관찰 중" : record.follow_up?.state === "unavailable" ? "조회 불가" : "미기록"}`]
          : []),
      ],
    }
  }
  const active = s.readActiveRecords(deadline).find((a) => a.repo === repo && a.active.launch.dispatch === key)
  if (!active) return null
  const events = inRepo(d.repo, () => liveEvents(active.active.rows, undefined, d.repo.path))
  const steps = timeline({ ...active.record, closed_at: null, merged_at: null, events })
  return ctx
    ? {
        steps,
        status: "active",
        ...(active.record.allocation ? { allocation: active.record.allocation } : {}),
        tokens: recordTokens(active.record, s.factor) ?? missing(active.pending ? READING : NO_TOKENS),
        executions: taskExecutions(active.record, s, ctx, active.pending),
        reason: reasonOf(active.record.dispatches),
      }
    : { steps }
}

export function diagnosisJson(s: Snapshot, ctx: Context, repo: string, period: Period, deadline = Date.now() + 10_000) {
  const { current } = periodRange(period, ctx.now)
  const tasks: DiagTask[] = []
  const shares: Array<{ repo: string; name: string; share: Value; coordinator_tokens: number | null; task_tokens: Value }> = []
  for (const d of pick(s, repo)) {
    let taskTokens = 0
    let counted = 0
    let unread = 0
    for (const r of d.records.filter((x) => within(endOf(x), current))) {
      const tokens = recordTokens(r, s.factor)
      if (tokens) {
        taskTokens += KEYS.reduce((a, k) => a + (tokens[k] ?? 0), 0)
        counted++
      } else unread++
      const cost = recordCost(r, s.factor, ctx.prices)
      const sorted = [...r.dispatches].sort((a, b) => Date.parse(a.at) - Date.parse(b.at))
      const opener = sorted.find((x) => x.opened_pr) ?? sorted[0]
      const start = Date.parse(sorted[0]?.at ?? ""),
        end = endOf(r)
      const checks = d.checks.filter((c) => c.branch === r.branch && Date.parse(c.at) >= start && Date.parse(c.at) <= end)
      const stopped = sorted.findIndex((x) => d.stops.has(x.dispatch))
      let handoff: number | null | undefined
      if (stopped >= 0 && sorted.slice(stopped + 1).some((x) => !sameWorker(workerOf(x), workerOf(sorted[stopped])))) {
        const before = sorted.slice(0, stopped + 1).map((x) => dispatchCost(x, workerOf(x).model, ctx.prices))
        handoff = before.every((c) => c.value !== null) ? before.reduce((a, c) => a + c.value!, 0) : null
      }
      const rate = ctx.prices.get(canonicalModel(workerOf(opener ?? sorted[0]).model) ?? "")?.cache_read
      tasks.push({
        key: `${d.repo.path}#${r.pr}`,
        cache_read: tokens?.cache_read ?? null,
        cache_read_rate: typeof rate === "number" ? rate : null,
        cost: cost.value,
        local_test_sec: checks.length ? checks.reduce((a, c) => a + (c.ran_sec ?? 0), 0) : null,
        review_rounds: r.review_rounds ?? null,
        handoff_cost: handoff,
      })
    }
    const c = coordinatorPart(ctx, d, { from: Math.max(current.from, 0), until: current.until }, deadline)
    // 비율의 분자는 음수 증분을 0 으로 자른다. 작업 목록의 토큰 합은 증분 그대로다
    const coordinatorTokens = "value" in c.tokens ? null : KEYS.reduce((a, k) => a + Math.max(0, (c.tokens as Tokens)[k] ?? 0), 0)
    const missed = unread + (coordinatorTokens === null ? 0 : c.unread)
    shares.push({
      repo: d.repo.path,
      name: d.repo.name,
      coordinator_tokens: coordinatorTokens,
      // PR 토큰을 하나도 못 읽었으면 0 으로 세지 않는다. 0 으로 세면 코디네이터 비율이 100% 가 된다
      task_tokens: unread && !counted ? { ...missing(NO_TOKENS), missing: unread } : { value: taskTokens, missing: unread },
      share:
        coordinatorTokens === null
          ? missing(c.status ?? NO_RECORD)
          : (unread && !counted) || !(coordinatorTokens + taskTokens)
            ? { ...missing(NO_TOKENS), missing: missed }
            : { value: coordinatorTokens / (coordinatorTokens + taskTokens), missing: missed },
    })
  }
  const titles = new Map<string, { repo: string; title: string; pr: number }>(
    s.data.flatMap((d) => d.records.map((r) => [`${d.repo.path}#${r.pr}`, { repo: d.repo.name, title: r.branch, pr: r.pr }] as [string, { repo: string; title: string; pr: number }])),
  )
  return { patterns: diagnose(tasks).map((p) => ({ ...p, tasks: p.tasks.map((t) => ({ ...t, ...titles.get(t.key) })) })), coordinator: shares }
}
