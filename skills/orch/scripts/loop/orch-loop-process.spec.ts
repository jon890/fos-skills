// orch-loop.ts 의 프로세스 수명을 실제 프로세스로 본다. 프로세스 경계에서만 보이는 동작만 남겼다.
// 틱 자식 안의 동기 조회가 부모의 생존 타이머를 막지 않는 것, 신호를 받거나 부모가 죽었을 때 자식이 남지 않는 것, --repo 폴더가 사라질 때 끝나는 것이다.
// 부모가 틱을 돌리며 하는 일은 orch-loop-foreground.spec.ts, --start 와 --stop 은 orch-loop-process-start.spec.ts 와 orch-loop-process-stop.spec.ts 가
// 프로세스 없이 본다. 여러 Run 의 동시 --start 는 orch-loop-process-race.spec.ts 에 있다.
// 공유 준비와 도우미는 fixtures/orch-loop-harness.ts 에 있다.

import assert from 'node:assert/strict'
import { spawn } from 'node:child_process'
import type { ChildProcess } from 'node:child_process'
import { existsSync, readFileSync, rmSync } from 'node:fs'
import { join } from 'node:path'
import { describe, test } from 'node:test'
import { SCRIPT, killPid, pidsMatching, tmp, repo, env, spawned, pidAlive, orca, fake, config, loopState, waitDead, sampled, useLoopHarness } from '../../tests/fixtures/orch-loop-harness.ts'

useLoopHarness()

describe('생존 타이머', () => {
  test('틱 자식 안의 동기 조회가 막혀도 부모가 alive_at 을 쓴다', async () => {
    orca({ sleep: 0.5 })
    const { code, samples } = await sampled(['--run', 'r', '--foreground', '--once'], { ORCH_LOOP_ALIVE_SEC: '0.05' })
    assert.equal(code, 0)
    const distinct = new Set(samples.filter((state) => state.last_tick === null).map((state) => state.alive_at))
    assert.ok(distinct.size >= 3, JSON.stringify([...distinct]))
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
    child.stdout?.on('data', (chunk) => {
      stdout += chunk
    })
    child.stderr?.on('data', (chunk) => {
      stderr += chunk
    })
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
    const code = await Promise.race([closed, new Promise<null>((resolve) => setTimeout(() => resolve(null), 15_000))])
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
    const code = await Promise.race([closed, new Promise<null>((resolve) => setTimeout(() => resolve(null), 8_000))])
    assert.equal(code, 143, text())
    assert.ok(text().includes(`LOOP-REPO-GONE ${repo}`), text())
    assert.equal(existsSync(repo), false, '사라진 저장소를 다시 만들었다')
    assert.deepEqual(pidsMatching(repo), [])
  })
})
