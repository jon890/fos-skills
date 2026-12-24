// orch-loop.ts 가 끝낼지 정하는 판단과 그때 부르는 정리 차례를 본다. 신호, 부모 KILL, --repo 폴더 삭제, 잡지 않은 예외다.
// 프로세스를 띄우지 않는다(사용자 결정 2026-12-14). 신호 전달, 고아 프로세스의 부모 바뀜, 그룹에 보낸 신호가 자식을 끝내는 것은 운영체제가 그렇게 동작한다고 본다.
// 끝내기(lifecycle.ts 의 shutDown)는 withExit 로 정리와 종료를 기록 함수로 바꿔 끼운다. 생존 타이머가 틱과 따로 도는 것은 orch-loop-foreground.spec.ts 가 본다.
// 여러 Run 의 --start 와 --stop 경합은 orch-loop-process-race.spec.ts 에 있다.

import assert from "node:assert/strict"
import fs, { existsSync, mkdirSync, readFileSync, rmSync, statSync, utimesSync } from "node:fs"
import { syncBuiltinESMExports } from "node:module"
import { join } from "node:path"
import { setTimeout as sleep } from "node:timers/promises"
import { describe, test } from "node:test"
import { STOP_GRACE_MS } from "../lib/proc.ts"
import { holdLockSeen, loopLockSeen, replaceLock } from "../../tests/fixtures/old-loop-lock.ts"
import { alive as aliveRuns, argsOf, board, config, legacyRun, logText, loop, loopState, orca, orchFile, repo, script, tmp, useLoopHarness, world, write } from "../../tests/helpers/loop-harness.ts"
import { parentGone, shutDown, TICK_STOP_GRACE_MS, watchParent, withExit } from "./lifecycle.ts"
import type { ExitHooks, TickRunner } from "./lifecycle.ts"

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

describe("신호", () => {
  test("TERM 을 받으면 넘겨받는 새 루프에 TERM, 자식 정리, 143 차례로 끝내고 정리가 끝나기 전에는 끝내지 않는다", async () => {
    const r = recorder(4242)
    await withExit(r.hooks, async () => {
      shutDown("SIGTERM")
      await sleep(10)
      assert.deepEqual(r.calls, ["kill 4242 SIGTERM", `stop SIGTERM ${STOP_GRACE_MS}`], "자식 정리가 끝나기 전에 끝냈다")
      r.release()
      assert.equal(await r.exit, 143)
    })
    assert.deepEqual(r.calls, ["kill 4242 SIGTERM", `stop SIGTERM ${STOP_GRACE_MS}`, "exit 143"])
  })

  test("끝내는 중에 받은 다른 신호와 잡지 않은 예외는 정리를 다시 부르지 않는다", async () => {
    const r = recorder()
    await withExit(r.hooks, async () => {
      shutDown("SIGINT")
      shutDown("SIGTERM")
      shutDown("fatal")
      r.release()
      assert.equal(await r.exit, 130)
    })
    assert.deepEqual(r.calls, [`stop SIGINT ${STOP_GRACE_MS}`, "exit 130"])
  })

  test("넘겨받는 새 루프가 이미 끝나 TERM 이 실패해도 자식을 정리하고 끝낸다", async () => {
    const r = recorder(4242)
    r.hooks.kill = () => {
      throw Object.assign(new Error("kill ESRCH"), { code: "ESRCH" })
    }
    r.release()
    await withExit(r.hooks, async () => {
      shutDown("SIGHUP")
      assert.equal(await r.exit, 129)
    })
    assert.deepEqual(r.calls, [`stop SIGHUP ${STOP_GRACE_MS}`, "exit 129"])
  })

  test("잡지 않은 예외는 넘겨받는 새 루프를 건드리지 않고 자식을 정리한 뒤 1 로 끝낸다", async () => {
    const r = recorder(4242)
    r.release()
    await withExit(r.hooks, async () => {
      shutDown("fatal")
      assert.equal(await r.exit, 1)
    })
    assert.deepEqual(r.calls, [`stop SIGTERM ${STOP_GRACE_MS}`, "exit 1"])
  })

  test("--foreground 부모가 틱 자식 그룹에 주는 유예는 틱 자식이 자기 자식에 주는 유예보다 길다", () => {
    // 같으면 틱 자식이 손자(정리 명령)에 KILL 을 보내기 전에 부모의 KILL 이 틱 자식에 닿아 손자가 남는다(lifecycle.ts 머리 주석의 「틱 자식」)
    assert.ok(TICK_STOP_GRACE_MS > STOP_GRACE_MS, `${TICK_STOP_GRACE_MS} <= ${STOP_GRACE_MS}`)
  })
})

