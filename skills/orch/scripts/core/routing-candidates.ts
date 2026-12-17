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
// 품질 값(DECISION30): CI 실패 수 평균, 첫 리뷰 심각 지적 평균(표 리뷰는 P1+P2, 배지는 P0+P1), 다시 띄운 PR 비율(dispatch 가 둘 이상인 PR).
// 참고 값: 크기 구간(small, medium, large)별, 저장소별로 같은 요약을 낸다. 순위에는 쓰지 않는다(REQ11, DECISION15, DECISION35).
import { canonicalEffort, canonicalModel, sameCandidate } from './model-names.ts'
import { NO_PRICE, NO_TOKENS, recordCost, tokenCost, type Prices, type Tokens } from './task-cost.ts'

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
  input_size?: { bucket?: string | null } | null
  redispatched?: boolean | null
  human_questions?: number | null
  follow_up?: { state: 'observing' | 'complete' | 'unavailable'; prs: number[] } | null
  review_observations?: Array<{ counts: Record<string, number>; relation: 'same' | 'different' | 'unknown' }> | null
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

type Opts = { now: number; prices: Prices; factor: number | null }
type Cost = { pr: CandidateRecord; cost: number | null; reason?: string }

// 후보 하나에 붙는 PR, 비용 조각을 요약한다
function summarize(opened: CandidateRecord[], costs: Cost[], missingTokens: CandidateRecord[]): Summary {
  const merged = opened.filter((r) => r.outcome === 'merged')
  const known = new Set(costs.filter((c) => c.cost !== null).map((c) => c.pr))
  const costMerged = merged.filter((r) => known.has(r))
  const missing = costs.filter((c) => c.reason === NO_PRICE).length
  const total = costs.reduce((a, c) => a + (c.cost ?? 0), 0)
  const cost: Value = costMerged.length ? { value: total / costMerged.length } : { value: null, reason: !known.size && missing ? NO_PRICE : costs.length ? NO_MERGE : NO_TOKENS }
  const cost_per_pr = missing ? { ...cost, missing } : cost
  const med = median(merged.map(mergeMinutes).flatMap((v) => (v.value === null ? [] : [v.value])))
  return {
    prs: opened.length,
    merged: merged.length,
    cost_prs: known.size,
    cost_per_pr,
    cost_token_missing_prs: missingTokens.length,
    merge_minutes_median: med === null ? { value: null, reason: merged.length ? NO_RECORD : NO_MERGE } : { value: med },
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
  const missingTokens = new Map<number, CandidateRecord[]>()
  for (const r of inWindow) {
    const opener = openerOf(r)
    if (!opener) continue
    const k = keyOf(workerOf(opener))
    opened.set(k, [...(opened.get(k) ?? []), r])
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
    const group = <K extends string>(key: (r: CandidateRecord) => K | null) => {
      const out: Record<string, Summary> = {}
      const keys = new Set([...own, ...ownMissing].map(key).filter((k): k is K => !!k))
      for (const k of keys)
        out[k] = summarize(
          own.filter((r) => key(r) === k),
          ownCosts.filter((c) => key(c.pr) === k),
          ownMissing.filter((r) => key(r) === k),
        )
      return out
    }
    return { ...w, ...summarize(own, ownCosts, ownMissing), by_size: group((r) => r.size?.bucket ?? null), by_repo: group((r) => r.repo) }
  })
}

export const SIZE_BUCKETS = ['small', 'medium', 'large'] as const
export type SizeBucket = (typeof SIZE_BUCKETS)[number]
type BySize<T> = Record<SizeBucket, T>
export type Assignment = { work_id: string; first_started_at?: string; task_row: string | null; input_size?: { bucket?: string | null } | null }
export type Metric = { value: number | null; observed: number; missing: number; reasons: Record<string, number> }
export type Cohort = {
  prs: number
  merged: number
  cost_merged: number
  cost_per_pr: Metric
  merge_minutes_median: Metric
  ci_failures_per_pr: Metric
  redispatch_ratio: Metric
  follow_up_ratio: Metric
  human_questions_per_pr: Metric
  severe_per_pr: Metric
  review_observations: { by_relation: Record<string, number>; counts: Record<string, number> }
}
export type CohortCandidate = Worker &
  Cohort & {
    eligible: boolean
    by_size: BySize<Cohort>
    by_repo: Record<string, Cohort>
    by_result_size: Record<string, Cohort>
  }
