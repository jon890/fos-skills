// orch-loop.ts 에서 여러 세션의 --start 와 --stop 이 동시에 도는 경합을 실제 프로세스로 본다.
// 등록 잠금은 pid 로 주인을 가리므로 세션마다 다른 프로세스여야 한다. 같은 프로세스에서는 경합을 만들 수 없어 이 파일만 프로세스를 띄운다.
// 경합이 아닌 시작과 멈춤은 orch-loop-process-start.spec.ts 와 orch-loop-process-stop.spec.ts 가 프로세스 없이 본다.
// 공유 준비와 도우미는 fixtures/orch-loop-harness.ts 에 있다.

import assert from 'node:assert/strict'
import { spawn } from 'node:child_process'
import { existsSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { describe, test } from 'node:test'
import { SCRIPT, tmp, repo, env, spawned, orca, alive, orchFile, write, config, loop, loopState, waitDead, pidAlive, holdingPs, useLoopHarness } from '../../tests/fixtures/orch-loop-harness.ts'
import type { Result } from '../../tests/fixtures/orch-loop-harness.ts'

useLoopHarness()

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
    for (const { delay, held } of [
      { delay: 0, held: false },
      { delay: 50, held: false },
      { delay: 150, held: false },
      { delay: 0, held: true },
    ]) {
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
})

describe('마지막 Run 의 --stop 과 다른 Run 의 --start 경쟁', () => {
  // SCRIPT 를 비동기로 띄워 출력과 종료 코드를 받는다
  function runScript(args: string[], extra: NodeJS.ProcessEnv = {}): Promise<Result> {
    return new Promise<Result>((resolve) => {
      const child = spawn(process.execPath, ['--disable-warning=ExperimentalWarning', SCRIPT, '--repo', repo, ...args], { env: { ...env, ...extra }, cwd: tmp })
      spawned.push(child)
      let stdout = ''
      let stderr = ''
      child.stdout?.on('data', (chunk) => (stdout += String(chunk)))
      child.stderr?.on('data', (chunk) => (stderr += String(chunk)))
      child.on('close', (code) => resolve({ code, stdout, stderr }))
    })
  }

  async function waitFile(file: string, ms: number): Promise<boolean> {
    const until = Date.now() + ms
    while (!existsSync(file) && Date.now() < until) await new Promise((resolve) => setTimeout(resolve, 50))
    return existsSync(file)
  }

  test('종료가 등록 잠금을 쥔 동안 r2 의 --start 는 기다렸다가 루프가 끝난 뒤 새 루프를 띄운다', { timeout: 90_000 }, async () => {
    config({ pipeline: { tick_sec: 3600 } })
    const started = loop(['--run', 'r1', '--start'])
    assert.equal(started.code, 0, started.stdout + started.stderr)
    const old = Number(/^LOOP-STARTED (\d+)/m.exec(started.stdout)?.[1])
    assert.ok(old > 0, started.stdout)
    // r1 의 종료를 등록 해제 뒤 루프 프로세스 확인(ps)에서 멈춘다
    const hold = join(tmp, 'stop-hold')
    const stopping = runScript(['--run', 'r1', '--stop'], { ...holdingPs(hold), FAKE_ORCA_CALLER: 'r1' })
    let starting: Promise<Result> | null = null
    try {
      assert.ok(await waitFile(`${hold}.entered`, 30_000), '종료가 ps 확인에서 멈추지 않았다')
      assert.equal(existsSync(orchFile('state', 'loop-runs', 'r1.json')), false, '멈춘 자리가 등록 해제 뒤가 아니다')
      assert.ok(existsSync(orchFile('state', 'loop-runs.lock')), '종료가 등록 잠금을 쥐지 않았다')
      assert.ok(pidAlive(old))
      starting = runScript(['--run', 'r2', '--start'])
      // r2 가 도는 루프를 보고 등록 잠금 앞까지 갈 시간을 준다. 잠금이 없으면 이 사이 꺼질 루프에 합류한다
      await new Promise((resolve) => setTimeout(resolve, 2_000))
    } finally {
      writeFileSync(`${hold}.release`, '')
    }
    const stopped = await stopping
    assert.equal(stopped.code, 0, stopped.stdout + stopped.stderr)
    assert.match(stopped.stdout, new RegExp(`^LOOP-STOPPED ${old}$`, 'm'))
    const rb = await (starting as Promise<Result>)
    assert.equal(rb.code, 0, rb.stdout + rb.stderr)
    assert.match(rb.stdout, /^LOOP-STARTED \d+ run=r2$/m, rb.stdout)
    assert.doesNotMatch(rb.stdout, /LOOP-JOINED/)
    const pid = Number(loopState()?.pid)
    assert.notEqual(pid, old)
    assert.ok(pidAlive(pid))
    assert.ok(existsSync(orchFile('state', 'loop-runs', 'r2.json')), '살아 있는 루프에 r2 등록이 없다')
    assert.equal(existsSync(orchFile('state', 'loop-runs.lock')), false)
    assert.equal(loop(['--stop', '--all', '--force']).code, 0)
    await waitDead([pid], 20_000)
  })
})
