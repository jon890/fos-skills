// 실측 기록 집계(model-measurement 스펙 DECISION2, DECISION3). 품질은 PR을 연 effective 모델, 재시도는 첫 dispatch에 귀속한다.
// PR 을 연 dispatch 는 기록의 opened_pr 다. 이어 맡은 dispatch(origin returned, stopped)가 준비를 알린 PR 은 수집이 이어 맡기 전 dispatch 에 둔다.
// 모델 이름은 core/model-names.ts 의 canonicalModel 로 맞춘다.
// 단가: core/model-table.ts 의 단가표(lib/usage/model-prices.ts)를 읽고 core/task-cost.ts 가 계산한다. 표에 없는 모델의 비용은 빈 값이다.
//     비용이 빈 PR 은 중앙값에서 빼고 estimated_cost_missing 에 core/task-cost.ts 의 이유별 건수로 남긴다.
//     옛 Codex 기록의 토큰은 core/task-cost.ts 의 recordTokens 로 보정해 읽는다(model-measurement 스펙 DECISION6).
// 일의 크기 구간(size)은 수집이 정한다(lib/usage/routing-log.ts 머리 주석의 「일의 크기」). 옛 기록은 null 이다.
// 첫 리뷰는 출처(first_review_source)마다 따로 센다. 척도가 달라 한 칸에 섞지 않는다. 출처가 없는 옛 기록은 UNKNOWN_SOURCE 다.
import { canonicalModel, usedModel } from "../../core/model-names.ts"
import { mixedRecord, workerOf } from "../../core/routing-candidates.ts"
import { NO_PRICE, NO_REQUESTS, NO_TOKENS, recordCost, recordTokens, type Missing, type Prices } from "../../core/task-cost.ts"
import type { RoutingRecord, SizeBucket } from "./routing-log.schema.ts"

export type { Prices } from "../../core/task-cost.ts"
export type ReviewSummary = { samples: number; means: Record<string, number> }
export type ReportRow = {
  agent: string | null
  model: string | null
  effort: string | null
  task_row: string | null
  size: SizeBucket | null
  samples: number
  small_sample: boolean
  hours_to_ready_median: number | null
  first_review: Record<string, ReviewSummary>
  fix_commits_after_review_mean: number | null
  ci_failures_mean: number | null
  questions_mean: number | null
  returned_mean: number | null
  stopped_mean: number | null
  output_tokens_median: number | null
  estimated_cost_usd_median: number | null
  estimated_cost_missing: Partial<Record<Missing["reason"], number>>
  first_dispatch_samples: number
  retried_pr_ratio: number | null
}
export const UNKNOWN_SOURCE = "출처 미기록"
export { canonicalModel, CURRENT_FAMILY_IDS } from "../../core/model-names.ts"
// 작업 도중 모델이 바뀌어 reportRows 가 빼는 PR 수
export const mixedCount = (records: RoutingRecord[]): number => records.filter(mixedRecord).length

const numeric = (v: unknown): v is number => typeof v === "number" && Number.isFinite(v) && v >= 0

function values(items: Array<number | null | undefined>): number[] {
  return items.filter(numeric).sort((a, b) => a - b)
}

function median(items: Array<number | null | undefined>): number | null {
  const v = values(items),
    n = v.length
  return n ? (v[Math.floor((n - 1) / 2)] + v[Math.floor(n / 2)]) / 2 : null
}

function mean(items: Array<number | null | undefined>): number | null {
  const v = values(items)
  return v.length ? v.reduce((a, b) => a + b, 0) / v.length : null
}

function identity(dispatch: RoutingRecord["dispatches"][number], task_row: string | null, size: SizeBucket | null) {
  // 클라우드 실행은 실제 모델을 못 확인하면 시작할 때 정한 조합으로 묶는다(순위의 workerOf 와 같다). 맥 실행은 확인한 조합만 쓴다
  if (dispatch.place === "cloud") return { ...workerOf(dispatch), task_row, size }
  return {
    agent: dispatch.effective?.agent ?? null,
    model: canonicalModel(usedModel({ models: dispatch.models, effective: dispatch.effective })),
    effort: dispatch.effective?.effort ?? null,
    task_row,
    size,
  }
}

const bucketOf = (record: RoutingRecord): SizeBucket | null => (record.size && ["small", "medium", "large"].includes(record.size.bucket) ? record.size.bucket : null)

// dispatch 마다 그 모델 단가로 더한다. dispatch 별 토큰이 없는 옛 기록만 PR 을 연 모델 단가를 쓴다(core/task-cost.ts 의 recordCost)
function costSummary(records: RoutingRecord[], prices: Prices, factor: number | null): Pick<ReportRow, "estimated_cost_usd_median" | "estimated_cost_missing"> {
  const costs = records.map((r) => recordCost(r, factor, prices))
  const missing = [NO_PRICE, NO_REQUESTS, NO_TOKENS].map((reason) => [reason, costs.filter((c) => "reason" in c && c.reason === reason).length] as const)
  return { estimated_cost_usd_median: median(costs.map((c) => c.value)), estimated_cost_missing: Object.fromEntries(missing.filter(([, count]) => count)) }
}

