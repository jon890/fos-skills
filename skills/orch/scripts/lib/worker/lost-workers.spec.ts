import assert from 'node:assert/strict'
import { test } from '../../../tests/helpers/command-test.ts'
import { mkdirSync, readFileSync, realpathSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { tempDir } from '../../../../../modules/testkit/temp.ts'
import { fakeCommandRules } from '../../../tests/fixtures/fake-bin.ts'
import { watchLost } from './lost-workers.ts'
const env = { ...process.env }
// 기록이 있는 Run 으로 만든다. 기록이 없으면 첫 판정이라 알리지 않는다.
function seen(repo: string) {
  mkdirSync(join(repo, '.orch', 'state'), { recursive: true })
  writeFileSync(join(repo, '.orch', 'state', 'wait-important-lost.json'), '{"R":{}}\n')
}
const sends = (bin: { calls(): { argv: string[] }[] }) => bin.calls().filter((c) => c.argv.includes('send'))
test('끊긴 worker 는 한 번 알리고 일부러 종료하거나 다른 dispatch 로 재시도한 작업은 뺀다', async (t) => {
  t.after(() => {
    for (const k of Object.keys(process.env)) if (!(k in env)) delete process.env[k]
    Object.assign(process.env, env)
  })
  const repo = tempDir('lost-workers-', t)
  process.env.ORCH_DIR = join(repo, '.orch')
  process.env.GIT_CEILING_DIRECTORIES = repo
  const rows = [
    { dispatchId: 'lost', taskId: 't', dispatchStatus: 'failed', workerState: 'terminal_missing' },
    { dispatchId: 'closed', taskId: 'c', dispatchStatus: 'failed', workerState: 'terminal_missing' },
    { dispatchId: 'retry', taskId: 'r', dispatchStatus: 'failed' },
    { dispatchId: 'live', taskId: 'r', dispatchStatus: 'running' },
  ]
  const json = (v: unknown) => JSON.stringify({ ok: true, result: v })
  const bin = fakeCommandRules(repo, 'orca', [
    { args: ['worker-list'], stdout: json({ workers: rows, page: {} }) },
    {
      args: ['task-list'],
      stdout: json({
        tasks: [
          { id: 't', status: 'running' },
          { id: 'c', status: 'running' },
        ],
      }),
    },
    { args: ['dispatch-show', 't'], stdout: json({ dispatch: { id: 'lost' } }) },
    { args: ['dispatch-show', 'c'], stdout: json({ dispatch: { id: 'closed', terminationReason: 'operator_close' } }) },
    { args: ['send'], stdout: json({ message: { id: 'notice' } }) },
  ])
  process.env.ORCA = bin.path
  seen(repo)
  await watchLost(repo, 'R', 'main')
  await watchLost(repo, 'R', 'main')
  assert.equal(sends(bin).length, 1)
  const state = JSON.parse(readFileSync(join(repo, '.orch', 'state', 'wait-important-lost.json'), 'utf8'))
  assert.match(state.R.lost, /^lost /)
  assert.match(state.R.closed, /^operator_close /)
})

test('전송 실패는 기록하지 않고 다음 틱에 다시 보내며 이벤트 예외는 재전송하지 않는다', async (t) => {
  t.after(() => {
    for (const k of Object.keys(process.env)) if (!(k in env)) delete process.env[k]
    Object.assign(process.env, env)
  })
  const repo = tempDir('lost-retry-', t)
  process.env.ORCH_DIR = join(repo, '.orch')
  process.env.GIT_CEILING_DIRECTORIES = repo
  const json = (result: unknown) => JSON.stringify({ ok: true, result })
  const common = [
    { args: ['worker-list'], stdout: json({ workers: [{ dispatchId: 'd', taskId: 't', dispatchStatus: 'failed' }], page: {} }) },
    { args: ['task-list'], stdout: json({ tasks: [{ id: 't', status: 'running' }] }) },
    { args: ['dispatch-show'], stdout: json({ dispatch: { id: 'd' } }) },
  ]
  const bin = fakeCommandRules(repo, 'orca', [...common, { args: ['send'], code: 1, stderr: 'offline' }])
  process.env.ORCA = bin.path
  seen(repo)
  await assert.rejects(watchLost(repo, 'R', 'main'), /NOTICE-FAIL/)
  bin.setRules([...common, { args: ['send'], stdout: json({ message: { id: 'notice' } }) }])
  mkdirSync(join(repo, '.orch'), { recursive: true })
  writeFileSync(join(repo, '.orch', 'config.json'), '{')
  await watchLost(repo, 'R', 'main')
  await watchLost(repo, 'R', 'main')
  assert.equal(sends(bin).length, 2)
})

test('끊김 알림에 그 워크트리를 작업 폴더로 둔 부모 없는 프로세스의 PID, 명령줄, kill 명령을 붙인다', async (t) => {
  t.after(() => {
    for (const k of Object.keys(process.env)) if (!(k in env)) delete process.env[k]
    Object.assign(process.env, env)
  })
  const repo = tempDir('lost-orphans-', t)
  process.env.ORCH_DIR = join(repo, '.orch')
  process.env.GIT_CEILING_DIRECTORIES = repo
  const wt = join(repo, 'wt')
  mkdirSync(wt)
  const json = (result: unknown) => JSON.stringify({ ok: true, result })
  const bin = fakeCommandRules(repo, 'orca', [
    {
      args: ['worker-list'],
      stdout: json({ workers: [{ dispatchId: 'd', taskId: 't', dispatchStatus: 'failed', projection: { stage: { detail: 'process_exited' } }, resource: { worktreeId: `repo::${wt}` } }], page: {} }),
    },
    { args: ['task-list'], stdout: json({ tasks: [{ id: 't', status: 'running' }] }) },
    { args: ['dispatch-show'], stdout: json({ dispatch: { id: 'd' } }) },
    { args: ['send'], stdout: json({ message: { id: 'notice' } }) },
  ])
  process.env.ORCA = bin.path
  seen(repo)
  process.env.PS = fakeCommandRules(repo, 'ps', [{ stdout: '  77     1 node vitest --watch\n  78   900 zsh\n' }]).path
  const lsof = fakeCommandRules(repo, 'lsof', [{ stdout: `p77\nfcwd\nn${realpathSync(wt)}/pkg\n` }])
  process.env.LSOF = lsof.path
  await watchLost(repo, 'R', 'main')
  const sent = bin.calls().find((c) => c.argv.includes('send'))
  assert.ok(sent)
  const text = sent.argv.join(' ')
  assert.match(text, /WORKER-LOST/)
  assert.match(text, /77 node vitest --watch \(끄기: kill 77\)/)
  assert.deepEqual(lsof.calls()[0]?.argv.slice(-1), ['77'])
})

const lostRow = (dispatch: string, task: string, extra: Record<string, unknown> = {}) => ({
  dispatchId: dispatch,
  taskId: task,
  dispatchStatus: 'failed',
  projection: { stage: { detail: 'process_exited' } },
  ...extra,
})

test('Run 기록이 없으면 이미 끊긴 dispatch 는 알리지 않고 history 로만 남긴다', async (t) => {
  t.after(() => {
    for (const k of Object.keys(process.env)) if (!(k in env)) delete process.env[k]
    Object.assign(process.env, env)
  })
  const repo = tempDir('lost-first-', t)
  process.env.ORCH_DIR = join(repo, '.orch')
  process.env.GIT_CEILING_DIRECTORIES = repo
  const json = (result: unknown) => JSON.stringify({ ok: true, result })
  const rows = [
    lostRow('exited', 't1', { projection: { stage: { detail: 'process_exited' } } }),
    lostRow('stopped', 't2', { projection: { stage: { detail: 'process_stopped' } } }),
    lostRow('missing', 't3', { workerState: 'terminal_missing', projection: { stage: { detail: 'terminal_missing' } } }),
  ]
  const bin = fakeCommandRules(repo, 'orca', [
    { args: ['worker-list'], stdout: json({ workers: rows, page: {} }) },
    {
      args: ['task-list'],
      stdout: json({
        tasks: [
          { id: 't1', status: 'running' },
          { id: 't2', status: 'running' },
          { id: 't3', status: 'running' },
        ],
      }),
    },
    { args: ['dispatch-show', 't1'], stdout: json({ dispatch: { id: 'exited' } }) },
    { args: ['dispatch-show', 't2'], stdout: json({ dispatch: { id: 'stopped' } }) },
    { args: ['dispatch-show', 't3'], stdout: json({ dispatch: { id: 'missing' } }) },
    { args: ['send'], stdout: json({ message: { id: 'notice' } }) },
  ])
  process.env.ORCA = bin.path
  await watchLost(repo, 'R', 'main')
  assert.equal(sends(bin).length, 0)
  const state = JSON.parse(readFileSync(join(repo, '.orch', 'state', 'wait-important-lost.json'), 'utf8'))
  assert.match(state.R.exited, /^history /)
  assert.match(state.R.stopped, /^history /)
  assert.match(state.R.missing, /^history /)
  await watchLost(repo, 'R', 'main')
  assert.equal(sends(bin).length, 0)
})

test('첫 기록 뒤에 새로 끊긴 dispatch 만 한 번 알리고 이미 기록한 이력은 다시 보내지 않는다', async (t) => {
  t.after(() => {
    for (const k of Object.keys(process.env)) if (!(k in env)) delete process.env[k]
    Object.assign(process.env, env)
  })
  const repo = tempDir('lost-next-', t)
  process.env.ORCH_DIR = join(repo, '.orch')
  process.env.GIT_CEILING_DIRECTORIES = repo
  const json = (result: unknown) => JSON.stringify({ ok: true, result })
  const rules = (rows: ReturnType<typeof lostRow>[]) => [
    { args: ['worker-list'], stdout: json({ workers: rows, page: {} }) },
    { args: ['task-list'], stdout: json({ tasks: rows.map((row) => ({ id: row.taskId, status: 'running' })) }) },
    ...rows.map((row) => ({ args: ['dispatch-show', String(row.taskId)], stdout: json({ dispatch: { id: row.dispatchId } }) })),
    { args: ['send'], stdout: json({ message: { id: 'notice' } }) },
  ]
  const old = lostRow('old', 't-old')
  const bin = fakeCommandRules(repo, 'orca', rules([old]))
  process.env.ORCA = bin.path
  await watchLost(repo, 'R', 'main')
  assert.equal(sends(bin).length, 0)
  const fresh = lostRow('fresh', 't-fresh')
  bin.setRules(rules([old, fresh]))
  await watchLost(repo, 'R', 'main')
  assert.equal(sends(bin).length, 1)
  const text = sends(bin)[0].argv.join(' ')
  assert.match(text, /fresh/)
  assert.doesNotMatch(text, /old/)
  await watchLost(repo, 'R', 'main')
  assert.equal(sends(bin).length, 1)
})

test('끝난 task 와 해제된 dispatch 는 알리지 않고, 끝나지 않은 task 의 끊김만 본문에 담는다', async (t) => {
  t.after(() => {
    for (const k of Object.keys(process.env)) if (!(k in env)) delete process.env[k]
    Object.assign(process.env, env)
  })
  const repo = tempDir('lost-settled-', t)
  process.env.ORCH_DIR = join(repo, '.orch')
  process.env.GIT_CEILING_DIRECTORIES = repo
  const json = (result: unknown) => JSON.stringify({ ok: true, result })
  const rows = [
    lostRow('done-task', 't-done'),
    lostRow('fail-task', 't-fail'),
    lostRow('cancel-task', 't-cancel'),
    lostRow('us-cancel', 't-us'),
    lostRow('term-rel', 't-rel', { terminalState: 'released' }),
    lostRow('own-rel', 't-own', { resource: { ownershipState: 'released' } }),
    lostRow('res-rel', 't-res', { resource: { releaseState: 'released' } }),
    lostRow('status-rel', 't-status', { dispatchStatus: 'released' }),
    lostRow('inactive', 't-off', { dispatchStatus: 'dispatch_inactive' }),
    lostRow('real', 't-real'),
  ]
  const bin = fakeCommandRules(repo, 'orca', [
    { args: ['worker-list'], stdout: json({ workers: rows, page: {} }) },
    {
      args: ['task-list'],
      stdout: json({
        tasks: [
          { id: 't-done', status: 'completed' },
          { id: 't-fail', status: 'failed' },
          { id: 't-cancel', status: 'cancelled' },
          { id: 't-us', status: 'canceled' },
          { id: 't-rel', status: 'running' },
          { id: 't-own', status: 'running' },
          { id: 't-res', status: 'running' },
          { id: 't-status', status: 'running' },
          { id: 't-off', status: 'running' },
          { id: 't-real', status: 'running' },
        ],
      }),
    },
    { args: ['dispatch-show', 't-real'], stdout: json({ dispatch: { id: 'real' } }) },
    { args: ['send'], stdout: json({ message: { id: 'notice' } }) },
  ])
  process.env.ORCA = bin.path
  seen(repo)
  await watchLost(repo, 'R', 'main')
  assert.equal(sends(bin).length, 1)
  const text = sends(bin)[0].argv.join(' ')
  assert.match(text, /WORKER-LOST/)
  assert.match(text, /real/)
  for (const id of ['done-task', 'fail-task', 'cancel-task', 'us-cancel', 'term-rel', 'own-rel', 'res-rel', 'status-rel', 'inactive']) {
    assert.doesNotMatch(text, new RegExp(id))
  }
})

test('같은 틱에 새로 끊긴 dispatch 여러 건은 WORKER-LOST 메시지 하나로 보낸다', async (t) => {
  t.after(() => {
    for (const k of Object.keys(process.env)) if (!(k in env)) delete process.env[k]
    Object.assign(process.env, env)
  })
  const repo = tempDir('lost-bundle-', t)
  process.env.ORCH_DIR = join(repo, '.orch')
  process.env.GIT_CEILING_DIRECTORIES = repo
  const json = (result: unknown) => JSON.stringify({ ok: true, result })
  const rows = [lostRow('one', 't-one'), lostRow('two', 't-two', { projection: { stage: { detail: 'terminal_missing' } } })]
  const bin = fakeCommandRules(repo, 'orca', [
    { args: ['worker-list'], stdout: json({ workers: rows, page: {} }) },
    {
      args: ['task-list'],
      stdout: json({
        tasks: [
          { id: 't-one', status: 'running' },
          { id: 't-two', status: 'running' },
        ],
      }),
    },
    { args: ['dispatch-show', 't-one'], stdout: json({ dispatch: { id: 'one' } }) },
    { args: ['dispatch-show', 't-two'], stdout: json({ dispatch: { id: 'two' } }) },
    { args: ['send'], stdout: json({ message: { id: 'notice' } }) },
  ])
  process.env.ORCA = bin.path
  seen(repo)
  await watchLost(repo, 'R', 'main')
  assert.equal(sends(bin).length, 1)
  const text = sends(bin)[0].argv.join(' ')
  assert.match(text, /one/)
  assert.match(text, /two/)
  await watchLost(repo, 'R', 'main')
  assert.equal(sends(bin).length, 1)
})
