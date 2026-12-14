// 작업별 한도 비율(core/limit-share.ts)과 한도 주기 기록(lib/usage/limit-cycles.ts). 계약은 docs/features/smart-routing/design.md 의 「한도 비율 계산」 이다.
import assert from 'node:assert/strict'
import { mkdtempSync, realpathSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, beforeEach, test } from 'node:test'
import { isRatioCycle, LIMIT_UNKNOWN, limitShares, resetCuts, type Cycle, type ShareRecord } from './limit-share.ts'
import { NO_PRICE } from './task-cost.ts'
import { parseModelPrices } from '../lib/usage/model-prices.ts'
import { combineCycles, cycleKey, mergeReadings, readLimitCycles, recordLimitCycles } from '../lib/usage/limit-cycles.ts'
import { limitCyclesDue, markLimitCyclesAttempt } from '../loop/steps/limit-cycles.ts'

const prices = parseModelPrices(
  '## 단가\n| 모델 id | 입력 | 출력 | 캐시 읽기 | 캐시 쓰기 |\n| --- | --- | --- | --- | --- |\n| `claude-opus-5-5` | 1 | 0 | 0 | 0 |\n| `gpt-6.2-sol` | 1 | 0 | 0 | - |\n',
)
const M = 1_000_000
const tokens = (input: number) => ({ input, output: 0, cache_read: 0, cache_write: 0 })
const cycle = (extra: Partial<Cycle> = {}): Cycle => ({ provider: 'claude', account: 'acct-a', limit: '주간', label: '주간', max_used: 30, resets_at: '2026-12-14T08:00:00.000Z', ...extra })
function task(pr: number, extra: Partial<ShareRecord['dispatches'][number]> = {}, record: Partial<ShareRecord> = {}): ShareRecord {
  return {
    repo: 'test/a',
    pr,
    merged_at: '2026-12-10T10:00:00Z',
    closed_at: null,
    tokens: tokens(M),
    tokens_reader: 2,
    dispatches: [
      { dispatch: `d${pr}`, at: '2026-12-10T08:00:00Z', agent: 'claude', opened_pr: true, effective: { agent: 'claude', model: 'claude-opus-5-5' }, tokens: tokens(M), account: 'acct-a', ...extra },
    ],
    ...record,
  }
}

test('주기의 늘어난 % 를 그 주기 작업들의 API 환산 비용 비율대로 나눈다', () => {
  const shares = limitShares([task(1, { tokens: tokens(M) }), task(2, { tokens: tokens(3 * M) })], [cycle()], prices)
  assert.deepEqual(shares.get('test/a#1'), { value: 7.5 })
  assert.deepEqual(shares.get('test/a#2'), { value: 22.5 })
})

test('계정이 다르면 다른 주기로 나누고 주기가 다르면 그 주기 안에서만 나눈다', () => {
  const cycles = [cycle(), cycle({ account: 'acct-b', max_used: 10 }), cycle({ resets_at: '2026-12-07T08:00:00.000Z', max_used: 50 })]
  const shares = limitShares([task(1), task(2, { account: 'acct-b' }), task(3, { at: '2026-12-03T00:00:00Z' }, { merged_at: '2026-12-03T05:00:00Z' })], cycles, prices)
  assert.deepEqual(shares.get('test/a#1'), { value: 30 })
  assert.deepEqual(shares.get('test/a#2'), { value: 10 })
  assert.deepEqual(shares.get('test/a#3'), { value: 50 })
})

test('계정을 모르는 옛 dispatch 는 그 주기 계정이 하나일 때만 그 계정으로 보고 둘 이상이면 한도 모름이다', () => {
  const old = task(1, { account: undefined, tokens: undefined }, { tokens_reader: undefined, tokens_source: 'session' })
  assert.deepEqual(limitShares([old], [cycle()], prices).get('test/a#1'), { value: 30 })
  assert.deepEqual(limitShares([old], [cycle(), cycle({ account: 'acct-b' })], prices).get('test/a#1'), { value: null, reason: LIMIT_UNKNOWN })
  assert.deepEqual(limitShares([old], [], prices).get('test/a#1'), { value: null, reason: LIMIT_UNKNOWN })
})

