// 모델 표 행 하나의 후보별 실측 값(smart-routing 스펙 REQ11). 점수와 순위는 PR 3 이 붙인다.
import assert from 'node:assert/strict'
import { test } from 'node:test'
import { collectRoutingCohorts, candidateValues, mergeMinutes, severeOf, type CandidateRecord } from './routing-candidates.ts'
import { rankRoutingCohorts } from './routing-score.ts'
import type { Prices } from './task-cost.ts'

const NOW = Date.parse('2026-12-12T00:00:00Z')
const prices: Prices = new Map([
  ['claude-opus-5-5', { input: 5, output: 25, cache_read: 0.5, cache_write: 6.25 }],
  ['gpt-6.2-sol', { input: 2, output: 10, cache_read: 0.2, cache_write: null }],
])
const opus = { agent: 'claude', model: 'claude-opus-5-5', effort: 'medium' }
const sol = { agent: 'codex', model: 'gpt-6.2-sol', effort: null }
const M = (input: number) => ({ input, output: 0, cache_read: 0, cache_write: 0 })
let n = 0
function pr(extra: Partial<CandidateRecord> = {}, dispatches?: CandidateRecord['dispatches']): CandidateRecord {
  n++
  return {
    repo: 'test/a',
    pr: n,
    outcome: 'merged',
    merged_at: '2026-12-10T10:00:00Z',
    closed_at: null,
    task_row: 'impl-planned',
    tokens_reader: 2,
    minutes_waiting_user_to_end: 0,
    ci_failures: 0,
    size: { bucket: 'small' },
    dispatches: dispatches ?? [{ dispatch: `d${n}`, at: '2026-12-10T08:00:00Z', effective: opus, opened_pr: true, tokens: M(1_000_000) }],
    ...extra,
  }
}
const table = [
  { agent: 'claude', model: 'claude-opus-5-5', effort: 'medium' },
  { agent: 'codex', model: 'gpt-6.2-sol', effort: '기본' },
]
const values = (records: CandidateRecord[]) => candidateValues(records, table, 'impl-planned', { now: NOW, prices, factor: null })

test('표 후보마다 PR 수, PR 하나 비용, 머지까지 시간 중앙값을 내고 effort 기본은 기록의 null 과 같은 후보다', () => {
  const got = values([pr(), pr({}, [{ dispatch: 'x', at: '2026-12-10T09:00:00Z', effective: sol, opened_pr: true, tokens: M(1_000_000) }])])
  assert.equal(got.length, 2)
  assert.equal(got[0].prs, 1)
  assert.deepEqual(got[0].cost_per_pr, { value: 5 })
  assert.deepEqual(got[0].merge_minutes_median, { value: 120 })
  assert.equal(got[1].prs, 1)
  assert.equal(got[1].in_table, true)
  assert.deepEqual(got[1].cost_per_pr, { value: 2 })
})

test('머지 없이 닫힌 PR 의 비용도 분자에 들고 PR 수에 세지만 머지 수에는 세지 않는다', () => {
  const got = values([pr(), pr({ outcome: 'closed', merged_at: null, closed_at: '2026-12-10T10:00:00Z' })])[0]
  assert.equal(got.prs, 2)
  assert.equal(got.merged, 1)
  assert.deepEqual(got.cost_per_pr, { value: 10 })
})

test('다시 띄운 dispatch 비용은 그 dispatch 후보에 붙고 머지는 PR 을 연 후보에 센다', () => {
  const got = values([
    pr({}, [
      { dispatch: 'a', at: '2026-12-10T07:00:00Z', effective: sol, tokens: M(1_000_000) },
      { dispatch: 'b', at: '2026-12-10T08:00:00Z', effective: opus, opened_pr: true, tokens: M(1_000_000) },
    ]),
  ])
  assert.deepEqual(got[0].cost_per_pr, { value: 5 })
  assert.equal(got[0].merged, 1)
  assert.equal(got[1].prs, 0)
  assert.deepEqual(got[1].cost_per_pr, { value: null, reason: '머지 없음' })
  assert.deepEqual(got[0].redispatch_ratio, { value: 1 })
})