describe("부모 KILL", () => {
  test("시작할 때의 부모 pid 가 바뀌었거나 죽었을 때만 부모가 사라졌다고 본다", () => {
    const alive = (pid: number) => pid === 100
    assert.equal(parentGone(100, 100, alive), false, "같은 부모가 살아 있다")
    assert.equal(parentGone(100, 1, alive), true, "고아가 되어 부모가 init 으로 바뀌었다")
    assert.equal(parentGone(200, 200, alive), true, "부모 pid 는 같지만 죽었다")
  })

  test("틱 자식은 부모가 사라지면 SIGHUP 을 받은 것처럼 자식을 정리하고 129 로 끝나며, 부모가 살아 있는 동안에는 끝내지 않는다", async () => {
    const r = recorder()
    r.release()
    let ppid = 100
    await withExit(r.hooks, async () => {
      const { stop } = watchParent({ ppid: () => ppid, isAlive: () => true, everyMs: 5 })
      try {
        await sleep(40)
        assert.deepEqual(r.calls, [], "부모가 살아 있는데 끝냈다")
        ppid = 1
        assert.equal(await r.exit, 129)
      } finally {
        stop()
      }
    })
    assert.deepEqual(r.calls, [`stop SIGHUP ${STOP_GRACE_MS}`, "exit 129"])
  })
})

describe("단계 사이의 부모 확인", () => {
  test("동기 명령이 이어져 타이머가 돌지 못해도 단계 사이에 부모가 사라진 것을 보고 다음 단계를 막는다", async () => {
    const r = recorder()
    r.release()
    let ppid = 100
    await withExit(r.hooks, async () => {
      // 간격을 길게 두어 타이머는 돌지 않는다
      const guard = watchParent({ ppid: () => ppid, isAlive: () => true, everyMs: 60_000 })
      assert.equal(await guard.pause(), true)
      ppid = 1
      assert.equal(await guard.pause(), false)
      assert.equal(await r.exit, 129)
      assert.equal(await guard.pause(), false)
    })
    assert.deepEqual(r.calls, [`stop SIGHUP ${STOP_GRACE_MS}`, "exit 129"])
  })

  test("틱 자식이 부모를 보기 전에 부모가 죽어 ppid 가 이미 바뀌었어도, 부모가 넘긴 pid 와 달라 첫 단계를 시작하지 않는다", async () => {
    board()
    const r = recorder()
    r.release()
    const done = await withExit(r.hooks, () => loop(["--run", "r", "--tick", "--tick-number", "1"], { ORCH_LOOP_PARENT: "900910001" }))
    assert.equal(done.code, 129, done.stdout + done.stderr)
    assert.equal(argsOf("board").length, 0, "부모가 죽은 뒤 단계를 시작했다")
  })

  test("부모는 틱 자식에게 자기 pid 를 넘긴다", async () => {
    const given: unknown[] = []
    await loop(["--run", "r", "--foreground", "--once"], {}, async (_args, opts) => {
      given.push(opts.env?.ORCH_LOOP_PARENT)
      return { code: 0, stdout: `${JSON.stringify({ tick_at: new Date().toISOString(), errors: {} })}\n`, stderr: "", timedOut: false }
    })
    assert.deepEqual(given, [String(process.pid)])
  })

  test("보드 동기화 중에 부모가 KILL 로 죽으면 틱은 정리를 시작하지 않고 결과 줄 없이 129 로 끝난다", async () => {
    board()
    const r = recorder()
    r.release()
    const killParent = script("kill-parent", () => {
      world.entries.set(process.ppid, { command: "node orch-loop.ts --foreground", alive: false, signals: [] })
      return {}
    })
    const done = await withExit(r.hooks, () => loop(["--run", "r", "--tick", "--tick-number", "1"], { BOARD_SYNC: killParent }))
    assert.equal(done.code, 129, done.stdout + done.stderr)
    assert.equal(argsOf("sweep").length, 0, "부모가 죽은 뒤 정리를 시작했다")
    assert.doesNotMatch(done.stdout, /"tick_at"/)
    assert.deepEqual(r.calls, [`stop SIGHUP ${STOP_GRACE_MS}`, "exit 129"])
  })
})

