// 입력 크기별 후보 실측. 계약은 docs/features/routing/model-measurement/design.md 의 「공통 실측과 순위 결과」다.
import { canonicalEffort, canonicalModel, mixedModels, sameCandidate, usedModel } from "./model-names.ts"
import { dispatchCost, NO_TOKENS, recordCost, type ModelTokens, type Prices, type Tokens } from "./task-cost.ts"

export const NO_RECORD = "기록 없음"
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
  // 세션 기록에서 읽은 실제 모델과 모델별 토큰(core/token-reader.ts 의 SessionUsage). 옛 기록에 없다
  models?: string[] | null
  model_tokens?: ModelTokens | null
}
export type CandidateRecord = {
  repo: string
  pr: number
  outcome: "merged" | "closed"
  merged_at: string | null
  closed_at: string | null
  task_row?: string | null
  dispatches: Dispatch[]
  tokens?: Tokens | null
  tokens_source?: string | null
  tokens_reader?: number | null
  size?: { bucket?: string | null } | null
  input_size?: StoredSize | null
  redispatched?: boolean | null
  human_questions?: number | null
  follow_up?: { state: "observing" | "complete" | "unavailable"; prs: number[] } | null
  review_observations?: Array<{ counts: Record<string, number>; relation: "same" | "different" | "unknown" }> | null
  ci_failures?: number | null
  first_review?: Record<string, number> | null
  minutes_waiting_user?: number | null
  minutes_waiting_user_to_end?: number | null
}
const ms = (v: string | null | undefined) => (typeof v === "string" ? Date.parse(v) : NaN)
const endOf = (r: CandidateRecord) => ms(r.outcome === "merged" ? r.merged_at : r.closed_at)

export function workerOf(d: Dispatch): Worker {
  return {
    agent: d.effective?.agent ?? d.agent ?? null,
    model: canonicalModel(usedModel(d)),
    effort: canonicalEffort(d.effective?.effort === undefined ? d.effort : d.effective.effort),
  }
}

export const openerOf = (r: CandidateRecord): Dispatch | undefined => r.dispatches.find((d) => d.opened_pr) ?? r.dispatches[0]
// 작업 도중 모델이 바뀐 실행이 있는 PR. 모델 비교 집계에서 뺀다
export const mixedRecord = (r: { dispatches: Array<{ models?: string[] | null }> }): boolean => r.dispatches.some(mixedModels)

// 첫 실행부터 머지까지의 시간에서 사용자 대기를 뺀다. 끝까지의 대기 칸이 없는 옛 기록은 준비까지의 대기를 뺀다.
// 두 칸이 모두 없거나 읽지 못한 값이면 대기를 0 으로 보지 않고 시간도 모르는 것으로 둔다.
export function mergeMinutes(r: CandidateRecord): Value {
  const first = Math.min(...r.dispatches.map((d) => ms(d.at)))
  const end = endOf(r)
  if (!Number.isFinite(first) || !Number.isFinite(end)) return { value: null, reason: NO_RECORD }
  const wait = Object.hasOwn(r, "minutes_waiting_user_to_end") ? r.minutes_waiting_user_to_end : r.minutes_waiting_user
  if (wait == null) return { value: null, reason: NO_RECORD }
  return { value: Math.max(0, (end - first) / 60_000 - wait) }
}

export function median(list: number[]): number | null {
  if (!list.length) return null
  const sorted = [...list].sort((a, b) => a - b)
  const mid = Math.floor(sorted.length / 2)
  return sorted.length % 2 ? sorted[mid] : (sorted[mid - 1] + sorted[mid]) / 2
}

// 첫 리뷰 척도의 위 두 등급. 척도를 모르면 null
export function severeOf(counts: Record<string, number> | null | undefined): number | null {
  if (!counts) return null
  if (Object.hasOwn(counts, "P5")) return (counts.P1 ?? 0) + (counts.P2 ?? 0)
  if (Object.hasOwn(counts, "P0")) return (counts.P0 ?? 0) + (counts.P1 ?? 0)
  return null
}

type Opts = { now: number; prices: Prices; factor: number | null }

// 맡기기 전 크기(lib/launch/work-assignments.schema.ts 의 InputSize)에서 등급을 정할 때 보는 칸
type StoredSize = { bucket?: string | null; bucket_basis?: "todos"; todo_count?: number | null; reason?: string }
// 할 일 수를 읽었어도 등급을 주지 않는 까닭. 처음 맡긴 지시서인지 모르거나 어느 계획의 작업인지 모른다
const UNSIZED_REASONS = ["first_dispatch_unverified", "plan_ambiguous"]

