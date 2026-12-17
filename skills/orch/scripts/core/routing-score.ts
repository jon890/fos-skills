// 모델 표 행 하나의 후보에 판정, 점수, 순위를 붙인다(smart-routing 스펙 REQ16~REQ18). 계약은 docs/features/smart-routing/design.md 의 「후보 값과 점수」 다.
// 후보 값은 core/routing-candidates.ts 의 candidateValues 가 낸다. 한도 판독은 부르는 쪽이 limitOf 로 준다(파일과 명령을 읽지 않는다).
//
// 판정 순서(먼저 맞는 하나를 붙이고 순위에서 뺀다):
//     후보 밖        모델 표의 현재 행에 없는 조합. 이전 세대의 실측값도 해당 모델에 남긴다
//     측정 부족      그 후보가 연 PR(닫힌 PR 포함)이 MIN_PRS 건 미만(DECISION13, DECISION31)
//     품질 하한 미달  PR 하나당 CI 실패 > 0.5, 첫 리뷰 심각 지적 > 1.0, 다시 띄운 PR 비율 > 30% 가운데 하나(DECISION12, DECISION30).
//                    값이 "기록 없음" 인 항목은 하한을 지킨 것으로 본다. 표본 수는 측정 부족이 먼저 본다
//     단가 없음      후보 dispatch 의 비용을 계산할 단가가 모두 없다(DECISION17)
//     비용 모름      비용을 아는 PR 이 MIN_PRS 건 미만이다(DECISION17, DECISION31)
//     머지 없음      비용을 아는 머지 PR 이 없다(DECISION22)
//     시간 모름      머지 PR 은 있지만 모두 머지까지 시간이 "기록 없음"(답 없는 질문)이라 중앙값이 없다
// 점수(DECISION21, DECISION32): 순위를 받는 후보 가운데 PR 하나 비용과 머지까지 시간 중앙값의 가장 낮은 값으로 각각 나눠 더하고 2 로 나눈다.
//     두 축이 같은 비중이고, 두 축 모두 가장 낮은 후보가 1 이다. 작을수록 앞선다.
//     가장 낮은 값이 0 이면 그 축은 모든 후보가 1 이다(0 으로 나누지 않는다). 점수가 같으면 PR 이 많은 후보가 앞선다.
// 한도(DECISION17, DECISION28): 소진 후보도 순위를 받지만 1등이 되지 않는다. 1등은 소진되지 않은 가장 높은 순위다. 한도를 못 읽으면 쓸 수 있다고 보고 "한도 모름" 을 붙인다.
import { SIZE_BUCKETS, type Candidate, type CohortCandidate, type RoutingCohorts, type SizeBucket, type Worker } from './routing-candidates.ts'

export const MIN_PRS = 5
export const QUALITY = { ci_failures_per_pr: 0.5, severe_per_pr: 1.0, redispatch_ratio: 0.3 } as const
export const LOW_SAMPLE = '측정 부족'
export const LOW_QUALITY = '품질 하한 미달'
export const NO_PRICE_VERDICT = '단가 없음'
export const COST_UNKNOWN = '비용 모름'
export const NO_MERGE_VERDICT = '머지 없음'
export const NO_TIME = '시간 모름'
export const EXHAUSTED = '한도 소진'
export const LIMIT_UNKNOWN_MARK = '한도 모름'
export type LimitState = 'ok' | 'exhausted' | 'unknown'
export type Ranked = Candidate & { verdict: string | null; score: number | null; rank: number | null; limit: LimitState; top: boolean }

function verdictOf(c: Candidate): string | null {
  if (!c.in_table) return '후보 밖'
  if (c.prs < MIN_PRS) return LOW_SAMPLE
  for (const key of Object.keys(QUALITY) as Array<keyof typeof QUALITY>) {
    const v = c[key]
    if (v.value !== null && v.value > QUALITY[key]) return LOW_QUALITY
  }
  if (c.cost_per_pr.value === null && c.cost_per_pr.reason === NO_PRICE_VERDICT) return NO_PRICE_VERDICT
  if (c.cost_prs < MIN_PRS) return COST_UNKNOWN
  if (c.cost_per_pr.value === null) return c.cost_per_pr.reason === NO_MERGE_VERDICT ? NO_MERGE_VERDICT : COST_UNKNOWN
  if (c.merge_minutes_median.value === null) return c.merged ? NO_TIME : NO_MERGE_VERDICT
  return null
}

const ratio = (v: number, min: number) => (min > 0 ? v / min : 1)