describe("앞 루프가 남긴 틱", () => {
  const oldTick = (pid: number, of: string) => world.entries.set(pid, { command: `node /old/orch-loop.ts --repo ${of} --run r --tick --tick-number 3 --fast`, alive: true, signals: [] })
  // 첫 틱이 시작할 때 pid 가 살아 있었는지
  async function firstTick(pid: number, extra: NodeJS.ProcessEnv = {}): Promise<boolean[]> {
    const seen: boolean[] = []
    const tick: TickRunner = async () => {
      seen.push(world.isAlive(pid))
      return { code: 0, stdout: `${JSON.stringify({ tick_at: new Date().toISOString(), errors: {} })}\n`, stderr: "", timedOut: false }
    }
    const done = await loop(["--run", "r", "--foreground", "--once"], extra, tick)
    assert.equal(done.code, 0, done.stdout + done.stderr)
    return seen
  }

  test("부모가 KILL 로 죽고 남은 이 저장소의 틱이 끝난 뒤에 첫 틱을 돈다", async () => {
    oldTick(900_910_001, repo)
    setTimeout(() => world.kill(900_910_001), 250)
    assert.deepEqual(await firstTick(900_910_001), [false])
  })

  test("한도 안에 끝나지 않으면 LOOP-OLD-TICK 을 남기고 첫 틱을 돌며, 그 틱에 신호를 보내지 않는다", async () => {
    oldTick(900_910_001, repo)
    assert.deepEqual(await firstTick(900_910_001, { ORCH_LOOP_OLD_TICK_WAIT_SEC: "0.2" }), [true])
    assert.match(logText(), /^LOOP-OLD-TICK 900910001 /m)
    assert.deepEqual(world.signals(900_910_001), [])
  })

  test("다른 저장소의 틱은 기다리지 않는다", async () => {
    const other = join(tmp, "other")
    mkdirSync(other)
    oldTick(900_910_001, other)
    assert.deepEqual(await firstTick(900_910_001), [true])
    assert.doesNotMatch(logText(), /끝나기를 기다린다/)
  })
})

