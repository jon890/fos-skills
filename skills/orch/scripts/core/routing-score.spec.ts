// 후보 점수와 판정(smart-routing 스펙 REQ17, REQ18). 후보 값을 직접 만들어 core/routing-score.ts 를 본다.
import assert from 'node:assert/strict'
import { test } from 'node:test'
import { labelOf, rankCandidates, type LimitState } from './routing-score.ts'
import type { Candidate, Summary, Value } from './routing-candidates.ts'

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
    limit_share_per_pr: v(1),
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
