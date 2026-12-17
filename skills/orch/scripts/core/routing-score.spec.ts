// 후보 점수와 판정(smart-routing 스펙 REQ17, REQ18). 후보 값을 직접 만들어 core/routing-score.ts 를 본다.
import assert from 'node:assert/strict'
import { test } from 'node:test'
import { rankRoutingCohorts, labelOf, rankCandidates, type LimitState } from './routing-score.ts'
import type { Candidate, Cohort, CohortCandidate, Metric, RoutingCohorts, Summary, Value } from './routing-candidates.ts'

const v = (value: number): Value => ({ value })
const none = (reason: string): Value => ({ value: null, reason })
function cand(model: string, over: Partial<Summary> = {}): Candidate {
  const base: Summary = {
    prs: 10,
    merged: 8,
    cost_prs: 10,
    cost_token_missing_prs: 0,
    cost_per_pr: v(4),
    merge_minutes_median: v(60),
    ci_failures_per_pr: v(0.2),
    severe_per_pr: v(0.5),
    redispatch_ratio: v(0.1),
  }
  return { agent: 'codex', model, effort: null, in_table: true, ...base, ...over, by_size: {}, by_repo: {} }
}
const ok = (): LimitState => 'ok'

test('비용과 시간을 각각 가장 낮은 후보로 나눠 같은 비중으로 합쳐 1등 점수가 1 이고 점수순으로 선다', () => {
  const got = rankCandidates(
    [cand('b', { cost_per_pr: v(8), merge_minutes_median: v(60) }), cand('a', { cost_per_pr: v(4), merge_minutes_median: v(60) }), cand('c', { cost_per_pr: v(4), merge_minutes_median: v(120) })],
    ok,
  )
  assert.deepEqual(
    got.map((c) => [c.model, c.rank, c.score]),
    [
      ['a', 1, 1],
      ['b', 2, 1.5],
      ['c', 3, 1.5],
    ],
  )
  assert.equal(got[0].top, true)
  assert.equal(labelOf(got[0]), '1등(추천)')
})

test('점수가 같으면 PR 이 많은 후보가 앞선다', () => {
  const got = rankCandidates([cand('few', { prs: 6 }), cand('many', { prs: 12 })], ok)
  assert.deepEqual(
    got.map((c) => c.model),
    ['many', 'few'],
  )
})

test('표본이 5건 미만이면 측정 부족으로 순위 없이 보인다', () => {
  const [c] = rankCandidates([cand('x', { prs: 4 })], ok)
  assert.equal(c.verdict, '측정 부족')
  assert.equal(c.rank, null)
  assert.equal(c.top, false)
})

test('CI 실패, 심각 지적, 다시 띄운 비율 가운데 하나라도 하한을 넘으면 품질 하한 미달이고 경계값은 통과한다', () => {
  for (const over of [{ ci_failures_per_pr: v(0.6) }, { severe_per_pr: v(1.2) }, { redispatch_ratio: v(0.31) }]) {
    assert.equal(rankCandidates([cand('x', over)], ok)[0].verdict, '품질 하한 미달')
  }
  const edge = rankCandidates([cand('x', { ci_failures_per_pr: v(0.5), severe_per_pr: v(1), redispatch_ratio: v(0.3) })], ok)[0]
  assert.equal(edge.verdict, null)
  assert.equal(rankCandidates([cand('x', { severe_per_pr: none('기록 없음') })], ok)[0].verdict, null, '기록 없는 품질 값은 하한을 지킨 것으로 본다')
})

test('단가가 없으면 단가 없음, 비용을 아는 PR 이 5건 미만이면 비용 모름, 머지가 없으면 머지 없음, 머지 시간을 모르면 시간 모름이다', () => {
  assert.equal(rankCandidates([cand('x', { cost_per_pr: none('단가 없음') })], ok)[0].verdict, '단가 없음')
  assert.equal(rankCandidates([cand('x', { cost_prs: 3 })], ok)[0].verdict, '비용 모름')
  assert.equal(rankCandidates([cand('x', { cost_per_pr: none('토큰 기록 없음') })], ok)[0].verdict, '비용 모름')
  assert.equal(rankCandidates([cand('x', { merged: 0, cost_per_pr: none('머지 없음'), merge_minutes_median: none('머지 없음') })], ok)[0].verdict, '머지 없음')
  assert.equal(rankCandidates([cand('x', { merge_minutes_median: none('기록 없음') })], ok)[0].verdict, '시간 모름', '머지는 있는데 시간이 모두 기록 없음이면 머지 없음이 아니다')
})

test('순위 밖 후보는 가장 낮은 값을 고를 때 빠져 1등 점수가 그대로 1 이다', () => {
  const got = rankCandidates([cand('cheap-but-few', { prs: 2, cost_per_pr: v(0.1) }), cand('a'), cand('b', { cost_per_pr: v(8) })], ok)
  assert.equal(got.find((c) => c.model === 'a')!.score, 1)
})

test('한도가 바닥난 후보는 순위를 받지만 1등은 한도가 남은 다음 후보다', () => {
  const got = rankCandidates([cand('a'), cand('b', { cost_per_pr: v(8) })], (w) => (w.model === 'a' ? 'exhausted' : 'unknown'))
  assert.deepEqual(
    got.map((c) => [c.model, c.rank, c.top, c.limit]),
    [
      ['a', 1, false, 'exhausted'],
      ['b', 2, true, 'unknown'],
    ],
  )
  assert.equal(labelOf(got[0]), '1등 한도 소진')
  assert.equal(labelOf(got[1]), '2등(추천) 한도 모름')
})

