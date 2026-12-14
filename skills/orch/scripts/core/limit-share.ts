// 작업마다 주간 한도 가운데 쓴 비율(smart-routing 스펙 REQ5, DECISION14, DECISION28). 계약은 docs/features/smart-routing/design.md 의 「한도 비율 계산」 이다.
//
// 주기: 한도 주기 기록(lib/usage/limit-cycles.ts)의 항목 하나. 비율에 쓰는 창은 Claude 의 `주간`, Codex 기본 한도의 `codex 주간`,
//     Grok 이 준 주기(`주간`, `월간`)다. 모델 전용 창은 기록만 하고 쓰지 않는다(isRatioCycle).
//     주기마다 늘어난 % 는 그 주기의 max_used 다. 주기는 초기화 직후 0 에서 시작하기 때문이다.
// 조각: 작업의 비용을 주기에 넣는 단위. 시각 at 이 든 주기(앞 주기의 초기화 뒤부터 이 주기의 초기화까지. 앞 주기 기록이 없으면 한 주기 길이)에 넣는다.
//     dispatch 의 segments 가 있으면 조각마다, 없으면 dispatch 가 끝난 때 dispatch 토큰 전체, dispatch 토큰도 없는 옛 기록은 PR 을 연 dispatch 에 PR 토큰 전체다.
//     계정은 dispatch 의 account 에서 시작해 accounts(이어 띄우기로 바뀐 시각) 를 따른다.
//     계정 id 가 없는 옛 조각은 그 주기에 기록된 같은 제공자 계정이 하나일 때만 그 계정으로 본다. 둘 이상이거나 주기 기록이 없으면 "한도 모름" 이다.
// 나누기: 주기 안 모든 작업 조각의 비용 합으로 주기의 max_used 를 나눠 조각마다 몫을 정한다. 작업의 비율은 조각 몫의 합이다.
//     조각 하나라도 비용을 모르면(단가 없음, 토큰 기록 없음) 작업 비율은 그 이유로 비고, 그 조각은 주기 합에서 빠진다.
//     비용이 0 인 조각은 주기를 찾지 못해도 "한도 모름" 으로 만들지 않는다.
//     코디네이터 세션이 쓴 몫도 주기 증가 % 에 들어 있어 작업들에 나뉘어 얹힌다. 그래서 값이 조금 크게 나온다(COORDINATOR_NOTE).
import { canonicalModel } from './model-names.ts'
import { NO_PRICE, NO_TOKENS, recordTokens, tokenCost, type Prices, type Tokens } from './task-cost.ts'

export const LIMIT_UNKNOWN = '한도 모름'
export const COORDINATOR_NOTE = '한도 비율에는 코디네이터 세션이 쓴 몫도 작업들에 나뉘어 얹혀 조금 크게 나온다'
export type Cycle = { provider: string; account: string; limit: string; label: string; max_used: number; resets_at: string }
export type Share = { value: number } | { value: null; reason: typeof LIMIT_UNKNOWN | typeof NO_PRICE | typeof NO_TOKENS }

const DAY = 86400_000
// 앞 주기 기록이 없을 때 쓰는 주기 길이. 월간은 결제 기간이 28~31일이라 가장 긴 31일로 잡는다
const PERIOD: Record<string, number> = { 주간: 7 * DAY, 월간: 31 * DAY, 일간: DAY }

export function isRatioCycle(c: { provider: string; limit: string; label: string }): boolean {
  if (c.provider === 'claude') return c.limit === '주간'
  if (c.provider === 'codex') return c.limit === 'codex 주간'
  if (c.provider === 'grok') return c.label === '주간' || c.label === '월간'
  return false
}

// dispatch 기간을 이 제공자 비율 주기의 초기화 시각에서 나눌 곳
export function resetCuts(cycles: Cycle[], provider: string, from: number, until: number): number[] {
  return [
    ...new Set(
      cycles
        .filter((c) => c.provider === provider && isRatioCycle(c))
        .map((c) => Date.parse(c.resets_at))
        .filter((t) => t > from && t < until),
    ),
  ].sort((a, b) => a - b)
}

