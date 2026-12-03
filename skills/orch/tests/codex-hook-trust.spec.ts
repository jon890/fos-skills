// Codex hook 신뢰 상태 읽기(lib/codex-hook-trust.ts)를 본다.
// launch 가 신뢰 대기 hook 을 보고 claude 로 바꾸는 흐름은 launch-worker.spec.ts 의 「시작 전 모델 한도」 가 본다.

import assert from 'node:assert/strict'
import { test } from 'node:test'
import { parseHookTrust, pendingSummary } from '../scripts/lib/codex-hook-trust.ts'

const hook = (trustStatus: string, extra: Record<string, unknown> = {}) => ({ command: 'c', source: 'plugin', pluginId: 'p@m', enabled: true, trustStatus, ...extra })
const reply = (hooks: unknown[]) => JSON.stringify({ id: 2, result: { data: [{ cwd: '/', hooks, warnings: [], errors: [] }] } })

test('untrusted 와 modified 만 신뢰 대기로 세고 꺼진 hook 은 뺀다', () => {
  const trust = parseHookTrust(reply([
    hook('trusted'), hook('managed'), hook('modified'), hook('untrusted', { pluginId: null, source: 'user' }), hook('modified', { enabled: false }),
  ]))
  assert.equal(trust.failure, null)
  assert.deepEqual(trust.pending.map((h) => [h.status, h.plugin]), [['modified', 'p@m'], ['untrusted', null]])
  assert.equal(pendingSummary(trust.pending), 'p@m 1개(modified), user hook 1개(untrusted)')
})

test('응답을 읽지 못하면 failure 다', () => {
  assert.match(parseHookTrust('not json').failure ?? '', /JSON 이 아니다/)
  assert.match(parseHookTrust(JSON.stringify({ id: 2, error: { message: 'boom' } })).failure ?? '', /boom/)
  assert.match(parseHookTrust(JSON.stringify({ id: 2, result: {} })).failure ?? '', /data 목록이 없다/)
})