test('초기화 전후로 나뉜 조각은 각 주기에 따로 들어간다', () => {
  const cycles = [cycle({ resets_at: '2026-12-07T08:00:00.000Z', max_used: 40 }), cycle({ max_used: 2 })]
  const split = task(
    1,
    {
      at: '2026-12-07T06:00:00Z',
      segments: [
        { from: '2026-12-07T05:55:00Z', until: '2026-12-07T08:00:00.000Z', tokens: tokens(M) },
        { from: '2026-12-07T08:00:00.000Z', until: '2026-12-07T10:00:00Z', tokens: tokens(M) },
      ],
    },
    { merged_at: '2026-12-07T10:00:00Z' },
  )
  const other = task(2, { at: '2026-12-07T01:00:00Z' }, { merged_at: '2026-12-07T05:00:00Z' })
  const shares = limitShares([split, other], cycles, prices)
  assert.deepEqual(shares.get('test/a#1'), { value: 20 + 2 })
  assert.deepEqual(shares.get('test/a#2'), { value: 20 })
  assert.deepEqual(resetCuts(cycles, 'claude', Date.parse('2026-12-07T05:00:00Z'), Date.parse('2026-12-07T10:00:00Z')), [Date.parse('2026-12-07T08:00:00Z')])
})

test('이어 띄우기로 계정이 바뀐 뒤의 조각은 바뀐 계정 주기에 넣는다', () => {
  const cycles = [cycle(), cycle({ account: 'acct-b', max_used: 6 })]
  const moved = task(1, {
    accounts: [{ at: '2026-12-10T09:00:00Z', account: 'acct-b' }],
    segments: [
      { from: '2026-12-10T07:55:00Z', until: '2026-12-10T09:00:00Z', tokens: tokens(M) },
      { from: '2026-12-10T09:00:00Z', until: '2026-12-10T10:00:00Z', tokens: tokens(M) },
    ],
  })
  assert.deepEqual(limitShares([moved], cycles, prices).get('test/a#1'), { value: 36 })
})

test('비용을 모르는 작업은 0 이 아니라 이유로 비우고 주기 합에서 뺀다', () => {
  const grok = task(2, { agent: 'grok', effective: { agent: 'grok', model: 'grok-4.7' } })
  const shares = limitShares([task(1), grok], [cycle(), cycle({ provider: 'grok', label: '월간', limit: '월간', resets_at: '2026-12-20T00:00:00.000Z' })], prices)
  assert.deepEqual(shares.get('test/a#1'), { value: 30 })
  assert.deepEqual(shares.get('test/a#2'), { value: null, reason: NO_PRICE })
})

test('비율에는 Claude 주간, Codex 기본 한도 주간, Grok 주기만 쓰고 모델 전용 창은 쓰지 않는다', () => {
  assert.equal(isRatioCycle({ provider: 'claude', limit: '주간', label: '주간' }), true)
  assert.equal(isRatioCycle({ provider: 'claude', limit: 'Opus 주간', label: 'Opus 주간' }), false)
  assert.equal(isRatioCycle({ provider: 'codex', limit: 'codex 주간', label: '주간' }), true)
  assert.equal(isRatioCycle({ provider: 'codex', limit: 'codex_gpt_x 주간', label: '주간' }), false)
  assert.equal(isRatioCycle({ provider: 'grok', limit: '월간', label: '월간' }), true)
})

let dir: string
let saved: Record<string, string | undefined>
beforeEach(() => {
  saved = { ORCH_DIR: process.env.ORCH_DIR, GIT_CEILING_DIRECTORIES: process.env.GIT_CEILING_DIRECTORIES }
  dir = realpathSync(mkdtempSync(join(tmpdir(), 'limit-cycles-')))
  process.env.ORCH_DIR = join(dir, '.orch')
  process.env.GIT_CEILING_DIRECTORIES = dir
})
afterEach(() => {
  for (const [k, v] of Object.entries(saved))
    if (v === undefined) delete process.env[k]
    else process.env[k] = v
  rmSync(dir, { recursive: true, force: true })
})