type Dispatch = {
  dispatch: string
  at: string
  agent?: string | null
  opened_pr?: boolean
  effective?: { agent?: string | null; model?: string | null } | null
  model?: string | null
  tokens?: Tokens | null
  account?: string | null
  accounts?: Array<{ at: string; account: string }> | null
  segments?: Array<{ from: string; until: string; tokens: Tokens | null }> | null
}
export type ShareRecord = {
  repo: string
  pr: number
  merged_at: string | null
  closed_at: string | null
  tokens?: Tokens | null
  tokens_source?: string | null
  tokens_reader?: number | null
  dispatches: Dispatch[]
}
type Piece = { task: string; dispatch: string; provider: string | null; account: string | null; at: number; cost: number | null; missing: Share | null }

const taskKey = (r: ShareRecord) => `${r.repo}#${r.pr}`

function accountAt(d: Pick<Dispatch, 'account' | 'accounts'>, at: number): string | null {
  let account = d.account ?? null
  for (const sw of [...(d.accounts ?? [])].sort((a, b) => Date.parse(a.at) - Date.parse(b.at))) if (Date.parse(sw.at) <= at) account = sw.account
  return account
}

function piecesOf(record: ShareRecord, prices: Prices, factor: number | null): Piece[] {
  const sorted = [...record.dispatches].sort((a, b) => Date.parse(a.at) - Date.parse(b.at))
  const end = Date.parse(record.merged_at ?? record.closed_at ?? '')
  const endOf = (i: number) => (i + 1 < sorted.length ? Date.parse(sorted[i + 1].at) : end)
  const provider = (d: Dispatch) => d.effective?.agent ?? d.agent ?? null
  const model = (d: Dispatch) => canonicalModel(d.effective?.model ?? d.model ?? null)
  // 주기는 조각이 끝난 시각으로, 계정은 조각이 시작한 시각으로 고른다. 조각 경계가 초기화나 계정 바뀜 시각이기 때문이다
  const piece = (d: Dispatch, at: number, tokens: Tokens | null | undefined, started = at): Piece => {
    const cost = tokenCost(tokens, model(d), prices)
    return {
      task: taskKey(record),
      dispatch: d.dispatch,
      provider: provider(d),
      account: accountAt(d, started),
      at,
      cost: cost.value,
      missing: cost.value === null ? { value: null, reason: cost.reason } : null,
    }
  }
  if (sorted.some((d) => d.tokens)) {
    return sorted.flatMap((d, i) => {
      if (d.segments?.length) return d.segments.map((s) => piece(d, Date.parse(s.until), s.tokens ?? { input: 0, output: 0, cache_read: 0, cache_write: 0 }, Date.parse(s.from)))
      return [piece(d, endOf(i), d.tokens)]
    })
  }
  const opener = sorted.find((d) => d.opened_pr) ?? sorted[0]
  return opener ? [piece(opener, endOf(sorted.indexOf(opener)), recordTokens(record, factor))] : []
}

// 주기의 시작. 같은 제공자, 계정, 한도의 바로 앞 주기 초기화 시각이 있으면 그 시각이고, 없으면 초기화 - 주기 길이다.
// 월간 결제 기간이 30일이 아닐 때 첫날이 빠지거나 앞 주기와 겹치지 않게 하려는 것이다
function cycleStart(cycles: Cycle[], c: Cycle): number {
  const reset = Date.parse(c.resets_at)
  const before = cycles
    .filter((o) => o.provider === c.provider && o.account === c.account && o.limit === c.limit)
    .map((o) => Date.parse(o.resets_at))
    .filter((t) => t < reset)
  return before.length ? Math.max(...before) : reset - (PERIOD[c.label] ?? 7 * DAY)
}

// 조각이 든 주기. 같은 제공자 비율 주기 가운데 (주기 시작, 초기화] 안이고 계정이 맞는 것
function cycleOf(cycles: Cycle[], p: Pick<Piece, 'provider' | 'account' | 'at'>): Cycle | null {
  if (!p.provider || !Number.isFinite(p.at)) return null
  const covering = cycles.filter((c) => c.provider === p.provider && isRatioCycle(c) && p.at <= Date.parse(c.resets_at) && p.at > cycleStart(cycles, c))
  if (p.account) return covering.find((c) => c.account === p.account) ?? null
  const accounts = new Set(covering.map((c) => c.account))
  return accounts.size === 1 ? covering[0] : null
}

