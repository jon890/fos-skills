// lib/records/test-times.ts 의 틱(testTimesTick)을 가짜 gh 와 임시 보드 파일로 본다. 실제 GitHub 은 부르지 않는다.
// CI 기록 모으기와 끊긴 실행 건너뛰기, 보드 항목 만들기와 목록 바꾸기, doing 항목 지키기, 닫힌 항목 다시 열기, 주간 알림과 30분 간격.
// 스펙: docs/features/test-speed/spec.md 의 REQ1 부터REQ3, DECISION13, DECISION19. 설계: docs/features/test-speed/design.md 「보드 항목과 알림」, 「CI 조회」.

import assert from 'node:assert/strict'
import { execFileSync, spawnSync } from 'node:child_process'
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { after, beforeEach, describe, test } from 'node:test'
import { fileURLToPath } from 'node:url'
import { BOARD_FIRST_LINE, BOARD_ITEM_ID, DAY_MS } from '../core/test-times.ts'
import type { TimesRecord } from '../core/test-times.ts'
import { appendRecord, readRecords, testTimesTick } from '../lib/records/test-times.ts'
import { GIT_ISOLATION } from '../../../../modules/testkit/git.ts'

const NOW = Date.parse('2026-12-06T12:00:00Z')
const FIXTURES = fileURLToPath(new URL('../../tests/fixtures/test-times/', import.meta.url))
const dirs: string[] = []
after(() => {
  for (const dir of dirs) rmSync(dir, { recursive: true, force: true })
})

// 시나리오 파일을 읽어 답하는 가짜 gh. 부른 인자를 calls.txt 에 한 줄씩 남긴다
const FAKE_GH = `#!/usr/bin/env node
const fs = require('node:fs'), path = require('node:path')
const dir = process.env.FAKE_GH_DIR
const data = JSON.parse(fs.readFileSync(path.join(dir, 'scenario.json'), 'utf8'))
const args = process.argv.slice(2)
fs.appendFileSync(path.join(dir, 'calls.txt'), args.join(' ') + '\\n')
if (args[0] === 'run' && args[1] === 'list') {
  const event = args[args.indexOf('--event') + 1]
  process.stdout.write(JSON.stringify(event === 'schedule' ? data.scheduledRuns : data.runs))
  process.exit(0)
}
if (args[0] === 'run' && args[1] === 'view') { process.stdout.write(JSON.stringify({ jobs: data.jobs[args[2]] ?? [{ name: 'shard', conclusion: 'success' }] })); process.exit(0) }
if (args[0] === 'run' && args[1] === 'download') {
  const files = data.artifacts[args[2]]
  if (!files) { process.stderr.write('no valid artifacts found to download'); process.exit(1) }
  const out = args[args.indexOf('--dir') + 1]
  if (Array.isArray(files)) {
    files.forEach((file, i) => { fs.mkdirSync(path.join(out, 'test-times-' + (i + 1)), { recursive: true }); fs.copyFileSync(path.join(data.fixtures, file), path.join(out, 'test-times-' + (i + 1), 'summary.txt')) })
  } else {
    for (const [name, xml] of Object.entries(files)) {
      fs.mkdirSync(path.join(out, name), { recursive: true })
      fs.writeFileSync(path.join(out, name, 'results.xml'), xml)
    }
  }
  process.exit(0)
}
process.exit(1)
`

type TestRun = { databaseId: number; headSha: string; conclusion: string; updatedAt: string }
type Scenario = { runs: TestRun[]; scheduledRuns: TestRun[]; jobs: Record<string, { name: string; conclusion: string }[]>; artifacts: Record<string, string[] | Record<string, string>> }
type Sent = { kind: string; text: string }

