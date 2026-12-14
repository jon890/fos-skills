// 모델 표 행 하나의 후보별 실측 값(smart-routing 스펙 REQ11). 계약은 docs/features/smart-routing/design.md 의 「후보 값과 점수」 다.
// 점수, 판정, 순위는 PR 3 의 core/routing-score.ts 가 이 값 위에 붙인다. 여기서는 값만 낸다.
//
// 후보: 에이전트, 모델, effort 셋(DECISION29). 모델 표의 그 행 후보에 더해, 그 행 기록에 나온 후보 가운데 표 후보에 붙지 않는 것(DECISION23).
//     기록의 후보는 정식 모델 ID 로 맞춘다. effort 의 `기본` 과 null 은 같은 값이다.
// 기록 묶음: 머지나 닫힌 시각이 now 에서 4주 안이고 task_row 가 그 행인 PR(DECISION13, DECISION31). 호출하는 쪽이 모든 등록 저장소 기록을 준다(DECISION35).
// PR 수와 머지 수: PR 을 연 dispatch 의 후보에 센다. 닫힌 PR 도 PR 수에 든다.
// 비용(DECISION22, DECISION36): dispatch 마다 토큰이 있으면 그 dispatch 비용을 그 dispatch 후보에 붙인다. dispatch 토큰이 없는 옛 기록은 PR 비용 전체를 연 후보에 붙인다.
//     토큰을 읽지 못한 PR(일부 dispatch 만 읽힌 PR 포함)은 통째로 분자와 분모에서 뺀다. PR 하나 비용 = 붙은 비용 합 / 비용을 아는 머지 PR 수.
//     단가를 모르는 조각 수를 비용 옆에 표시한다. 단가를 아는 조각이 없을 때만 "단가 없음" 이다.
// 머지까지 시간(DECISION37): mergeMinutes. 끝난 시각 - 첫 dispatch - 사용자 대기. 대기는 minutes_waiting_user_to_end, 이 칸이 없는 옛 기록은 minutes_waiting_user,
//     그것도 없으면 빼지 않는다. 새 칸이 null 이면(답 없는 질문) "기록 없음" 이고 중앙값에서 빠진다.
// 한도 비율: 머지 PR 마다 그 후보가 맡은 dispatch 의 비율을 더해 평균을 낸다. 해당 후보의 비율을 모르는 PR 은 평균에서 뺀다.
// 품질 값(DECISION30): CI 실패 수 평균, 첫 리뷰 심각 지적 평균(표 리뷰는 P1+P2, 배지는 P0+P1), 다시 띄운 PR 비율(dispatch 가 둘 이상인 PR).
// 참고 값: 크기 구간(small, medium, large)별, 저장소별로 같은 요약을 낸다. 순위에는 쓰지 않는다(REQ11, DECISION15, DECISION35).
import { canonicalEffort, canonicalModel, sameCandidate } from './model-names.ts'
import { NO_PRICE, NO_TOKENS, recordCost, tokenCost, type Prices, type Tokens } from './task-cost.ts'
import { addShare, type Share } from './limit-share.ts'

export const NO_RECORD = '기록 없음'
export const NO_MERGE = '머지 없음'
export const WINDOW_MS = 28 * 86400_000
export type Value = ({ value: number } | { value: null; reason: string }) & { missing?: number }
export type Worker = { agent: string | null; model: string | null; effort: string | null }

type Dispatch = {
  dispatch: string
  at: string
  agent?: string | null
  model?: string | null
  effort?: string | null
  effective?: { agent?: string | null; model?: string | null; effort?: string | null } | null
  opened_pr?: boolean
  tokens?: Tokens | null
}
export type CandidateRecord = {
  repo: string
  pr: number
  outcome: 'merged' | 'closed'
  merged_at: string | null
  closed_at: string | null
  task_row?: string | null
  dispatches: Dispatch[]
  tokens?: Tokens | null
  tokens_source?: string | null
  tokens_reader?: number | null
  size?: { bucket?: string | null } | null
  ci_failures?: number | null
  first_review?: Record<string, number> | null
  minutes_waiting_user?: number | null
  minutes_waiting_user_to_end?: number | null
}
export type Summary = {
  prs: number
  merged: number
  cost_prs: number
  cost_token_missing_prs: number
  cost_per_pr: Value
  merge_minutes_median: Value
  limit_share_per_pr: Value
  ci_failures_per_pr: Value
  severe_per_pr: Value
  redispatch_ratio: Value
}
export type Candidate = Worker & { in_table: boolean } & Summary & { by_size: Record<string, Summary>; by_repo: Record<string, Summary> }

