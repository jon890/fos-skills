// 재시작 뒤 Run 의 코디네이터 터미널이 비었거나 다른 죽은 터미널이면 RUN-UNBOUND 를 내는지 본다.
// 판정은 값을 넣고, doctor 와 SessionStart 훅은 가짜 orca 로 본다. 자동으로 묶지 않는다.
import assert from 'node:assert/strict'
import { spawnSync } from 'node:child_process'
import { mkdtempSync, readFileSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { test, type TestContext } from 'node:test'
import { fileURLToPath } from 'node:url'
import { unboundRun, type TerminalFact } from '../scripts/core/main-coordinator.ts'
import { mainDoctorLines } from '../scripts/lib/main-guard.ts'
import { registerRun } from '../scripts/lib/loop.ts'
import { fakeBin } from '../../../modules/testkit/fake-bin.ts'
import { git } from '../../../modules/testkit/git.ts'

const hook = fileURLToPath(new URL('../hooks/run-unbound.ts', import.meta.url))
const rebound = (run: string) => `RUN-UNBOUND ${run} 다시 묶기: orca orchestration run-use --id ${run}`
const fact = (handle: string, agent = true, connected = true): TerminalFact => ({ handle, agent, connected })

test('코디네이터 터미널이 비었거나 다른 죽은 터미널이면 다시 묶는 줄을 낸다', () => {
  const empty = unboundRun({ run: 'run_a', registered: true, thisHandle: 'term_now', handles: [], terminals: new Map() })
  assert.equal(empty, rebound('run_a'))
  const dead = new Map([['term_old', fact('term_old', true, false)]])
  assert.equal(unboundRun({ run: 'run_a', registered: true, thisHandle: 'term_now', handles: ['term_old'], terminals: dead }), rebound('run_a'))
  assert.equal(unboundRun({ run: 'run_a', registered: true, thisHandle: null, handles: ['term_old'], terminals: dead }), rebound('run_a'))
})

test('이 터미널이 코디네이터이거나 다른 터미널이 살아 있으면 내지 않는다', () => {
  assert.equal(unboundRun({ run: 'run_a', registered: true, thisHandle: 'term_now', handles: ['term_now'], terminals: new Map() }), null)
  const live = new Map([['term_live', fact('term_live')]])
  assert.equal(unboundRun({ run: 'run_a', registered: true, thisHandle: 'term_now', handles: ['term_live'], terminals: live }), null)
})

test('등록되지 않았거나 Run 이 없거나 터미널 조회가 실패하면 내지 않는다', () => {
  assert.equal(unboundRun({ run: null, registered: true, thisHandle: 'term_now', handles: [], terminals: new Map() }), null)
  assert.equal(unboundRun({ run: 'run_a', registered: false, thisHandle: 'term_now', handles: [], terminals: new Map() }), null)
  assert.equal(unboundRun({ run: 'run_a', registered: true, thisHandle: 'term_now', handles: [], terminals: null }), null)
})

test('hooks.json 의 SessionStart 에 등록돼 있다', () => {
  const config = JSON.parse(readFileSync(new URL('../hooks/hooks.json', import.meta.url), 'utf8'))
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
  return { repo, orca, envelope }
}

function arm(orca: ReturnType<typeof fakeBin>, envelope: (result: unknown) => string, run: string, coordinator: string | null, terminals: Record<string, unknown>[]) {
  orca.setRules([
    { args: ['run-current'], stdout: envelope({ run: { id: run } }) },
    { args: ['run-list'], stdout: envelope({ runs: [{ id: run, ...(coordinator ? { coordinator_handle: coordinator } : {}) }] }) },
    { args: ['terminal', 'list'], stdout: envelope({ terminals }) },
  ])
}

test('doctor 는 풀린 등록 Run 을 알리고, 이 터미널이 코디네이터면 알리지 않는다', (t) => {
  const { repo, orca, envelope } = scene(t)
  registerRun(repo, 'run_a', null, false, null)
  process.env.ORCA_TERMINAL_HANDLE = 'term_now'
  arm(orca, envelope, 'run_a', null, [])
  assert.ok(mainDoctorLines(repo).join('\n').includes(rebound('run_a')))
  registerRun(repo, 'run_a', null, false, 'term_now')
  arm(orca, envelope, 'run_a', 'term_now', [{ handle: 'term_now', status: 'exited' }])
  assert.doesNotMatch(mainDoctorLines(repo).join('\n'), /RUN-UNBOUND/)
})

test('세션 시작은 풀린 Run 한 줄을 문맥에 넣고, 살아 있는 코디네이터면 아무것도 내지 않는다', (t) => {
  const { repo, orca, envelope } = scene(t)
  registerRun(repo, 'run_a', null, false, 'term_old')
  process.env.ORCA_TERMINAL_HANDLE = 'term_now'
  arm(orca, envelope, 'run_a', 'term_old', [{ handle: 'term_old', agentIdentity: 'claude', status: 'exited' }])
  const unbound = spawnSync(process.execPath, ['--disable-warning=ExperimentalWarning', hook], {
    input: JSON.stringify({ hook_event_name: 'SessionStart', source: 'startup', cwd: repo }),
    encoding: 'utf8',
    env: process.env,
    timeout: 10_000,
  })
  assert.equal(unbound.status, 0, unbound.stderr)
  const context = JSON.parse(unbound.stdout).hookSpecificOutput
  assert.equal(context.hookEventName, 'SessionStart')
  assert.equal(context.additionalContext, rebound('run_a'))
  arm(orca, envelope, 'run_a', 'term_live', [{ handle: 'term_live', agentIdentity: 'claude', connected: true }])
  const live = spawnSync(process.execPath, ['--disable-warning=ExperimentalWarning', hook], {
    input: JSON.stringify({ hook_event_name: 'SessionStart', source: 'startup', cwd: repo }),
    encoding: 'utf8',
    env: process.env,
    timeout: 10_000,
  })
  assert.equal(live.status, 0, live.stderr)
  assert.equal(live.stdout, '')
})