export type RoutingCohorts = {
  row: string
  period: { from: number; until: number }
  size_weights: BySize<number> | null
  candidates: CohortCandidate[]
}

const bySize = <T>(value: (bucket: SizeBucket) => T): BySize<T> => ({ small: value('small'), medium: value('medium'), large: value('large') })
const isBucket = (bucket: unknown): bucket is SizeBucket => SIZE_BUCKETS.some((size) => size === bucket)
const missing = (reason = NO_RECORD): Value => ({ value: null, reason })
const numeric = (value: number | null | undefined): Value => (typeof value === 'number' && Number.isFinite(value) && value >= 0 ? { value } : missing())
const sum = (values: number[]) => values.reduce((total, value) => total + value, 0)

function measure(samples: Value[], aggregate: (values: number[]) => number | null): Metric {
  const observed: number[] = []
  const reasons: Record<string, number> = {}
  let absent = 0
  for (const sample of samples) {
    if (sample.value !== null) observed.push(sample.value)
    else {
      absent++
      reasons[sample.reason] = (reasons[sample.reason] ?? 0) + 1
    }
  }
  return { value: observed.length ? aggregate(observed) : null, observed: observed.length, missing: absent, reasons }
}

const average = (values: number[]) => sum(values) / values.length
type Observation = { pr: CandidateRecord; opened: boolean; cost: Value }

function cohort(observations: Observation[]): Cohort {
  const opened = observations.filter((o) => o.opened).map((o) => o.pr)
  const merged = opened.filter((r) => r.outcome === 'merged')
  const costMerged = observations.filter((o) => o.opened && o.pr.outcome === 'merged' && o.cost.value !== null).length
  const byRelation: Record<string, number> = {}
  const counts: Record<string, number> = {}
  for (const pr of opened) {
    for (const review of pr.review_observations ?? []) {
      byRelation[review.relation] = (byRelation[review.relation] ?? 0) + 1
      for (const [level, count] of Object.entries(review.counts)) counts[level] = (counts[level] ?? 0) + count
    }
  }
  return {
    prs: opened.length,
    merged: merged.length,
    cost_merged: costMerged,
    cost_per_pr: measure(
      observations.map((o) => o.cost),
      (xs) => (costMerged ? sum(xs) / costMerged : null),
    ),
    merge_minutes_median: measure(merged.map(mergeMinutes), median),
    ci_failures_per_pr: measure(
      opened.map((r) => numeric(r.ci_failures)),
      average,
    ),
    redispatch_ratio: measure(
      opened.map((r) => (typeof r.redispatched === 'boolean' ? { value: Number(r.redispatched) } : missing())),
      average,
    ),
    follow_up_ratio: measure(
      merged.map((r) => {
        if (r.follow_up?.state === 'complete') return { value: Number(r.follow_up.prs.length > 0) }
        if (r.follow_up?.state === 'observing') return missing('관찰 중')
        return missing(r.follow_up?.state === 'unavailable' ? '조회 불가' : NO_RECORD)
      }),
      average,
    ),
    human_questions_per_pr: measure(
      opened.map((r) => numeric(r.human_questions)),
      average,
    ),
    severe_per_pr: measure(
      opened.map((r) => numeric(severeOf(r.first_review))),
      average,
    ),
    review_observations: { by_relation: byRelation, counts },
  }
}

