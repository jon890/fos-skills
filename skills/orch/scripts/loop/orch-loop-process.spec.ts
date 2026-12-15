// orch-loop.ts 가 끝낼지 정하는 판단과 그때 부르는 정리 차례를 본다. 신호, 부모 KILL, --repo 폴더 삭제, 잡지 않은 예외다.
// 프로세스를 띄우지 않는다(사용자 결정 2026-12-14). 신호 전달, 고아 프로세스의 부모 바뀜, 그룹에 보낸 신호가 자식을 끝내는 것은 운영체제가 그렇게 동작한다고 본다.
// 끝내기(lifecycle.ts 의 shutDown)는 withExit 로 정리와 종료를 기록 함수로 바꿔 끼운다. 생존 타이머가 틱과 따로 도는 것은 orch-loop-foreground.spec.ts 가 본다.
// 여러 Run 의 --start 와 --stop 경합은 orch-loop-process-race.spec.ts 에 있다.

import assert from 'node:assert/strict'
import { existsSync, rmSync } from 'node:fs'
import { setTimeout as sleep } from 'node:timers/promises'
import { describe, test } from 'node:test'
import { STOP_GRACE_MS } from '../lib/proc.ts'
import { config, loop, orchFile, repo, useLoopHarness } from '../../tests/helpers/loop-harness.ts'
import { parentGone, shutDown, TICK_STOP_GRACE_MS, watchParent, withExit } from './lifecycle.ts'
import type { ExitHooks, TickRunner } from './lifecycle.ts'

useLoopHarness()

// 끝내기가 부른 차례를 적는 가짜. heir 는 넘겨받는 중인 새 루프의 pid 다. stopChildren 은 release 가 불릴 때까지 끝나지 않는다
function recorder(heir: number | null = null) {
  const calls: string[] = []
  let release: () => void = () => {}
  const stopped = new Promise<void>((resolve) => (release = resolve))
  let exited: (code: number) => void = () => {}
  const exit = new Promise<number>((resolve) => (exited = resolve))
  const hooks: ExitHooks = {
    heir: () => heir,
    kill: (pid, signal) => void calls.push(`kill ${pid} ${signal}`),
    stopChildren: async (signal, graceMs) => {
      calls.push(`stop ${signal} ${graceMs}`)
      await stopped
    },
    exit: (code) => {
      calls.push(`exit ${code}`)
      exited(code)
    },
  }
  return { calls, hooks, exit, release: () => release() }
}

describe('신호', () => {
  test('TERM 을 받으면 넘겨받는 새 루프에 TERM, 자식 정리, 143 차례로 끝내고 정리가 끝나기 전에는 끝내지 않는다', async () => {
    const r = recorder(4242)
    await withExit(r.hooks, async () => {
      shutDown('SIGTERM')
      await sleep(10)
      assert.deepEqual(r.calls, ['kill 4242 SIGTERM', `stop SIGTERM ${STOP_GRACE_MS}`], '자식 정리가 끝나기 전에 끝냈다')
      r.release()
      assert.equal(await r.exit, 143)
    })
    assert.deepEqual(r.calls, ['kill 4242 SIGTERM', `stop SIGTERM ${STOP_GRACE_MS}`, 'exit 143'])
  })

  test('끝내는 중에 받은 다른 신호와 잡지 않은 예외는 정리를 다시 부르지 않는다', async () => {
    const r = recorder()
    await withExit(r.hooks, async () => {
      shutDown('SIGINT')
      shutDown('SIGTERM')
      shutDown('fatal')
      r.release()
      assert.equal(await r.exit, 130)
    })
    assert.deepEqual(r.calls, [`stop SIGINT ${STOP_GRACE_MS}`, 'exit 130'])
  })

  test('넘겨받는 새 루프가 이미 끝나 TERM 이 실패해도 자식을 정리하고 끝낸다', async () => {
    const r = recorder(4242)
    r.hooks.kill = () => {
      throw Object.assign(new Error('kill ESRCH'), { code: 'ESRCH' })
    }
    r.release()
    await withExit(r.hooks, async () => {
      shutDown('SIGHUP')
      assert.equal(await r.exit, 129)
    })
    assert.deepEqual(r.calls, [`stop SIGHUP ${STOP_GRACE_MS}`, 'exit 129'])
  })

  test('잡지 않은 예외는 넘겨받는 새 루프를 건드리지 않고 자식을 정리한 뒤 1 로 끝낸다', async () => {
    const r = recorder(4242)
    r.release()
    await withExit(r.hooks, async () => {
      shutDown('fatal')
      assert.equal(await r.exit, 1)
    })
    assert.deepEqual(r.calls, [`stop SIGTERM ${STOP_GRACE_MS}`, 'exit 1'])
  })

  test('--foreground 부모가 틱 자식 그룹에 주는 유예는 틱 자식이 자기 자식에 주는 유예보다 길다', () => {
    // 같으면 틱 자식이 손자(정리 명령)에 KILL 을 보내기 전에 부모의 KILL 이 틱 자식에 닿아 손자가 남는다(lifecycle.ts 머리 주석의 「틱 자식」)
    assert.ok(TICK_STOP_GRACE_MS > STOP_GRACE_MS, `${TICK_STOP_GRACE_MS} <= ${STOP_GRACE_MS}`)
  })
})

