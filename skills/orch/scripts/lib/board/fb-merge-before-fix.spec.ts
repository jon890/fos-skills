// 수정 요청의 Draft 전환과 준비 보고의 해제를 CLI 진입점으로 확인한다.
// 프로세스를 띄우지 않는다. 두 스크립트의 main 을 tests/helpers/in-process.ts 의 inProcess 로 부르고,
// GitHub 은 메모리 모델(fixtures/github-spec.ts 의 memoryOf), git 은 git 메모리 가짜(MemoryGit), orca 는 아래 orcaFake 가 답한다.
import assert from 'node:assert/strict'
import { existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from 'node:fs'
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
import { holdForFix, pruneFixDrafts } from './fix-hold.ts'

const BEFORE = 'a'.repeat(40)
const AFTER = 'b'.repeat(40)
const MANUAL = { text: '머지 보류: 배포 창 대기', done: false }
const ORCA = 'orca-fake'

const KEY = 'github.com/o/r#42'
const URL = 'https://github.com/o/r/pull/42'
const FAILURE = { kind: 'exit', stderr: '전환 실패' } as const

function setup(t: TestContext) {
  const repo = realpathSync(mkdtempSync(join(tmpdir(), 'orch-fix-draft-')))
  t.after(() => rmSync(repo, { recursive: true, force: true }))
  const mem = new MemoryGit()
  assert.equal(mem.run(['init', '-q', '-b', 'feat/work', repo]).code, 0)
  const root = join(repo, '.orch')
  mkdirSync(root)
  const board = join(root, 'board.json')
  const file = join(root, 'state', 'fix-drafts.json')
  const pr = { headRefName: 'feat/work', headRefOid: BEFORE, state: 'OPEN', url: URL, isDraft: false }
  const memory = memoryOf({ state: { prs: { 42: pr } } })
  const record = () => (existsSync(file) ? JSON.parse(readFileSync(file, 'utf8'))[KEY] : undefined)
  function seed(details: unknown[] = []) {
    writeFileSync(board, JSON.stringify({ items: [{ id: 'job', status: 'doing', branch: 'feat/work', pr: '#42, #43', next: ['1. 머지'], details }] }))
  }
  seed()

  type OrcaMail = () => 'passive' | void
  let mailed = 0
  async function cli(action: () => number | Promise<number>, onMail?: OrcaMail) {
    const env = { ORCA, ORCH_DIR: root, ORCH_MACHINE_DIR: repo, GIT_DIR: undefined, GIT_WORK_TREE: undefined, ORCA_TERMINAL_HANDLE: undefined }
    const runner = (argv: string[], opts: RunOptions, refuse: Runner): RunResult => {
      if (argv[0] === 'git') return mem.run(argv.slice(1), { cwd: opts.cwd })
      if (argv[0] !== ORCA) return refuse(argv, opts)
      const [group, command] = argv.slice(1)
      let result: unknown = {}
      if (group === 'orchestration' && command === 'worker-show') result = { dispatch: { status: 'running' }, worker: { worktreeId: repo } }
      if (group === 'orchestration' && command === 'check') result = { dispatchId: 'ctx_1' }
      if (command === 'send') {
        mailed++
        result = onMail?.() === 'passive' ? { recordedOnTask: 'task_1' } : { message: { id: 'msg_1' } }
      }
      return { code: 0, stdout: JSON.stringify({ ok: true, result }), stderr: '', timedOut: false }
    }
    const done = await inProcess(() => withGitHub(memory, action), { env, cwd: repo, runner })
    assert.deepEqual(done.spawned, [], '가짜가 모르는 명령')
    return done
  }

  const send = (args: string[] = ['--fix-pr', '42'], dispatch = 'ctx_1', onMail?: OrcaMail) => cli(() => sendMain(['--dispatch', dispatch, '--no-reply', '--body', '고쳐 주세요', ...args]), onMail)
  const ready = (head = pr.headRefOid, dispatch: string | null = 'ctx_1', onMail?: OrcaMail) =>
    cli(() => reportMain(['--from', 'term_1', '--task-id', 'task_1', ...(dispatch ? ['--dispatch-id', dispatch] : []), '--ready', '42', '--head', head]), onMail)
  return { repo, file, pr, memory, cli, record, seed, send, ready, mailed: () => mailed, item: () => readBoard(board)[0] }
}

test('수정 요청은 메일 전에 PR을 Draft로 바꾸고 새 원격 커밋의 준비 보고 뒤 Ready로 돌린다', async (t) => {
  const c = setup(t)
  const sent = await c.send(undefined, undefined, () => {
    assert.equal(c.pr.isDraft, true)
    assert.equal(c.record().head, BEFORE)
    assert.equal(c.record().dispatch, 'ctx_1')
  })
  assert.equal(sent.code, 0, sent.stderr)
  assert.equal(boardHold(c.item(), 42, 'github.com/o/r'), null)

  const unchanged = await c.ready()
  assert.equal(unchanged.code, 0, unchanged.stderr)
  assert.match(unchanged.stdout, /원격 head 가 바뀌지 않아 Draft 로 남았다/)
  assert.ok(c.record())

  c.pr.headRefOid = AFTER
  const ready = await c.ready(AFTER, null, () => assert.equal(c.pr.isDraft, true))
  assert.equal(ready.code, 0, ready.stderr)
  assert.match(ready.stderr, /--dispatch-id ctx_1\(Orca 조회\)/)
  assert.equal(c.pr.isDraft, false)
  assert.equal(c.record(), undefined)
})

test('수정 요청 전에 이미 Draft인 PR은 기록을 만들지 않고 준비 보고 뒤에도 Draft로 남긴다', async (t) => {
  const c = setup(t)
  c.pr.isDraft = true
  assert.equal((await c.send()).code, 0)
  assert.equal(c.record(), undefined)
  c.pr.headRefOid = AFTER
  assert.equal((await c.ready()).code, 0)
  assert.equal(c.pr.isDraft, true)
  assert.equal(
    c.memory.calls.some(({ method }) => method === 'pulls.setDraft'),
    false,
  )
})

test('다른 담당의 요청, 전송 확인이 없는 보고, 원격과 다른 커밋은 Draft를 해제하지 않는다', async (t) => {
  const c = setup(t)
  assert.equal((await c.send()).code, 0)
  const request = c.record()
  const stale = await c.ready(AFTER)
  assert.equal(stale.code, 1, stale.stderr)
  assert.match(stale.stderr, /원격 head 가 준비 보고와 다르다/)
  c.pr.headRefOid = AFTER
  assert.equal((await c.ready(AFTER, 'ctx_other')).code, 0)
  assert.equal((await c.ready(AFTER, 'ctx_1', () => 'passive')).code, 4)
  assert.deepEqual(c.record(), request)
  assert.equal(c.pr.isDraft, true)
})

test('담당을 넘길 때는 기존 기록과 인계 옵션이 필요하고 새 담당만 Draft를 해제한다', async (t) => {
  const c = setup(t)
  assert.equal((await c.send(['--take-over'])).code, 2)
  const takeOver = ['--fix-pr', '42', '--take-over']
  assert.equal((await c.send(takeOver)).code, 1)
  assert.equal(c.mailed(), 0)
  assert.equal((await c.send()).code, 0)
  const request = c.record()
  assert.equal((await c.send(undefined, 'ctx_2')).code, 1)
  assert.equal(c.mailed(), 1)
  c.pr.headRefOid = AFTER
  c.pr.isDraft = false
  assert.equal((await c.send(takeOver, 'ctx_2')).code, 0)
  assert.equal(c.pr.isDraft, true)
  assert.equal(c.record().head, AFTER)
  assert.equal(c.record().dispatch, 'ctx_2')
  assert.notEqual(c.record().nonce, request.nonce)
  c.pr.headRefOid = 'c'.repeat(40)
  assert.equal((await c.ready(undefined, 'ctx_1')).code, 0)
  assert.equal(c.pr.isDraft, true)
  assert.equal((await c.ready(undefined, 'ctx_2')).code, 0)
  assert.equal(c.pr.isDraft, false)
})

test('준비 보고 중에 같은 담당의 새 요청이 들어오면 이전 보고는 새 기록을 지우지 않는다', async (t) => {
  const c = setup(t)
  assert.equal((await c.send()).code, 0)
  const old = c.record()
  c.pr.headRefOid = AFTER
  const ready = await c.ready(AFTER, 'ctx_1', () => {
    holdForFix(c.repo, '42', 'ctx_1', false)
  })
  assert.equal(ready.code, 0, ready.stderr)
  assert.equal(c.pr.isDraft, true)
  assert.notEqual(c.record().nonce, old.nonce)
  assert.equal(c.record().head, AFTER)
})

test('일반 메시지와 브랜치가 다른 PR의 수정 요청은 Draft 전환을 하지 않는다', async (t) => {
  const c = setup(t)
  assert.equal((await c.send([])).code, 0)
  c.pr.headRefName = 'feat/other'
  const wrong = await c.send()
  assert.equal(wrong.code, 1, wrong.stderr)
  assert.match(wrong.stderr, /워크트리의 브랜치와 다르다/)
  assert.equal(c.mailed(), 1)
  assert.equal(c.pr.isDraft, false)
  assert.equal(c.record(), undefined)
})

test('Draft 전환에 실패하면 수정 요청 메일과 기록을 남기지 않는다', async (t) => {
  const c = setup(t)
  c.memory.failNext('pulls.setDraft', FAILURE)
  const sent = await c.send()
  assert.equal(sent.code, 1, sent.stderr)
  assert.match(sent.stderr, /전환 실패/)
  assert.equal(c.mailed(), 0)
  assert.equal(c.pr.isDraft, false)
  assert.equal(c.record(), undefined)
})

test('전환 뒤 기록 저장에 실패하면 Ready로 되돌리고 복구에도 실패하면 Draft가 남았다고 알린다', async (t) => {
  for (const failRollback of [false, true]) {
    const c = setup(t)
    c.memory.onCall('pulls.setDraft', 1, () => {
      mkdirSync(c.file)
      if (failRollback) c.memory.onCall('pulls.setDraft', 2, () => c.memory.failNext('pulls.setDraft', FAILURE))
    })
    const sent = await c.send()
    assert.equal(sent.code, 1, sent.stderr)
    assert.equal(c.mailed(), 0)
    assert.equal(c.pr.isDraft, failRollback)
    if (failRollback) assert.match(sent.stderr, /PR #42 이 Draft 로 남았다/)
    else assert.match(sent.stderr, /rename/)
  }
})

test('Ready 전환에 실패하면 기록을 보관하고 이미 Ready라면 다음 보고에서 기록만 지운다', async (t) => {
  const c = setup(t)
  assert.equal((await c.send()).code, 0)
  const request = c.record()
  c.pr.headRefOid = AFTER
  c.memory.failNext('pulls.setDraft', FAILURE)
  const failed = await c.ready()
  assert.equal(failed.code, 1, failed.stderr)
  assert.match(failed.stdout, /REPORTED/)
  assert.match(failed.stderr, /Draft 를 해제하지 못했다/)
  assert.deepEqual(c.record(), request)
  assert.equal(c.pr.isDraft, true)

  c.pr.isDraft = false
  const calls = c.memory.calls.filter(({ method }) => method === 'pulls.setDraft').length
  assert.equal((await c.ready()).code, 0)
  assert.equal(c.record(), undefined)
  assert.equal(c.memory.calls.filter(({ method }) => method === 'pulls.setDraft').length, calls)
})

test('옛 방식의 수정 요청 보류 줄은 새 커밋의 준비 보고에서 해당 줄만 끝낸다', async (t) => {
  const c = setup(t)
  c.seed([{ text: `머지 보류: 수정 요청 #42 ${BEFORE} ctx_1 github.com/o/r 0a1b2c3d`, done: false }, MANUAL])
  c.pr.headRefOid = AFTER
  const ready = await c.ready()
  assert.equal(ready.code, 0, ready.stderr)
  assert.equal(boardHold(c.item(), 42), MANUAL.text)
  assert.deepEqual(
    (c.item().details as { done: boolean }[]).map((line) => line.done),
    [true, false],
  )
})

test('정리는 닫힘을 확인한 기록만 지우고 열린 목록에서 빠진 PR과 조회 실패는 보존한다', async (t) => {
  const c = setup(t)
  assert.equal((await c.send()).code, 0)
  const request = c.record()
  const sweep = () =>
    c.cli(() => {
      pruneFixDrafts(c.repo, [])
      return 0
    })
  assert.equal((await sweep()).code, 0)
  assert.deepEqual(c.record(), request)
  c.pr.state = 'MERGED'
  c.memory.failNext('pulls.byNumbers', FAILURE)
  assert.equal((await sweep()).code, 1)
  assert.deepEqual(c.record(), request)
  assert.equal((await sweep()).code, 0)
  assert.equal(c.record(), undefined)
})