describe("다시 쓰인 pid 의 잠금", () => {
  // 가짜 ps 의 시작 시각은 2026-12-14 다. 그 전에 만든 잠금의 주인은 이 프로세스가 아니다
  const BEFORE = new Date("2026-12-01T00:00:00Z")
  const AFTER = new Date("2026-12-15T00:00:00Z")
  const loopIn = (pid: number, of: string) => world.entries.set(pid, { command: `node /x/orch-loop.ts --repo ${of} --foreground`, alive: true, signals: [] })
  // 저장소를 알 수 있게 둘 다 .git 폴더를 둔다
  function otherRepo(): string {
    const other = join(tmp, "other")
    for (const dir of [other, repo]) mkdirSync(join(dir, ".git"), { recursive: true })
    return other
  }
  // 다른 루프가 ps 로 옛 주인을 보는 사이, 같은 pid 를 다시 받은 새 루프가 그 잠금을 이어받는다
  function takenDuringPs(lock: string, pid: number): void {
    const ps = world.ps.bind(world)
    world.ps = (args) => {
      const seen = ps(args)
      if (args[args.indexOf("-p") + 1] === String(pid)) utimesSync(lock, new Date(), new Date())
      return seen
    }
  }
  function lockAt(name: string, pid: number, at: Date): string {
    const file = orchFile("state", name)
    write(file, String(pid))
    utimesSync(file, at, at)
    return file
  }

  test("loop.lock 의 pid 를 다른 저장소의 루프가 받았으면 회수하고 돌며, 그 루프를 건드리지 않는다", async () => {
    const other = otherRepo()
    loopIn(900_910_001, other)
    lockAt("loop.lock", 900_910_001, AFTER)
    const done = await loop(["--run", "r", "--foreground", "--once"])
    assert.equal(done.code, 0, done.stdout + done.stderr)
    assert.deepEqual([world.isAlive(900_910_001), world.signals(900_910_001)], [true, []])
  })

  test("loop.lock 보다 늦게 시작한 프로세스가 그 pid 를 받았으면 회수하고, 먼저 시작한 루프면 LOOP-RUNNING 과 4 다", async () => {
    loopIn(900_910_001, repo)
    lockAt("loop.lock", 900_910_001, AFTER)
    assert.equal((await loop(["--run", "r", "--foreground", "--once"])).code, 4)
    lockAt("loop.lock", 900_910_001, BEFORE)
    assert.equal((await loop(["--run", "r", "--foreground", "--once"])).code, 0)
  })

  test("죽은 루프의 옛 잠금에 새 루프와 같은 pid 가 적혀 있으면 잠금의 시각을 새로 써서, 도는 동안 다른 루프에 빼앗기지 않는다", async () => {
    const lock = lockAt("loop.lock", process.pid, BEFORE)
    let during = 0
    const done = await loop(["--run", "r", "--foreground", "--once"], {}, async () => {
      during = statSync(lock).mtimeMs
      return { code: 0, stdout: `${JSON.stringify({ tick_at: new Date().toISOString(), errors: {} })}\n`, stderr: "", timedOut: false }
    })
    assert.equal(done.code, 0, done.stdout + done.stderr)
    assert.ok(during > AFTER.getTime(), `틱이 도는 동안 잠금의 수정 시각: ${new Date(during).toISOString()}`)
  })

  test("옛 잠금을 회수하려는 사이 같은 pid 를 받은 새 루프가 그 잠금을 이어받으면, 지우지 않고 LOOP-RUNNING 과 4 로 물러난다", async () => {
    loopIn(900_910_001, repo)
    const lock = lockAt("loop.lock", 900_910_001, BEFORE)
    takenDuringPs(lock, 900_910_001)
    const done = await loop(["--run", "r", "--foreground", "--once"])
    assert.equal(done.code, 4, done.stdout + done.stderr)
    assert.equal(readFileSync(lock, "utf8"), "900910001")
  })

  test("같은 pid 의 옛 잠금을 이어받는 사이 다른 루프가 회수해 새로 쥐었으면, 그 루프에 지고 4 로 물러난다", async (t) => {
    loopIn(900_910_001, repo)
    const lock = lockAt("loop.lock", process.pid, BEFORE)
    const touch = fs.utimesSync
    const mocked = t.mock.method(fs, "utimesSync", (path: string, atime: Date, mtime: Date) => {
      touch(path, atime, mtime)
      if (path === lock) write(lock, "900910001")
    })
    syncBuiltinESMExports()
    try {
      const done = await loop(["--run", "r", "--foreground", "--once"])
      assert.equal(done.code, 4, done.stdout + done.stderr)
    } finally {
      mocked.mock.restore()
      syncBuiltinESMExports()
    }
    assert.equal(readFileSync(lock, "utf8"), "900910001")
  })

  test("등록 잠금을 회수하려는 사이 같은 pid 의 새 주인이 다시 쥐었으면 지우지 않고 기다린다", async () => {
    const other = world.otherProcess()
    const lock = lockAt("loop-runs.lock", other, BEFORE)
    takenDuringPs(lock, other)
    const done = await loop(["--run", "r", "--start"], { ORCH_LOOP_RUNS_LOCK_WAIT_SEC: "0.3" })
    assert.doesNotMatch(done.stdout, /^LOOP-STARTED /m)
    assert.equal(readFileSync(lock, "utf8"), String(other))
  })

  test("등록 잠금의 pid 를 다른 프로세스가 받았으면 기다리지 않고 회수해 루프를 띄운다", async () => {
    const other = world.otherProcess()
    lockAt("loop-runs.lock", other, BEFORE)
    const done = await loop(["--run", "r", "--start"], { ORCH_LOOP_RUNS_LOCK_WAIT_SEC: "0.3" })
    assert.equal(done.code, 0, done.stdout + done.stderr)
    assert.match(done.stdout, /^LOOP-STARTED /m)
  })

  // 가짜 ps 의 시작 시각보다 앞선 잠금과, 그 뒤에 갱신된 loop.json 을 둔다. 옛 버전이 자기 pid 의 옛 잠금을 이어받았거나 시계가 앞으로 맞춰진 때다
  function freshLoopOldLock(pid: number): string {
    loopIn(pid, repo)
    write(orchFile("state", "loop.json"), JSON.stringify({ pid, run: "r", runs: ["r"], repo, started_at: BEFORE.toISOString(), alive_at: AFTER.toISOString() }))
    return lockAt("loop.lock", pid, BEFORE)
  }

  test("잠금보다 늦게 시작한 것으로 보여도 loop.json 을 갱신하고 있는 루프의 잠금은 빼앗지 않는다", async () => {
    const lock = freshLoopOldLock(900_910_001)
    const done = await loop(["--run", "r", "--foreground", "--once"])
    assert.equal(done.code, 4, done.stdout + done.stderr)
    assert.equal(readFileSync(lock, "utf8"), "900910001")
  })

  test("잠금보다 늦게 시작한 것으로 보여도 loop.json 을 갱신하고 있는 루프에는 --stop 이 TERM 을 보낸다", async () => {
    freshLoopOldLock(900_910_001)
    const done = await loop(["--stop", "--all", "--force"])
    assert.doesNotMatch(done.stdout, /LOOP-NOT-RUNNING/)
    assert.deepEqual(world.signals(900_910_001), ["SIGTERM"])
  })

  // 셋 이상이 함께 시작할 때 이 루프가 얻은 잠금을 둘째가 떼어 내고, 되돌리기 전에 셋째가 새로 만든 것이다
  test("잠금을 얻은 뒤 첫 틱 전에 다른 루프가 잠금을 쥐었으면, 틱을 돌지 않고 그 잠금을 둔 채 4 로 끝난다", async () => {
    loopIn(900_910_001, repo)
    const lock = orchFile("state", "loop.lock")
    const ps = world.ps.bind(world)
    // 앞 루프의 틱을 찾는 목록 조회는 잠금을 얻은 뒤, 첫 틱 앞에 있다
    world.ps = (args) => {
      if (!args.includes("-p") && existsSync(lock)) write(lock, "900910001")
      return ps(args)
    }
    let ticks = 0
    const done = await loop(["--run", "r", "--foreground", "--once"], {}, async () => {
      ticks++
      return { code: 0, stdout: `${JSON.stringify({ tick_at: new Date().toISOString(), errors: {} })}\n`, stderr: "", timedOut: false }
    })
    assert.deepEqual([done.code, ticks, readFileSync(lock, "utf8")], [4, 0, "900910001"], done.stdout + done.stderr)
  })

  test("도는 동안 잠금을 다른 루프에 잃으면 loop.json 을 덮지 않고, 다음 틱을 돌지 않고 4 로 끝난다", async () => {
    config({ pipeline: { tick_sec: 1 } })
    loopIn(900_910_001, repo)
    const lock = orchFile("state", "loop.lock")
    const theirs = { pid: 900_910_001, run: "r", runs: ["r"], repo, started_at: AFTER.toISOString(), alive_at: AFTER.toISOString() }
    let ticks = 0
    const done = await loop(["--run", "r", "--foreground"], {}, async () => {
      // 고치기 전 코드에서는 끝나지 않으므로 셋째 틱에서 등록을 빼 끝낸다
      if (++ticks > 2) rmSync(orchFile("state", "loop-runs"), { recursive: true, force: true })
      write(lock, "900910001")
      write(orchFile("state", "loop.json"), JSON.stringify(theirs))
      return { code: 0, stdout: `${JSON.stringify({ tick_at: new Date().toISOString(), errors: {} })}\n`, stderr: "", timedOut: false }
    })
    assert.deepEqual([done.code, ticks, readFileSync(lock, "utf8")], [4, 1, "900910001"], done.stdout + done.stderr)
    assert.deepEqual(loopState(), theirs)
  })

  test("도는 동안 잠금 파일이 없어지면 다시 만들고 계속 돈다", async () => {
    config({ pipeline: { tick_sec: 1 } })
    const lock = orchFile("state", "loop.lock")
    const held: string[] = []
    const done = await loop(["--run", "r", "--foreground"], {}, async () => {
      held.push(readFileSync(lock, "utf8"))
      if (held.length === 2) rmSync(orchFile("state", "loop-runs"), { recursive: true, force: true })
      else rmSync(lock)
      return { code: 0, stdout: `${JSON.stringify({ tick_at: new Date().toISOString(), errors: {} })}\n`, stderr: "", timedOut: false }
    })
    assert.equal(done.code, 0, done.stdout + done.stderr)
    assert.deepEqual(held, [String(process.pid), String(process.pid)])
  })

  test("--stop 은 loop.json 의 pid 를 다른 저장소의 루프가 받았으면 TERM 을 보내지 않는다", async () => {
    const other = otherRepo()
    loopIn(900_910_001, other)
    write(orchFile("state", "loop.json"), JSON.stringify({ pid: 900_910_001, run: "r", runs: ["r"], repo, started_at: AFTER.toISOString(), alive_at: BEFORE.toISOString() }))
    lockAt("loop.lock", 900_910_001, AFTER)
    const done = await loop(["--stop", "--all", "--force"])
    assert.equal(done.code, 0, done.stdout + done.stderr)
    assert.match(done.stdout, /^LOOP-NOT-RUNNING$/m)
    assert.deepEqual(world.signals(900_910_001), [])
  })
})