test('모든 후보의 한도가 바닥나면 1등이 없다', () => {
  assert.equal(
    rankCandidates([cand('a')], () => 'exhausted').some((c) => c.top),
    false,
  )
})

const metric = (value: number | null, observed = 5): Metric => ({ value, observed, missing: 0, reasons: {} })
function cell(cost: number, time: number, more: Partial<Cohort> = {}): Cohort {
  return {
    prs: 10,
    merged: 5,
    cost_merged: 5,
    cost_per_pr: metric(cost),
    merge_minutes_median: metric(time),
    ci_failures_per_pr: metric(0.5),
    redispatch_ratio: metric(0.3),
    follow_up_ratio: metric(0.2),
    human_questions_per_pr: metric(2),
    severe_per_pr: metric(10),
    review_observations: { counts: { P0: 10 }, by_relation: { same: 10 } },
    ...more,
  }
}
function model(name: string, small: Cohort, medium = small, large = small): CohortCandidate {
  return { agent: 'codex', model: name, effort: null, eligible: true, ...small, by_size: { small, medium, large }, by_repo: {}, by_result_size: {} }
}
function rank(candidates: CohortCandidate[], row = 'impl-planned', weights: RoutingCohorts['size_weights'] = { small: 1, medium: 0, large: 0 }) {
  return rankRoutingCohorts({ row, period: { from: 1, until: 2 }, size_weights: weights, candidates })
}

test('지표별 5건과 품질 상한은 통과하고 4건과 기준 초과를 함께 기록한다', () => {
  const over = cell(1, 10, {
    ci_failures_per_pr: metric(0.51, 4),
    redispatch_ratio: metric(0.31),
    follow_up_ratio: metric(0.21),
    human_questions_per_pr: metric(2.01),
    cost_per_pr: metric(1, 4),
  })
  const got = rank([model('qualified', cell(2, 20)), model('over', over)])
  assert.equal(got.recommendations[0].model, 'qualified')
  assert.deepEqual(
    got.candidates[1].issues.map(({ metric, reason }) => [metric, reason]),
    [
      ['ci_failures_per_pr', '측정 부족'],
      ['ci_failures_per_pr', '기준 초과'],
      ['redispatch_ratio', '기준 초과'],
      ['follow_up_ratio', '기준 초과'],
      ['human_questions_per_pr', '기준 초과'],
      ['cost_per_pr', '측정 부족'],
    ],
  )
  assert.equal(got.candidates[1].rank, null)
})

test('질문 4회는 설계 계열에서 허용하고 구현이나 4회 초과 설계에서는 보류한다', () => {
  const four = model('four', cell(1, 20, { human_questions_per_pr: metric(4) }))
  const over = model('over', cell(1, 20, { human_questions_per_pr: metric(4.01) }))
  for (const row of ['design', 'hard-design', 'ui-design']) {
    assert.deepEqual(
      rank([four, over], row).recommendations.map((c) => c.model),
      ['four'],
    )
  }
  assert.deepEqual(rank([four]).recommendations, [])
})

test('양의 비중인 칸은 비용을 아는 머지가 필요하고 비중이 0인 칸은 순위에서 제외한다', () => {
  const c = model('sample', cell(2, 20), cell(0, 0, { cost_merged: 0, cost_per_pr: metric(null) }))
  assert.equal(rank([c]).candidates[0].rank, 1)
  const absent = rank([c], 'design', { small: 0.9, medium: 0.1, large: 0 })
  assert.equal(absent.candidates[0].issues[0].reason, '비용을 아는 머지 없음')
  assert.deepEqual(absent.recommendations, [])
  assert.deepEqual(rank([c], 'design', null).recommendations, [])
  assert.deepEqual(rank([{ ...c, eligible: false }]).recommendations, [])
})

test('최저가의 105%까지 시간으로 비교하고 시간 유효 관측이 부족하면 전체 묶음을 비용으로 비교한다', () => {
  const cheap = model('cheap', cell(10, 40))
  const faster = model('faster', cell(10.5, 10))
  const outside = model('outside', cell(10.51, 1))
  assert.deepEqual(
    rank([outside, cheap, faster]).candidates.map((c) => [c.model, c.rank, c.weighted_minutes]),
    [
      ['faster', 1, 10],
      ['cheap', 2, 40],
      ['outside', 3, null],
    ],
  )
  const fourTimes = model('faster', cell(10.5, 10, { merge_minutes_median: metric(10, 4) }))
  assert.deepEqual(
    rank([outside, cheap, fourTimes]).candidates.map((c) => [c.model, c.rank, c.weighted_minutes]),
    [
      ['cheap', 1, null],
      ['faster', 2, null],
      ['outside', 3, null],
    ],
  )
})

test('최저 비용이 0이면 0인 후보끼리 가중 시간으로 비교하고 동률은 후보 키 순의 공동 1위다', () => {
  const make = (name: string) => model(name, cell(0, 10), cell(0, 30), cell(0, 50))
  const got = rank([make('z'), model('paid', cell(0.01, 0)), make('a')], 'design', { small: 0.6, medium: 0.3, large: 0.1 })
  assert.deepEqual(
    got.candidates.map((c) => [c.model, c.rank, c.weighted_minutes]),
    [
      ['a', 1, 20],
      ['z', 1, 20],
      ['paid', 3, null],
    ],
  )
  assert.deepEqual(
    got.recommendations.map((c) => c.model),
    ['a', 'z'],
  )
})
