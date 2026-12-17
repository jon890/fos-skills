import assert from 'node:assert/strict'
import { test } from 'node:test'
import { challengerPolicy, routingChallengers } from './routing-challengers.ts'

const baseline = { agent: 'claude', model: 'claude-sonnet-5-5', effort: 'high' }
const [astra, opus] = routingChallengers('design')

test('20% 미만에서만 도전자를 뽑고 적격 후보에 같은 폭의 구간을 준다', () => {
  const policy = challengerPolicy('design', { design: [astra, opus] }, baseline)
  for (const [first, second, expected] of [
    [0, 0, astra],
    [0.199999, 0.499999, astra],
    [0.1, 0.5, opus],
    [0.1, 0.999999, opus],
    [0.2, 0, baseline],
  ] as const) {
    const draws = [first, second]
    assert.deepEqual(policy.select({ random: () => draws.shift()! }).selected, expected)
    assert.equal(draws.length, first === 0.2 ? 1 : 0)
  }
})

test('승인, 활성화, 작업별 제약을 모두 지킨 조합만 남긴다', () => {
  const config = { design: [astra, astra, opus, { ...astra, effort: 'high' }] }
  const policy = challengerPolicy('design', config, astra)
  assert.deepEqual(policy.candidates, [opus])
  assert.equal(policy.select({ eligible: () => false, random: () => assert.fail('난수를 읽지 않아야 한다') }).kind, 'default')
  assert.equal(policy.select({ reason: 'explicit_selection', random: () => assert.fail('난수를 읽지 않아야 한다') }).reason, 'explicit_selection')
  const reordered = challengerPolicy('design', { design: [opus, astra] }, astra)
  assert.equal(policy.select({ random: () => 0 }).approval_version, reordered.select({ random: () => 0 }).approval_version)
})

test('설정이 없거나 형식이 틀리면 기본값을 유지하고 난수를 읽지 않는다', () => {
  for (const configured of [undefined, null, {}, { design: [] }, { design: [astra, { ...opus, effort: 3 }] }, { design: [baseline] }]) {
    const allocation = challengerPolicy('design', configured, baseline).select({ random: () => assert.fail('난수를 읽지 않아야 한다') })
    assert.deepEqual(allocation.selected, baseline)
  }
  const [fable] = routingChallengers('impl-hard')
  assert.deepEqual(challengerPolicy('impl-hard', { 'impl-hard': [{ agent: fable.agent, model: fable.model }] }, baseline).candidates, [fable])
})
