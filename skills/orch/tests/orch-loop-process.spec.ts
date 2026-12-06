// orch-loop.ts 의 프로세스 수명을 실제 프로세스로 본다. 생존 타이머, 틱 자식의 실패, 신호, 대상 폴더, --start, --status, --stop 이다.
// orch-loop.spec.ts 에서 나눈 파일이다. 실행기가 두 파일을 동시에 돌려 한 파일이 전체 실행의 끝을 붙잡지 않게 한다.
// 공유 준비와 도우미는 fixtures/orch-loop-harness.ts 에 있다.

import assert from 'node:assert/strict'
import { spawn, spawnSync } from 'node:child_process'
import type { ChildProcess } from 'node:child_process'
import { existsSync, mkdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { describe, test } from 'node:test'
import { fileURLToPath } from 'node:url'
import { linkBin } from '../../../modules/testkit/fake-bin.ts'
import { SCRIPT, binDir, killPid, pidsMatching, tmp, repo, env, spawned, pidAlive, orca, alive, legacyRun, fake, orchFile, write, config, loop, once, jsonl, events, argsOf, loopState, logText, fakeLoop, otherProcess, failingPs, waitDead, sampled, useLoopHarness } from './fixtures/orch-loop-harness.ts'
import type { Json, Result } from './fixtures/orch-loop-harness.ts'

useLoopHarness()

describe('생존 타이머', () => {
  test('정리가 도는 동안에도 alive_at 이 바뀌고 last_tick 은 그대로다', async () => {
    fake('sweep', { sleep: 0.6 })
    const { code, samples } = await sampled(['--run', 'r', '--foreground', '--once'], { ORCH_LOOP_ALIVE_SEC: '0.05' })
    assert.equal(code, 0)
    const during = samples.filter((state) => state.last_tick === null)
    const distinct = new Set(during.map((state) => state.alive_at))
    // 처음 쓴 값과 그 뒤 두 번 이상 바뀐 값
    assert.ok(distinct.size >= 3, JSON.stringify([...distinct]))
  })

  test('틱 자식 안의 동기 조회가 막혀도 부모가 alive_at 을 쓴다', async () => {
    orca({ sleep: 0.5 })
    const { code, samples } = await sampled(['--run', 'r', '--foreground', '--once'], { ORCH_LOOP_ALIVE_SEC: '0.05' })
    assert.equal(code, 0)
    const distinct = new Set(samples.filter((state) => state.last_tick === null).map((state) => state.alive_at))
    assert.ok(distinct.size >= 3, JSON.stringify([...distinct]))
  })
})

describe('틱 자식의 실패', () => {
  test('결과 줄 없이 3 으로 끝나면 errors.tick 과 WATCH-ERROR tick 한 줄이고 다음 틱은 그대로 돈다', async () => {
    config({ pipeline: { tick_sec: 0.2 } })
    const child = spawn(process.execPath, ['--disable-warning=ExperimentalWarning', SCRIPT, '--repo', repo, '--run', 'r', '--foreground'], {
      env: { ...env, NODE_OPTIONS: `--import=${join(binDir, 'preload.mjs')}`, TICK_FAIL_UNTIL: '2' },
      cwd: tmp,
    })
    spawned.push(child)
    const closed = new Promise((resolve) => child.on('close', resolve))
    const seen: Json[] = []
    const deadline = Date.now() + 40_000
    for (;;) {
      const state = loopState()
      if (state && Number(state.ticks) >= 1 && seen.length === 0) seen.push(state)
      if (state && Number(state.ticks) >= 3) {
        seen.push(state)
        break
      }
      assert.ok(Date.now() < deadline, `틱이 세 번 돌지 않았다: ${JSON.stringify(state)}`)
      await new Promise((resolve) => setTimeout(resolve, 50))
    }
    child.kill('SIGTERM')
    await closed
    const [first, third] = seen
    assert.equal((first.errors as Json)['tick@r'], '종료 코드 3')
    assert.equal(first.last_tick, null)
    // 같은 이유로 두 번 끝났지만 알림은 한 줄이다
    assert.deepEqual(
      events().map((line) => line.text),
      ['tick: 종료 코드 3'],
    )
    // 세 번째 틱은 성공했다
    assert.equal((third.errors as Json)['tick@r'], null)
    assert.ok(!Number.isNaN(Date.parse(String(third.last_tick))), String(third.last_tick))
    assert.match(logText(), /^결과 없이 끝난다$/m)
    assert.equal(pidAlive(child.pid as number), false)
  })

  // 감지 자체는 model-watch.spec.ts 가 본다. 여기서는 루프 부모가 틱 뒤에 watchModels 를 부르고 알림을 loop.log 에 남기는지 본다
  test('--once 가 아닌 루프는 틱 뒤에 모델 감지를 불러 새 모델을 MODEL-NEW 로 남긴다', async () => {
    config({ pipeline: { tick_sec: 0.2 } })
    const models = [{ slug: 'gpt-6.2-sol', visibility: 'list', description: 'Fast.', supported_reasoning_levels: [{ effort: 'medium' }] },
      { slug: 'gpt-6.2-astra', visibility: 'list', description: 'Most capable.', supported_reasoning_levels: [{ effort: 'medium' }] }]
    const codex = linkBin(join(tmp, 'codex-bin'), 'codex', `console.log(${JSON.stringify(JSON.stringify({ models }))})`)
    const child = spawn(process.execPath, ['--disable-warning=ExperimentalWarning', SCRIPT, '--repo', repo, '--run', 'r', '--foreground'], { env: { ...env, CODEX_BIN: codex }, cwd: tmp })
    spawned.push(child)
    const closed = new Promise((resolve) => child.on('close', resolve))
    const deadline = Date.now() + 40_000
    while (!/^MODEL-NEW gpt-6\.2-astra Most capable\.$/m.test(logText())) {
      assert.ok(Date.now() < deadline, `MODEL-NEW 가 loop.log 에 없다:\n${logText()}`)
      await new Promise((resolve) => setTimeout(resolve, 50))
    }
    child.kill('SIGTERM')
    await closed
    const watch = JSON.parse(readFileSync(join(tmp, 'machine', 'model-watch.json'), 'utf8'))
    assert.deepEqual(watch.found, ['gpt-6.2-astra'])
    assert.deepEqual(watch.repos[repo].announced, ['gpt-6.2-astra'])
  })
})

describe('신호', () => {
  test('정리 가짜가 TERM 을 무시하고 오래 잘 때 부모에 TERM 을 보내면, 부모가 끝난 뒤 틱 자식과 정리 가짜가 남지 않는다', { timeout: 60_000 }, async (t) => {
    const pidFile = join(tmp, 'sweep.pid')
    fake('sweep', { sleep: 60, ignore_term: true, pid_file: pidFile })
    const child = spawn(process.execPath, ['--disable-warning=ExperimentalWarning', SCRIPT, '--repo', repo, '--run', 'r', '--foreground', '--once'], { env, cwd: tmp })
    spawned.push(child)
    const closed = new Promise<number | null>((resolve) => child.on('close', (code) => resolve(code)))
    const deadline = Date.now() + 20_000
    while (!(existsSync(pidFile) && readFileSync(pidFile, 'utf8').endsWith('\n'))) {
      assert.ok(Date.now() < deadline, '정리 가짜가 뜨지 않았다')
      await new Promise((resolve) => setTimeout(resolve, 50))
    }
    // 정리 가짜의 부모가 틱 자식이다
    const [sweepPid, tickPid] = readFileSync(pidFile, 'utf8').trim().split(' ').map(Number)
    // 실패해도 남기지 않는다
    t.after(() => {
      for (const pid of [sweepPid, tickPid]) if (pidAlive(pid)) process.kill(pid, 'SIGKILL')
    })
    assert.notEqual(tickPid, child.pid)
    child.kill('SIGTERM')
    assert.equal(await closed, 143)
    // 끝난 프로세스를 init 이 거둘 시간만 준다
    const until = Date.now() + 1_000
    while ((pidAlive(sweepPid) || pidAlive(tickPid)) && Date.now() < until) await new Promise((resolve) => setTimeout(resolve, 50))
    assert.equal(pidAlive(tickPid), false, `틱 자식(pid ${tickPid})이 남았다`)
    assert.equal(pidAlive(sweepPid), false, `정리 가짜(pid ${sweepPid})가 남았다`)
  })

  test('부모를 KILL 하면 틱 자식이 스스로 정리 가짜를 끝내고 끝난다', { timeout: 60_000 }, async (t) => {
    const pidFile = join(tmp, 'sweep.pid')
    // TERM 을 무시하므로 틱 자식이 유예 뒤 KILL 까지 보내야 끝난다
    fake('sweep', { sleep: 60, ignore_term: true, pid_file: pidFile })
    const child = spawn(process.execPath, ['--disable-warning=ExperimentalWarning', SCRIPT, '--repo', repo, '--run', 'r', '--foreground', '--once'], { env, cwd: tmp })
    spawned.push(child)
    const closed = new Promise((resolve) => child.on('close', resolve))
    const deadline = Date.now() + 20_000
    while (!(existsSync(pidFile) && readFileSync(pidFile, 'utf8').endsWith('\n'))) {
      assert.ok(Date.now() < deadline, '정리 가짜가 뜨지 않았다')
      await new Promise((resolve) => setTimeout(resolve, 50))
    }
    const [sweepPid, tickPid] = readFileSync(pidFile, 'utf8').trim().split(' ').map(Number)
    t.after(() => {
      for (const pid of [sweepPid, tickPid]) if (pidAlive(pid)) process.kill(pid, 'SIGKILL')
    })
    // KILL 은 처리기를 거치지 않아 부모가 틱 자식에 신호를 전하지 못한다
    child.kill('SIGKILL')
    await closed
    // 부모 확인 간격 2초와 TERM 뒤 KILL 까지의 유예 2초에 여유를 더한다
    await waitDead([sweepPid, tickPid], 10_000)
    assert.equal(pidAlive(tickPid), false, `틱 자식(pid ${tickPid})이 남았다`)
    assert.equal(pidAlive(sweepPid), false, `정리 가짜(pid ${sweepPid})가 남았다`)
  })
})

describe('대상 폴더', () => {
  function startForeground(extra: NodeJS.ProcessEnv = {}): { child: ChildProcess; closed: Promise<number | null>; text: () => string } {
    const child = spawn(process.execPath, ['--disable-warning=ExperimentalWarning', SCRIPT, '--repo', repo, '--run', 'r', '--foreground'], {
      env: { ...env, ...extra },
      cwd: tmp,
    })
    spawned.push(child)
    let stdout = ''
    let stderr = ''
    child.stdout?.setEncoding('utf8')
    child.stderr?.setEncoding('utf8')
    child.stdout?.on('data', (chunk) => { stdout += chunk })
    child.stderr?.on('data', (chunk) => { stderr += chunk })
    const closed = new Promise<number | null>((resolve) => child.on('close', (code) => resolve(code)))
    return { child, closed, text: () => `${stdout}\n${stderr}` }
  }

  async function until(ready: () => boolean, label: string, ms = 20_000): Promise<void> {
    const deadline = Date.now() + ms
    while (!ready()) {
      assert.ok(Date.now() < deadline, label)
      await new Promise((resolve) => setTimeout(resolve, 50))
    }
  }

  test('정리 가짜가 TERM 을 무시하는 동안 --repo 폴더가 사라지면 루프가 끝나고 자식이 남지 않는다', { timeout: 40_000 }, async (t) => {
    config({ pipeline: { tick_sec: 30 } })
    const pidFile = join(tmp, 'sweep.pid')
    fake('sweep', { sleep: 60, ignore_term: true, pid_file: pidFile })
    const { child, closed, text } = startForeground({ ORCH_LOOP_ALIVE_SEC: '0.05' })
    await until(() => existsSync(pidFile) && readFileSync(pidFile, 'utf8').endsWith('\n'), '정리 가짜가 뜨지 않았다')
    const [sweepPid, tickPid] = readFileSync(pidFile, 'utf8').trim().split(' ').map(Number)
    t.after(() => {
      for (const pid of [sweepPid, tickPid, child.pid ?? 0]) killPid(pid)
    })
    // 지우는 사이 루프의 생존 타이머가 상태 폴더에 쓰면 ENOTEMPTY 가 난다(부하가 높을 때 실측). 다시 지운다
    rmSync(repo, { recursive: true, force: true, maxRetries: 5 })
    const code = await Promise.race([
      closed,
      new Promise<null>((resolve) => setTimeout(() => resolve(null), 15_000)),
    ])
    assert.equal(code, 143, text())
    assert.ok(text().includes(`LOOP-REPO-GONE ${repo}`), text())
    await waitDead([sweepPid, tickPid, child.pid ?? 0], 2_000)
    assert.equal(pidAlive(tickPid), false, `틱 자식(pid ${tickPid})이 남았다`)
    assert.equal(pidAlive(sweepPid), false, `정리 가짜(pid ${sweepPid})가 남았다`)
    assert.equal(existsSync(repo), false, '사라진 저장소를 다시 만들었다')
    assert.deepEqual(pidsMatching(repo), [])
  })

  test('첫 틱 뒤에 --repo 폴더가 사라지면 생존 타이머를 기다리지 않고 끝난다', { timeout: 30_000 }, async () => {
    config({ pipeline: { tick_sec: 0.4 } })
    const { closed, text } = startForeground({ ORCH_LOOP_ALIVE_SEC: '60' })
    await until(() => Number(loopState()?.ticks) >= 1, '첫 틱이 끝나지 않았다')
    rmSync(repo, { recursive: true, force: true, maxRetries: 5 })
    const code = await Promise.race([
      closed,
      new Promise<null>((resolve) => setTimeout(() => resolve(null), 8_000)),
    ])
    assert.equal(code, 143, text())
    assert.ok(text().includes(`LOOP-REPO-GONE ${repo}`), text())
    assert.equal(existsSync(repo), false, '사라진 저장소를 다시 만들었다')
    assert.deepEqual(pidsMatching(repo), [])
  })

  test('옆 폴더가 사라져도 루프는 계속 돈다', { timeout: 20_000 }, async () => {
    config({ pipeline: { tick_sec: 30 } })
    const sibling = join(tmp, 'sibling')
    mkdirSync(sibling)
    const { child, closed, text } = startForeground({ ORCH_LOOP_ALIVE_SEC: '0.05' })
    await until(() => typeof loopState()?.pid === 'number' && pidAlive(Number(loopState()?.pid)), 'loop.json 이 없다')
    rmSync(sibling, { recursive: true, force: true })
    await new Promise((resolve) => setTimeout(resolve, 400))
    assert.equal(pidAlive(child.pid ?? 0), true, text())
    assert.equal(text().includes('LOOP-REPO-GONE'), false, text())
    assert.equal(existsSync(repo), true)
    child.kill('SIGTERM')
    assert.equal(await closed, 143, text())
  })
})

describe('--start, --status, --stop', () => {
  test('띄우고, 다른 Run 을 더하고, 자기 Run 만 빼고, 마지막 Run 이 빠지면 멈춘다', async () => {
    config({ pipeline: { tick_sec: 3600 } })
    const started = loop(['--run', 'r1', '--start'])
    assert.equal(started.code, 0, started.stdout + started.stderr)
    const match = /^LOOP-STARTED (\d+) run=r1$/m.exec(started.stdout)
    assert.ok(match, started.stdout)
    const pid = Number(match[1])
    assert.equal(pidAlive(pid), true)
    const status = loop(['--status'])
    assert.equal(status.code, 0, status.stdout + status.stderr)
    assert.match(status.stdout, new RegExp(`^LOOP-ALIVE ${pid} run=r1 last_tick=\\S+ alive_at=\\S+ bundle=\\S+$`, 'm'))
    assert.equal(JSON.parse(readFileSync(orchFile('state', 'loop.json'), 'utf8')).bundle_version, JSON.parse(readFileSync(fileURLToPath(new URL('../../../.claude-plugin/plugin.json', import.meta.url)), 'utf8')).version)
    // 메인이 없는 저장소의 루프에는 묶인 터미널만 합류한다. 띄운 r1 의 터미널로 부른다
    const same = loop(['--run', 'r1', '--start'], { FAKE_ORCA_CALLER: 'r1' })
    assert.equal(same.code, 4, same.stdout + same.stderr)
    assert.equal(same.stdout.trim(), `LOOP-RUNNING ${pid} run=r1`)
    // 메인(r1)이 살아 있으면 다른 Run 은 등록하지 않고 요청 명령을 안내한다(ADR-035)
    orca(alive('r1'))
    const refused = loop(['--run', 'r2', '--start'])
    assert.equal(refused.code, 6, refused.stdout + refused.stderr)
    assert.match(refused.stdout, /^MAIN-EXISTS r1 terminal=t_r1$/m)
    assert.match(refused.stdout, /request send --to/)
    assert.equal(existsSync(orchFile('state', 'loop-runs', 'r2.json')), false)
    // 짧은 출력(진입점)에서도 요청 명령과 넘겨받기 명령이 판정 줄로 남는다
    const brief = loop(['--run', 'r2', '--start'], { ORCH_OUTPUT: 'short' })
    assert.equal(brief.code, 6)
    assert.deepEqual(brief.stdout.trim().split('\n').map((line) => line.split(' ')[0]), ['MAIN-EXISTS', 'MAIN-REQUEST', 'TAKEOVER-WITH'], brief.stdout)
    const confirm = loop(['--run', 'r2', '--start', '--take-over'])
    assert.equal(confirm.code, 6, confirm.stdout + confirm.stderr)
    assert.match(confirm.stdout, /^TAKEOVER-CONFIRM r1 terminal=t_r1$/m)
    assert.equal(pidAlive(pid), true)
    legacyRun('r2')
    const shared = loop(['--stop'])
    assert.equal(shared.code, 1, shared.stdout + shared.stderr)
    assert.match(shared.stdout, new RegExp(`^LOOP-STOP-SHARED ${pid} runs=r1,r2$`, 'm'))
    assert.equal(pidAlive(pid), true)
    const left = loop(['--run', 'r1', '--stop'], { FAKE_ORCA_CALLER: 'r1' })
    assert.equal(left.code, 0, left.stdout + left.stderr)
    assert.equal(left.stdout.trim(), `LOOP-LEFT ${pid} run=r1 runs=r2`)
    assert.equal(pidAlive(pid), true)
    const stopped = loop(['--run', 'r2', '--stop'], { FAKE_ORCA_CALLER: 'r2' })
    assert.equal(stopped.code, 0, stopped.stdout + stopped.stderr)
    assert.equal(stopped.stdout.trim(), `LOOP-STOPPED ${pid}`)
    assert.equal(pidAlive(pid), false)
    assert.ok(!existsSync(orchFile('state', 'loop.lock')), '잠금을 풀지 않았다')
    assert.ok(!existsSync(orchFile('state', 'loop-runs', 'r2.json')))
    const dead = loop(['--status'])
    assert.equal(dead.code, 1)
    assert.equal(dead.stdout.trim(), `LOOP-DEAD ${repo} pid ${pid} 종료`)
    assert.equal(loop(['--stop']).stdout.trim(), 'LOOP-NOT-RUNNING')
  })

  test('같은 Run 에 묶인 터미널이 바뀌면 Run 목록이 옛 터미널을 가리켜도 루프만 다시 띄운다', () => {
    config({ pipeline: { tick_sec: 3600 } })
    const run = 'r1'
    const start = (terminal: string) => loop(['--run', run, '--start'], {
      ORCA_TERMINAL_HANDLE: terminal,
      ORCH_OUTPUT: 'short',
    })
    orca({ ...alive(run), bound: run })
    const started = start('t_r1')
    assert.equal(started.code, 0, started.stdout + started.stderr)
    const pid = Number(loopState()?.pid)
    assert.equal(loopState()?.terminal_handle, 't_r1')

    // 걸리지 않는 표본: 같은 터미널이다
    const same = start('t_r1')
    assert.equal(same.code, 4, same.stdout + same.stderr)
    assert.equal(same.stdout.trim(), `LOOP-RUNNING ${pid} run=r1`)

    // 걸리지 않는 표본: 이 터미널이 묶인 Run 을 읽지 못하면 명의를 확인하지 못해 다시 띄우지 않는다
    orca({ ...alive(run), bound: run, fail_run_current: true })
    const unknown = start('t_other')
    assert.equal(unknown.code, 4, unknown.stdout + unknown.stderr)
    assert.equal(unknown.stdout.trim(), `LOOP-RUNNING ${pid} run=r1`)
    assert.equal(pidAlive(pid), true)

    // 걸리는 표본: 계정 전환으로 옛 터미널은 끊겼고 Run 목록은 아직 옛 터미널을 코디네이터로 적는다(메인이 비었다).
    // 새 터미널은 run-use 로 이 Run 에 묶였다. 등록 파일이 이미 바뀌어도 도는 프로세스의 명의는 바뀌지 않는다
    const registration = orchFile('state', 'loop-runs', 'r1.json')
    const entry = JSON.parse(readFileSync(registration, 'utf8'))
    write(registration, JSON.stringify({ ...entry, coordinator_terminal: 't_new' }))
    legacyRun('r2')
    const otherRegistration = orchFile('state', 'loop-runs', 'r2.json')
    const otherEntry = readFileSync(otherRegistration, 'utf8')
    orca({
      bound: run,
      runs: [{ id: run, coordinator_handle: 't_r1' }],
      terminals: [{ handle: 't_r1', agentIdentity: 'claude', connected: false }],
    })

    const restarted = start('t_new')
    assert.equal(restarted.code, 0, restarted.stdout + restarted.stderr)
    const newPid = Number(loopState()?.pid)
    assert.notEqual(newPid, pid)
    assert.equal(pidAlive(pid), false)
    assert.equal(pidAlive(newPid), true)
    assert.equal(loopState()?.terminal_handle, 't_new')
    assert.equal(loopState()?.bound_run, run)
    assert.deepEqual(restarted.stdout.trim().split('\n'), [
      `LOOP-STOPPED ${pid}`,
      `LOOP-STARTED ${newPid} run=r1`,
      'LOOP-RESTARTED-HANDLE t_r1 → t_new',
    ])
    assert.deepEqual(JSON.parse(readFileSync(registration, 'utf8')), { ...entry, coordinator_terminal: 't_new' })
    assert.equal(readFileSync(otherRegistration, 'utf8'), otherEntry)

    // 걸리는 표본: Run 목록이 다른 Run(r2)을 살아 있는 메인으로 보여도 이 Run 이 주 Run 인 루프면 다시 띄운다
    orca({
      bound: run,
      runs: [{ id: run, coordinator_handle: 't_new' }, { id: 'r2', coordinator_handle: 't_r2' }],
      terminals: [{ handle: 't_new', agentIdentity: 'claude', connected: false }, { handle: 't_r2', agentIdentity: 'claude', connected: true }],
    })
    const again = start('t_third')
    assert.equal(again.code, 0, again.stdout + again.stderr)
    const thirdPid = Number(loopState()?.pid)
    assert.equal(pidAlive(newPid), false)
    assert.equal(loopState()?.terminal_handle, 't_third')
    assert.match(again.stdout, /^LOOP-RESTARTED-HANDLE t_new → t_third$/m)
    assert.equal(readFileSync(otherRegistration, 'utf8'), otherEntry)
    assert.equal(pidAlive(thirdPid), true)
  })

  test('부른 터미널이 다른 Run 에 묶였으면 띄우지도 등록하지도 않고 LOOP-START-FENCED 와 5 다', () => {
    config({ pipeline: { tick_sec: 3600 } })
    orca({ bound: 'X' })
    const fenced = loop(['--run', 'r1', '--start'])
    assert.equal(fenced.code, 5, fenced.stdout + fenced.stderr)
    assert.match(fenced.stdout, /^LOOP-START-FENCED r1 X$/m)
    assert.match(fenced.stdout, /^안내: 이 터미널은 Run X 에 묶여 Run r1 의 질문을 읽지 못한다/m)
    assert.equal(loopState(), null)
    assert.equal(existsSync(orchFile('state', 'loop-runs', 'r1.json')), false)
  })

  test('터미널이 어떤 Run 에도 묶이지 않았으면 LOOP-START-UNBOUND 와 run-use 안내, 5 다', () => {
    config({ pipeline: { tick_sec: 3600 } })
    orca({ unbound_fenced: true })
    const out = loop(['--run', 'r1', '--start'])
    assert.equal(out.code, 5, out.stdout + out.stderr)
    assert.match(out.stdout, /^LOOP-START-UNBOUND r1$/m)
    assert.match(out.stdout, /orca orchestration run-use --id r1$/m)
    assert.doesNotMatch(out.stdout, /LOOP-START-FENCED/)
    assert.equal(loopState(), null)
    assert.equal(existsSync(orchFile('state', 'loop-runs', 'r1.json')), false)
  })

  test('--run 없이도 등록된 Run 이 있고 메인이 없는데 터미널이 묶이지 않았으면 LOOP-START-UNBOUND 와 주 Run 의 run-use 안내, 5 다', () => {
    config({ pipeline: { tick_sec: 3600 } })
    const at = new Date(Date.now() - 60_000).toISOString()
    legacyRun('r1', at)
    for (const args of [['--start'], ['--run', 'r1', '--start']]) {
      const out = loop(args)
      assert.equal(out.code, 5, out.stdout + out.stderr)
      assert.match(out.stdout, /^LOOP-START-UNBOUND r1$/m)
      assert.match(out.stdout, /orca orchestration run-use --id r1$/m)
      assert.doesNotMatch(out.stdout, /LOOP-RUNNING|LOOP-STARTED/)
      assert.equal(loopState(), null)
      // 막힌 --start 는 등록 시각을 되돌린다
      assert.equal(JSON.parse(readFileSync(orchFile('state', 'loop-runs', 'r1.json'), 'utf8')).registered_at, at)
    }
  })

  test('메인이 있거나 터미널이 묶였으면 LOOP-START-UNBOUND 로 막지 않는다', () => {
    config({ pipeline: { tick_sec: 3600 } })
    legacyRun('r1')
    // 이미 메인이다: 부른 터미널은 묶이지 않았지만 r1 의 코디네이터가 살아 있다
    orca(alive('r1'))
    const main = loop(['--run', 'r1', '--start'])
    assert.equal(main.code, 0, main.stdout + main.stderr)
    assert.match(main.stdout, /^LOOP-STARTED \d+ run=r1$/m)
    const again = loop(['--start'])
    assert.equal(again.code, 4, again.stdout + again.stderr)
    assert.match(again.stdout, /^LOOP-RUNNING \d+ run=r1$/m)
    // 메인이 없어도 r1 에 묶인 터미널이면 지금 흐름이다
    orca({})
    const bound = loop(['--start'], { FAKE_ORCA_CALLER: 'r1' })
    assert.equal(bound.code, 4, bound.stdout + bound.stderr)
    assert.doesNotMatch(bound.stdout, /LOOP-START-UNBOUND/)
    assert.equal(loop(['--run', 'r1', '--stop'], { FAKE_ORCA_CALLER: 'r1' }).code, 0)
  })

  test('그 Run 에 묶인 터미널이 띄운 루프는 bound_run 을 적고, 다른 Run 은 합류하지 못한다', async () => {
    config({ pipeline: { tick_sec: 3600 } })
    orca({ bound: 'r1' })
    const started = loop(['--run', 'r1', '--start'])
    assert.equal(started.code, 0, started.stdout + started.stderr)
    const pid = Number(/^LOOP-STARTED (\d+) run=r1$/m.exec(started.stdout)?.[1])
    assert.equal(loopState()?.bound_run, 'r1')
    // 부른 쪽은 묶이지 않았지만 루프는 r1 에 묶였고 r1 이 메인이다
    orca(alive('r1'))
    const joined = loop(['--run', 'r2', '--start'])
    assert.equal(joined.code, 6, joined.stdout + joined.stderr)
    assert.match(joined.stdout, /^MAIN-EXISTS r1 /m)
    assert.equal(pidAlive(pid), true)
    assert.equal(existsSync(orchFile('state', 'loop-runs', 'r2.json')), false)
    assert.equal(loop(['--run', 'r1', '--stop'], { FAKE_ORCA_CALLER: 'r1' }).code, 0)
  })

  test('명의 조회가 주입한 시작 대기보다 느려도 띄운 루프는 다시 조회하지 않고 시작한다', { timeout: 60_000 }, () => {
    config({ pipeline: { tick_sec: 3600 } })
    orca({ bound: 'r1', slow_run_current: 5 })
    const started = loop(['--run', 'r1', '--start'], { ORCH_LOOP_START_WAIT_SEC: '4' })
    assert.equal(started.code, 0, started.stdout + started.stderr)
    assert.match(started.stdout, /^LOOP-STARTED \d+ run=r1$/m)
    assert.equal(loopState()?.bound_run, 'r1')
    // run-current 는 --start 가 한 번만 불렀다
    assert.equal(jsonl(join(tmp, 'orca-calls.jsonl')).filter((argv) => (argv as unknown as string[])[1] === 'run-current').length, 1)
    assert.equal(loop(['--run', 'r1', '--stop'], { FAKE_ORCA_CALLER: 'r1' }).code, 0)
  })

  test('묶이지 않은 루프는 bound_run 이 null 이고, 등록이 없으면 다른 Run 의 합류를 받는다', async () => {
    config({ pipeline: { tick_sec: 3600 } })
    const started = loop(['--start'])
    assert.equal(started.code, 0, started.stdout + started.stderr)
    assert.equal(loopState()?.bound_run, null)
    // Run 없이 뜬 루프는 성공처럼 보이므로 답을 받을 Run 을 만들고 묶는 다음 명령을 판정 줄로 알린다
    assert.match(started.stdout, /^LOOP-STARTED \d+ run=-\nLOOP-NO-RUN .*run-create --objective .* loop start --run <만든 Run> --repo /m)
    const joined = loop(['--run', 'r2', '--start'])
    assert.equal(joined.code, 0, joined.stdout + joined.stderr)
    assert.match(joined.stdout, /^LOOP-JOINED \d+ run=r2$/m)
    assert.doesNotMatch(joined.stdout, /LOOP-NO-RUN/)
    assert.equal(loop(['--stop', '--all', '--force']).code, 0)
  })

  test('bound_run 이 없는 루프(명의를 모른다)에는 합류하지 않고 unknown 으로 알린다', async (t) => {
    const pid = await fakeLoop(t)
    const now = new Date().toISOString()
    write(orchFile('state', 'loop.json'), JSON.stringify({ pid, run: null, runs: [], repo, tick_sec: 300, started_at: now, alive_at: now, last_tick: null, ticks: 0, errors: {} }))
    const joined = loop(['--run', 'r2', '--start'])
    assert.equal(joined.code, 5, joined.stdout + joined.stderr)
    assert.match(joined.stdout, /^LOOP-START-FENCED r2 unknown$/m)
    assert.match(joined.stdout, /명의를 알 수 없어/)
    assert.equal(existsSync(orchFile('state', 'loop-runs', 'r2.json')), false)
    // 이미 등록된 메인 Run 은 전처럼 LOOP-RUNNING 이다
    write(orchFile('state', 'loop-runs', 'r1.json'), JSON.stringify({ run: 'r1', specs_dir: null, registered_at: now }))
    orca(alive('r1'))
    const same = loop(['--run', 'r1', '--start'])
    assert.equal(same.code, 4, same.stdout + same.stderr)
  })

  test('메인이 끝난 루프는 새 세션이 넘겨받아 자기 명의로 다시 띄운다', async () => {
    config({ pipeline: { tick_sec: 3600 } })
    orca({ bound: 'r1' })
    const started = loop(['--run', 'r1', '--start'])
    assert.equal(started.code, 0, started.stdout + started.stderr)
    const old = Number(/^LOOP-STARTED (\d+)/m.exec(started.stdout)?.[1])
    // r1 의 코디네이터 터미널에는 셸만 남았다. 새 세션 r2 의 터미널은 r2 에 묶였다
    orca({ bound: 'r2', runs: [{ id: 'r1', coordinator_handle: 't_r1' }], terminals: [{ handle: 't_r1', connected: true }] })
    const taken = loop(['--run', 'r2', '--start'])
    assert.equal(taken.code, 0, taken.stdout + taken.stderr)
    assert.match(taken.stdout, /^LOOP-STARTED \d+ run=r2$/m)
    assert.match(taken.stdout, /^MAIN-TAKEN r2 from=r1$/m)
    assert.equal(pidAlive(old), false)
    assert.equal(loopState()?.bound_run, 'r2')
    assert.equal(existsSync(orchFile('state', 'loop-runs', 'r1.json')), false)
    assert.ok(existsSync(orchFile('state', 'loop-runs', 'r2.json')))
    assert.equal(existsSync(orchFile('state', 'takeover.lock')), false)
    // worker 를 옮기려고 앞 Run 의 worker 목록을 읽었다
    assert.ok(jsonl(join(tmp, 'orca-calls.jsonl')).some((argv) => (argv as unknown as string[]).includes('worker-list') && (argv as unknown as string[]).includes('r1')))
    assert.equal(loop(['--run', 'r2', '--stop'], { FAKE_ORCA_CALLER: 'r2' }).code, 0)
  })

  test('살아 있는 메인은 사용자 답을 준 명시적 넘겨받기로만 넘기고 앞 메인에게 알린다', async () => {
    config({ pipeline: { tick_sec: 3600 } })
    orca({ bound: 'r1' })
    const old = Number(/^LOOP-STARTED (\d+)/m.exec(loop(['--run', 'r1', '--start']).stdout)?.[1])
    orca({ bound: 'r2', ...alive('r1') })
    assert.equal(loop(['--run', 'r2', '--start', '--confirmed', 'x']).code, 2)
    const taken = loop(['--run', 'r2', '--start', '--take-over', '--confirmed', '사용자가 넘기라고 했다'])
    assert.equal(taken.code, 0, taken.stdout + taken.stderr)
    assert.match(taken.stdout, /^MAIN-TAKEN r2 from=r1$/m)
    assert.equal(pidAlive(old), false)
    const notice = jsonl(join(tmp, 'orca-calls.jsonl')).map((argv) => argv as unknown as string[]).find((argv) => argv[1] === 'send' && argv.includes('run:r1'))
    assert.ok(notice, '앞 메인에게 알리지 않았다')
    assert.match(notice[notice.indexOf('--body') + 1], /사용자가 넘기라고 했다/)
    assert.equal(loop(['--run', 'r2', '--stop'], { FAKE_ORCA_CALLER: 'r2' }).code, 0)
  })

  test('명시적 넘겨받기는 살아 있는 배포 전 등록 Run 을 남기고 새 Run 이 메인이 된다', async () => {
    config({ pipeline: { tick_sec: 3600 } })
    orca({ bound: 'r1' })
    const old = Number(/^LOOP-STARTED (\d+)/m.exec(loop(['--run', 'r1', '--start']).stdout)?.[1])
    legacyRun('r3')
    orca({ bound: 'r2', ...alive('r1', 'r3') })
    const taken = loop(['--run', 'r2', '--start', '--take-over', '--confirmed', '넘겨라'])
    assert.equal(taken.code, 0, taken.stdout + taken.stderr)
    assert.match(taken.stdout, /^MAIN-TAKEN r2 from=r1$/m)
    assert.doesNotMatch(taken.stdout, /LOOP-NOT-RUNNING/)
    assert.equal(pidAlive(old), false)
    assert.ok(existsSync(orchFile('state', 'loop-runs', 'r3.json')), 'r3 의 등록이 지워졌다')
    assert.equal(existsSync(orchFile('state', 'loop-runs', 'r1.json')), false)
    // r2 가 r3 보다 앞에 등록돼 메인이다
    const order = ['r2', 'r3'].map((r) => Date.parse(String((JSON.parse(readFileSync(orchFile('state', 'loop-runs', `${r}.json`), 'utf8')) as Json).registered_at)))
    assert.ok(order[0] < order[1], JSON.stringify(order))
    assert.equal(loop(['--stop', '--all', '--force']).code, 0)
  })

  test('메인을 판정하지 못하면 넘겨받지 않고 MAIN-UNKNOWN 과 1 이다', () => {
    config({ pipeline: { tick_sec: 3600 } })
    legacyRun('r1')
    orca({ fail: true })
    const r = loop(['--run', 'r2', '--start'])
    assert.equal(r.code, 1, r.stdout + r.stderr)
    assert.match(r.stdout, /^MAIN-UNKNOWN /m)
    assert.equal(existsSync(orchFile('state', 'loop-runs', 'r2.json')), false)
    assert.ok(existsSync(orchFile('state', 'loop-runs', 'r1.json')))
  })

  test('--stop --all 은 다른 Run 의 등록이 있으면 멈추지 않고, --force 면 모두 빼고 멈춘다. --all 과 --run 을 함께 주면 2 다', async () => {
    config({ pipeline: { tick_sec: 3600 } })
    const started = loop(['--run', 'r1', '--start'])
    const pid = Number(/^LOOP-STARTED (\d+)/m.exec(started.stdout)?.[1])
    legacyRun('r2')
    assert.equal(loop(['--run', 'r1', '--stop', '--all'], { FAKE_ORCA_CALLER: 'r1' }).code, 2)
    // r1 에 묶인 세션이어도 r2 의 등록은 지우지 않는다
    const refused = loop(['--stop', '--all'], { FAKE_ORCA_CALLER: 'r1' })
    assert.equal(refused.code, 5, refused.stdout + refused.stderr)
    assert.match(refused.stdout, new RegExp(`^LOOP-STOP-FOREIGN ${pid} runs=r1,r2 caller=r1$`, 'm'))
    assert.match(refused.stdout, /^LOOP-STOP-NOTIFY .* request send --to /m)
    assert.equal(pidAlive(pid), true)
    assert.ok(existsSync(orchFile('state', 'loop-runs', 'r2.json')))
    assert.equal(loop(['--force', '--status']).code, 2)
    const stopped = loop(['--stop', '--all', '--force'])
    assert.equal(stopped.code, 0, stopped.stdout + stopped.stderr)
    assert.equal(stopped.stdout.trim(), `LOOP-STOPPED ${pid}`)
    assert.equal(pidAlive(pid), false)
    assert.equal(existsSync(orchFile('state', 'loop-runs', 'r1.json')), false)
    assert.equal(existsSync(orchFile('state', 'loop-runs', 'r2.json')), false)
  })

  test('그 루프의 Run 에 묶이지 않은 세션의 --stop 은 멈추지도 등록을 지우지도 않고 LOOP-STOP-FOREIGN 과 5 다', async () => {
    config({ pipeline: { tick_sec: 3600 } })
    const started = loop(['--run', 'r1', '--start'])
    const pid = Number(/^LOOP-STARTED (\d+)/m.exec(started.stdout)?.[1])
    // 다른 저장소의 코디네이터가 doctor 안내를 복사해 돌린 경우(2026-11-27): 묶이지 않은 세션과 다른 Run 의 세션
    for (const [args, caller, shown] of [[['--stop', '--all'], '', '-'], [['--stop', '--all'], 'other', 'other'], [['--run', 'r1', '--stop'], 'other', 'other']] as const) {
      const r = loop([...args], { FAKE_ORCA_CALLER: caller })
      assert.equal(r.code, 5, r.stdout + r.stderr)
      assert.match(r.stdout, new RegExp(`^LOOP-STOP-FOREIGN ${pid} runs=r1 caller=${shown}$`, 'm'))
      assert.match(r.stdout, /^안내: 이 루프는 Run r1 의 것이고 .*--force/m)
      assert.equal(pidAlive(pid), true)
      assert.ok(existsSync(orchFile('state', 'loop-runs', 'r1.json')))
    }
    // 짧은 출력에도 알리는 명령이 판정 줄로 남는다
    const brief = loop(['--stop', '--all'], { FAKE_ORCA_CALLER: '', ORCH_OUTPUT: 'short' })
    assert.deepEqual(brief.stdout.trim().split('\n').map((line) => line.split(' ')[0]), ['LOOP-STOP-FOREIGN', 'LOOP-STOP-NOTIFY'], brief.stdout)
    // Run 없는 세션은 request send 를 부르지 못하므로 그 Run 에 바로 보내는 명령이다
    assert.match(brief.stdout, /^LOOP-STOP-NOTIFY orca orchestration send --to '?run:r1'? --type status /m, brief.stdout)
    // 그 Run 에 묶인 세션은 멈춘다
    const own = loop(['--stop', '--all'], { FAKE_ORCA_CALLER: 'r1' })
    assert.equal(own.stdout.trim(), `LOOP-STOPPED ${pid}`, own.stdout + own.stderr)
    assert.equal(pidAlive(pid), false)
  })

  test('막 뜨는 루프에 이미 등록된 Run 이 합류하면 registered_at 을 새로 쓰고, 다 뜬 루프면 그대로 둔다', async (t) => {
    const pid = await fakeLoop(t)
    const old = '2026-01-01T00:00:00.000Z'
    const runFile = orchFile('state', 'loop-runs', 'r1.json')
    const registeredAt = () => String((JSON.parse(readFileSync(runFile, 'utf8')) as Json).registered_at)
    // 잠금은 그 루프가 쥐었는데 loop.json 은 아직 그 루프의 것이 아니다. 뜨는 루프가 앞 루프의 alive_at 이전 등록을 지우는 때다
    write(orchFile('state', 'loop.lock'), String(pid))
    write(runFile, JSON.stringify({ run: 'r1', specs_dir: null, registered_at: old }))
    const starting = loop(['--run', 'r1', '--start'], { FAKE_ORCA_CALLER: 'r1' })
    assert.equal(starting.code, 4, starting.stdout + starting.stderr)
    assert.equal(starting.stdout.trim(), `LOOP-RUNNING ${pid} run=r1`)
    assert.ok(Date.parse(registeredAt()) > Date.parse(old), registeredAt())
    const now = new Date().toISOString()
    write(orchFile('state', 'loop.json'), JSON.stringify({ pid, run: 'r1', runs: ['r1'], repo, tick_sec: 300, started_at: now, alive_at: now, last_tick: null, ticks: 0, errors: {} }))
    write(runFile, JSON.stringify({ run: 'r1', specs_dir: null, registered_at: old }))
    assert.equal(loop(['--run', 'r1', '--start'], { FAKE_ORCA_CALLER: 'r1' }).code, 4)
    assert.equal(registeredAt(), old)
  })

  test('--stop --run 은 다 읽은 알림 파일과 커서를 지우고, 읽지 않은 줄이 있으면 남긴다', () => {
    const at = '2026-01-01T00:00:00.000Z'
    for (const run of ['r1', 'r2']) write(orchFile('state', 'loop-runs', `${run}.json`), JSON.stringify({ run, specs_dir: null, registered_at: at }))
    const row = `${JSON.stringify({ seq: 1, time: at, kind: 'REMINDER', pr: null, text: 'q' })}\n`
    write(orchFile('state', 'loop-events', 'r1.jsonl'), row)
    write(orchFile('state', 'loop-events', 'r1.cursor'), '1\n')
    write(orchFile('state', 'loop-events', 'r2.jsonl'), row)
    const left = loop(['--run', 'r1', '--stop'], { FAKE_ORCA_CALLER: 'r1' })
    assert.equal(left.code, 0, left.stdout + left.stderr)
    assert.equal(left.stdout.trim(), 'LOOP-LEFT - run=r1 runs=r2')
    assert.equal(existsSync(orchFile('state', 'loop-events', 'r1.jsonl')), true)
    assert.equal(existsSync(orchFile('state', 'loop-events', 'r1.cursor')), true)
    const stopped = loop(['--run', 'r2', '--stop'], { FAKE_ORCA_CALLER: 'r2' })
    assert.equal(stopped.code, 0, stopped.stdout + stopped.stderr)
    assert.equal(stopped.stdout.trim(), 'LOOP-NOT-RUNNING')
    assert.equal(readFileSync(orchFile('state', 'loop-events', 'r2.jsonl'), 'utf8'), row)
  })

  test('Run 등록을 모르는 옛 루프에는 Run 을 더하지 않고 안내 줄을 내며, 다른 Run 의 --stop --run 은 그 루프를 멈추지 않는다', async (t) => {
    const pid = await fakeLoop(t)
    const now = new Date().toISOString()
    write(orchFile('state', 'loop.json'), JSON.stringify({ pid, run: 'r1', repo, tick_sec: 300, started_at: now, alive_at: now, last_tick: null, ticks: 0, errors: {} }))
    const again = loop(['--run', 'r2', '--start'])
    assert.equal(again.code, 4, again.stdout + again.stderr)
    assert.match(again.stdout, new RegExp(`^LOOP-RUNNING ${pid} run=r1$`, 'm'))
    assert.match(again.stdout, /^안내: 이 루프는 Run 등록을 모르는 옛 orch 로 띄운 루프다/m)
    assert.equal(existsSync(orchFile('state', 'loop-runs', 'r2.json')), false)
    const stop = loop(['--run', 'r2', '--stop'], { FAKE_ORCA_CALLER: 'r2' })
    assert.equal(stop.code, 0, stop.stdout + stop.stderr)
    assert.match(stop.stdout, /^LOOP-NOT-REGISTERED run=r2$/m)
    assert.equal(pidAlive(pid), true)
  })

  test('짧은 출력은 옛 루프 안내 대신 LOOP-LEGACY 판정 줄을 내고 안내 줄을 내지 않는다', async (t) => {
    const pid = await fakeLoop(t)
    const now = new Date().toISOString()
    write(orchFile('state', 'loop.json'), JSON.stringify({ pid, run: 'r1', repo, tick_sec: 300, started_at: now, alive_at: now, last_tick: null, ticks: 0, errors: {} }))
    const again = loop(['--run', 'r2', '--start'], { ORCH_OUTPUT: 'short' })
    assert.equal(again.code, 4, again.stdout + again.stderr)
    assert.deepEqual(again.stdout.trim().split('\n'), [`LOOP-RUNNING ${pid} run=r1`, `LOOP-LEGACY ${pid} run=r1`])
  })

  test('마지막 Run 의 등록이 사라지면 다음 틱 전에 LOOP-EMPTY 로 끝난다', { timeout: 60_000 }, async () => {
    config({ pipeline: { tick_sec: 1 } })
    const child = spawn(process.execPath, ['--disable-warning=ExperimentalWarning', SCRIPT, '--repo', repo, '--run', 'r1', '--foreground'], { env, cwd: tmp })
    spawned.push(child)
    let stdout = ''
    child.stdout?.on('data', (chunk) => {
      stdout += String(chunk)
    })
    child.stderr?.on('data', (chunk) => {
      stdout += String(chunk)
    })
    const exited = new Promise<number | null>((resolve) => child.once('exit', (c) => resolve(c)))
    const deadline = Date.now() + 20_000
    while (!/^tick 1 /m.test(stdout) && Date.now() < deadline) await new Promise((r) => setTimeout(r, 100))
    rmSync(orchFile('state', 'loop-runs', 'r1.json'))
    const code = await exited
    assert.equal(code, 0, stdout)
    assert.match(stdout, /^LOOP-EMPTY /m)
  })

  test('살아 있는 루프의 잠금이 있으면 --foreground 도 4 다', async (t) => {
    const pid = await fakeLoop(t)
    write(orchFile('state', 'loop.lock'), String(pid))
    const r = loop(['--run', 'r', '--foreground', '--once'], {}, true)
    assert.equal(r.code, 4, r.stdout + r.stderr)
    assert.equal(r.stdout.trim(), `LOOP-RUNNING ${pid} run=-`)
    assert.equal(argsOf('sweep').length, 0)
  })

  test('잠금의 pid 가 살아 있어도 루프 프로세스가 아니면 회수하고 돈다', async () => {
    // 죽은 루프의 pid 를 다른 프로세스가 받은 경우다. sleep 의 명령줄에는 orch-loop 가 없다
    const other = await otherProcess()
    write(orchFile('state', 'loop.lock'), String(other))
    const r = once({}, undefined, true)
    assert.doesNotMatch(r.stdout, /LOOP-RUNNING/)
    assert.equal(argsOf('sweep').length, 1)
    assert.ok(!existsSync(orchFile('state', 'loop.lock')), '잠금을 풀지 않았다')
    // 다른 프로세스에는 손대지 않는다
    assert.equal(pidAlive(other), true)
  })

  test('잠금의 pid 가 살아 있고 ps 가 실패하면 판정할 수 없어 회수하지 않고 4 다', async () => {
    // ps 가 성공하면 위 테스트처럼 회수되는 프로세스다
    const other = await otherProcess()
    write(orchFile('state', 'loop.lock'), String(other))
    const r = loop(['--run', 'r', '--foreground', '--once'], failingPs(), true)
    assert.equal(r.code, 4, r.stdout + r.stderr)
    assert.equal(r.stdout.trim(), `LOOP-RUNNING ${other} run=-`)
    assert.equal(argsOf('sweep').length, 0)
    assert.equal(readFileSync(orchFile('state', 'loop.lock'), 'utf8'), String(other), '잠금을 회수했다')
  })

  test('loop.json 의 pid 가 살아 있고 ps 가 실패하면 --stop 은 신호를 보내지 않고 1 이다', async () => {
    const other = await otherProcess()
    write(orchFile('state', 'loop.json'), JSON.stringify({ pid: other, run: 'r' }))
    const r = loop(['--stop'], failingPs())
    assert.equal(r.code, 1, r.stdout + r.stderr)
    assert.match(r.stdout.trim(), new RegExp(`^LOOP-STOP-UNKNOWN ${other} `))
    assert.equal(pidAlive(other), true, '판정하지 못한 프로세스에 신호를 보냈다')
  })

  test('죽은 pid 의 잠금은 회수하고 돈다', () => {
    const done = spawnSync(process.execPath, ['-e', 'process.stdout.write(String(process.pid))'], { encoding: 'utf8' })
    write(orchFile('state', 'loop.lock'), done.stdout)
    once({}, undefined, true)
    assert.equal(argsOf('sweep').length, 1)
    assert.ok(!existsSync(orchFile('state', 'loop.lock')))
  })
})

describe('여러 Run 의 --start', () => {
  // 루프에 Run 을 등록한다. registered_at 이 이른 Run 이 주 Run 이다
  function register(run: string, at: string): void {
    write(orchFile('state', 'loop-runs', `${run}.json`), JSON.stringify({ run, specs_dir: null, registered_at: at }))
  }

  test('죽은 루프 뒤 두 세션이 거의 동시에 --start 하면 둘 다 0 이고 한 루프가 두 Run 을 맡는다', { timeout: 60_000 }, async () => {
    config({ pipeline: { tick_sec: 3600 } })
    // 두 세션 모두 살아 있다. 메인은 먼저 등록한 A 이고 B 는 배포 전부터 등록된 Run 이다
    orca(alive('A', 'B'))
    // 두 Run 모두 죽은 루프에 등록돼 있었다. 같은 LOOP-DEAD 로 깨어난 경우다
    write(orchFile('state', 'loop.json'), JSON.stringify({ pid: 999999, run: 'A', runs: ['A', 'B'], alive_at: new Date(Date.now() - 600_000).toISOString() }))
    register('A', '2026-01-01T00:00:00Z')
    register('B', '2026-01-02T00:00:00Z')
    // 마지막 경우는 시간 대신 파일 신호로 차례를 정한다. B 를 명의 확인에 멈춰 두고 A 의 루프가 뜬 뒤(앞 루프의 등록을 지운 뒤)에 푼다.
    // CI 에서 150ms 경우가 MAIN-EXISTS 로 끝난 경합이 이 차례다
    for (const { delay, held } of [{ delay: 0, held: false }, { delay: 50, held: false }, { delay: 150, held: false }, { delay: 0, held: true }]) {
      const hold = join(tmp, `hold-${delay}-${held}`)
      const run = (id: string) =>
        new Promise<Result>((resolve) => {
          const own = id === 'B' && held ? { ...env, FAKE_ORCA_HOLD: hold } : env
          const child = spawn(process.execPath, ['--disable-warning=ExperimentalWarning', SCRIPT, '--repo', repo, '--run', id, '--start'], { env: own, cwd: tmp })
          spawned.push(child)
          let stdout = ''
          child.stdout?.on('data', (chunk) => (stdout += String(chunk)))
          child.on('close', (code) => resolve({ code, stdout, stderr: '' }))
        })
      const a = run('A')
      await new Promise((resolve) => setTimeout(resolve, delay))
      const b = run('B')
      if (held) {
        // 단언이 실패해도 B 의 가짜 orca 가 영영 기다리지 않게 푼다
        try {
          const ra = await a
          assert.match(ra.stdout, /^LOOP-STARTED /m, ra.stdout)
          assert.ok(existsSync(`${hold}.entered`), 'B 가 명의 확인에서 멈추지 않았다')
        } finally {
          writeFileSync(`${hold}.release`, '')
        }
      }
      const [ra, rb] = await Promise.all([a, b])
      assert.equal(ra.code, 0, `delay ${delay}: ${ra.stdout}`)
      assert.equal(rb.code, 0, `delay ${delay}: ${rb.stdout}`)
      const pid = Number(loopState()?.pid)
      const lines = [ra.stdout.trim(), rb.stdout.trim()].sort()
      assert.match(lines.join('\n'), new RegExp(`^LOOP-(STARTED|JOINED) ${pid} run=[AB]\n(LOOP-JOINED|LOOP-STARTED) ${pid} run=[AB]$`), `delay ${delay}`)
      assert.ok(existsSync(orchFile('state', 'loop-runs', 'A.json')), `delay ${delay}: A 의 등록이 지워졌다`)
      assert.ok(existsSync(orchFile('state', 'loop-runs', 'B.json')), `delay ${delay}: B 의 등록이 지워졌다`)
      assert.equal(loop(['--stop', '--all', '--force']).code, 0)
      await waitDead([pid], 20_000)
      register('A', '2026-01-01T00:00:00Z')
      register('B', '2026-01-02T00:00:00Z')
      write(orchFile('state', 'loop.json'), JSON.stringify({ pid: 999999, run: 'A', runs: ['A', 'B'], alive_at: new Date(Date.now() - 600_000).toISOString() }))
    }
  })

  test('죽은 루프 뒤 명의 확인에서 막힌 --start 는 등록을 그대로 두고, 다음 Run 의 시작을 막지 않는다', { timeout: 60_000 }, async () => {
    config({ pipeline: { tick_sec: 3600 } })
    write(orchFile('state', 'loop.json'), JSON.stringify({ pid: 999999, run: 'A', runs: ['A'], alive_at: new Date(Date.now() - 600_000).toISOString() }))
    const fileA = orchFile('state', 'loop-runs', 'A.json')
    const original = JSON.stringify({ run: 'A', specs_dir: null, registered_at: '2026-01-01T00:00:00Z', coordinator_terminal: 't_A' })
    write(fileA, original)
    // A 의 코디네이터 터미널은 끝났다. B 의 터미널이 A 로 --start 하면 명의 확인에서 막힌다
    orca({ runs: [{ id: 'A', coordinator_handle: 't_A' }, { id: 'B', coordinator_handle: 't_B' }], terminals: [{ handle: 't_B', agentIdentity: 'claude', connected: true }], bound: 'B' })
    const fenced = loop(['--run', 'A', '--start'], { ORCA_TERMINAL_HANDLE: 't_B' })
    assert.equal(fenced.code, 5, fenced.stdout + fenced.stderr)
    assert.match(fenced.stdout, /^LOOP-START-FENCED A B$/m)
    assert.deepEqual(JSON.parse(readFileSync(fileA, 'utf8')), JSON.parse(original))
    // 거절된 터미널이 A 의 것으로 남지 않았으므로 A 는 메인이 아니다. 새 Run C 가 루프를 띄운다
    orca({ runs: [{ id: 'A', coordinator_handle: 't_A' }, { id: 'C', coordinator_handle: 't_C' }], terminals: [{ handle: 't_C', agentIdentity: 'claude', connected: true }] })
    const started = loop(['--run', 'C', '--start'], { ORCA_TERMINAL_HANDLE: 't_C', FAKE_ORCA_CALLER: 'C' })
    assert.equal(started.code, 0, started.stdout + started.stderr)
    const pid = Number(/^LOOP-STARTED (\d+)/m.exec(started.stdout)?.[1])
    assert.ok(pid > 0, started.stdout)
    assert.equal(loop(['--stop', '--all', '--force']).code, 0)
    await waitDead([pid], 20_000)
  })
})
