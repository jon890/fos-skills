// 공통 크기 비중을 적용한 모델 순위. 계약은 docs/features/routing/fair-model-compare/design.md 의 「공통 실측과 순위 결과」다.
import { SIZE_BUCKETS, type CohortCandidate, type RoutingCohorts, type SizeBucket, type Worker } from "./routing-candidates.ts"

export const MIN_PRS = 5
export const workerName = (w: Worker) => [w.agent, w.model, w.effort ?? "기본"].filter(Boolean).join(" ")

type QualityMetric = "ci_failures_per_pr" | "redispatch_ratio" | "follow_up_ratio" | "human_questions_per_pr"
type IssueMetric = QualityMetric | "cost_per_pr"
type Issue = { bucket: SizeBucket; metric: IssueMetric; reason: string; value: number | null; required: number }
export type RankedCohort = CohortCandidate & { verdict: string | null; issues: Issue[]; weighted_cost: number | null; weighted_minutes: number | null; rank: number | null }
const DESIGN_ROWS = new Set(["design", "hard-design", "ui-design"])
const compareNumber = (a: number, b: number) => (Math.abs(a - b) <= Number.EPSILON * 4 * Math.max(Math.abs(a), Math.abs(b)) ? 0 : a - b)
const workerKey = (w: Worker) => JSON.stringify([w.agent, w.model, w.effort])
const compareWorker = (a: Worker, b: Worker) => (workerKey(a) < workerKey(b) ? -1 : Number(workerKey(a) !== workerKey(b)))

export function rankRoutingCohorts(input: RoutingCohorts) {
  const { size_weights: weights, row } = input
  const sizes = SIZE_BUCKETS.filter((size) => (weights?.[size] ?? 0) > 0)
  const limits: Array<[QualityMetric, number]> = [
    ["ci_failures_per_pr", 0.5],
    ["redispatch_ratio", 0.3],
    ["follow_up_ratio", 0.2],
    ["human_questions_per_pr", DESIGN_ROWS.has(row) ? 4 : 2],
  ]
  const weighted = (c: CohortCandidate, metric: "cost_per_pr" | "merge_minutes_median") => sizes.reduce((sum, size) => sum + weights![size] * c.by_size[size][metric].value!, 0)

  const candidates: RankedCohort[] = input.candidates.map((c) => {
    const issues: Issue[] = []
    for (const bucket of sizes) {
      const cell = c.by_size[bucket]
      for (const [metric, max] of limits) {
        const { value, observed } = cell[metric]
        if (observed < MIN_PRS) issues.push({ bucket, metric, reason: "측정 부족", value: observed, required: MIN_PRS })
        if (value !== null && value > max) issues.push({ bucket, metric, reason: "기준 초과", value, required: max })
      }
      if (cell.cost_per_pr.observed < MIN_PRS) issues.push({ bucket, metric: "cost_per_pr", reason: "측정 부족", value: cell.cost_per_pr.observed, required: MIN_PRS })
      if (!cell.cost_merged) issues.push({ bucket, metric: "cost_per_pr", reason: "비용을 아는 머지 없음", value: 0, required: 1 })
    }
    const verdict = !c.eligible ? "후보 밖" : !sizes.length ? "판단 보류 · 크기 비중 없음" : issues.length ? "판단 보류" : null
    return { ...c, verdict, issues, weighted_cost: verdict === null ? weighted(c, "cost_per_pr") : null, weighted_minutes: null, rank: null }
  })
  const qualified = candidates.filter((c) => c.weighted_cost !== null)
  const min = Math.min(...qualified.map((c) => c.weighted_cost!))
  const near = qualified.filter((c) => compareNumber(c.weighted_cost!, min * 1.05) <= 0)
  const byTime = near.every((c) => sizes.every((size) => c.by_size[size].merge_minutes_median.observed >= MIN_PRS))
  if (byTime) {
    for (const c of near) c.weighted_minutes = weighted(c, "merge_minutes_median")
  }
  const compare = (a: RankedCohort, b: RankedCohort) => {
    if (a.weighted_minutes !== null && b.weighted_minutes !== null) return compareNumber(a.weighted_minutes, b.weighted_minutes)
    if (a.weighted_minutes !== null) return -1
    if (b.weighted_minutes !== null) return 1
    return compareNumber(a.weighted_cost!, b.weighted_cost!)
  }
  qualified.sort((a, b) => compare(a, b) || compareWorker(a, b))
  for (const [index, c] of qualified.entries()) {
    const previous = qualified[index - 1]
    c.rank = previous && compare(previous, c) === 0 ? previous.rank : index + 1
  }
  candidates.sort((a, b) => (a.rank ?? Infinity) - (b.rank ?? Infinity) || compareWorker(a, b))
  return { ...input, candidates, recommendations: candidates.filter((c) => c.rank === 1) }
}