describe('부모 KILL', () => {
  test('시작할 때의 부모 pid 가 바뀌었거나 죽었을 때만 부모가 사라졌다고 본다', () => {
    const alive = (pid: number) => pid === 100
    assert.equal(parentGone(100, 100, alive), false, '같은 부모가 살아 있다')
    assert.equal(parentGone(100, 1, alive), true, '고아가 되어 부모가 init 으로 바뀌었다')
    assert.equal(parentGone(200, 200, alive), true, '부모 pid 는 같지만 죽었다')
  })

  test('틱 자식은 부모가 사라지면 SIGHUP 을 받은 것처럼 자식을 정리하고 129 로 끝나며, 부모가 살아 있는 동안에는 끝내지 않는다', async () => {
    const r = recorder()
    r.release()
    let ppid = 100
    await withExit(r.hooks, async () => {
      const stop = watchParent({ ppid: () => ppid, isAlive: () => true, everyMs: 5 })
      try {
        await sleep(40)
        assert.deepEqual(r.calls, [], '부모가 살아 있는데 끝냈다')
        ppid = 1
        assert.equal(await r.exit, 129)
      } finally {
        stop()
      }
    })
    assert.deepEqual(r.calls, [`stop SIGHUP ${STOP_GRACE_MS}`, 'exit 129'])
  })
})

describe('대상 폴더', () => {
  test('틱이 돌아온 직후 --repo 폴더가 없으면 LOOP-REPO-GONE 을 내고, 틱 유예로 자식을 정리한 뒤 143 이며 폴더를 다시 만들지 않는다', async () => {
    config({ pipeline: { tick_sec: 30 } })
    const r = recorder()
    r.release()
    let ticks = 0
    const tick: TickRunner = async () => {
      ticks++
      rmSync(repo, { recursive: true, force: true })
      return { code: 0, stdout: '', stderr: '', timedOut: false }
    }
    const done = await withExit(r.hooks, () => loop(['--run', 'r', '--foreground'], {}, tick))
    assert.equal(done.code, 143, done.stdout + done.stderr)
    assert.equal(ticks, 1)
    assert.match(done.stdout, new RegExp(`^LOOP-REPO-GONE ${repo}$`, 'm'))
    assert.equal(await r.exit, 143)
    assert.deepEqual(r.calls, [`stop SIGTERM ${TICK_STOP_GRACE_MS}`, 'exit 143'])
    assert.equal(existsSync(repo), false, '사라진 저장소를 다시 만들었다')
  })

  test('틱이 도는 동안 --repo 폴더가 사라지면 생존 타이머가 보고 틱 자식을 끝내며, 끝난 틱을 실패로 알리지 않고 143 이다', async () => {
    config({ pipeline: { tick_sec: 30 } })
    const r = recorder()
    // 정리가 틱 자식을 끝낸다. 실제로는 그룹에 TERM 을 받은 틱 자식이 끝나 runAsync 가 돌아온다
    let killTick: () => void = () => {}
    const tickKilled = new Promise<void>((resolve) => (killTick = resolve))
    r.hooks.stopChildren = async (signal, graceMs) => {
      r.calls.push(`stop ${signal} ${graceMs}`)
      killTick()
    }
    const tick: TickRunner = async () => {
      rmSync(repo, { recursive: true, force: true })
      await tickKilled
      return { code: 143, stdout: '', stderr: '', timedOut: false }
    }
    const done = await withExit(r.hooks, () => loop(['--run', 'r', '--foreground'], { ORCH_LOOP_ALIVE_SEC: '0.05' }, tick))
    assert.equal(done.code, 143, done.stdout + done.stderr)
    assert.equal(done.stdout.split('\n').filter((line) => line.startsWith('LOOP-REPO-GONE')).length, 1, done.stdout)
    assert.doesNotMatch(done.stdout, /WATCH-ERROR/)
    assert.deepEqual(r.calls, [`stop SIGTERM ${TICK_STOP_GRACE_MS}`, 'exit 143'])
    assert.equal(existsSync(orchFile('state', 'loop.json')), false, '사라진 저장소에 상태 파일을 다시 썼다')
  })
})
