// 모델 표 행 하나의 후보별 실측 값(smart-routing 스펙 REQ11). 점수와 순위는 PR 3 이 붙인다.
import assert from 'node:assert/strict'
import { test } from 'node:test'
import { candidateValues, mergeMinutes, severeOf, type CandidateRecord } from './routing-candidates.ts'
import { limitShareBreakdown } from './limit-share.ts'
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

test('Claude가 연 작업을 Codex가 이어받으면 전체 한도 50%를 후보별 20%와 30%로 나눈다', () => {
  const r = pr({}, [
    { dispatch: 'a', at: '2026-12-10T08:00:00Z', effective: opus, opened_pr: true, tokens: M(1_000_000) },
    { dispatch: 'b', at: '2026-12-10T09:00:00Z', effective: sol, tokens: M(1_000_000) },
  ])
  const cycles = [
    { provider: 'claude', account: 'acct-a', limit: '주간', max_used: 20 },
    { provider: 'codex', account: 'acct-b', limit: 'codex 주간', max_used: 30 },
  ].map((c) => ({ ...c, label: '주간', resets_at: '2026-12-12T01:00:00Z' }))
  const { tasks, dispatches } = limitShareBreakdown([r], cycles, prices)
  const [claude, codex] = candidateValues([r], table, 'impl-planned', { now: NOW, prices, factor: null, dispatchShares: dispatches })
  assert.deepEqual(tasks.get(`${r.repo}#${r.pr}`), { value: 50 })
  assert.deepEqual(claude.limit_share_per_pr, { value: 20 })
  assert.deepEqual(codex.limit_share_per_pr, { value: 30 })
  assert.deepEqual(codex.by_size.small.limit_share_per_pr, { value: 30 })
  assert.equal(codex.merged, 0)
})