const ms = (v: string | null | undefined) => (typeof v === 'string' ? Date.parse(v) : NaN)
const endOf = (r: CandidateRecord) => ms(r.merged_at ?? r.closed_at)
export function workerOf(d: Dispatch): Worker {
  return { agent: d.effective?.agent ?? d.agent ?? null, model: canonicalModel(d.effective?.model ?? d.model ?? null), effort: canonicalEffort(d.effective?.effort ?? d.effort) }
}
export const openerOf = (r: CandidateRecord): Dispatch | undefined => r.dispatches.find((d) => d.opened_pr) ?? r.dispatches[0]

// 머리 주석의 「머지까지 시간」
export function mergeMinutes(r: CandidateRecord): Value {
  const first = Math.min(...r.dispatches.map((d) => ms(d.at)))
  const end = endOf(r)
  if (!Number.isFinite(first) || !Number.isFinite(end)) return { value: null, reason: NO_RECORD }
  let wait = 0
  if (Object.hasOwn(r, 'minutes_waiting_user_to_end')) {
    if (r.minutes_waiting_user_to_end == null) return { value: null, reason: NO_RECORD }
    wait = r.minutes_waiting_user_to_end
  } else if (typeof r.minutes_waiting_user === 'number') wait = r.minutes_waiting_user
  return { value: Math.max(0, (end - first) / 60_000 - wait) }
}

export function median(list: number[]): number | null {
  if (!list.length) return null
  const sorted = [...list].sort((a, b) => a - b)
  const mid = Math.floor(sorted.length / 2)
  return sorted.length % 2 ? sorted[mid] : (sorted[mid - 1] + sorted[mid]) / 2
}

// 첫 리뷰 척도의 위 두 등급(DECISION30). 척도를 모르면 null
export function severeOf(counts: Record<string, number> | null | undefined): number | null {
  if (!counts) return null
  if (Object.hasOwn(counts, 'P5')) return (counts.P1 ?? 0) + (counts.P2 ?? 0)
  if (Object.hasOwn(counts, 'P0')) return (counts.P0 ?? 0) + (counts.P1 ?? 0)
  return null
}

// PR 하나의 dispatch 마다 비용. 머리 주석의 「비용」. 모르면 이유
type Split = { parts: Array<{ worker: Worker; cost: number | null; reason?: string }> } | { reason: string }
function splitCost(r: CandidateRecord, prices: Prices, factor: number | null): Split {
  if (r.dispatches.length && r.dispatches.every((d) => d.tokens)) {
    return {
      parts: r.dispatches.map((d) => {
        const cost = tokenCost(d.tokens, workerOf(d).model, prices)
        return cost.value === null ? { worker: workerOf(d), cost: cost.reason === NO_TOKENS ? 0 : null, reason: cost.reason } : { worker: workerOf(d), cost: cost.value }
      }),
    }
  }
  if (r.dispatches.some((d) => d.tokens)) return { reason: NO_TOKENS }
  const opener = openerOf(r)
  if (!opener) return { reason: NO_TOKENS }
  const cost = recordCost(r, factor, prices)
  if (cost.value === null) return cost.reason === NO_TOKENS ? { reason: NO_TOKENS } : { parts: [{ worker: workerOf(opener), cost: null, reason: cost.reason }] }
  return { parts: [{ worker: workerOf(opener), cost: cost.value }] }
}

const avg = (list: number[], reason = NO_RECORD): Value => (list.length ? { value: list.reduce((a, b) => a + b, 0) / list.length } : { value: null, reason })

type Opts = { now: number; prices: Prices; factor: number | null; dispatchShares?: Map<string, Map<string, Share>> }
type Cost = { pr: CandidateRecord; cost: number | null; reason?: string }
type PrShares = Map<CandidateRecord, Share>