function costsOf(pr: CandidateRecord, opener: Dispatch, { prices, factor }: Opts): Array<{ dispatch: Dispatch; cost: Value }> {
  const each = pr.dispatches.map((dispatch) => ({ dispatch, cost: tokenCost(dispatch.tokens, workerOf(dispatch).model, prices) }))
  const allAbsent = each.every(({ cost }) => cost.value === null && cost.reason === NO_TOKENS)
  // 실행별 판독 이전의 PR 합산 토큰은 연 후보에 귀속한다.
  if (allAbsent && pr.dispatches.every((d) => !Object.hasOwn(d, 'tokens')) && pr.tokens_reader == null && pr.tokens_source !== 'stale' && pr.tokens_source !== 'unavailable') {
    return [{ dispatch: opener, cost: recordCost(pr, factor, prices) }]
  }
  if (each.some(({ cost }) => cost.value === null && cost.reason === NO_TOKENS)) {
    return each.map(({ dispatch }) => ({ dispatch, cost: missing(NO_TOKENS) }))
  }
  return each
}

export function collectRoutingCohorts(records: CandidateRecord[], assignments: Assignment[], eligible: Worker[], row: string, opts: Opts): RoutingCohorts {
  const period = { from: opts.now - WINDOW_MS, until: opts.now }
  const within = (at: number) => at > period.from && at <= period.until
  const works = new Set<string>()
  const sizes = bySize(() => 0)
  for (const assignment of assignments) {
    const bucket = assignment.input_size?.bucket
    if (assignment.task_row !== row || !isBucket(bucket) || !within(ms(assignment.first_started_at)) || works.has(assignment.work_id)) continue
    works.add(assignment.work_id)
    sizes[bucket]++
  }

  const prs = new Map<string, CandidateRecord>()
  for (const pr of records) {
    const key = JSON.stringify([pr.repo, pr.pr])
    const previous = prs.get(key)
    if (!previous || (previous.outcome !== 'merged' && pr.outcome === 'merged')) prs.set(key, pr)
  }

  const workers: Array<{ worker: Worker; eligible: boolean; observations: Observation[] }> = []
  const entryFor = (worker: Worker, eligible = false) => {
    const found = workers.find((entry) => sameCandidate(entry.worker, worker))
    if (found) return found
    const entry = { worker: { ...worker, model: canonicalModel(worker.model), effort: canonicalEffort(worker.effort) }, eligible, observations: [] as Observation[] }
    workers.push(entry)
    return entry
  }
  for (const worker of eligible) entryFor(worker, true)
  for (const pr of prs.values()) {
    if (pr.task_row !== row || !within(endOf(pr))) continue
    const opener = openerOf(pr)
    if (!opener) continue
    const openedBy = entryFor(workerOf(opener))
    const byWorker = new Map<typeof openedBy, Value[]>()
    for (const { dispatch, cost } of costsOf(pr, opener, opts)) {
      const entry = entryFor(workerOf(dispatch))
      const costs = byWorker.get(entry) ?? []
      costs.push(cost)
      byWorker.set(entry, costs)
    }
    for (const [entry, costs] of byWorker) {
      const cost = costs.find((part) => part.value === null) ?? { value: sum(costs.map((part) => part.value ?? 0)) }
      entry.observations.push({ pr, opened: entry === openedBy, cost })
    }
  }

  return {
    row,
    period,
    size_weights: works.size ? bySize((bucket) => sizes[bucket] / works.size) : null,
    candidates: workers.map(({ worker, eligible, observations }) => {
      const group = (key: (r: CandidateRecord) => string | null | undefined) =>
        Object.fromEntries(
          Object.entries(Object.groupBy(observations, ({ pr }) => key(pr) ?? ''))
            .filter(([k]) => k)
            .map(([k, rows]) => [k, cohort(rows ?? [])]),
        )
      return {
        ...worker,
        eligible,
        ...cohort(observations),
        by_size: bySize((bucket) => cohort(observations.filter(({ pr }) => pr.input_size?.bucket === bucket))),
        by_repo: group((r) => r.repo),
        by_result_size: group((r) => r.size?.bucket),
      }
    }),
  }
}