// 출처별 첫 리뷰. first_reviews 가 있으면 출처마다, 옛 기록은 first_review 하나를 그 출처(없으면 UNKNOWN_SOURCE)로 본다
function reviewsOf(record: RoutingRecord): Array<{ source: string; counts: Record<string, number> }> {
  if (Array.isArray(record.first_reviews)) return record.first_reviews.filter((r) => r && typeof r.source === "string" && r.counts && typeof r.counts === "object")
  return record.first_review && typeof record.first_review === "object" ? [{ source: record.first_review_source ?? UNKNOWN_SOURCE, counts: record.first_review }] : []
}

function reviewSummary(records: RoutingRecord[]): Record<string, ReviewSummary> {
  const by = new Map<string, Array<Record<string, number>>>()
  for (const record of records)
    for (const review of reviewsOf(record)) {
      if (!by.has(review.source)) by.set(review.source, [])
      by.get(review.source)!.push(review.counts)
    }
  return Object.fromEntries(
    [...by.entries()]
      .sort(([a], [b]) => a.localeCompare(b))
      .map(([source, list]) => {
        const keys = [...new Set(list.flatMap((counts) => Object.keys(counts)))].sort()
        return [source, { samples: list.length, means: Object.fromEntries(keys.map((key) => [key, mean(list.map((counts) => counts[key]))!]).filter(([, v]) => v !== null)) }]
      }),
  )
}

// bySize 면 크기 구간도 묶음 키에 넣는다. 아니면 size 는 늘 null 이다
export function reportRows(records: RoutingRecord[], prices: Prices, options: { bySize?: boolean; codexFactor?: number | null } = {}): ReportRow[] {
  type Bucket = { id: ReturnType<typeof identity>; records: RoutingRecord[]; first: number; retried: number }
  const groups = new Map<string, Bucket>()
  function bucket(id: ReturnType<typeof identity>): Bucket {
    const key = JSON.stringify(id)
    if (!groups.has(key)) groups.set(key, { id, records: [], first: 0, retried: 0 })
    return groups.get(key)!
  }
  for (const record of records) {
    if (mixedRecord(record)) continue
    const size = options.bySize ? bucketOf(record) : null
    const opener = record.dispatches.find((d) => d.opened_pr === true)!
    bucket(identity(opener, record.task_row, size)).records.push(record)
    // 이어 맡기기로 생긴 dispatch 는 opened_pr 가 앞 dispatch 에 있어 다시 띄운 것으로 세지 않는다
    const first = [...record.dispatches].sort((a, b) => Date.parse(a.at) - Date.parse(b.at))[0]
    const initial = bucket(identity(first, record.task_row, size))
    initial.first++
    if (Date.parse(first.at) < Date.parse(opener.at)) initial.retried++
  }
  return [...groups.entries()]
    .sort(([a], [b]) => a.localeCompare(b))
    .map(([, g]) => ({
      ...g.id,
      samples: g.records.length,
      small_sample: g.records.length < 10,
      hours_to_ready_median: median(g.records.map((r) => (numeric(r.minutes_to_ready) ? r.minutes_to_ready / 60 : null))),
      first_review: reviewSummary(g.records),
      fix_commits_after_review_mean: mean(g.records.map((r) => r.fix_commits_after_review)),
      ci_failures_mean: mean(g.records.map((r) => r.ci_failures)),
      questions_mean: mean(g.records.map((r) => r.questions)),
      returned_mean: mean(g.records.map((r) => r.returned)),
      stopped_mean: mean(g.records.map((r) => r.stopped)),
      output_tokens_median: median(g.records.map((r) => recordTokens(r, options.codexFactor ?? null)?.output)),
      ...costSummary(g.records, prices, options.codexFactor ?? null),
      first_dispatch_samples: g.first,
      retried_pr_ratio: g.first ? g.retried / g.first : null,
    }))
}

// 공용 읽기는 최소 검사만 하므로 집계에 필요한 필드도 확인한다.
export function reportable(record: RoutingRecord): boolean {
  return (
    record.version === 1 &&
    typeof record.repo === "string" &&
    Array.isArray(record.dispatches) &&
    record.dispatches.length > 0 &&
    record.dispatches.every(
      (d) =>
        d &&
        typeof d.opened_pr === "boolean" &&
        typeof d.at === "string" &&
        Number.isFinite(Date.parse(d.at)) &&
        (d.effective == null ||
          (typeof d.effective === "object" &&
            ["agent", "model", "effort"].every((k) => d.effective![k as "agent" | "model" | "effort"] == null || typeof d.effective![k as "agent" | "model" | "effort"] === "string"))) &&
        (d.row == null || typeof d.row === "string"),
    ) &&
    record.dispatches.filter((d) => d.opened_pr === true).length === 1 &&
    (record.task_row == null || typeof record.task_row === "string") &&
    Number.isFinite(Date.parse(record.merged_at ?? record.closed_at ?? ""))
  )
}
