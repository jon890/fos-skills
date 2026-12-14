// lifecycle.ts 의 stopRun 이 Run 하나를 빼는 종료의 결과를 줄 없이 타입(RunStopResult)으로 돌려주는지 본다.
// 세션 마무리 명령이 출력 문구가 아니라 이 값으로 STOPPED, LEFT, ABSENT, 실패를 구분한다.
// stopRun 은 orca 와 ps 를 부르므로 하네스의 환경으로 자식 프로세스에서 돌리고 결과 JSON 을 받는다.

import assert from 'node:assert/strict'
import { spawn } from 'node:child_process'
import { existsSync } from 'node:fs'
import { describe, test } from 'node:test'
import { tmp, repo, env, pidAlive, orchFile, write, config, fakeLoop, failingPs, useLoopHarness } from '../../tests/fixtures/orch-loop-harness.ts'
import type { Json } from '../../tests/fixtures/orch-loop-harness.ts'

useLoopHarness()

const LIFECYCLE = new URL('./lifecycle.ts', import.meta.url).href

// stopRun(repo, run) 을 자식 프로세스에서 부르고 마지막 줄의 결과 JSON 을 돌려준다.
// 기다리는 동안 이 프로세스가 끝난 fakeLoop 자식을 거둘 수 있게 비동기로 띄운다. 막혀 있으면 좀비가 살아 있는 pid 로 보인다
async function stopRunResult(run: string, extra: NodeJS.ProcessEnv = {}): Promise<Json> {
  const code = `const { stopRun } = await import(${JSON.stringify(LIFECYCLE)}); process.stdout.write(JSON.stringify(await stopRun(process.argv[1], process.argv[2])) + '\\n')`
  const child = spawn(process.execPath, ['--disable-warning=ExperimentalWarning', '--input-type=module', '-e', code, repo, run], { env: { ...env, ...extra }, cwd: tmp })
  let stdout = ''
  let stderr = ''
  child.stdout.on('data', (chunk) => (stdout += String(chunk)))
  child.stderr.on('data', (chunk) => (stderr += String(chunk)))
  const status = await new Promise<number | null>((resolve) => child.on('close', resolve))
  assert.equal(status, 0, stdout + stderr)
  return JSON.parse(stdout.trim().split('\n').at(-1) ?? '') as Json
}

function register(run: string, at = '2026-01-01T00:00:00Z'): void {
  write(orchFile('state', 'loop-runs', `${run}.json`), JSON.stringify({ run, specs_dir: null, registered_at: at }))
}

function registered(run: string): boolean {
  return existsSync(orchFile('state', 'loop-runs', `${run}.json`))
}

// 살아 있는 루프처럼 보이는 loop.json 을 둔다
function loopJson(pid: number, runs: string[]): void {
  write(orchFile('state', 'loop.json'), JSON.stringify({ pid, run: runs[0] ?? null, runs, repo, tick_sec: 3600, alive_at: new Date().toISOString() }))
}

async function waitGone(pid: number): Promise<boolean> {
  const until = Date.now() + 5_000
  while (pidAlive(pid) && Date.now() < until) await new Promise((resolve) => setTimeout(resolve, 50))
  return !pidAlive(pid)
}