function setup(scenario: Partial<Scenario> = {}, config: Record<string, unknown> = { workflow: 'ci.yml' }) {
  const dir = mkdtempSync(join(tmpdir(), 'test-times-loop-'))
  dirs.push(dir)
  const repo = join(dir, 'repo')
  mkdirSync(repo)
  execFileSync('git', ['init', '-q'], { cwd: repo, env: { ...process.env, ...GIT_ISOLATION } })
  const bin = join(dir, 'bin')
  mkdirSync(bin)
  writeFileSync(join(bin, 'gh'), FAKE_GH)
  chmodSync(join(bin, 'gh'), 0o755)
  const setScenario = (next: Partial<Scenario>) => writeFileSync(join(bin, 'scenario.json'), JSON.stringify({ runs: [], scheduledRuns: [], jobs: {}, artifacts: {}, fixtures: FIXTURES, ...next }))
  setScenario(scenario)
  const board = join(dir, 'board.json')
  writeFileSync(board, JSON.stringify({ items: [] }))
  mkdirSync(join(repo, '.orch'))
  writeFileSync(join(repo, '.orch', 'config.json'), JSON.stringify({ finish: { board }, test_times: config }))
  process.env.GH = join(bin, 'gh')
  process.env.FAKE_GH_DIR = bin
  process.env.ORCH_DIR = join(repo, '.orch')
  const sent: Sent[] = []
  const tick = (now = NOW, force = true) =>
    testTimesTick(
      repo,
      (kind, text) => {
        sent.push({ kind, text })
      },
      now,
      force,
    )
  const item = () => (JSON.parse(readFileSync(board, 'utf8')).items as Record<string, unknown>[]).find((entry) => entry.id === BOARD_ITEM_ID)
  const lines = () => ((item()?.details ?? []) as { text: string }[]).map((line) => line.text)
  const calls = () => (existsSync(join(bin, 'calls.txt')) ? readFileSync(join(bin, 'calls.txt'), 'utf8') : '')
  const setItem = (patch: Record<string, unknown>) =>
    writeFileSync(board, JSON.stringify({ items: [{ id: BOARD_ITEM_ID, title: '느린 테스트 줄이기', details: [{ text: '맡은 worker 의 단계', done: false }], ...patch }] }))
  return { repo, board, sent, tick, item, lines, calls, setItem, setScenario }
}

function ciRun(databaseId: number, offsetMs = 0): TestRun {
  return { databaseId, headSha: 'abc', conclusion: 'success', updatedAt: new Date(NOW + offsetMs).toISOString() }
}

function junit(name: string, time: number, failures = 0): string {
  return `<testsuite name="${name}" time="${time}" failures="${failures}"/>`
}

function slowRecord(daysAgo: number, sec = 150, run = `r${daysAgo}`): TimesRecord {
  return { v: 1, source: 'ci', run, sha: null, at: new Date(NOW - daysAgo * DAY_MS).toISOString(), totalSec: 600, files: { 'slow.spec.ts': sec, 'fast.spec.ts': 3 }, failed: [], machine: null }
}

function seed(repo: string, records: TimesRecord[]) {
  for (const record of records) appendRecord(repo, record, NOW)
}

beforeEach(() => {
  process.env.ORCH_GH_CACHE = '0'
})

