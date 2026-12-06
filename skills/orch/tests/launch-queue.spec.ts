import assert from 'node:assert/strict'
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { delimiter, dirname, join } from 'node:path'
import { afterEach, beforeEach, test } from 'node:test'
import { fileURLToPath } from 'node:url'
import { admitLaunch, dropLaunchWait, editLaunchWaits, launchWaits, WAIT_NOTICE_MS, type LaunchRequest } from '../scripts/lib/launch-queue.ts'
import { runAsync, scriptCommand } from '../scripts/lib/proc.ts'
import { retryLaunchWaits } from '../scripts/loop/steps/launch-queue.ts'

let root: string
let repo: string
let other: string
let old: NodeJS.ProcessEnv

beforeEach(() => {
  old = { ...process.env }
  root = realpathSync(mkdtempSync(join(tmpdir(), 'launch-wait-')))
  repo = join(root, 'repo')
  other = join(root, 'other')
  mkdirSync(repo)
  mkdirSync(other)
  process.env.ORCH_MACHINE_DIR = join(root, 'machine')
  process.env.ORCH_MACHINE_CONFIG = join(root, 'machine.json')
  process.env.ORCH_CAPACITY_FORCE = 'cpu'
  process.env.GIT_CEILING_DIRECTORIES = root
  delete process.env.ORCH_DIR
})

afterEach(() => {
  process.env = old
  rmSync(root, { force: true, recursive: true })
})

const request = (name: string): LaunchRequest => ({
  command: 'launch', spec: join(repo, `${name}.md`), args: ['--spec', `${name}.md`, '--name', name], cwd: repo,
})

test('30분 경과는 한 번 알리고 열리면 자기 저장소 첫 항목만 다시 시도한다', async () => {
  const first = await admitLaunch(repo, request('first'))
  const second = await admitLaunch(repo, request('second'))
  const third = await admitLaunch(other, request('third'))
  assert.ok('id' in first && 'id' in second && 'id' in third)
  const now = Date.now()
  await editLaunchWaits(repo, (rows) => { rows[0].registeredAt = now - WAIT_NOTICE_MS })
  const notices: string[] = []
  const calls: string[] = []
  const deps = {
    now: () => now,
    notify: (_run: string, kind: string, text: string) => { notices.push(`${kind} ${text}`); return { ok: true as const, id: 'sent' } },
    replay: async (row: ReturnType<typeof launchWaits>[number]) => {
      calls.push(row.id)
      assert.deepEqual(row.args, request('first').args)
      return { code: 0, stdout: 'LAUNCHED ctx_started /worktree', stderr: '', timedOut: false }
    },
  }
  await retryLaunchWaits(repo, 'run_a', deps)
  await retryLaunchWaits(repo, 'run_a', deps)
  assert.deepEqual(calls, [])
  assert.equal(notices.length, 1)
  assert.match(notices[0], /^LAUNCH-WAIT-LONG /)
  process.env.ORCH_CAPACITY_FORCE = 'open'
  await retryLaunchWaits(repo, 'run_a', deps)
  assert.deepEqual(calls, [first.id])
  assert.match(notices[1], /^LAUNCH-WAIT-STARTED /)
  assert.deepEqual(launchWaits(repo).map((row) => row.id), [second.id])
  assert.equal(launchWaits(other)[0].id, third.id)
  assert.equal(await dropLaunchWait(other, third.id), true)
  assert.deepEqual(launchWaits(other), [])
})

test('열려도 상한이면 맨 앞을 보존하고 실패 결과의 알림만 다시 보낸다', async () => {
  const waiting = await admitLaunch(repo, request('first'))
  assert.ok('id' in waiting)
  process.env.ORCH_CAPACITY_FORCE = 'open'
  let attempts = 0
  const replay = async () => {
    attempts++
    return attempts === 1
      ? { code: 0, stdout: `LAUNCH-QUEUED ${waiting.id} 상한\n`, stderr: '', timedOut: false }
      : { code: 1, stdout: '', stderr: '시작 실패', timedOut: false }
  }
  await retryLaunchWaits(repo, 'run_a', { replay })
  assert.equal(launchWaits(repo)[0].id, waiting.id)
  await assert.rejects(retryLaunchWaits(repo, 'run_a', {
    replay, notify: () => ({ ok: false, error: '메일 실패' }),
  }), /메일 실패/)
  assert.equal(launchWaits(repo)[0].outcome?.text, '시작 실패')
  await retryLaunchWaits(repo, 'run_a', { replay, notify: () => ({ ok: true, id: 'sent' }) })
  assert.equal(attempts, 2)
  assert.deepEqual(launchWaits(repo), [])
})