test('일부 dispatch 만 토큰이 있는 PR 은 비용 분자와 분모에서 통째로 빠진다', () => {
  const partial = pr({}, [
    { dispatch: 'a', at: '2026-12-10T07:00:00Z', effective: sol, tokens: null },
    { dispatch: 'b', at: '2026-12-10T08:00:00Z', effective: opus, opened_pr: true, tokens: M(9_000_000) },
  ])
  const [got, earlier] = values([pr(), partial])
  assert.equal(got.prs, 2)
  assert.equal(got.cost_token_missing_prs, 1)
  assert.equal(earlier.cost_token_missing_prs, 1)
  assert.equal(earlier.by_repo[partial.repo].cost_token_missing_prs, 1)
  assert.equal(got.cost_per_pr.missing, undefined)
  assert.equal(got.cost_prs, 1)
  assert.deepEqual(got.cost_per_pr, { value: 5 })
})

test('표에 없는 후보도 기록이 있으면 표 밖 후보로 보이고 단가가 없으면 단가 없음이다', () => {
  const grok = { agent: 'grok', model: 'grok-4.7-build', effort: 'high' }
  const got = values([pr({}, [{ dispatch: 'g', at: '2026-12-10T08:00:00Z', effective: grok, opened_pr: true, tokens: M(1_000) }])])
  assert.equal(got.length, 3)
  assert.equal(got[2].in_table, false)
  assert.equal(got[2].model, 'grok-4.7')
  assert.deepEqual(got[2].cost_per_pr, { value: null, reason: '단가 없음', missing: 1 })
})

test('4주 밖과 다른 행의 기록은 빼고 크기 구간과 저장소별 참고 값을 낸다', () => {
  const got = values([pr({ merged_at: '2026-11-01T00:00:00Z' }), pr({ task_row: 'review' }), pr({ size: { bucket: 'large' }, repo: 'test/b' }), pr()])[0]
  assert.equal(got.prs, 2)
  assert.deepEqual(Object.keys(got.by_size).sort(), ['large', 'small'])
  assert.equal(got.by_repo['test/b'].prs, 1)
})

test('머지까지 시간은 사용자 대기를 빼고 답 없는 질문이 있으면 기록 없음이며 옛 기록은 준비까지 대기를 뺀다', () => {
  assert.deepEqual(mergeMinutes(pr({ minutes_waiting_user_to_end: 30 })), { value: 90 })
  assert.deepEqual(mergeMinutes(pr({ minutes_waiting_user_to_end: null })), { value: null, reason: '기록 없음' })
  const old = pr({ minutes_waiting_user: 20 })
  delete old.minutes_waiting_user_to_end
  assert.deepEqual(mergeMinutes(old), { value: 100 })
})

test('심각 지적은 표 리뷰면 P1 과 P2, 배지면 P0 과 P1 을 센다', () => {
  assert.equal(severeOf({ P1: 1, P2: 2, P3: 5, P4: 0, P5: 0 }), 3)
  assert.equal(severeOf({ P0: 1, P1: 1, P2: 4, P3: 0 }), 2)
  assert.equal(severeOf(null), null)
})