export function rankCandidates(candidates: Candidate[], limitOf: (w: Worker) => LimitState): Ranked[] {
  const judged = candidates.map((c) => ({ c, verdict: verdictOf(c) }))
  const ranked = judged.filter((j) => j.verdict === null).map((j) => j.c)
  const minCost = Math.min(...ranked.map((c) => c.cost_per_pr.value as number))
  const minTime = Math.min(...ranked.map((c) => c.merge_minutes_median.value as number))
  // 나눗셈 반올림 오차로 같은 점수가 갈리지 않게 소수 6자리에서 맞춘다
  const scoreOf = (c: Candidate) => Math.round(((ratio(c.cost_per_pr.value as number, minCost) + ratio(c.merge_minutes_median.value as number, minTime)) / 2) * 1e6) / 1e6
  const order = [...ranked].sort((a, b) => scoreOf(a) - scoreOf(b) || b.prs - a.prs)
  const limits = new Map(order.map((c) => [c, limitOf(c)]))
  const top = order.find((c) => limits.get(c) !== 'exhausted') ?? null
  const out: Ranked[] = judged.map(({ c, verdict }) => {
    const i = order.indexOf(c)
    return { ...c, verdict, score: i < 0 ? null : scoreOf(c), rank: i < 0 ? null : i + 1, limit: limits.get(c) ?? 'unknown', top: c === top }
  })
  return out.sort((a, b) => (a.rank ?? Infinity) - (b.rank ?? Infinity))
}

// 화면과 명령이 보이는 판정 한 낱말. 순위 밖이면 판정, 소진이면 "한도 소진", 아니면 순위
export function labelOf(c: Ranked): string {
  if (c.verdict) return c.verdict
  const mark = c.limit === 'exhausted' ? ` ${EXHAUSTED}` : c.limit === 'unknown' ? ` ${LIMIT_UNKNOWN_MARK}` : ''
  return `${c.rank}등${c.top ? '(추천)' : ''}${mark}`
}

export const workerName = (w: Worker) => [w.agent, w.model, w.effort ?? '기본'].filter(Boolean).join(' ')

type QualityMetric = 'ci_failures_per_pr' | 'redispatch_ratio' | 'follow_up_ratio' | 'human_questions_per_pr'
type IssueMetric = QualityMetric | 'cost_per_pr'
type Issue = { bucket: SizeBucket; metric: IssueMetric; reason: string; value: number | null; required: number }
export type RankedCohort = CohortCandidate & { verdict: string | null; issues: Issue[]; weighted_cost: number | null; weighted_minutes: number | null; rank: number | null }
const DESIGN_ROWS = new Set(['design', 'hard-design', 'ui-design'])
const compareNumber = (a: number, b: number) => (Math.abs(a - b) <= Number.EPSILON * 4 * Math.max(Math.abs(a), Math.abs(b)) ? 0 : a - b)
const workerKey = (w: Worker) => JSON.stringify([w.agent, w.model, w.effort])
const compareWorker = (a: Worker, b: Worker) => (workerKey(a) < workerKey(b) ? -1 : Number(workerKey(a) !== workerKey(b)))

export function rankRoutingCohorts(input: RoutingCohorts) {
  const { size_weights: weights, row } = input
  const sizes = SIZE_BUCKETS.filter((size) => (weights?.[size] ?? 0) > 0)
  const limits: Array<[QualityMetric, number]> = [
    ['ci_failures_per_pr', 0.5],
    ['redispatch_ratio', 0.3],
    ['follow_up_ratio', 0.2],
    ['human_questions_per_pr', DESIGN_ROWS.has(row) ? 4 : 2],
  ]
  const weighted = (c: CohortCandidate, metric: 'cost_per_pr' | 'merge_minutes_median') => sizes.reduce((sum, size) => sum + weights![size] * c.by_size[size][metric].value!, 0)

  const candidates: RankedCohort[] = input.candidates.map((c) => {
    const issues: Issue[] = []
    for (const bucket of sizes) {
      const cell = c.by_size[bucket]
      for (const [metric, max] of limits) {
        const { value, observed } = cell[metric]
        if (observed < MIN_PRS) issues.push({ bucket, metric, reason: '측정 부족', value: observed, required: MIN_PRS })
        if (value !== null && value > max) issues.push({ bucket, metric, reason: '기준 초과', value, required: max })
      }
      if (cell.cost_per_pr.observed < MIN_PRS) issues.push({ bucket, metric: 'cost_per_pr', reason: '측정 부족', value: cell.cost_per_pr.observed, required: MIN_PRS })
      if (!cell.cost_merged) issues.push({ bucket, metric: 'cost_per_pr', reason: '비용을 아는 머지 없음', value: 0, required: 1 })
    }
    const verdict = !c.eligible ? '후보 밖' : !sizes.length ? '판단 보류 · 크기 비중 없음' : issues.length ? '판단 보류' : null
    return { ...c, verdict, issues, weighted_cost: verdict === null ? weighted(c, 'cost_per_pr') : null, weighted_minutes: null, rank: null }
  })
  const qualified = candidates.filter((c) => c.weighted_cost !== null)
  const min = Math.min(...qualified.map((c) => c.weighted_cost!))
  const near = qualified.filter((c) => compareNumber(c.weighted_cost!, min * 1.05) <= 0)
  const byTime = near.every((c) => sizes.every((size) => c.by_size[size].merge_minutes_median.observed >= MIN_PRS))
  if (byTime) {
    for (const c of near) c.weighted_minutes = weighted(c, 'merge_minutes_median')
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
