// orch-loop.ts 에서 죽은 루프 뒤 여러 Run 이 함께 --start 하는 경우를 실제 프로세스로 본다.
// orch-loop-process.spec.ts 에서 나눈 파일이다. 실행기가 나눈 파일들을 동시에 돌려 한 파일이 전체 실행의 끝을 붙잡지 않게 한다.
// 공유 준비와 도우미는 fixtures/orch-loop-harness.ts 에 있다.

import assert from 'node:assert/strict'
import { spawn } from 'node:child_process'
import { existsSync, readFileSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { describe, test } from 'node:test'
import { SCRIPT, tmp, repo, env, spawned, orca, alive, orchFile, write, config, loop, loopState, waitDead, useLoopHarness } from '../../tests/fixtures/orch-loop-harness.ts'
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

  test('죽은 루프 뒤 명의 확인에서 막힌 --start 는 등록을 그대로 두고, 다음 Run 의 시작을 막지 않는다', { timeout: 60_000 }, async () => {
    config({ pipeline: { tick_sec: 3600 } })
    write(orchFile('state', 'loop.json'), JSON.stringify({ pid: 999999, run: 'A', runs: ['A'], alive_at: new Date(Date.now() - 600_000).toISOString() }))
    const fileA = orchFile('state', 'loop-runs', 'A.json')
    const original = JSON.stringify({ run: 'A', specs_dir: null, registered_at: '2026-01-01T00:00:00Z', coordinator_terminal: 't_A' })
    write(fileA, original)
    // A 의 코디네이터 터미널은 끝났다. B 의 터미널이 A 로 --start 하면 명의 확인에서 막힌다
    orca({
      runs: [
        { id: 'A', coordinator_handle: 't_A' },
        { id: 'B', coordinator_handle: 't_B' },
      ],
      terminals: [{ handle: 't_B', agentIdentity: 'claude', connected: true }],
      bound: 'B',
    })
    const fenced = loop(['--run', 'A', '--start'], { ORCA_TERMINAL_HANDLE: 't_B' })
    assert.equal(fenced.code, 5, fenced.stdout + fenced.stderr)
    assert.match(fenced.stdout, /^LOOP-START-FENCED A B$/m)
    assert.deepEqual(JSON.parse(readFileSync(fileA, 'utf8')), JSON.parse(original))
    // 거절된 터미널이 A 의 것으로 남지 않았으므로 A 는 메인이 아니다. 새 Run C 가 루프를 띄운다
    orca({
      runs: [
        { id: 'A', coordinator_handle: 't_A' },
        { id: 'C', coordinator_handle: 't_C' },
      ],
      terminals: [{ handle: 't_C', agentIdentity: 'claude', connected: true }],
    })
    const started = loop(['--run', 'C', '--start'], { ORCA_TERMINAL_HANDLE: 't_C', FAKE_ORCA_CALLER: 'C' })
    assert.equal(started.code, 0, started.stdout + started.stderr)
    const pid = Number(/^LOOP-STARTED (\d+)/m.exec(started.stdout)?.[1])
    assert.ok(pid > 0, started.stdout)
    assert.equal(loop(['--stop', '--all', '--force']).code, 0)
    await waitDead([pid], 20_000)
  })
})