test('같은 계열의 다른 세대는 별도 후보고 단가 없는 조각은 같은 모델의 계산 가능한 비용을 지우지 않는다', () => {
  const priced = pr({}, [{ dispatch: 'new', at: '2026-12-10T08:00:00Z', effective: sol, tokens: M(1_000_000) }])
  const partiallyPriced = pr({}, [{ dispatch: 'partial', at: '2026-12-10T08:00:00Z', effective: sol, tokens: M(1_000_000) }])
  partiallyPriced.dispatches[0].tokens!.output = 100
  const partialPrices = new Map(prices)
  partialPrices.set(sol.model, { input: 2 })
  const old = pr({}, [{ dispatch: 'old', at: '2026-12-10T08:00:00Z', effective: { ...sol, model: 'gpt-6-sol' }, tokens: M(1_000_000) }])
  const got = candidateValues([priced, partiallyPriced, old], table, 'impl-planned', { now: NOW, prices: partialPrices, factor: null })
  assert.equal(got[1].cost_prs, 1)
  assert.deepEqual(got[1].cost_per_pr, { value: 2, missing: 1 })
  const oldCandidate = got.find((c) => c.model === 'gpt-6-sol')!
  assert.equal(oldCandidate.in_table, false)
  assert.deepEqual(oldCandidate.cost_per_pr, { value: null, reason: '단가 없음', missing: 1 })
})

const row = 'impl-planned'
const assignment = (id: number, bucket: string, first_started_at: string | undefined = new Date(NOW).toISOString()) => ({
  work_id: String(id),
  input_size: { bucket },
  task_row: row,
  first_started_at,
})
const qualify = (bucket: string): Partial<CandidateRecord> => ({
  input_size: { bucket },
  redispatched: false,
  human_questions: 0,
  follow_up: { state: 'complete', prs: [] },
})
const collect = (records: CandidateRecord[], assignments = [assignment(1, 'small')]) => collectRoutingCohorts(records, assignments, table, row, { now: NOW, prices, factor: 4 })

test('서로 다른 저장소의 최초 시작을 한 번씩 세고 같은 4주 창에서 종료 PR과 입력 크기를 찾는다', () => {
  const from = new Date(NOW - 28 * 86400_000).toISOString()
  const weights = [
    ...Array.from({ length: 6 }, (_, n) => assignment(n, 'small')),
    ...Array.from({ length: 3 }, (_, n) => assignment(6 + n, 'medium')),
    assignment(9, 'large'),
    assignment(0, 'small'),
    assignment(10, 'large', from),
    { ...assignment(11, 'large'), first_started_at: undefined },
    { ...assignment(12, 'large'), task_row: 'design' },
    assignment(13, 'unknown'),
    assignment(14, 'large', new Date(NOW + 1).toISOString()),
  ]
  const merged = pr({ ...qualify('small'), merged_at: new Date(NOW).toISOString() })
  const records = [
    { ...merged, outcome: 'closed' as const, merged_at: null, closed_at: merged.merged_at },
    merged,
    { ...merged, repo: 'test/b', input_size: { bucket: 'medium' } },
    pr(),
    pr({ ...qualify('large'), merged_at: from }),
    pr({ ...qualify('large'), task_row: 'design' }),
  ]
  const got = collect(records, weights)
  assert.deepEqual(got.size_weights, { small: 0.6, medium: 0.3, large: 0.1 })
  const [candidate] = got.candidates
  assert.equal(candidate.prs, 3)
  assert.equal(candidate.by_size.small.prs, 1)
  assert.equal(candidate.by_size.medium.prs, 1)
  assert.equal(candidate.by_size.large.prs, 0)
  assert.equal(candidate.by_result_size.small.prs, 3)
  assert.equal(candidate.by_repo['test/b'].prs, 1)
})

test('닫힌 PR과 재실행의 비용을 합치고 PR을 연 후보의 머지만 분모에 넣는다', () => {
  const a = (usd: number) => ({ dispatch: String(usd), at: '2026-12-10T08:00:00Z', effective: opus, tokens: M(usd * 200_000) })
  const split = pr(qualify('small'), [{ ...a(2), opened_pr: true }, a(3), { ...a(2), effective: sol }])
  const closed = pr({ ...qualify('small'), outcome: 'closed', merged_at: null, closed_at: split.merged_at }, [a(1)])
  const got = collect([split, closed, ...Array.from({ length: 3 }, () => pr(qualify('small'), [a(2)]))])
  const [own, helper] = got.candidates.map((c) => c.by_size.small)
  assert.deepEqual(own.cost_per_pr, { value: 3, observed: 5, missing: 0, reasons: {} })
  assert.equal(own.cost_merged, 4)
  assert.equal(own.follow_up_ratio.observed, 4)
  assert.equal(helper.prs, 0)
  assert.equal(helper.cost_per_pr.observed, 1)
  assert.equal(helper.cost_per_pr.value, null)
  assert.equal(got.candidates[1].by_repo[split.repo].cost_per_pr.observed, 1)
})

