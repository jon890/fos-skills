// 실제 기록 파일과 CLI 를 임시 폴더에서 검증한다. 외부 서비스에는 닿지 않는다.
import assert from 'node:assert/strict'
import { spawn, spawnSync } from 'node:child_process'
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { test } from 'node:test'
import { notifyUnmatched, recordUnmatched, unmatchedRecords, pruneUnmatched } from './board-unmatched.ts'
import { syncBoard } from '../../loop/steps/board.ts'
import type { StepContext, StepState } from '../../loop/steps/context.ts'
import { writeNodeBin } from '../../../tests/fixtures/merge-queue-fakes.ts'

const moduleFile = fileURLToPath(new URL('./board-unmatched.ts', import.meta.url))
const cli = fileURLToPath(new URL('../../board/board-edit.ts', import.meta.url))
const pending = [{ number: 1, done: false, text: '1. 수동 확인' }]

function fixture(t: { after(fn: () => void): void }): string {
  const repo = mkdtempSync(join(tmpdir(), 'board-unmatched-'))
  t.after(() => rmSync(repo, { recursive: true, force: true }))
  return repo
}

test('재기록·재시작 뒤 중복 전송을 막고 실패·Run 없음 뒤에는 다시 보낸다', (t) => {
  const repo = fixture(t)
  assert.equal(recordUnmatched(repo, { id: 'a' }, pending, '70'), 'BOARD-UNMATCHED a PR #70')
  let attempts = 0
  const success = () => {
    attempts++
    return { ok: true as const, id: 'sent' }
  }
  notifyUnmatched(repo, null, success)
  notifyUnmatched(repo, 'run', () => ({ ok: false, error: 'offline' }))
  assert.equal(unmatchedRecords(repo).a['70'].notified, null)
  notifyUnmatched(repo, 'run', success)
  const before = unmatchedRecords(repo).a['70']
  recordUnmatched(repo, { id: 'a' }, pending, '70')
  notifyUnmatched(repo, 'new-run', success)
  assert.equal(attempts, 1)
  assert.deepEqual(unmatchedRecords(repo).a['70'], before)
  recordUnmatched(repo, { id: 'a' }, pending, '71')
  notifyUnmatched(repo, 'new-run', success)
  assert.equal(attempts, 2)
})

test('머지 꼬리표가 모두 끝나면 배포 단계가 남아도 후속 머지는 알리지 않는다', (t) => {
  const repo = fixture(t)
  const steps = [
    { number: 1, done: true, text: '1. 머지 (#69 merge)' },
    { number: 2, done: false, text: '2. 배포 (#69 deploy)' },
  ]
  assert.equal(recordUnmatched(repo, { id: 'a' }, steps, '70'), null)
  assert.deepEqual(unmatchedRecords(repo), {})
})

test('다른 PR 의 머지 꼬리표가 아직 열려 있으면 못 맞춘 머지를 알린다', (t) => {
  const repo = fixture(t)
  const steps = [
    { number: 1, done: true, text: '1. 첫 머지 (#69 merge)' },
    { number: 2, done: false, text: '2. 둘째 머지 (#71 merge)' },
  ]
  assert.equal(recordUnmatched(repo, { id: 'a' }, steps, '70'), 'BOARD-UNMATCHED a PR #70')
  assert.equal(recordUnmatched(repo, { id: 'a' }, steps, '71'), null)
})

test('머지 꼬리표가 없으면 배포 꼬리표만 끝나도 못 맞춘 머지를 알린다', (t) => {
  const repo = fixture(t)
  const steps = [...pending, { number: 2, done: true, text: '2. 배포 (#69 deploy)' }]
  assert.equal(recordUnmatched(repo, { id: 'a' }, steps, '70'), 'BOARD-UNMATCHED a PR #70')
})