// 파일 수를 확인하지 못해 등급이 없으면 할 일 수만으로 정한다. 띄울 때와 저장한 기록을 읽을 때 모두 이 함수를 쓰고, 저장한 값은 고치지 않는다.
// 0 은 목록이 아닌 꼴로 적은 할 일일 수 있고 파일 수도 없어, 작음으로 보지 않는다
export function sizedByTodos<T extends StoredSize | null | undefined>(input: T): T {
  const todos = input?.todo_count
  if (!input || input.bucket || typeof todos !== "number" || todos < 1 || UNSIZED_REASONS.includes(input.reason ?? "")) return input
  return { ...input, bucket: todos <= 4 ? "small" : todos <= 6 ? "medium" : "large", bucket_basis: "todos" }
}

export const SIZE_BUCKETS = ["small", "medium", "large"] as const
export type SizeBucket = (typeof SIZE_BUCKETS)[number]
type BySize<T> = Record<SizeBucket, T>
export type Assignment = { work_id: string; first_started_at?: string; task_row: string | null; input_size?: StoredSize | null }
export type Metric = { value: number | null; observed: number; missing: number; reasons: Record<string, number> }
export type Cohort = {
  prs: number
  // prs 가운데 할 일 수만으로 크기 등급을 정한 수. 옛 스냅샷에는 없다
  todos_only?: number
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
  // 크기 비중을 정한 작업 수와 그 가운데 할 일 수만으로 등급을 정한 수
  size_works?: { total: number; todos_only: number }
  candidates: CohortCandidate[]
  // 모델이 섞여 비교에서 뺀 PR 수
  excluded_mixed: number
}