// 후보 하나에 붙는 PR, 비용 조각, 한도 비율을 요약한다
function summarize(opened: CandidateRecord[], costs: Cost[], shares: PrShares, missingTokens: CandidateRecord[]): Summary {
  const merged = opened.filter((r) => r.outcome === 'merged')
  const known = new Set(costs.filter((c) => c.cost !== null).map((c) => c.pr))
  const costMerged = merged.filter((r) => known.has(r))
  const missing = costs.filter((c) => c.reason === NO_PRICE).length
  const total = costs.reduce((a, c) => a + (c.cost ?? 0), 0)
  const cost: Value = costMerged.length ? { value: total / costMerged.length } : { value: null, reason: !known.size && missing ? NO_PRICE : costs.length ? NO_MERGE : NO_TOKENS }
  const cost_per_pr = missing ? { ...cost, missing } : cost
  const med = median(merged.map(mergeMinutes).flatMap((v) => (v.value === null ? [] : [v.value])))
  const knownShares = [...shares.values()].flatMap((s) => (s.value === null ? [] : [s.value]))
  return {
    prs: opened.length,
    merged: merged.length,
    cost_prs: known.size,
    cost_per_pr,
    cost_token_missing_prs: missingTokens.length,
    merge_minutes_median: med === null ? { value: null, reason: merged.length ? NO_RECORD : NO_MERGE } : { value: med },
    limit_share_per_pr: avg(knownShares, merged.length || shares.size ? '한도 모름' : NO_MERGE),
    ci_failures_per_pr: avg(opened.flatMap((r) => (typeof r.ci_failures === 'number' ? [r.ci_failures] : []))),
    severe_per_pr: avg(
      opened.flatMap((r) => {
        const n = severeOf(r.first_review)
        return n === null ? [] : [n]
      }),
    ),
    redispatch_ratio: opened.length ? { value: opened.filter((r) => r.dispatches.length >= 2).length / opened.length } : { value: null, reason: NO_RECORD },
  }
}

export function candidateValues(records: CandidateRecord[], table: Worker[], row: string, opts: Opts): Candidate[] {
  const inWindow = records.filter((r) => r.task_row === row && endOf(r) <= opts.now && endOf(r) > opts.now - WINDOW_MS)
  const workers: Array<Worker & { in_table: boolean }> = table.map((w) => ({ ...w, model: canonicalModel(w.model), effort: canonicalEffort(w.effort), in_table: true }))
  const keyOf = (w: Worker): number => {
    let i = workers.findIndex((c) => sameCandidate(c, w))
    if (i < 0) {
      workers.push({ ...w, in_table: false })
      i = workers.length - 1
    }
    return i
  }
  const opened = new Map<number, CandidateRecord[]>()
  const costs = new Map<number, Cost[]>()
  const shares = new Map<number, PrShares>()
  const missingTokens = new Map<number, CandidateRecord[]>()
  for (const r of inWindow) {
    const opener = openerOf(r)
    if (!opener) continue
    const k = keyOf(workerOf(opener))
    opened.set(k, [...(opened.get(k) ?? []), r])
    const dispatchShares = opts.dispatchShares?.get(`${r.repo}#${r.pr}`)
    if (r.outcome === 'merged' && dispatchShares) {
      for (const d of r.dispatches) {
        const share = dispatchShares.get(d.dispatch)
        if (!share) continue
        const pk = keyOf(workerOf(d))
        let own = shares.get(pk)
        if (!own) shares.set(pk, (own = new Map()))
        own.set(r, addShare(own.get(r) ?? { value: 0 }, share))
      }
    }
    const split = splitCost(r, opts.prices, opts.factor)
    if ('reason' in split) {
      const affected = r.dispatches.some((d) => d.tokens) ? new Set(r.dispatches.map((d) => keyOf(workerOf(d)))) : new Set([k])
      for (const pk of affected) missingTokens.set(pk, [...(missingTokens.get(pk) ?? []), r])
      continue
    }
    for (const part of split.parts) {
      const pk = keyOf(part.worker)
      costs.set(pk, [...(costs.get(pk) ?? []), { pr: r, cost: part.cost, reason: part.reason }])
    }
  }
  return workers.map((w, i) => {
    const own = opened.get(i) ?? []
    const ownCosts = costs.get(i) ?? []
    const ownMissing = missingTokens.get(i) ?? []
    const ownShares = shares.get(i) ?? new Map<CandidateRecord, Share>()
    const group = <K extends string>(key: (r: CandidateRecord) => K | null) => {
      const out: Record<string, Summary> = {}
      const keys = new Set([...own, ...ownMissing, ...ownShares.keys()].map(key).filter((k): k is K => !!k))
      for (const k of keys)
        out[k] = summarize(
          own.filter((r) => key(r) === k),
          ownCosts.filter((c) => key(c.pr) === k),
          new Map([...ownShares].filter(([r]) => key(r) === k)),
          ownMissing.filter((r) => key(r) === k),
        )
      return out
    }
    return { ...w, ...summarize(own, ownCosts, ownShares, ownMissing), by_size: group((r) => r.size?.bucket ?? null), by_repo: group((r) => r.repo) }
  })
}