export type PendingShareWindow = { provider: string; from: number; until: number; dispatchEnd: number; account: string | null; accounts: Dispatch['accounts'] }

function shareBreakdown(records: ShareRecord[], cycles: Cycle[], prices: Prices, factor: number | null, pendingCycles?: ReadonlySet<Cycle>) {
  const byRecord = records.map((r) => ({ r, pieces: piecesOf(r, prices, factor) }))
  const pieces = byRecord.flatMap((x) => x.pieces)
  const placed = pieces.map((p) => ({ p, cycle: p.cost === null ? null : cycleOf(cycles, p) }))
  const totals = new Map<Cycle, number>()
  for (const { p, cycle } of placed) if (cycle && p.cost !== null) totals.set(cycle, (totals.get(cycle) ?? 0) + p.cost)
  const out = new Map<string, Share>()
  for (const { r, pieces: own } of byRecord) out.set(taskKey(r), own.length ? { value: 0 } : { value: null, reason: NO_TOKENS })
  const dispatches = new Map<string, Map<string, Share>>()
  const pendingTasks = new Set<string>()
  for (const { p, cycle } of placed) {
    if (cycle && p.cost !== null && p.cost > 0 && pendingCycles?.has(cycle)) pendingTasks.add(p.task)
    const total = cycle ? (totals.get(cycle) ?? 0) : 0
    const share: Share = p.missing ?? (p.cost === 0 ? { value: 0 } : cycle ? { value: total > 0 ? (cycle.max_used * p.cost!) / total : 0 } : { value: null, reason: LIMIT_UNKNOWN })
    out.set(p.task, addShare(out.get(p.task)!, share))
    let own = dispatches.get(p.task)
    if (!own) dispatches.set(p.task, (own = new Map()))
    own.set(p.dispatch, addShare(own.get(p.dispatch) ?? { value: 0 }, share))
  }
  return { tasks: out, dispatches, pendingTasks }
}

export function limitShareBreakdown(records: ShareRecord[], cycles: Cycle[], prices: Prices, factor: number | null = null) {
  const { tasks, dispatches } = shareBreakdown(records, cycles, prices, factor)
  return { tasks, dispatches }
}

export function limitTaskShares(records: ShareRecord[], cycles: Cycle[], prices: Prices, factor: number | null, pending: PendingShareWindow[]) {
  const pendingCycles = new Set<Cycle>()
  for (const { provider, from, until, dispatchEnd, account, accounts } of pending) {
    // 판독 전에는 각 조각에 토큰이 들어 있을 수 있으므로 배분에 쓰는 주기를 모두 표시한다.
    const cuts = [...resetCuts(cycles, provider, from, until), ...(accounts ?? []).map((sw) => Date.parse(sw.at))]
    if (!cuts.length) {
      // 조각을 나누지 않은 실행 기록은 판독 기간 대신 실행 종료 시각으로 배분한다.
      const cycle = cycleOf(cycles, { provider, account: accountAt({ account, accounts }, dispatchEnd), at: dispatchEnd })
      if (cycle) pendingCycles.add(cycle)
      continue
    }
    const edges = [from, ...[...new Set(cuts)].filter((t) => t > from && t < until).sort((a, b) => a - b), until]
    for (let i = 1; i < edges.length; i++) {
      const cycle = cycleOf(cycles, { provider, account: accountAt({ account, accounts }, edges[i - 1]), at: edges[i] })
      if (cycle) pendingCycles.add(cycle)
    }
  }
  const { tasks, pendingTasks } = shareBreakdown(records, cycles, prices, factor, pendingCycles)
  return { tasks, pendingTasks }
}

export function addShare(a: Share, b: Share): Share {
  if (a.value === null) return a
  if (b.value === null) return b
  return { value: a.value + b.value }
}

export function limitShares(records: ShareRecord[], cycles: Cycle[], prices: Prices, factor: number | null = null): Map<string, Share> {
  return limitShareBreakdown(records, cycles, prices, factor).tasks
}