describe("옛 버전의 루프와 교대", () => {
  const isLoop = (pid: number) => world.isAlive(pid)

  test("옛 루프가 잠금을 넘기면 새 루프가 그대로 쥐고 돌며, 도는 동안 옛 버전도 그 잠금을 살아 있는 것으로 읽는다", async () => {
    // 옛 루프가 살아 있는 채 loop.lock 을 새 루프(이 프로세스)의 pid 로 바꿔 두었다
    const old = world.loopProcess()
    const lock = orchFile("state", "loop.lock")
    write(lock, String(old))
    replaceLock(lock, process.pid)
    legacyRun("r")
    const seen: unknown[] = []
    const tick: TickRunner = async () => {
      seen.push(loopLockSeen(lock, isLoop))
      return { code: 0, stdout: `${JSON.stringify({ tick_at: new Date().toISOString(), errors: {} })}\n`, stderr: "", timedOut: false }
    }
    const done = await loop(["--run", "r", "--foreground", "--once"], { ORCH_LOOP_HANDOVER: JSON.stringify({ from: old, had_runs: true }) }, tick)
    assert.equal(done.code, 0, done.stdout + done.stderr)
    assert.deepEqual(seen, [{ holder: process.pid }])
    assert.equal(loopState()?.pid, process.pid)
    assert.equal(existsSync(lock), false, "새 루프가 끝나며 자기 잠금을 풀지 않았다")
  })

  test("옛 루프가 돌고 있으면 새 버전의 --start 는 합류하고, 새 버전이 쥔 등록 잠금 앞에서 옛 버전은 기다린다", async () => {
    const old = world.loopProcess()
    write(orchFile("state", "loop.lock"), String(old))
    const now = new Date().toISOString()
    write(orchFile("state", "loop.json"), JSON.stringify({ pid: old, run: "r", runs: ["r"], bound_run: null, repo, tick_sec: 300, started_at: now, alive_at: now }))
    legacyRun("r")
    orca({ ...aliveRuns("r"), bound: "r" })
    const joined = await loop(["--run", "r", "--start"])
    assert.equal(joined.code, 4, joined.stdout + joined.stderr)
    assert.match(joined.stdout, new RegExp(`^LOOP-RUNNING ${old} `, "m"))
    // 멈추는 동안 새 버전이 등록 잠금을 쥔다. 옛 루프가 TERM 을 받는 순간 옛 버전의 판정을 본다
    const seen: string[] = []
    const entry = world.entries.get(old)!
    entry.signals = new Proxy(entry.signals, {
      set(target, key, value) {
        if (value === "SIGTERM") seen.push(holdLockSeen(orchFile("state", "loop-runs.lock"), (pid) => world.isAlive(pid)))
        return Reflect.set(target, key, value)
      },
    })
    const stopped = await loop(["--run", "r", "--stop", "--force"])
    assert.equal(stopped.code, 0, stopped.stdout + stopped.stderr)
    assert.match(stopped.stdout, new RegExp(`^LOOP-STOPPED ${old}$`, "m"))
    assert.deepEqual(seen, ["wait"])
  })
})

