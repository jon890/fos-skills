import assert from 'node:assert/strict'
import { chmodSync, mkdirSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { afterEach, test } from 'node:test'
import { tempDir } from '../../../modules/testkit/temp.ts'
import { exhaustedWindows } from '../scripts/core/model-limits.ts'
import { grokBin, parseGrokUsage, readGrokLimits } from '../scripts/lib/grok-limits.ts'

const now = Date.now()
const future = new Date(now + 3_600_000).toISOString()
// Grok CLI 2.0.6 통합판의 성공 응답 꼴. 계정 내용과 실측 수치는 뺐다
const ok = (extra: Record<string, unknown> = {}) => JSON.stringify({
  status: 'ok', plan: 'Plan', period: 'weekly', usedPercent: 26.11, resetsAt: future,
  payAsYouGo: { mode: 'unlimited', usedCents: 0 }, partialFailure: null, ...extra,
})

function fakeGrok(dir: string, body: string): string {
  const bin = join(dir, 'grok')
  writeFileSync(bin, `#!/bin/sh\n${body}\n`)
  chmodSync(bin, 0o755)
  return bin
}

const savedBin = process.env.GROK_BIN
afterEach(() => {
  if (savedBin === undefined) delete process.env.GROK_BIN
  else process.env.GROK_BIN = savedBin
})

test('REQ8: grok usage --json 의 성공 응답을 주간 창 하나로 옮기고 100% 면 소진으로 본다', () => {
  const read = parseGrokUsage(ok())
  assert.deepEqual(read, { windows: [{ label: '주간', used: 26.11, resetsAt: Date.parse(future) }] })
  assert.equal(exhaustedWindows(read.windows, now).length, 0)
  const full = parseGrokUsage(ok({ usedPercent: 100 }))
  assert.equal(exhaustedWindows(full.windows, now).length, 1)
})

test('REQ8: 초기화 시각이 지난 100% 응답은 소진으로 보지 않는다', () => {
  const past = parseGrokUsage(ok({ usedPercent: 100, resetsAt: new Date(now - 1000).toISOString() }))
  assert.equal(past.unknown, undefined)
  assert.equal(exhaustedWindows(past.windows, now).length, 0)
})

test('REQ8: 응답이 JSON 이 아니거나 성공 상태가 아니거나 값이 빠지면 원문 없이 이유만 남긴 미확인이다', () => {
  const cases: [string, RegExp][] = [
    ['Error: secret-ish text', /JSON 이 아니다/],
    [JSON.stringify({ status: 'error', usedPercent: 100 }), /성공 상태가 아니다/],
    [ok({ period: '' }), /한도 기간이 없다/],
    [ok({ usedPercent: '26' }), /사용률이 없다/],
    [ok({ resetsAt: 'not-a-date' }), /초기화 시각이 없다/],
  ]
  for (const [stdout, reason] of cases) {
    const read = parseGrokUsage(stdout)
    assert.deepEqual(read.windows, [], stdout)
    assert.match(read.unknown ?? '', reason, stdout)
    assert.doesNotMatch(read.unknown ?? '', /secret-ish/)
  }
})

test('REQ8: 공식 명령을 불러 성공 응답을 읽고, 실패 종료와 없는 실행 파일과 시간 초과는 미확인으로 낸다', t => {
  const dir = { path: tempDir('grok-limits-', t) }
  const good = fakeGrok(dir.path, `[ "$1 $2" = "usage --json" ] || exit 9\necho '${ok({ usedPercent: 100 })}'`)
  assert.equal(readGrokLimits(good).windows[0]?.used, 100)

  mkdirSync(join(dir.path, 'old'))
  const old = fakeGrok(join(dir.path, 'old'), 'echo "Error: Run /usage inside grok instead." >&2; exit 1')
  assert.deepEqual(readGrokLimits(old), { windows: [], unknown: 'grok usage 가 요금제 한도를 내지 않았다(종료 코드 1)' })

  assert.deepEqual(readGrokLimits(join(dir.path, 'missing')), { windows: [], unknown: 'grok 실행 파일을 찾지 못했다' })

  mkdirSync(join(dir.path, 'slow'))
  const slow = fakeGrok(join(dir.path, 'slow'), 'exec sleep 5')
  assert.match(readGrokLimits(slow, 200).unknown ?? '', /초 안에 끝나지 않았다/)
})

test('REQ8: 실행 파일은 GROK_BIN, 없으면 Orca 가 설치한 가장 높은 버전의 grok 을 쓴다', t => {
  const dir = { path: tempDir('grok-bin-', t) }
  delete process.env.GROK_BIN
  const savedPath = process.env.PATH
  t.after(() => { process.env.PATH = savedPath })
  process.env.PATH = ''
  assert.equal(grokBin(dir.path), 'grok')
  const runtimes = join(dir.path, 'Library', 'Application Support', 'orca', 'agent-runtimes', 'grok')
  for (const version of ['1.0.104', '2.0.6', '1.10.0']) {
    mkdirSync(join(runtimes, version, 'bin'), { recursive: true })
    writeFileSync(join(runtimes, version, 'bin', 'grok'), '')
  }
  assert.equal(grokBin(dir.path), join(runtimes, '2.0.6', 'bin', 'grok'))
  // PATH 에 grok 이 있으면 Orca 의 설치본보다 먼저 쓴다
  const own = join(dir.path, 'own-bin')
  mkdirSync(own)
  fakeGrok(own, 'exit 0')
  process.env.PATH = own
  assert.equal(grokBin(dir.path), join(own, 'grok'))
  process.env.GROK_BIN = '/fixed/grok'
  assert.equal(grokBin(dir.path), '/fixed/grok')
})