describe('CI 기록 모으기', () => {
  test('push와 정기 실행에 건너뛴 job이 있어도 실행된 job의 시간을 각각 기록한다', () => {
    const t = setup(
      {
        runs: [ciRun(1, -1000)],
        scheduledRuns: [ciRun(2)],
        jobs: {
          1: [{ name: 'browser', conclusion: 'skipped' }],
          2: [{ name: 'unit', conclusion: 'skipped' }],
        },
        artifacts: {
          1: { 'test-times-unit-attempt-1': junit('unit', 2) },
          2: { 'test-times-browser-chromium-1-attempt-1': junit('browser', 3) },
        },
      },
      { workflow: 'ci.yml', format: 'junit' },
    )
    // 이전 수집기가 건너뛴 실행도 읽는다
    const state = join(t.repo, '.orch', 'state')
    mkdirSync(state)
    writeFileSync(join(state, 'test-times-skipped.json'), JSON.stringify({ 1: new Date(NOW).toISOString() }))
    assert.deepEqual(t.tick().collected?.recorded, ['1', '2'])
    assert.deepEqual(
      readRecords(t.repo).map((r) => r.files),
      [{ unit: 2 }, { browser: 3 }],
    )
    assert.match(t.calls(), /^run list --workflow ci\.yml --branch main --event schedule --status completed/m)
  })

  test('재시도된 프로젝트와 shard는 최신 시도의 시간과 성공 여부로 갱신하고 나머지 job의 결과는 남긴다', () => {
    const first = {
      'test-times-browser-chromium-1-attempt-2': junit('browser', 2, 1),
      'test-times-browser-chromium-2-attempt-1': junit('otherShard', 4),
      'test-times-browser-firefox-1-attempt-1': junit('otherProject', 5),
      'test-times-unit': junit('unit', 6),
    }
    const t = setup({ runs: [ciRun(1)], artifacts: { 1: first } }, { workflow: 'ci.yml', format: 'junit' })
    assert.deepEqual(t.tick().collected?.recorded, ['1'])
    assert.deepEqual(readRecords(t.repo)[0].failed, ['browser'])
    t.setScenario({
      runs: [ciRun(1, 1000)],
      artifacts: { 1: { ...first, 'test-times-browser-chromium-1-attempt-10': junit('browser', 3) } },
    })
    assert.deepEqual(t.tick(NOW + 1000).collected?.recorded, ['1'])
    const records = readRecords(t.repo)
    assert.equal(records.length, 1)
    assert.deepEqual(records[0].failed, [])
    assert.deepEqual(records[0].files, { browser: 3, otherShard: 4, otherProject: 5, unit: 6 })
    assert.equal(records[0].totalSec, 18)
  })

  test('수집이 계속 0건이면 top이 앞 조회에서 artifact를 찾지 못한 이유를 낸다', () => {
    const t = setup({ runs: [ciRun(1)] })
    assert.deepEqual(t.tick().collected?.skipped, ['1'])
    assert.deepEqual(t.tick().collected?.skipped, [])
    const cli = new URL('./orch-test-times.ts', import.meta.url)
    const top = spawnSync(process.execPath, [fileURLToPath(cli), 'top', '--repo', t.repo], { encoding: 'utf8' })
    assert.equal(top.stdout.trim(), 'TEST-TIMES-NONE test-times-*에 맞는 artifact가 없다', top.stderr)
  })

  test('보존 기간이 지난 정기 실행이 많아도 최신 push 실행의 시간을 바로 기록한다', () => {
    const old = [60, 61, 62].map((days, i) => ({
      ...ciRun(i + 2, -days * DAY_MS),
      conclusion: 'cancelled',
    }))
    const t = setup({
      runs: [ciRun(1)],
      scheduledRuns: old,
      artifacts: { 1: ['summary-shard1.txt', 'summary-shard2.txt'] },
    })
    assert.deepEqual(t.tick().collected?.recorded, ['1'])
    assert.deepEqual(t.tick().collected?.skipped, [])
  })

  test('모든 shard 가 끝까지 돈 실행만 기록하고, 취소, 끊긴 job, 끝 줄 없는 요약, 빠진 shard, artifact 없음은 건너뛰어 다시 내려받지 않는다(REQ1, DECISION13)', () => {
    const at = (h: number) => new Date(NOW - h * 3600_000).toISOString()
    const t = setup({
      runs: [
        { databaseId: 101, headSha: 'a', conclusion: 'success', updatedAt: at(5) },
        { databaseId: 102, headSha: 'b', conclusion: 'failure', updatedAt: at(4) },
        { databaseId: 103, headSha: 'c', conclusion: 'cancelled', updatedAt: at(3) },
        { databaseId: 104, headSha: 'd', conclusion: 'success', updatedAt: at(2) },
        { databaseId: 105, headSha: 'e', conclusion: 'success', updatedAt: at(1) },
        { databaseId: 106, headSha: 'f', conclusion: 'failure', updatedAt: at(0.5) },
      ],
      jobs: {
        102: [
          { name: 'Tests shard 1', conclusion: 'success' },
          { name: 'Tests shard 2', conclusion: 'cancelled' },
        ],
      },
      artifacts: { 101: ['summary-shard1.txt', 'summary-shard2.txt'], 102: ['summary-shard1.txt'], 104: ['summary-shard1.txt', 'summary-cut.txt'], 106: ['summary-shard1.txt'] },
    })
    // 한 번 조회에 세 실행까지만 본다
    assert.deepEqual(t.tick().collected, { recorded: ['101'], skipped: ['102', '103'], error: null })
    assert.deepEqual(t.tick().collected, { recorded: [], skipped: ['104', '105', '106'], error: null })
    const [record] = readRecords(t.repo)
    assert.equal(record.run, '101')
    assert.equal(record.sha, 'a')
    assert.equal(record.totalSec, 712.4)
    assert.deepEqual(record.failed, ['skills/orch/tests/flaky.spec.ts'])
    assert.match(t.calls(), /^run list --workflow ci\.yml --branch main --event push --status completed/m)
    // artifact 내려받기는 저장소 gh 캐시를 비우지 않는다(쓰기로 세면 캐시 세대 파일이 생긴다)
    assert.equal(existsSync(join(t.repo, '.orch', 'state', 'gh', 'generation')), false)
    const before = t
      .calls()
      .split('\n')
      .filter((line) => line.startsWith('run download')).length
    assert.deepEqual(t.tick().collected, { recorded: [], skipped: [], error: null })
    assert.equal(
      t
        .calls()
        .split('\n')
        .filter((line) => line.startsWith('run download')).length,
      before,
    )
  })

  test('설정에 workflow 가 없으면 gh 를 부르지 않고 아무것도 하지 않는다(REQ4)', () => {
    const t = setup({}, {})
    assert.equal(t.tick().ran, false)
    assert.equal(t.calls(), '')
  })

  test('조회는 30분에 한 번이다', () => {
    const t = setup()
    assert.equal(t.tick(NOW, false).ran, true)
    assert.equal(t.tick(NOW + 10 * 60_000, false).ran, false)
    assert.equal(t.tick(NOW + 31 * 60_000, false).ran, true)
  })
})