describe("대상 폴더", () => {
  test("틱이 돌아온 직후 --repo 폴더가 없으면 LOOP-REPO-GONE 을 내고, 틱 유예로 자식을 정리한 뒤 143 이며 폴더를 다시 만들지 않는다", async () => {
    config({ pipeline: { tick_sec: 30 } })
    const r = recorder()
    r.release()
    let ticks = 0
    const tick: TickRunner = async () => {
      ticks++
      rmSync(repo, { recursive: true, force: true })
      return { code: 0, stdout: "", stderr: "", timedOut: false }
    }
    const done = await withExit(r.hooks, () => loop(["--run", "r", "--foreground"], {}, tick))
    assert.equal(done.code, 143, done.stdout + done.stderr)
    assert.equal(ticks, 1)
    assert.match(done.stdout, new RegExp(`^LOOP-REPO-GONE ${repo}$`, "m"))
    assert.equal(await r.exit, 143)
    assert.deepEqual(r.calls, [`stop SIGTERM ${TICK_STOP_GRACE_MS}`, "exit 143"])
    assert.equal(existsSync(repo), false, "사라진 저장소를 다시 만들었다")
  })

  test("틱이 도는 동안 --repo 폴더가 사라지면 생존 타이머가 보고 틱 자식을 끝내며, 끝난 틱을 실패로 알리지 않고 143 이다", async () => {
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
      return { code: 143, stdout: "", stderr: "", timedOut: false }
    }
    const done = await withExit(r.hooks, () => loop(["--run", "r", "--foreground"], { ORCH_LOOP_ALIVE_SEC: "0.05" }, tick))
    assert.equal(done.code, 143, done.stdout + done.stderr)
    assert.equal(done.stdout.split("\n").filter((line) => line.startsWith("LOOP-REPO-GONE")).length, 1, done.stdout)
    assert.doesNotMatch(done.stdout, /WATCH-ERROR/)
    assert.deepEqual(r.calls, [`stop SIGTERM ${TICK_STOP_GRACE_MS}`, "exit 143"])
    assert.equal(existsSync(orchFile("state", "loop.json")), false, "사라진 저장소에 상태 파일을 다시 썼다")
  })
})
