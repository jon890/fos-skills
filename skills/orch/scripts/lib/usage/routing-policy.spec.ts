import assert from 'node:assert/strict'
import { test } from 'node:test'
import { assignRatios, nextDefault, type RankedShare } from './routing-policy.ts'

const close = (actual: number, expected: number) => assert.ok(Math.abs(actual - expected) <= 1e-10, `${actual} 와 ${expected} 의 차가 1e-10 보다 크다`)

const share = (agent: string, model: string, effort: string | null, rank: number | null): RankedShare => ({ agent, model, effort, rank })

test('허용 후보 넷의 순위 1, 2, 없음, 없음은 0.625, 0.325, 0.025, 0.025 이고 키 순서로 나온다', () => {
  const first = share('claude', 'claude-haiku-5-5', 'high', 1)
  const second = share('claude', 'claude-opus-5-5', 'high', 2)
  const unranked = share('claude', 'claude-sonnet-5-5', 'high', null)
  const other = share('codex', 'gpt-6.3-sol', 'medium', null)
  const row = assignRatios([other, unranked, first, second], null)
  assert.equal(row.status, 'ready')
  if (row.status !== 'ready') return
  assert.deepEqual(
    row.shares.map((candidate) => [candidate.agent, candidate.model, candidate.effort, candidate.rank]),
    [
      ['claude', 'claude-haiku-5-5', 'high', 1],
      ['claude', 'claude-opus-5-5', 'high', 2],
      ['claude', 'claude-sonnet-5-5', 'high', null],
      ['codex', 'gpt-6.3-sol', 'medium', null],
    ],
  )
  const expected = [0.625, 0.325, 0.025, 0.025]
  row.shares.forEach((candidate, index) => close(candidate.ratio, expected[index]))
  close(
    row.shares.reduce((sum, candidate) => sum + candidate.ratio, 0),
    1,
  )
})

test('같은 모델의 effort 없음은 high 보다 뒤에 온다', () => {
  const row = assignRatios([share('claude', 'claude-sonnet-5-5', null, null), share('codex', 'gpt-6.3-sol', 'medium', 1), share('claude', 'claude-sonnet-5-5', 'high', null)], null)
  assert.equal(row.status, 'ready')
  if (row.status !== 'ready') return
  assert.deepEqual(
    row.shares.map((candidate) => [candidate.agent, candidate.model, candidate.effort]),
    [
      ['claude', 'claude-sonnet-5-5', 'high'],
      ['claude', 'claude-sonnet-5-5', null],
      ['codex', 'gpt-6.3-sol', 'medium'],
    ],
  )
})

test('순위 1 이 둘이면 두 비율이 같고 순위 2 보다 크다', () => {
  const row = assignRatios([share('claude', 'claude-opus-5-5', 'high', 1), share('claude', 'claude-sonnet-5-5', 'high', 1), share('codex', 'gpt-6.3-sol', 'medium', 2)], null)
  assert.equal(row.status, 'ready')
  if (row.status !== 'ready') return
  const [first, tied, second] = row.shares
  close(first.ratio, tied.ratio)
  assert.ok(first.ratio > second.ratio, `${first.ratio} 가 ${second.ratio} 보다 커야 한다`)
})

test('순위가 없고 수신자가 허용 집합에 있으면 그 후보만 0.90 을 더 받는다', () => {
  const receiver = share('claude', 'claude-sonnet-5-5', '기본', null)
  const other = share('codex', 'gpt-6.3-sol', 'medium', null)
  const row = assignRatios([other, receiver], { agent: receiver.agent, model: receiver.model, effort: null })
  assert.equal(row.status, 'ready')
  if (row.status !== 'ready') return
  const found = row.shares.find((candidate) => candidate.agent === 'claude')
  const rest = row.shares.find((candidate) => candidate.agent === 'codex')
  assert.ok(found && rest)
  close(found.ratio, 0.1 / 2 + 0.9)
  close(rest.ratio, 0.1 / 2)
  close(found.ratio + rest.ratio, 1)
})

test('순위가 없고 수신자가 없거나 허용 집합에 없으면 비율을 만들지 않는다', () => {
  const candidates = [share('claude', 'claude-sonnet-5-5', 'high', null)]
  assert.equal(assignRatios(candidates, null).status, 'withheld')
  assert.equal(assignRatios(candidates, share('codex', 'gpt-6.3-sol', 'medium', null)).status, 'withheld')
  assert.equal(assignRatios([], share('claude', 'claude-sonnet-5-5', 'high', null)).status, 'withheld')
})

test('후보가 하나이고 순위가 1 이면 비율은 1 이다', () => {
  const row = assignRatios([share('claude', 'claude-sonnet-5-5', 'high', 1)], null)
  assert.equal(row.status, 'ready')
  if (row.status !== 'ready') return
  close(row.shares[0].ratio, 1)
})

test('단독 1위가 현재 기본 후보와 다르면 기본 후보와 변경 기록이 바뀐다', () => {
  const current = share('claude', 'claude-sonnet-5-5', 'high', null)
  const next = share('codex', 'gpt-6.3-sol', 'medium', 1)
  const at = 1_700_000_000_000
  const changed = nextDefault(current, next, at)
  assert.deepEqual(changed.default, next)
  assert.deepEqual(changed.changed, { from: current, to: next, at, reason: '품질 기준을 통과한 단독 1위' })
})

test('단독 1위가 이미 기본 후보이거나 없으면 기본 후보를 유지한다', () => {
  const current = share('claude', 'claude-sonnet-5-5', '기본', null)
  const same = share('claude', 'claude-sonnet-5-5', null, 1)
  assert.equal(nextDefault(current, same, 10).changed, null)
  assert.deepEqual(nextDefault(current, same, 10).default, current)
  assert.equal(nextDefault(current, null, 10).changed, null)
  assert.deepEqual(nextDefault(current, null, 10).default, current)
})