test('사라진 항목·끝난 단계·해당 PR 의 끝난 꼬리표만 기록을 지운다', (t) => {
  const repo = fixture(t)
  for (const id of ['gone', 'all', 'tag', 'failed']) for (const pr of ['70', '71']) recordUnmatched(repo, { id }, pending, pr)
  pruneUnmatched(
    repo,
    new Map([
      ['gone', null],
      ['all', []],
      ['failed', undefined],
      ['tag', [{ number: 1, done: true, text: '1. 머지 (#70 merge)' }, ...pending]],
    ]),
  )
  const records = unmatchedRecords(repo)
  assert.deepEqual(Object.keys(records).sort(), ['failed', 'tag'])
  assert.deepEqual(Object.keys(records.tag), ['71'])
  assert.deepEqual(Object.keys(records.failed), ['70', '71'])
})

test('show 는 풀린 기록을 숨기고 파일을 쓰지 않는다', (t) => {
  const repo = fixture(t)
  recordUnmatched(repo, { id: 'a' }, pending, '70')
  const board = join(repo, 'board.json')
  const run = () => spawnSync(process.execPath, [cli, 'show', 'a', '--repo', repo, '--board', board], { encoding: 'utf8' })
  writeFileSync(board, JSON.stringify({ items: [{ id: 'a', status: 'doing', details: ['1. 수동 확인'] }] }))
  const before = readFileSync(join(repo, '.orch/state/board-unmatched.json'), 'utf8')
  let result = run()
  assert.equal(result.status, 0, result.stderr)
  assert.match(result.stdout, /BOARD-UNMATCHED a PR #70/)
  writeFileSync(board, JSON.stringify({ items: [{ id: 'a', status: 'doing', details: [{ text: '1. 머지 (#70 merge)', done: true }, '2. 수동 확인'] }] }))
  result = run()
  assert.equal(result.status, 0, result.stderr)
  assert.doesNotMatch(result.stdout, /BOARD-UNMATCHED/)
  assert.equal(readFileSync(join(repo, '.orch/state/board-unmatched.json'), 'utf8'), before)
})

test('별도 프로세스의 동시 기록과 알림 확정이 기존 항목·PR 을 보존한다', async (t) => {
  const repo = fixture(t)
  recordUnmatched(repo, { id: 'a' }, pending, '70')
  const started = join(repo, 'sending')
  const waitForSend = `while (!existsSync(${JSON.stringify(started)})) Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 20);`
  const run = (source: string) =>
    new Promise<void>((resolve, reject) => {
      const child = spawn(
        process.execPath,
        ['--input-type=module', '-e', `import { existsSync, writeFileSync } from 'node:fs'; import { recordUnmatched, notifyUnmatched } from ${JSON.stringify(moduleFile)}; ${source}`],
        { stdio: ['ignore', 'ignore', 'pipe'] },
      )
      let error = ''
      child.stderr.on('data', (data) => {
        error += data
      })
      child.on('error', reject)
      child.on('exit', (code) => (code === 0 ? resolve() : reject(new Error(error))))
    })
  await Promise.all([
    run(
      `notifyUnmatched(${JSON.stringify(repo)}, 'run', () => { writeFileSync(${JSON.stringify(started)}, 'sending'); Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 5500); return {ok:true,id:'s'} })`,
    ),
    run(
      `${waitForSend} const start = Date.now(); recordUnmatched(${JSON.stringify(repo)}, {id:'a'}, ${JSON.stringify(pending)}, '70'); recordUnmatched(${JSON.stringify(repo)}, {id:'b'}, ${JSON.stringify(pending)}, '71'); if (Date.now() - start > 4000) throw new Error('전송이 기록을 막았다')`,
    ),
    run(`${waitForSend} recordUnmatched(${JSON.stringify(repo)}, {id:'a'}, ${JSON.stringify(pending)}, '72')`),
  ])
  const records = unmatchedRecords(repo)
  assert.ok(records.a['70'].notified)
  assert.ok(records.a['72'])
  assert.ok(records.b['71'])
})

test('기록 실패는 머지 반영 호출을 실패로 바꾸지 않는다', (t) => {
  const repo = fixture(t)
  mkdirSync(join(repo, '.orch'), { recursive: true })
  writeFileSync(join(repo, '.orch/state'), 'not a directory')
  assert.equal(recordUnmatched(repo, { id: 'a' }, pending, '70'), null)
})

test('루프 보드 단계는 다음 틱에 주 Run 으로 한 번 보내고 새 상태에서도 다시 보내지 않는다', async (t) => {
  const repo = fixture(t)
  assert.equal(spawnSync('git', ['init', '-q', repo]).status, 0)
  mkdirSync(join(repo, '.omc'), { recursive: true })
  writeFileSync(join(repo, '.omc/board.json'), '{"items":[]}')
  const sync = join(repo, 'sync.ts')
  writeFileSync(sync, "console.log('BOARD-SYNC 0')")
  const log = join(repo, 'sent.jsonl')
  writeNodeBin(
    repo,
    'orca',
    `const fs = require('node:fs')
fs.appendFileSync(${JSON.stringify(log)}, JSON.stringify(process.argv.slice(2)) + '\\n')
fs.writeSync(1, JSON.stringify({ok:true,result:{id:'message'}}))`,
  )
  const previous = { ORCA: process.env.ORCA, BOARD_SYNC: process.env.BOARD_SYNC }
  process.env.ORCA = join(repo, 'orca')
  process.env.BOARD_SYNC = sync
  t.after(() => {
    for (const [key, value] of Object.entries(previous)) {
      if (value === undefined) delete process.env[key]
      else process.env[key] = value
    }
  })
  recordUnmatched(repo, { id: 'a' }, pending, '70')
  const context = { repo, primary: 'primary-run', previous: {}, completions: new Map() } as StepContext
  const state = { prs: { ok: false } } as StepState
  await syncBoard(context, state)
  await syncBoard({ ...context, previous: {} }, state)
  const sent = readFileSync(log, 'utf8')
    .trim()
    .split('\n')
    .map((line) => JSON.parse(line))
  assert.equal(sent.length, 1)
  assert.equal(sent[0][sent[0].indexOf('--to') + 1], 'run:primary-run')
  assert.equal(sent[0][sent[0].indexOf('--body') + 1], 'BOARD-UNMATCHED a PR #70')
  assert.ok(unmatchedRecords(repo).a['70'].notified)
})

test('루프 보드 단계는 board-sync 가 성공한 뒤에만 다른 세션 PR 연결을 주 Run 과 함께 부른다', async (t) => {
  const repo = fixture(t)
  assert.equal(spawnSync('git', ['init', '-q', repo]).status, 0)
  mkdirSync(join(repo, '.omc'), { recursive: true })
  writeFileSync(join(repo, '.omc/board.json'), '{"items":[]}')
  const log = join(repo, 'follow.jsonl')
  const sync = join(repo, 'sync.ts')
  const follow = join(repo, 'follow.ts')
  writeFileSync(follow, `require('node:fs').appendFileSync(${JSON.stringify(log)}, JSON.stringify(process.argv.slice(2)) + '\\n'); console.log('BOARD-FOLLOW-DONE 0')`)
  const previous = { BOARD_SYNC: process.env.BOARD_SYNC, BOARD_FOLLOW: process.env.BOARD_FOLLOW }
  Object.assign(process.env, { BOARD_SYNC: sync, BOARD_FOLLOW: follow })
  t.after(() => {
    for (const [key, value] of Object.entries(previous)) {
      if (value === undefined) delete process.env[key]
      else process.env[key] = value
    }
  })
  const context = { repo, primary: 'primary-run', previous: {}, completions: new Map() } as StepContext
  const state = { prs: { ok: false } } as StepState
  writeFileSync(sync, 'process.exitCode = 1')
  await syncBoard(context, state)
  assert.throws(() => readFileSync(log, 'utf8'))
  writeFileSync(sync, "console.log('BOARD-SYNC 0')")
  const result = await syncBoard(context, state)
  const calls = readFileSync(log, 'utf8')
    .trim()
    .split('\n')
    .map((line) => JSON.parse(line))
  assert.deepEqual(calls, [['--repo', repo, '--run', 'primary-run']])
  assert.ok(
    Object.values(result.errors).every((error) => error === null),
    JSON.stringify(result.errors),
  )
})
