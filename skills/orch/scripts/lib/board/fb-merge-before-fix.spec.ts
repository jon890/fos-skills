// 수정 요청 보내기(worker/send-to-worker.ts)가 거는 머지 보류와 준비 보고(worker/worker-report.ts)가 그 보류를 끝내는 흐름을 본다.
// 프로세스를 띄우지 않는다. 두 스크립트의 main 을 tests/helpers/in-process.ts 의 inProcess 로 부르고,
// GitHub 은 메모리 모델(fixtures/github-spec.ts 의 memoryOf), git 은 git 메모리 가짜(MemoryGit), orca 는 아래 orcaFake 가 답한다.
import assert from 'node:assert/strict'
import { mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { test, type TestContext } from 'node:test'
import { MemoryGit } from '../../../../../modules/testkit/git-memory.ts'
import { memoryOf } from '../../../tests/fixtures/github-spec.ts'
import { inProcess } from '../../../tests/helpers/in-process.ts'
import { boardHold } from '../../core/auto-merge.ts'
import { main as sendMain } from '../../worker/send-to-worker.ts'
import { main as reportMain } from '../../worker/worker-report.ts'
import { withGitHub } from '../github/port.ts'
import type { RunOptions, RunResult, Runner } from '../proc.ts'
import { readBoard } from './board.ts'

const BEFORE = 'a'.repeat(40)
const AFTER = 'b'.repeat(40)
const MANUAL = { text: '머지 보류: 배포 창 대기', done: false }
const ORCA = 'orca-fake'

type Fake = { EXPECT_HOLD?: string; FAKE_PASSIVE?: string; FAKE_HEAD?: string; FAKE_BRANCH?: string }

function setup(t: TestContext) {
  const repo = realpathSync(mkdtempSync(join(tmpdir(), 'orch-fix-hold-')))
  t.after(() => rmSync(repo, { recursive: true, force: true }))
  const mem = new MemoryGit()
  assert.equal(mem.run(['init', '-q', '-b', 'feat/work', repo]).code, 0)
  mkdirSync(join(repo, '.orch'))
  const board = join(repo, '.orch', 'board.json')
  function seed(details: unknown[] = []) {
    writeFileSync(board, JSON.stringify({ items: [{ id: 'job', status: 'doing', branch: 'feat/work', pr: '#42, #43', next: ['1. 머지'], details }] }))
  }
  seed()
  // 가짜 orca. worker-show 는 이 저장소를 워크트리로, check 는 dispatch ctx_1 을 낸다.
  // send 는 EXPECT_HOLD 면 보드에 수정 요청 보류가 걸린 뒤에만 받고, FAKE_PASSIVE 면 Task 에만 적힌 답을 낸다
  const orcaFake =
    (fake: Fake) =>
    (argv: string[], opts: RunOptions, refuse: Runner): RunResult => {
      if (argv[0] === 'git') return mem.run(argv.slice(1), { cwd: opts.cwd })
      if (argv[0] !== ORCA) return refuse(argv, opts)
      const [group, command] = argv.slice(1)
      const done = (code: number, body: unknown): RunResult => ({ code, stdout: JSON.stringify(body), stderr: '', timedOut: false })
      let result: unknown = {}
      if (group === 'orchestration' && command === 'worker-show') result = { dispatch: { status: 'running' }, worker: { worktreeId: repo } }
      if (group === 'orchestration' && command === 'check') result = { dispatchId: 'ctx_1' }
      if (command === 'send') {
        const lines = (JSON.parse(readFileSync(board, 'utf8')).items[0].details ?? []) as { done: boolean; text: string }[]
        if (fake.EXPECT_HOLD === '1' && !lines.some((line) => !line.done && line.text.startsWith('머지 보류: 수정 요청 #42 '))) return done(1, {})
        result = fake.FAKE_PASSIVE === '1' ? { recordedOnTask: 'task_1' } : { message: { id: 'msg_1' } }
      }
      return done(0, { ok: true, result })
    }
  async function cli(script: (argv: string[]) => number | Promise<number>, args: string[], fake: Fake = {}) {
    const pr = { headRefName: fake.FAKE_BRANCH ?? 'feat/work', headRefOid: fake.FAKE_HEAD ?? BEFORE, state: 'OPEN', url: 'https://github.com/o/r/pull/42' }
    const memory = memoryOf({ state: { prs: { 42: pr } } } as Parameters<typeof memoryOf>[0])
    const env = { ORCA, ORCH_DIR: join(repo, '.orch'), ORCH_MACHINE_DIR: repo, GIT_DIR: undefined, GIT_WORK_TREE: undefined, ORCA_TERMINAL_HANDLE: undefined }
    const done = await inProcess(() => withGitHub(memory, () => script(args)), { env, cwd: repo, runner: orcaFake(fake) })
    // 포트를 거치지 않은 gh 호출과 가짜가 모르는 명령은 없어야 한다
    assert.deepEqual(done.spawned, [], '가짜가 모르는 명령')
    return { status: done.code, stdout: done.stdout, stderr: done.stderr }
  }
  function send(args: string[] = [], fake: Fake = {}) {
    return cli(sendMain, ['--dispatch', 'ctx_1', '--no-reply', '--body', '고쳐 주세요', ...args], fake)
  }
  function ready(head: string, remote = head, dispatch = 'ctx_1', fake: Fake = {}) {
    return cli(reportMain, ['--from', 'term_1', '--task-id', 'task_1', '--dispatch-id', dispatch, '--ready', '42', '--head', head], { FAKE_HEAD: remote, ...fake })
  }
  function readyFilled() {
    return cli(reportMain, ['--from', 'term_1', '--task-id', 'task_1', '--ready', '42', '--head', AFTER], { FAKE_HEAD: AFTER })
  }
  return { seed, send, ready, readyFilled, item: () => readBoard(board)[0] }
}

test('수정 요청은 전송 전에 대상 PR 만 보류하고, 바뀐 원격 head 로 준비 보고하면 그 보류만 끝낸다', async (t) => {
  const c = setup(t)
  const sent = await c.send(['--fix-pr', '42'], { EXPECT_HOLD: '1' })
  assert.equal(sent.status, 0, sent.stderr)
  assert.match(boardHold(c.item(), 42, 'github.com/o/r') ?? '', /수정 요청 #42/)
  assert.match(boardHold(c.item(), 42, 'github.com/o/r', false) ?? '', /수정 요청 #42/)
  assert.equal(boardHold(c.item(), 43), null)
  assert.equal(boardHold(c.item(), 42, 'github.com/o/other'), null)

  for (const report of [() => c.ready(BEFORE), () => c.ready(AFTER, BEFORE), () => c.ready(AFTER, AFTER, 'ctx_other'), () => c.ready(AFTER, AFTER, 'ctx_1', { FAKE_PASSIVE: '1' })]) {
    const result = await report()
    assert.match(boardHold(c.item(), 42) ?? '', /수정 요청 #42/, result.stderr)
  }
  const withManual = c.item().details as unknown[]
  c.seed([...withManual, MANUAL])
  const ready = await c.ready(AFTER)
  assert.equal(ready.status, 0, ready.stderr)
  assert.equal(boardHold(c.item(), 42), MANUAL.text)
  assert.deepEqual(
    (c.item().details as { done: boolean }[]).map((line) => line.done),
    [true, false],
  )
})

test('--dispatch-id 를 빼고 준비 보고해도 Orca 가 알려 준 dispatch 로 보류를 끝낸다', async (t) => {
  const c = setup(t)
  const sent = await c.send(['--fix-pr', '42'], { EXPECT_HOLD: '1' })
  assert.equal(sent.status, 0, sent.stderr)
  const ready = await c.readyFilled()
  assert.equal(ready.status, 0, ready.stderr)
  assert.match(ready.stderr, /--dispatch-id ctx_1\(Orca 조회\)/)
  assert.equal(boardHold(c.item(), 42), null)
})

test('일반 메시지는 보류를 만들지 않고, 다른 브랜치의 PR 에 대한 수정 요청은 전송하지 않는다', async (t) => {
  const c = setup(t)
  const sent = await c.send()
  assert.equal(sent.status, 0, sent.stderr)
  assert.equal(boardHold(c.item(), 42), null)
  const wrong = await c.send(['--fix-pr', '42'], { FAKE_BRANCH: 'feat/other' })
  assert.equal(wrong.status, 1, wrong.stderr)
  assert.match(wrong.stderr, /워크트리의 브랜치와 다르다/)
  assert.doesNotMatch(wrong.stdout, /delivered:|SENT/)
  assert.equal(boardHold(c.item(), 42), null)
})