test('한도 주기 기록은 초기화 시각을 시 단위로 맞춘 열쇠마다 큰 값만 남기고 계정을 모르는 판독은 남기지 않는다', () => {
  const at = Date.parse('2026-12-10T00:00:00Z')
  const reset = Date.parse('2026-12-14T07:59:59.986Z')
  recordLimitCycles(dir, [{ provider: 'claude', account: 'acct-a', at, windows: [{ label: '주간', used: 40, resetsAt: reset }] }])
  recordLimitCycles(dir, [
    { provider: 'claude', account: 'acct-a', at: at + 3600_000, windows: [{ label: '주간', used: 25, resetsAt: reset + 20 }] },
    { provider: 'codex', account: null, at, windows: [{ label: '주간', used: 90, resetsAt: reset, limit: 'codex' }] },
  ])
  const cycles = readLimitCycles(dir)
  assert.deepEqual(Object.keys(cycles), [cycleKey('claude', 'acct-a', '주간', reset)])
  assert.deepEqual(Object.values(cycles)[0], {
    provider: 'claude',
    account: 'acct-a',
    limit: '주간',
    label: '주간',
    max_used: 40,
    first_at: '2026-12-10T00:00:00.000Z',
    last_at: '2026-12-10T01:00:00.000Z',
    resets_at: '2026-12-14T08:00:00.000Z',
  })
  const codex = mergeReadings({}, [{ provider: 'codex', account: 'system-default', at, windows: [{ label: '주간', used: 5, resetsAt: reset, limit: 'codex' }] }])
  assert.equal(Object.values(codex)[0].limit, 'codex 주간')
  assert.equal(Object.values(combineCycles([cycles, { [Object.keys(cycles)[0]]: { ...Object.values(cycles)[0], max_used: 70 } }]))[0].max_used, 70)
})

test('상주 루프는 띄우기가 만든 기록이 있는 저장소에서만 마지막 판독 30분 뒤에 다시 읽는다', () => {
  const at = Date.parse('2026-12-10T00:00:00Z')
  assert.equal(limitCyclesDue(dir, at), false)
  recordLimitCycles(dir, [{ provider: 'claude', account: 'acct-a', at, windows: [{ label: '주간', used: 1, resetsAt: at + 86400_000 }] }])
  assert.equal(limitCyclesDue(dir, at + 29 * 60_000), false)
  assert.equal(limitCyclesDue(dir, at + 30 * 60_000), true)
})

test('한도 판독이 모두 실패해 기록이 그대로여도 마지막 시도 30분 뒤에야 다시 읽는다', () => {
  const at = Date.parse('2026-12-10T00:00:00Z')
  recordLimitCycles(dir, [{ provider: 'claude', account: 'acct-a', at, windows: [{ label: '주간', used: 1, resetsAt: at + 86400_000 }] }])
  markLimitCyclesAttempt(dir, at + 40 * 60_000)
  assert.equal(limitCyclesDue(dir, at + 60 * 60_000), false)
  assert.equal(limitCyclesDue(dir, at + 70 * 60_000), true)
})

test('월간 주기는 앞 주기 초기화 뒤부터 세어 31일 결제 기간의 첫날도 그 주기에 넣는다', () => {
  const grok = (resets_at: string, max_used: number) => cycle({ provider: 'grok', limit: '월간', label: '월간', resets_at, max_used })
  const cycles = [grok('2026-12-01T00:00:00.000Z', 10), grok('2027-01-01T00:00:00.000Z', 40)]
  const first = task(1, { agent: 'grok', effective: { agent: 'grok', model: 'claude-opus-5-5' }, at: '2026-12-01T01:00:00Z' }, { merged_at: '2026-12-01T02:00:00Z' })
  assert.deepEqual(limitShares([first], cycles, prices).get('test/a#1'), { value: 40 })
  const short = [grok('2027-02-01T00:00:00.000Z', 20), grok('2027-03-01T00:00:00.000Z', 30)]
  const late = task(2, { agent: 'grok', effective: { agent: 'grok', model: 'claude-opus-5-5' }, at: '2027-01-30T00:00:00Z' }, { merged_at: '2027-01-30T01:00:00Z' })
  assert.deepEqual(limitShares([late], short, prices).get('test/a#2'), { value: 20 })
})

test('초기화 뒤 토큰을 쓰지 않은 조각은 새 주기 기록이 없어도 알려진 한도 비율을 지우지 않는다', () => {
  const idle = task(
    1,
    {
      at: '2026-12-14T06:00:00Z',
      segments: [
        { from: '2026-12-14T05:55:00Z', until: '2026-12-14T08:00:00.000Z', tokens: tokens(M) },
        { from: '2026-12-14T08:00:00.000Z', until: '2026-12-14T09:00:00Z', tokens: tokens(0) },
      ],
    },
    { merged_at: '2026-12-14T09:00:00Z' },
  )
  assert.deepEqual(limitShares([idle], [cycle()], prices).get('test/a#1'), { value: 30 })
})