describe('stopRun 의 결과 타입', () => {
  test('Run r1 하나만 등록된 루프를 r1 세션이 멈추면 stopped 이고 루프 pid 가 끝난다', async (t) => {
    config({ pipeline: { tick_sec: 3600 } })
    const pid = await fakeLoop(t)
    loopJson(pid, ['r1'])
    register('r1')
    const result = await stopRunResult('r1', { FAKE_ORCA_CALLER: 'r1' })
    assert.deepEqual(result, { kind: 'stopped', pid })
    assert.ok(await waitGone(pid), '루프 pid 가 끝나지 않았다')
    assert.equal(registered('r1'), false)
  })

  test('r1, r2 가 등록된 루프에서 r1 세션이 부르면 left 이고 r2 등록과 루프가 남는다', async (t) => {
    config({ pipeline: { tick_sec: 3600 } })
    const pid = await fakeLoop(t)
    loopJson(pid, ['r1', 'r2'])
    register('r1', '2026-01-01T00:00:00Z')
    register('r2', '2026-01-02T00:00:00Z')
    const result = await stopRunResult('r1', { FAKE_ORCA_CALLER: 'r1' })
    assert.deepEqual(result, { kind: 'left', pid, run: 'r1', runs: ['r2'] })
    assert.ok(pidAlive(pid))
    assert.equal(registered('r1'), false)
    assert.ok(registered('r2'))
  })

  test('Run 에 묶이지 않은 세션이 r1 로 부르면 foreign 이고 등록과 루프를 그대로 둔다', async (t) => {
    config({ pipeline: { tick_sec: 3600 } })
    const pid = await fakeLoop(t)
    loopJson(pid, ['r1'])
    register('r1')
    const result = await stopRunResult('r1', { FAKE_ORCA_CALLER: '' })
    assert.deepEqual(result, { kind: 'foreign', pid, runs: ['r1'], caller: { kind: 'caller', run: null } })
    assert.ok(pidAlive(pid))
    assert.ok(registered('r1'))
  })

  test('등록이 없는 Run 으로 부르면 not-registered 이고 루프를 멈추지 않는다', async (t) => {
    config({ pipeline: { tick_sec: 3600 } })
    const pid = await fakeLoop(t)
    loopJson(pid, ['r1'])
    register('r1')
    const result = await stopRunResult('rx', { FAKE_ORCA_CALLER: 'rx' })
    assert.deepEqual(result, { kind: 'not-registered', run: 'rx', legacy: null })
    assert.ok(pidAlive(pid))
    assert.ok(registered('r1'))
  })

  test('루프가 없고 등록만 남은 Run 으로 부르면 등록을 지우고 not-running 이다', async () => {
    config({ pipeline: { tick_sec: 3600 } })
    write(orchFile('state', 'loop.json'), JSON.stringify({ pid: 999999, run: 'r1', runs: ['r1'], alive_at: new Date(Date.now() - 600_000).toISOString() }))
    register('r1')
    const result = await stopRunResult('r1', { FAKE_ORCA_CALLER: 'r1' })
    assert.deepEqual(result, { kind: 'not-running' })
    assert.equal(registered('r1'), false)
  })

  test('ps 가 실패해 루프 프로세스인지 모르면 unknown-process 이고 신호를 보내지 않는다', async (t) => {
    config({ pipeline: { tick_sec: 3600 } })
    const pid = await fakeLoop(t)
    loopJson(pid, ['r1'])
    register('r1')
    const result = await stopRunResult('r1', { ...failingPs(), FAKE_ORCA_CALLER: 'r1' })
    assert.deepEqual(result, { kind: 'unknown-process', pid })
    assert.ok(pidAlive(pid))
  })

  test('살아 있는 다른 프로세스가 등록 잠금을 쥐고 있으면 한도 뒤 busy 이고 등록과 루프를 건드리지 않는다', async (t) => {
    config({ pipeline: { tick_sec: 3600 } })
    const pid = await fakeLoop(t)
    loopJson(pid, ['r1'])
    register('r1')
    // 이 테스트 프로세스가 쥔 잠금으로 둔다. 살아 있으므로 회수되지 않는다
    const lock = orchFile('state', 'loop-runs.lock')
    write(lock, String(process.pid))
    const result = await stopRunResult('r1', { FAKE_ORCA_CALLER: 'r1', ORCH_LOOP_RUNS_LOCK_WAIT_SEC: '0.3' })
    assert.deepEqual(result, { kind: 'busy', lock })
    assert.ok(pidAlive(pid))
    assert.ok(registered('r1'))
  })
})