describe('보드 항목', () => {
  test('기준을 넘으면 test-speed-slow 를 wait 로 만들고 TEST-TIMES-SLOW 를 한 번 보낸다. 결과가 같으면 다시 쓰지 않는다(REQ2)', () => {
    const t = setup()
    seed(t.repo, [slowRecord(3), slowRecord(2), slowRecord(1)])
    assert.equal(t.tick().board?.action, 'created')
    assert.equal(t.item()?.status, 'wait')
    assert.deepEqual(t.lines(), [BOARD_FIRST_LINE, 'slow.spec.ts 중앙값 150s (120초 초과)'])
    assert.deepEqual(
      t.sent.filter((s) => s.kind === 'TEST-TIMES-SLOW'),
      [{ kind: 'TEST-TIMES-SLOW', text: `1개, 항목 ${BOARD_ITEM_ID}` }],
    )
    assert.equal(t.tick().board?.action, 'kept')
    assert.equal(t.sent.filter((s) => s.kind === 'TEST-TIMES-SLOW').length, 1)
  })

  test('항목이 wait 로 열려 있는 동안은 새 항목 없이 목록만 바꾸고 알리지 않는다(DECISION19)', () => {
    const t = setup()
    seed(t.repo, [slowRecord(3), slowRecord(2), slowRecord(1)])
    t.tick()
    seed(t.repo, [slowRecord(0.5, 200), slowRecord(0.4, 200), slowRecord(0.3, 200)])
    assert.equal(t.tick().board?.action, 'updated')
    assert.deepEqual(t.lines(), [BOARD_FIRST_LINE, 'slow.spec.ts 중앙값 200s (120초 초과)'])
    assert.equal(t.sent.filter((s) => s.kind === 'TEST-TIMES-SLOW').length, 1)
  })

  test('누가 맡아 doing 인 항목은 맡은 쪽의 단계 줄을 지키려고 건드리지 않는다', () => {
    const t = setup()
    t.setItem({ status: 'doing', progress: '0/1' })
    seed(t.repo, [slowRecord(3), slowRecord(2), slowRecord(1)])
    assert.equal(t.tick().board?.action, 'kept')
    assert.deepEqual(t.lines(), ['맡은 worker 의 단계'])
    assert.equal(t.sent.filter((s) => s.kind === 'TEST-TIMES-SLOW').length, 0)
  })

  test('닫힌 항목은 닫은 뒤의 기록만으로 다시 판단해, 그 기록이 3회 쌓이고도 넘을 때만 다시 연다(DECISION19)', () => {
    const t = setup()
    seed(t.repo, [slowRecord(5), slowRecord(4), slowRecord(3)])
    t.setItem({ status: 'done', stepAt: new Date(NOW - 2.5 * DAY_MS).toISOString() })
    seed(t.repo, [slowRecord(2), slowRecord(1)])
    assert.equal(t.tick().board?.action, 'kept')
    assert.equal(t.item()?.status, 'done')
    seed(t.repo, [slowRecord(0.5)])
    assert.equal(t.tick().board?.action, 'reopened')
    assert.equal(t.item()?.status, 'wait')
    assert.deepEqual(t.lines(), [BOARD_FIRST_LINE, 'slow.spec.ts 중앙값 150s (120초 초과)'])
    assert.equal(t.sent.filter((s) => s.kind === 'TEST-TIMES-SLOW').length, 1)
  })

  test('닫은 항목을 보드에서 지워도 기억한 닫은 시각 뒤 기록으로만 판단해, 닫기 전 기록으로 바로 다시 만들지 않는다(DECISION19)', () => {
    const t = setup()
    seed(t.repo, [slowRecord(5), slowRecord(4), slowRecord(3)])
    t.setItem({ status: 'done', stepAt: new Date(NOW - 2.5 * DAY_MS).toISOString() })
    assert.equal(t.tick().board?.action, 'kept')
    writeFileSync(t.board, JSON.stringify({ items: [] }))
    assert.equal(t.tick().board?.action, 'kept')
    assert.equal(t.item(), undefined)
    seed(t.repo, [slowRecord(2), slowRecord(1), slowRecord(0.5)])
    assert.equal(t.tick().board?.action, 'created')
    assert.equal(t.sent.filter((s) => s.kind === 'TEST-TIMES-SLOW').length, 1)
  })

  test('TEST-TIMES-SLOW 를 보내지 못하면 다음 조회가 다시 보낸다', () => {
    const t = setup()
    seed(t.repo, [slowRecord(3), slowRecord(2), slowRecord(1)])
    assert.throws(
      () =>
        testTimesTick(
          t.repo,
          (kind) => {
            if (kind === 'TEST-TIMES-SLOW') throw new Error('전송 실패')
          },
          NOW,
          true,
        ),
      /전송 실패/,
    )
    t.tick()
    assert.deepEqual(
      t.sent.filter((s) => s.kind === 'TEST-TIMES-SLOW'),
      [{ kind: 'TEST-TIMES-SLOW', text: `1개, 항목 ${BOARD_ITEM_ID}` }],
    )
    t.tick()
    assert.equal(t.sent.filter((s) => s.kind === 'TEST-TIMES-SLOW').length, 1)
  })

  test('기준을 넘는 것이 없으면 보드를 건드리지 않는다', () => {
    const t = setup()
    seed(t.repo, [slowRecord(3, 10), slowRecord(2, 10), slowRecord(1, 10)])
    assert.equal(t.tick().board?.action, 'none')
    assert.equal(t.item(), undefined)
  })
})

describe('주간 알림', () => {
  test('기준을 넘지 않아도 7일마다 상위 목록을 TEST-TIMES-WEEKLY 로 보내고, 그 사이에는 보내지 않으며 보드 항목은 만들지 않는다(REQ3)', () => {
    const t = setup()
    seed(t.repo, [slowRecord(2, 10), slowRecord(1, 10)])
    t.tick(NOW)
    const weekly = t.sent.filter((s) => s.kind === 'TEST-TIMES-WEEKLY')
    assert.equal(weekly.length, 1)
    assert.match(weekly[0].text, /^느린 테스트 상위 2개/)
    assert.match(weekly[0].text, /1\. slow\.spec\.ts 10s/)
    t.tick(NOW + 1 * DAY_MS)
    assert.equal(t.sent.filter((s) => s.kind === 'TEST-TIMES-WEEKLY').length, 1)
    t.tick(NOW + 8 * DAY_MS)
    assert.equal(t.sent.filter((s) => s.kind === 'TEST-TIMES-WEEKLY').length, 2)
    assert.equal(t.item(), undefined)
  })

  test('CI 기록이 없으면 주간 알림을 보내지 않는다', () => {
    const t = setup()
    t.tick()
    assert.deepEqual(t.sent, [])
  })
})