test('일부 실행의 토큰과 일부 단가가 빠진 비용을 제외하고 옛 합산 토큰만 보정한다', () => {
  const at = '2026-12-10T08:00:00Z'
  const dispatch = { dispatch: 'a', at, effective: sol }
  const old = pr({ ...qualify('small'), tokens_reader: undefined, tokens_source: 'session', tokens: M(4_000_000) }, [dispatch])
  const absent = pr({ ...qualify('small'), tokens: M(100_000_000) }, [dispatch])
  const half = pr(qualify('small'), [{ ...dispatch, tokens: M(50_000_000) }, { ...dispatch, effective: opus, tokens: M(0) }, dispatch])
  const unknownRate = pr(qualify('small'), [
    { ...dispatch, tokens: M(0) },
    { ...dispatch, effective: { ...sol, model: 'unknown' }, tokens: M(1) },
  ])
  const got = collect([old, absent, half, unknownRate]).candidates
  assert.deepEqual(got[1].cost_per_pr, { value: 1, observed: 2, missing: 2, reasons: { '토큰 기록 없음': 2 } })
  assert.deepEqual(got[2].cost_per_pr.reasons, { '단가 없음': 1 })
  assert.equal(got[0].cost_per_pr.observed, 0)
})

test('품질 지표마다 관측된 0, 미기록, 관찰 중, 조회 불가를 구별한다', () => {
  const got = collect([
    pr({ ...qualify('small'), first_review: { P0: 7 }, review_observations: [{ counts: { P0: 7 }, relation: 'same' }] }),
    pr({ ...qualify('small'), ci_failures: null, follow_up: { state: 'observing', prs: [8] } }),
    pr({ ...qualify('small'), human_questions: null, follow_up: { state: 'unavailable', prs: [] } }),
    pr({ ...qualify('small'), redispatched: null, follow_up: { state: 'complete', prs: [9, 10] } }),
  ]).candidates[0].by_size.small
  assert.deepEqual(got.ci_failures_per_pr, { value: 0, observed: 3, missing: 1, reasons: { '기록 없음': 1 } })
  assert.equal(got.human_questions_per_pr.observed, 3)
  assert.equal(got.redispatch_ratio.observed, 3)
  assert.deepEqual(got.follow_up_ratio, { value: 0.5, observed: 2, missing: 2, reasons: { '관찰 중': 1, '조회 불가': 1 } })
  assert.deepEqual(got.review_observations, { counts: { P0: 7 }, by_relation: { same: 1 } })
})

test('후보별 실제 작업 구성이 달라도 같은 크기 비중으로 3달러와 4달러를 계산한다', () => {
  const sizes = ['small', 'medium', 'large']
  const weights = [6, 3, 1].flatMap((count, i) => Array.from({ length: count }, (_, n) => assignment(i * 10 + n, sizes[i])))
  const records = sizes.flatMap((size, i) =>
    [opus, sol].flatMap((effective, w) =>
      Array.from({ length: 5 + (w === i ? 4 : 0) }, () =>
        pr(qualify(size), [
          {
            dispatch: 'priced',
            effective,
            at: '2026-12-10T08:00:00Z',
            tokens: M(([1, 4, 12][i] + w) * (w ? 500_000 : 200_000)),
          },
        ]),
      ),
    ),
  )
  const ranked = rankRoutingCohorts(collect(records, weights))
  assert.deepEqual(
    ranked.candidates.map((c) => c.weighted_cost),
    [3, 4],
  )
  assert.equal(ranked.recommendations[0].model, opus.model)
})