const bySize = <T>(value: (bucket: SizeBucket) => T): BySize<T> => ({ small: value("small"), medium: value("medium"), large: value("large") })
const isBucket = (bucket: unknown): bucket is SizeBucket => SIZE_BUCKETS.some((size) => size === bucket)
const missing = (reason = NO_RECORD): Value => ({ value: null, reason })
const numeric = (value: number | null | undefined): Value => (typeof value === "number" && Number.isFinite(value) && value >= 0 ? { value } : missing())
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
  const merged = opened.filter((r) => r.outcome === "merged")
  const costMerged = observations.filter((o) => o.opened && o.pr.outcome === "merged" && o.cost.value !== null).length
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
    todos_only: opened.filter((r) => sizedByTodos(r.input_size)?.bucket_basis === "todos").length,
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
      opened.map((r) => (typeof r.redispatched === "boolean" ? { value: Number(r.redispatched) } : missing())),
      average,
    ),
    follow_up_ratio: measure(
      merged.map((r) => {
        if (r.follow_up?.state === "complete") return { value: Number(r.follow_up.prs.length > 0) }
        if (r.follow_up?.state === "observing") return missing("관찰 중")
        return missing(r.follow_up?.state === "unavailable" ? "조회 불가" : NO_RECORD)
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

export function executionCosts(pr: CandidateRecord, { prices, factor }: Pick<Opts, "prices" | "factor">): Array<{ dispatch: Dispatch; cost: Value }> {
  const opener = openerOf(pr)
  const each = pr.dispatches.map((dispatch) => ({ dispatch, cost: dispatchCost(dispatch, workerOf(dispatch).model, prices) }))
  // 실행별 판독 이전의 PR 합산 토큰은 연 후보에 귀속한다.
  if (opener && usesAggregate(pr)) {
    const aggregate = recordCost(pr, factor, prices)
    return each.map((part) => (part.dispatch === opener ? { dispatch: opener, cost: aggregate } : part))
  }
  return each
}

const usesAggregate = (pr: CandidateRecord) => pr.dispatches.every((d) => !Object.hasOwn(d, "tokens")) && pr.tokens_reader == null && pr.tokens_source !== "stale" && pr.tokens_source !== "unavailable"

export function totalExecutionCost(pr: CandidateRecord, parts: ReturnType<typeof executionCosts>): Value {
  if (usesAggregate(pr)) return parts.find(({ dispatch }) => dispatch === openerOf(pr))?.cost ?? missing(NO_TOKENS)
  return parts.find(({ cost }) => cost.value === null)?.cost ?? { value: sum(parts.map(({ cost }) => cost.value ?? 0)) }
}

function costsOf(pr: CandidateRecord, opener: Dispatch, opts: Pick<Opts, "prices" | "factor">) {
  const parts = executionCosts(pr, opts)
  if (usesAggregate(pr)) return parts.filter(({ dispatch }) => dispatch === opener || !sameCandidate(workerOf(dispatch), workerOf(opener)))
  if (parts.some(({ cost }) => cost.value === null && cost.reason === NO_TOKENS)) {
    return parts.map(({ dispatch }) => ({ dispatch, cost: missing(NO_TOKENS) }))
  }
  return parts
}

// PR 하나의 비용을 토큰을 쓴 후보마다 나눈다(스펙 DECISION5). 순위와 화면의 모델 카드가 함께 쓴다. opened 는 PR 을 연 후보의 몫이다
export function workerCosts(
  pr: CandidateRecord,
  opts: Pick<Opts, "prices" | "factor">,
  bind: (worker: Worker) => Worker = (worker) => worker,
): Array<{ worker: Worker; opened: boolean; cost: Value }> {
  const opener = openerOf(pr)
  if (!opener) return []
  const openedBy = bind(workerOf(opener))
  const shares: Array<{ worker: Worker; costs: Value[] }> = [{ worker: openedBy, costs: [] }]
  for (const { dispatch, cost } of costsOf(pr, opener, opts)) {
    const worker = bind(workerOf(dispatch))
    const share = shares.find((entry) => sameCandidate(entry.worker, worker))
    if (share) share.costs.push(cost)
    else shares.push({ worker, costs: [cost] })
  }
  return shares.map(({ worker, costs }) => ({
    worker,
    opened: worker === openedBy,
    cost: costs.find((part) => part.value === null) ?? { value: sum(costs.map((part) => part.value ?? 0)) },
  }))
}

export function collectRoutingCohorts(
  records: CandidateRecord[],
  assignments: Assignment[],
  eligible: Worker[],
  row: string,
  opts: Opts,
  bind: (worker: Worker) => Worker = (worker) => worker,
): RoutingCohorts {
  const period = { from: opts.now - WINDOW_MS, until: opts.now }
  const within = (at: number) => at > period.from && at <= period.until
  const works = new Set<string>()
  const sizes = bySize(() => 0)
  let todosOnly = 0
  for (const assignment of assignments) {
    const size = sizedByTodos(assignment.input_size)
    const bucket = size?.bucket
    if (assignment.task_row !== row || !isBucket(bucket) || !within(ms(assignment.first_started_at)) || works.has(assignment.work_id)) continue
    works.add(assignment.work_id)
    sizes[bucket]++
    if (size?.bucket_basis === "todos") todosOnly++
  }

  const inRow = (pr: CandidateRecord) => pr.task_row === row && within(endOf(pr))
  return {
    row,
    period,
    size_weights: works.size ? bySize((bucket) => sizes[bucket] / works.size) : null,
    size_works: { total: works.size, todos_only: todosOnly },
    candidates: collectCandidateObservations(records, eligible, opts, inRow, bind),
    excluded_mixed: new Set(records.filter((pr) => inRow(pr) && mixedRecord(pr)).map((pr) => JSON.stringify([pr.repo, pr.pr]))).size,
  }
}

export function collectCandidateObservations(
  records: CandidateRecord[],
  eligible: Worker[],
  opts: Pick<Opts, "prices" | "factor">,
  include: (record: CandidateRecord) => boolean = () => true,
  bind: (worker: Worker) => Worker = (worker) => worker,
): CohortCandidate[] {
  const prs = new Map<string, CandidateRecord>()
  for (const pr of records) {
    const key = JSON.stringify([pr.repo, pr.pr])
    const previous = prs.get(key)
    if (!previous || (previous.outcome !== "merged" && pr.outcome === "merged")) prs.set(key, pr)
  }

  const workers: Array<{ worker: Worker; eligible: boolean; observations: Observation[] }> = []
  const entryFor = (worker: Worker, eligible = false) => {
    const found = workers.find((entry) => sameCandidate(entry.worker, worker))
    if (found) return found
    const entry = { worker: { ...worker, model: canonicalModel(worker.model), effort: canonicalEffort(worker.effort) }, eligible, observations: [] as Observation[] }
    workers.push(entry)
    return entry
  }
  for (const worker of eligible) entryFor(bind(worker), true)
  for (const pr of prs.values()) {
    if (!include(pr) || mixedRecord(pr)) continue
    for (const { worker, opened, cost } of workerCosts(pr, opts, bind)) entryFor(worker).observations.push({ pr, opened, cost })
  }

  return workers.map(({ worker, eligible, observations }) => {
    const group = (key: (r: CandidateRecord) => string | null | undefined) => {
      const groups = new Map<string, Observation[]>()
      for (const observation of observations) {
        const id = key(observation.pr)
        if (!id) continue
        let members = groups.get(id)
        if (!members) {
          members = []
          groups.set(id, members)
        }
        members.push(observation)
      }
      return Object.fromEntries([...groups].map(([id, members]) => [id, cohort(members)]))
    }
    return {
      ...worker,
      eligible,
      ...cohort(observations),
      by_size: bySize((bucket) => cohort(observations.filter(({ pr }) => sizedByTodos(pr.input_size)?.bucket === bucket))),
      by_repo: group((r) => r.repo),
      by_result_size: group((r) => r.size?.bucket),
    }
  })
}
