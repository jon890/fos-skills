import assert from 'node:assert/strict'
import { spawnSync } from 'node:child_process'
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { test, type TestContext } from 'node:test'
import { boardHold } from '../../core/auto-merge.ts'
import { readBoard } from './board.ts'

// 작업 보고와 수정 요청 보내기를 GitHub 포트의 메모리 모델로 돌리는 같은 프로세스 실행기
const RUNNER = join(import.meta.dirname, '../../../tests/fixtures/github-memory-main.ts')
const BEFORE = 'a'.repeat(40)
const AFTER = 'b'.repeat(40)
const MANUAL = { text: '머지 보류: 배포 창 대기', done: false }

function setup(t: TestContext) {
  const repo = mkdtempSync(join(tmpdir(), 'orch-fix-hold-'))
  t.after(() => rmSync(repo, { recursive: true, force: true }))
  const git = spawnSync('git', ['init', '-q', '-b', 'feat/work'], { cwd: repo, encoding: 'utf8' })
  assert.equal(git.status, 0, git.stderr)
  mkdirSync(join(repo, '.orch'))
  const board = join(repo, '.orch', 'board.json')
  function seed(details: unknown[] = []) {
    writeFileSync(board, JSON.stringify({ items: [{ id: 'job', status: 'doing', branch: 'feat/work', pr: '#42, #43', next: ['1. 머지'], details }] }))
  }
  seed()
  // GitHub 은 메모리 모델이다(fixtures/github-memory-main.ts). PR 42 의 HEAD 와 브랜치는 실행마다 FAKE_HEAD, FAKE_BRANCH 로 정한다
  const memoryFile = join(repo, 'memory.json')
  const ghArgv = join(repo, 'gh-argv')
  const fakeOrca = join(repo, 'orca')
  writeFileSync(
    fakeOrca,
    `#!${process.execPath}
const fs = require('node:fs')
const [group, command] = process.argv.slice(2)
let result = {}
if (group === 'orchestration' && command === 'worker-show') {
  result = { dispatch: { status: 'running' }, worker: { worktreeId: process.cwd() } }
}
if (group === 'orchestration' && command === 'check') result = { dispatchId: 'ctx_1' }
if (command === 'send') {
  const lines = JSON.parse(fs.readFileSync(process.env.FAKE_BOARD, 'utf8')).items[0].details
  if (process.env.EXPECT_HOLD === '1' && !lines.some(line => !line.done && line.text.startsWith('머지 보류: 수정 요청 #42 '))) {
    process.stdout.write('{}')
    process.exitCode = 1
    return
  }
  if (process.env.FAKE_PASSIVE === '1') result = { recordedOnTask: 'task_1' }
  else result = { message: { id: 'msg_1' } }
}
process.stdout.write(JSON.stringify({ ok: true, result }))
`,
    { mode: 0o755 },
  )
  function cli(script: string, args: string[], options: NodeJS.ProcessEnv = {}) {
    const env = {
      ...process.env,
      ORCA: fakeOrca,
      ORCH_DIR: join(repo, '.orch'),
      ORCH_MACHINE_DIR: repo,
      FAKE_BOARD: board,
      FAKE_HEAD: BEFORE,
      FAKE_BRANCH: 'feat/work',
      ...options,
      GITHUB_MEMORY: memoryFile,
      FAKE_GH_CALLS: ghArgv,
    }
    const pr = { headRefName: env.FAKE_BRANCH, headRefOid: env.FAKE_HEAD, state: 'OPEN', url: 'https://github.com/o/r/pull/42' }
    writeFileSync(memoryFile, JSON.stringify({ state: { prs: { 42: pr } } }))
    const done = spawnSync(process.execPath, [RUNNER, join(import.meta.dirname, '../../../scripts/worker', script), ...args], { cwd: repo, encoding: 'utf8', env })
    // 포트를 거치지 않은 gh 호출은 없어야 한다
    assert.equal(existsSync(ghArgv) ? readFileSync(ghArgv, 'utf8') : '', '')
    return done
  }
  function send(args: string[] = [], options: NodeJS.ProcessEnv = {}) {
    return cli('send-to-worker.ts', ['--dispatch', 'ctx_1', '--no-reply', '--body', '고쳐 주세요', ...args], options)
  }
  function ready(head: string, remote = head, dispatch = 'ctx_1', options: NodeJS.ProcessEnv = {}) {
    return cli('worker-report.ts', ['--from', 'term_1', '--task-id', 'task_1', '--dispatch-id', dispatch, '--ready', '42', '--head', head], { FAKE_HEAD: remote, ...options })
  }
  function readyFilled() {
    return cli('worker-report.ts', ['--from', 'term_1', '--task-id', 'task_1', '--ready', '42', '--head', AFTER], { FAKE_HEAD: AFTER })
  }
  return { seed, send, ready, readyFilled, item: () => readBoard(board)[0] }
}

test('수정 요청은 전송 전에 대상 PR 만 보류하고, 바뀐 원격 head 로 준비 보고하면 그 보류만 끝낸다', (t) => {
  const c = setup(t)
  const sent = c.send(['--fix-pr', '42'], { EXPECT_HOLD: '1' })
  assert.equal(sent.status, 0, sent.stderr)
  assert.match(boardHold(c.item(), 42, 'github.com/o/r') ?? '', /수정 요청 #42/)
  assert.match(boardHold(c.item(), 42, 'github.com/o/r', false) ?? '', /수정 요청 #42/)
  assert.equal(boardHold(c.item(), 43), null)
  assert.equal(boardHold(c.item(), 42, 'github.com/o/other'), null)

  for (const report of [() => c.ready(BEFORE), () => c.ready(AFTER, BEFORE), () => c.ready(AFTER, AFTER, 'ctx_other'), () => c.ready(AFTER, AFTER, 'ctx_1', { FAKE_PASSIVE: '1' })]) {
    const result = report()
    assert.match(boardHold(c.item(), 42) ?? '', /수정 요청 #42/, result.stderr)
  }
  const withManual = c.item().details as unknown[]
  c.seed([...withManual, MANUAL])
  const ready = c.ready(AFTER)
  assert.equal(ready.status, 0, ready.stderr)
  assert.equal(boardHold(c.item(), 42), MANUAL.text)
  assert.deepEqual(
    (c.item().details as { done: boolean }[]).map((line) => line.done),
    [true, false],
  )
})

test('--dispatch-id 를 빼고 준비 보고해도 Orca 가 알려 준 dispatch 로 보류를 끝낸다', (t) => {
  const c = setup(t)
  const sent = c.send(['--fix-pr', '42'], { EXPECT_HOLD: '1' })
  assert.equal(sent.status, 0, sent.stderr)
  const ready = c.readyFilled()
  assert.equal(ready.status, 0, ready.stderr)
  assert.match(ready.stderr, /--dispatch-id ctx_1\(Orca 조회\)/)
  assert.equal(boardHold(c.item(), 42), null)
})

test('일반 메시지는 보류를 만들지 않고, 다른 브랜치의 PR 에 대한 수정 요청은 전송하지 않는다', (t) => {
  const c = setup(t)
  const sent = c.send()
  assert.equal(sent.status, 0, sent.stderr)
  assert.equal(boardHold(c.item(), 42), null)
  const wrong = c.send(['--fix-pr', '42'], { FAKE_BRANCH: 'feat/other' })
  assert.equal(wrong.status, 1, wrong.stderr)
  assert.match(wrong.stderr, /워크트리의 브랜치와 다르다/)
  assert.doesNotMatch(wrong.stdout, /delivered:|SENT/)
  assert.equal(boardHold(c.item(), 42), null)
})