test('맥 상태 강제 전환에서 CLI가 대기하고 루프가 시작 경계까지 다시 진행한다', async () => {
  const fixture = (name: string, content: string) => {
    const file = join(root, name)
    writeFileSync(file, content)
    chmodSync(file, 0o700)
    return file
  }
  const spec = join(repo, 'start.md')
  writeFileSync(spec, '# 확인\n\n허락: 파일 읽기를 사용자가 허락했다.\nworker 선택: `claude` `claude-opus-5-5` effort `medium`. 행: impl-explore. 이유: 테스트.\n')
  const reached = join(root, 'reached')
  const notified = join(root, 'notified')
  const fakeOrca = fixture('orca', `#!/usr/bin/env node
const [, , group, verb] = process.argv
if (verb === 'worker-start') {
  require('node:fs').writeFileSync(${JSON.stringify(reached)}, JSON.stringify(process.argv.slice(2)))
  console.log(JSON.stringify({ ok: false, error: { code: 'fixture_stop', message: 'fixture_stop' } }))
  process.exit(1)
}
if (verb === 'send') {
  const payload = JSON.parse(process.argv[process.argv.indexOf('--payload') + 1] || '{}')
  if (payload.kind?.startsWith('LAUNCH-WAIT-')) require('node:fs').writeFileSync(${JSON.stringify(notified)}, payload.kind)
  console.log(JSON.stringify({ ok: true, result: { message: { id: 'sent' } } }))
  process.exit(0)
}
const result = group === 'repo' ? { repo: { externalWorktreeVisibility: 'hide' } }
  : verb === 'run-list' ? { runs: [{ id: 'run_other' }, { id: 'run_a' }] }
  : verb === 'worker-list' ? { scope: { source: 'flag' }, workers: [] }
  : group === 'worktree' ? { worktrees: [{ path: ${JSON.stringify(repo)} }] }
  : group === 'terminal' ? { terminals: [] } : {}
console.log(JSON.stringify({ ok: true, result }))
`)
  Object.assign(process.env, {
    ORCA: fakeOrca, SPEC_LINT: fixture('spec-lint.sh', '#!/bin/sh\nexit 0\n'),
    GH: fixture('gh', '#!/bin/sh\necho "[]"\n'), ORCH_GH_CACHE: '0',
    ORCH_WORKER_CODEX_HOME: '',
    ORCA_CLAUDE_PROFILES: join(root, 'no-profiles'),
    PATH: `${dirname(process.execPath)}${delimiter}${process.env.PATH}`,
  })
  const script = fileURLToPath(new URL('../scripts/worker/launch-worker.ts', import.meta.url))
  const args = ['--worktree', repo, '--spec', spec, '--run', 'run_a', '--',
    '--agent', 'claude', '--model', 'claude-opus-5-5', '--effort', 'medium']
  const first = await runAsync(scriptCommand(script, args), { cwd: repo })
  assert.equal(first.code, 0, first.stdout + first.stderr)
  assert.match(first.stdout, /^LAUNCH-QUEUED /m)
  assert.equal(existsSync(reached), false)
  const cli = fileURLToPath(new URL('../bin/orch.ts', import.meta.url))
  const scripts = fileURLToPath(new URL('../scripts', import.meta.url))
  const listed = await runAsync(scriptCommand(cli, ['worker', 'wait-list', '--repo', repo, '--json']), {
    cwd: repo, env: { ORCH_SCRIPTS_DIR: scripts },
  })
  assert.equal(listed.code, 0, listed.stdout + listed.stderr)
  assert.deepEqual(JSON.parse(listed.stdout), launchWaits(repo))
  const loop = fileURLToPath(new URL('../scripts/loop/orch-loop.ts', import.meta.url))
  const tick = async (n: number) => {
    const result = await runAsync(scriptCommand(loop, ['--repo', repo, '--run', 'run_a', '--tick', '--fast', '--tick-number', String(n)]), { cwd: repo })
    assert.equal(result.code, 0, result.stdout + result.stderr)
  }
  await tick(1)
  assert.equal(existsSync(reached), false)
  process.env.ORCH_CAPACITY_FORCE = 'open'
  await tick(2)
  const started = JSON.parse(readFileSync(reached, 'utf8')) as string[]
  assert.equal(started[started.indexOf('--run') + 1], 'run_a')
  assert.equal(started[started.indexOf('--worktree') + 1], `path:${repo}`)
  assert.equal(readFileSync(notified, 'utf8'), 'LAUNCH-WAIT-FAILED')
  assert.deepEqual(launchWaits(repo), [])
})
