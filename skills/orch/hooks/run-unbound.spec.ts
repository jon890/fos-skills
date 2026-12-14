// SessionStart 의 자동 재연결과 doctor 의 복구 안내를 가짜 Orca 로 확인한다.
import assert from 'node:assert/strict'
import { spawn, spawnSync } from 'node:child_process'
import { mkdtempSync, readFileSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { test, type TestContext } from 'node:test'
import { fileURLToPath } from 'node:url'
import { vacantCoordinator, type TerminalFact } from '../scripts/core/main-coordinator.ts'
import { mainDoctorLines } from '../scripts/lib/coordinator/main-guard.ts'
import { registerRun } from '../scripts/lib/coordinator/loop.ts'
import { fakeBin, linkBin } from '../../../modules/testkit/fake-bin.ts'
import { git } from '../../../modules/testkit/git.ts'

const hook = fileURLToPath(new URL('./run-unbound.ts', import.meta.url))
const rebound = (run: string) => `RUN-UNBOUND ${run} 다시 묶기: orca orchestration run-use --id ${run}`
const fact = (handle: string, agent = true, connected = true): TerminalFact => ({ handle, agent, connected })

test('코디네이터 터미널이 비었거나 다른 죽은 터미널이면 빈자리로 판정한다', () => {
  assert.equal(vacantCoordinator([], 'term_now', new Map()), true)
  const dead = new Map([['term_old', fact('term_old', true, false)]])
  assert.equal(vacantCoordinator(['term_old'], 'term_now', dead), true)
  assert.equal(vacantCoordinator(['term_old'], null, dead), true)
})

test('이 터미널이 코디네이터이거나 다른 코디네이터가 살아 있으면 빈자리가 아니다', () => {
  assert.equal(vacantCoordinator(['term_now'], 'term_now', new Map()), false)
  const live = new Map([['term_live', fact('term_live')]])
  assert.equal(vacantCoordinator(['term_live'], 'term_now', live), false)
})

test('hooks.json 의 SessionStart 에 등록돼 있다', () => {
  const config = JSON.parse(readFileSync(new URL('./hooks.json', import.meta.url), 'utf8'))
  const groups = config.hooks.SessionStart as { matcher?: string; hooks: { command: string }[] }[]
  assert.ok(groups.some((group) => group.matcher === undefined && group.hooks.some((item) => item.command.includes('skills/orch/hooks/run-unbound.ts'))))
})

function scene(t: TestContext) {
  const repo = mkdtempSync(join(tmpdir(), 'run-unbound-'))
  t.after(() => rmSync(repo, { recursive: true, force: true }))
  git(repo, ['init', '-q'])
  const envelope = (result: unknown) => JSON.stringify({ ok: true, result })
  const orca = fakeBin(repo, 'orca', [])
  const saved = {
    ORCA: process.env.ORCA,
    ORCA_TERMINAL_HANDLE: process.env.ORCA_TERMINAL_HANDLE,
    ORCA_PANE_KEY: process.env.ORCA_PANE_KEY,
  }
  t.after(() => {
    for (const [key, value] of Object.entries(saved)) {
      if (value === undefined) delete process.env[key]
      else process.env[key] = value
    }
  })
  process.env.ORCA = orca.path
  process.env.ORCA_PANE_KEY = ''
  process.env.ORCA_TERMINAL_HANDLE = 'term_now'
  return { repo, orca, envelope }
}

type Scene = ReturnType<typeof scene>
const liveTerminal = (handle: string) => ({ handle, agentIdentity: 'claude', connected: true })
const worker = (handle: string, runId: string) => ({
  agentTerminalHandle: handle,
  dispatchId: 'ctx_a',
  taskId: 'task_a',
  runId,
  projection: { host: { kind: 'local' } },
})

function arm(
  { orca, envelope }: Scene,
  {
    coordinator = null,
    current = null,
    terminals = [liveTerminal('term_now')],
    workers = [],
    dispatch = null,
    lookupError = null,
    useError = false,
    workerError = false,
    terminalError = false,
  }: {
    coordinator?: string | null
    current?: string | null
    terminals?: Record<string, unknown>[]
    workers?: ReturnType<typeof worker>[]
    dispatch?: string | null
    lookupError?: string | null
    useError?: boolean
    workerError?: boolean
    terminalError?: boolean
  } = {},
) {
  const failure = (code: string) => JSON.stringify({ ok: false, error: { code } })
  orca.setRules([
    { args: ['run-current'], stdout: envelope({ run: current ? { id: current } : null }) },
    { args: ['run-list'], stdout: envelope({ runs: [{ id: 'run_a', coordinator_handle: coordinator }] }) },
    lookupError ? { args: ['run-show'], stdout: failure(lookupError), code: 1 } : { args: ['run-show'], stdout: envelope({ run: { id: 'run_a', coordinator_handle: coordinator } }) },
    terminalError ? { args: ['terminal', 'list'], stdout: failure('runtime_unavailable'), code: 1 } : { args: ['terminal', 'list'], stdout: envelope({ terminals }) },
    workerError ? { args: ['worker-list', 'run_a'], stdout: failure('runtime_unavailable'), code: 1 } : { args: ['worker-list', 'run_a'], stdout: envelope({ workers, page: {} }) },
    { args: ['check', '--terminal', 'term_now', '--peek'], stdout: envelope({ dispatchId: dispatch, runId: dispatch ? 'run_other' : current }) },
    useError ? { args: ['run-use'], stdout: failure('consumer_fenced'), code: 1 } : { args: ['run-use'], stdout: envelope({ run: { id: 'run_a' } }) },
  ])
}

test('doctor 는 풀린 등록 Run 을 알리고, 이 터미널이 코디네이터면 알리지 않는다', (t) => {
  const env = scene(t)
  const { repo, orca } = env
  registerRun(repo, 'run_a', null, false, null)
  arm(env, { current: 'run_a' })
  assert.ok(mainDoctorLines(repo).join('\n').includes(rebound('run_a')))
  assert.equal(
    orca.calls().some((call) => call.argv.includes('run-use')),
    false,
  )
  registerRun(repo, 'run_a', null, false, 'term_now')
  arm(env, { current: 'run_a', coordinator: 'term_now' })
  assert.doesNotMatch(mainDoctorLines(repo).join('\n'), /RUN-UNBOUND/)
})

function hookInput(repo: string) {
  return JSON.stringify({ hook_event_name: 'SessionStart', source: 'startup', cwd: repo })
}

function sessionStart(repo: string): string {
  const done = spawnSync(process.execPath, ['--disable-warning=ExperimentalWarning', hook], {
    input: hookInput(repo),
    encoding: 'utf8',
    env: process.env,
    timeout: 10_000,
  })
  assert.equal(done.status, 0, done.stderr)
  if (!done.stdout) return ''
  const context = JSON.parse(done.stdout).hookSpecificOutput
  assert.equal(context.hookEventName, 'SessionStart')
  return context.additionalContext
}

function useCalls({ orca }: Scene) {
  return orca
    .calls()
    .map((call) => call.argv)
    .filter((args) => args.includes('run-use'))
}

test('코디네이터가 죽었고 기존 명의가 없으면 세션 시작 때 다시 묶는다', (t) => {
  const env = scene(t)
  registerRun(env.repo, 'run_a', null, false, 'term_old')
  arm(env, { coordinator: 'term_old', terminals: [liveTerminal('term_now'), { ...liveTerminal('term_old'), status: 'exited' }] })
  assert.match(sessionStart(env.repo), /^RUN-REBOUND run_a /)
  assert.deepEqual(useCalls(env), [['orchestration', 'run-use', '--id', 'run_a', '--from', 'term_now', '--json', '--full']])
})

test('같은 Run 의 worker 가 살아 있어도 코디네이터가 없으면 다시 묶는다', (t) => {
  const env = scene(t)
  registerRun(env.repo, 'run_a', null, false, 'term_old')
  arm(env, {
    coordinator: 'term_old',
    workers: [worker('term_worker', 'run_a')],
    terminals: [liveTerminal('term_now'), liveTerminal('term_worker'), { ...liveTerminal('term_old'), status: 'exited' }],
  })
  assert.match(sessionStart(env.repo), /^RUN-REBOUND run_a /)
  assert.equal(useCalls(env).length, 1)
})

test('그 Run 의 다른 코디네이터 터미널이 살아 있으면 worker 가 없어도 수동 명령만 알린다', (t) => {
  const env = scene(t)
  registerRun(env.repo, 'run_a', null, false, 'term_live')
  arm(env, { coordinator: 'term_live', terminals: [liveTerminal('term_now'), liveTerminal('term_live')] })
  assert.equal(sessionStart(env.repo), rebound('run_a'))
  assert.deepEqual(useCalls(env), [])
})

test('worker 목록이나 터미널 목록을 확인하지 못하면 묶지 않고 수동 명령만 알린다', (t) => {
  const env = scene(t)
  registerRun(env.repo, 'run_a', null)
  arm(env, { workerError: true })
  assert.equal(sessionStart(env.repo), rebound('run_a'))
  arm(env, { terminalError: true })
  assert.equal(sessionStart(env.repo), rebound('run_a'))
  assert.deepEqual(useCalls(env), [])
})

test('이 터미널이 같은 Run 의 worker 행으로 나오면 자동으로 묶지 않는다', (t) => {
  const env = scene(t)
  registerRun(env.repo, 'run_a', null)
  arm(env, { workers: [worker('term_now', 'run_a')] })
  assert.equal(sessionStart(env.repo), rebound('run_a'))
  assert.deepEqual(useCalls(env), [])
})

test('현재 터미널이 다른 Run 의 Task 로 배정된 worker 면 자동으로 묶지 않는다', (t) => {
  const env = scene(t)
  registerRun(env.repo, 'run_a', null)
  arm(env, { dispatch: 'ctx_other' })
  assert.equal(sessionStart(env.repo), rebound('run_a'))
  assert.deepEqual(useCalls(env), [])
})

test('현재 터미널이 다른 Run 에 묶였거나 코디네이터가 살아 있으면 수동 명령만 알린다', (t) => {
  const env = scene(t)
  registerRun(env.repo, 'run_a', null)
  arm(env, { current: 'run_other' })
  assert.equal(sessionStart(env.repo), rebound('run_a'))
  arm(env, { coordinator: 'term_live', terminals: [liveTerminal('term_now'), liveTerminal('term_live')] })
  assert.equal(sessionStart(env.repo), rebound('run_a'))
  assert.deepEqual(useCalls(env), [])
})

test('Run 이 사라졌으면 새 Run 을 안내하고 조회나 실행에 실패하면 기존 명령을 안내한다', (t) => {
  const env = scene(t)
  registerRun(env.repo, 'run_a', null)
  arm(env, { lookupError: 'run_not_found' })
  const missing = /RUN-UNBOUND run_a 다시 묶기: orca orchestration run-create --objective .* 메인.* && .* loop start --repo /
  assert.match(sessionStart(env.repo), missing)
  assert.match(mainDoctorLines(env.repo).join('\n'), missing)
  arm(env, { lookupError: 'runtime_unavailable' })
  assert.equal(sessionStart(env.repo), `${rebound('run_a')}\nRUN-LOOKUP-UNKNOWN Orca 에서 Run 이 있는지 확인하지 못했다.`)
  assert.deepEqual(useCalls(env), [])
  arm(env, { useError: true })
  assert.equal(sessionStart(env.repo), rebound('run_a'))
  assert.equal(useCalls(env).length, 1)
})

test('같은 저장소에서 세션 두 개가 함께 시작해도 한 터미널만 Run 에 묶인다', async (t) => {
  const { repo } = scene(t)
  registerRun(repo, 'run_a', null)
  const orca = linkBin(
    repo,
    'stateful-orca',
    String.raw`
const { appendFileSync, readFileSync, writeFileSync } = require('node:fs')
const { join } = require('node:path')
const dir = process.env.FAKE_REBIND_REPO
const argv = process.argv.slice(2)
const terminal = process.env.ORCA_TERMINAL_HANDLE
const file = join(dir, 'bound')
let coordinator = null
try { coordinator = readFileSync(file, 'utf8') } catch {}
let result
switch (argv[1]) {
  case 'run-current': result = { run: coordinator === terminal ? { id: 'run_a' } : null }; break
  case 'run-show': result = { run: { id: 'run_a', coordinator_handle: coordinator } }; break
  case 'check': result = { dispatchId: null, runId: null }; break
  case 'worker-list': result = { workers: [], page: {} }; break
  case 'list': result = { terminals: ['term_first', 'term_second'].map(handle => ({ handle, connected: true })) }; break
  case 'run-use':
    appendFileSync(join(dir, 'run-use'), terminal + '\n')
    Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 500)
    writeFileSync(file, terminal)
    result = { run: { id: 'run_a' } }
    break
}
process.stdout.write(JSON.stringify({ ok: true, result }))
`,
  )
  const start = (terminal: string) =>
    new Promise<string>((resolve, reject) => {
      const child = spawn(process.execPath, ['--disable-warning=ExperimentalWarning', hook], {
        env: { ...process.env, ORCA: orca, ORCA_TERMINAL_HANDLE: terminal, FAKE_REBIND_REPO: repo },
      })
      let stdout = ''
      let stderr = ''
      child.stdout.on('data', (chunk) => {
        stdout += chunk
      })
      child.stderr.on('data', (chunk) => {
        stderr += chunk
      })
      child.on('error', reject)
      child.on('close', (code) => (code === 0 ? resolve(stdout) : reject(new Error(stderr))))
      child.stdin.end(hookInput(repo))
    })
  const results = await Promise.all([start('term_first'), start('term_second')])
  assert.equal(results.filter((line) => line.includes('RUN-REBOUND run_a')).length, 1)
  assert.equal(results.filter((line) => line.includes('RUN-UNBOUND run_a')).length, 1)
  assert.match(readFileSync(join(repo, 'run-use'), 'utf8'), /^term_(first|second)\n$/)
})
