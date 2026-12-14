import assert from 'node:assert/strict'
import { mkdirSync, readFileSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { fx, runSweepFull } from '../../tests/fixtures/cleanup-sweep.ts'
import { afterEach, beforeEach, test } from 'node:test'
import { recordRouting, sweepRouting } from '../lib/usage/routing-log.ts'
import { markFinishStarted } from '../lib/queue/finish-marks.ts'
import { fixture, launch, PR } from '../../tests/fixtures/routing-fakes.ts'

let f: ReturnType<typeof fixture>
beforeEach(() => { f = fixture() })
afterEach(() => f.close())
const NOW = Date.parse('2026-11-06T03:00:00Z')

test('같은 브랜치와 시각에 시작한 작업도 실행이 다르면 종료 PR을 각각 기록한다', async () => {
  for (const state of ['CLOSED', 'MERGED']) {
    Object.assign(f.state.pr, { ...PR, state, number: state === 'CLOSED' ? 7 : 8, mergedAt: state === 'CLOSED' ? null : PR.mergedAt,
      closedAt: state === 'CLOSED' ? PR.mergedAt : null })
    f.history(launch({ dispatch: `ctx_${state}` }))
    f.save()
    await sweepRouting(f.dir, NOW)
  }
  assert.deepEqual(f.rows().map(row => row.outcome), ['closed', 'merged'])
})

test('이전 작업의 종료 PR만 있으면 잠시 뒤 새 작업의 종료 PR을 다시 조회한다', async (t) => {
  const previous = { ORCH_GH_CACHE: process.env.ORCH_GH_CACHE, ORCH_GH_CACHE_TTL_SECONDS: process.env.ORCH_GH_CACHE_TTL_SECONDS }
  process.env.ORCH_GH_CACHE = '1'
  delete process.env.ORCH_GH_CACHE_TTL_SECONDS
  t.after(() => {
    for (const [key, value] of Object.entries(previous)) {
      if (value === undefined) delete process.env[key]
      else process.env[key] = value
    }
  })
  let now = NOW
  t.mock.method(Date, 'now', () => now)
  f.history(launch({ at: '2026-11-06T02:05:00Z' }))
  await sweepRouting(f.dir, now)
  assert.deepEqual(f.rows(), [])
  const calls = f.calls().length
  await sweepRouting(f.dir, now)
  assert.equal(f.calls().length, calls)

  now += 61_000
  Object.assign(f.state.pr, { number: 8, createdAt: '2026-11-06T02:15:00Z', mergedAt: '2026-11-06T02:55:00Z' })
  f.state.siblings = [f.state.pr, PR]
  f.save()
  await sweepRouting(f.dir, now)
  assert.deepEqual(f.rows().map(row => row.pr), [8])
})

test('오래된 이력과 이미 기록한 이력은 다시 조회하지 않는다', async () => {
  f.history(launch({ at: '2026-09-01T00:00:00Z' }))
  await sweepRouting(f.dir, NOW)
  assert.deepEqual(f.rows(), [])
  f.history(launch({ dispatch: 'ctx_new' }))
  await sweepRouting(f.dir, NOW)
  const count = f.calls().length
  await sweepRouting(f.dir, NOW)
  assert.equal(f.calls().length, count)
})

test('cleanup CLI가 apply일 때만 run 없이 routing을 쓴다', () => {
  const state = join(fx.repo, '.orch/state')
  mkdirSync(state, { recursive: true })
  writeFileSync(join(state, 'launch-history.jsonl'), JSON.stringify(launch({ at: new Date(Date.now() - 3600_000).toISOString() })) + '\n')
  const pr = { ...PR, state: 'CLOSED', createdAt: new Date(Date.now() - 3000_000).toISOString(), mergedAt: null, closedAt: new Date(Date.now() - 1000).toISOString() }
  fx.ghRaw['feat/a'] = JSON.stringify([pr])
  fx.prViews['7'] = pr
  fx.env.ORCA_USAGE_DIR = join(fx.tmp, 'missing-usage')
  runSweepFull([])
  assert.throws(() => readFileSync(join(state, 'routing-log.jsonl')))
  const done = runSweepFull(['--apply'])
  assert.ok(!done.stderr.includes('ROUTING-LOG-FAIL'), done.stderr)
  const recorded = JSON.parse(readFileSync(join(state, 'routing-log.jsonl'), 'utf8'))
  assert.equal(recorded.pr, 7)
  assert.equal(recorded.outcome, 'closed')
})

test('finish가 worker 종료를 기다리는 동안 sweep이 먼저 값을 굳히지 않는다', async () => {
  f.history(launch())
  markFinishStarted(f.dir, 7)
  f.usage('codex', [{ firstTimestamp: '2026-11-06T01:01:00Z', primaryWorktreeId: 'wt_a', totalInputTokens: 100, totalCachedInputTokens: 40, totalOutputTokens: 30 }])
  await sweepRouting(f.dir, NOW)
  assert.deepEqual(f.rows(), [])
  // worker가 끝난 뒤 사용량이 늘어난 상태에서 finish가 기록한다.
  f.usage('codex', [{ firstTimestamp: '2026-11-06T01:01:00Z', primaryWorktreeId: 'wt_a', totalInputTokens: 1000, totalCachedInputTokens: 400, totalOutputTokens: 300 }])
  await recordRouting(f.dir, 7, 'merged')
  assert.equal(f.rows().length, 1)
  assert.equal(f.rows()[0].tokens?.input, 600)
})

test('마무리 표시가 있어도 머지 없이 닫힌 PR은 sweep이 기록한다', async () => {
  f.history(launch())
  markFinishStarted(f.dir, 7)
  Object.assign(f.state.pr, { state: 'CLOSED', mergedAt: null, closedAt: PR.mergedAt }); f.save()
  await sweepRouting(f.dir, NOW)
  assert.equal(f.rows()[0].outcome, 'closed')
})

test('브랜치 하나의 조회가 실패해도 다음 브랜치를 기록한다', async () => {
  f.history(launch(), launch({ dispatch: 'ctx_b', branch: 'feat/b' }))
  Object.assign(f.state.pr, { number: 8, headRefName: 'feat/b' })
  f.state.fail = '--head feat/a'
  f.save()
  await sweepRouting(f.dir, NOW)
  assert.equal(f.rows().length, 1)
  assert.equal(f.rows()[0].pr, 8)
  assert.equal(f.rows()[0].branch, 'feat/b')
})
