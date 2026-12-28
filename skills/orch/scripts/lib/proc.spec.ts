// lib/proc.ts 의 판정을 자식 프로세스 없이 본다(사용자 결정 2026-12-14).
// 띄우기, 신호, 그룹 정리, 파이프를 쥔 손자 같은 운영체제 동작은 그렇게 동작한다고 보고, 그 결과를 RunResult 와 결과 종류로 읽는 함수와
// 주입 자리(withRun, withRunAsync, withRunDeadline), 실행 파일 찾기를 본다.
// 신호를 보내는 함수는 가짜 자식과 가짜 process.kill 로 보고, 실제 프로세스에는 신호를 보내지 않는다.

import assert from "node:assert/strict"
import type { ChildProcess, SpawnOptions } from "node:child_process"
import { EventEmitter } from "node:events"
import fs, { mkdirSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from "node:fs"
import { syncBuiltinESMExports } from "node:module"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { after, before, describe, test } from "node:test"
import type { TestContext } from "node:test"
import {
  asyncResult,
  childEnv,
  execCommand,
  findExecutable,
  groupAlive,
  groupOutcome,
  inheritCode,
  killGroup,
  launchDetachedWith,
  liveInGroup,
  overflow,
  run,
  RunDeadline,
  runAsync,
  runAsyncWith,
  runDeadlineLeft,
  runInheritWith,
  scriptCommand,
  signalCode,
  spawnFailure,
  syncResult,
  withRun,
  withRunAsync,
  withRunCwd,
  withRunDeadline,
} from "./proc.ts"
import type { RunOptions, RunResult } from "./proc.ts"
import { errno, fakeGroups, groupWorld, PID } from "../../tests/helpers/group-world.ts"
import type { Grandchild, Sent, WorldOptions } from "../../tests/helpers/group-world.ts"

const ARGV = ["/bin/tool", "x"]
const ok = (stdout = ""): RunResult => ({ code: 0, stdout, stderr: "", timedOut: false })

// stopChildren 이 적은 신호, 기억한 자식, routeLaunches 로 등록한 함수는 모듈에 남는다. 이를 바꾸는 테스트는 모듈을 새로 읽는다
let copies = 0
const freshProc = async (): Promise<typeof import("./proc.ts")> => import(new URL(`./proc.ts?copy=${++copies}`, import.meta.url).href)

describe("주입과 함께 쓰는 한도", () => {
  test("실행 여러 개가 공유하는 한도가 남은 시간을 시간 제한으로 넘기고, 넘기면 RunDeadline 이다", async () => {
    const seen: RunOptions[] = []
    const timedOut: RunResult = { code: 124, stdout: "", stderr: "", timedOut: true }
    const runner = (_argv: string[], opts: RunOptions = {}) => (seen.push(opts), timedOut)
    assert.throws(() => withRun(runner, () => withRunDeadline(performance.now() + 5_000, () => run(ARGV, { timeoutMs: 60_000 }))), RunDeadline)
    // 한도까지 남은 시간이 단독 시간 제한보다 짧아 그것을 쓰고, 동기 실행은 KILL 로 끊는다
    assert.ok(seen[0].timeoutMs! <= 5_000 && seen[0].timeoutMs! > 0, String(seen[0].timeoutMs))
    assert.equal(seen[0].killSignal, "SIGKILL")
    await assert.rejects(
      withRunAsync(
        async (_argv, opts = {}) => (seen.push(opts), timedOut),
        () => withRunDeadline(performance.now() + 5_000, () => runAsync(ARGV)),
      ),
      RunDeadline,
    )
    // 비동기 실행은 그룹으로 띄워 손자까지 끊는다
    assert.equal(seen[1].group, true)
  })

  test("한도가 없으면 넘긴 옵션 그대로 부르고 시간 초과는 결과로만 낸다", () => {
    let seen: RunOptions | undefined
    const r = withRun(
      (_argv, opts) => ((seen = opts), { code: 124, stdout: "", stderr: "", timedOut: true }),
      () => run(ARGV, { timeoutMs: 200 }),
    )
    assert.deepEqual(seen, { timeoutMs: 200 })
    assert.equal(r.code, 124)
  })

  // 지금 시각을 1000 으로 고정한다. 남은 시간의 경계를 실제 시간 없이 정확히 만든다
  const freeze = (t: TestContext) => t.mock.method(performance, "now", () => 1_000)

  test("함께 쓰는 한도가 이미 끝났으면 명령을 부르지 않고 RunDeadline 이다", async (t) => {
    freeze(t)
    let called = 0
    for (const deadline of [1_000, 400]) {
      assert.throws(
        () =>
          withRun(
            () => (called++, ok()),
            () => withRunDeadline(deadline, () => run(ARGV)),
          ),
        RunDeadline,
        `한도 ${deadline}`,
      )
      await assert.rejects(
        withRunAsync(
          async () => (called++, ok()),
          () => withRunDeadline(deadline, () => runAsync(ARGV)),
        ),
        RunDeadline,
        `한도 ${deadline}`,
      )
    }
    assert.equal(called, 0, "끝난 한도로 명령을 불렀다")
  })

  test("남은 시간은 지난 한도면 음수가 아니라 0 이고, 1ms 보다 적게 남으면 1 로 올린다", (t) => {
    freeze(t)
    const left = (deadline: number) => withRunDeadline(deadline, runDeadlineLeft)
    assert.deepEqual([left(400), left(1_000), left(1_000.2), left(1_250)], [0, 0, 1, 250])
    assert.equal(runDeadlineLeft(), undefined)
  })

  test("명령의 시간 제한이 남은 한도보다 짧으면 그 제한을 그대로 쓰고, 시간 초과는 그 명령의 결과로만 낸다", async (t) => {
    freeze(t)
    const timedOut: RunResult = { code: 124, stdout: "", stderr: "", timedOut: true }
    const seen: (RunOptions | undefined)[] = []
    // 뒤의 것은 시간 제한을 주지 않아 기본 60초이고, 한도는 90초 남았다
    for (const opts of [{ timeoutMs: 200 }, {}]) {
      const within = <T>(action: () => T) => withRunDeadline(91_000, action)
      assert.equal(
        withRun(
          (_argv, o) => (seen.push(o), timedOut),
          () => within(() => run(ARGV, opts)),
        ),
        timedOut,
      )
      assert.equal(
        await withRunAsync(
          async (_argv, o) => (seen.push(o), timedOut),
          () => within(() => runAsync(ARGV, opts)),
        ),
        timedOut,
      )
    }
    assert.deepEqual(seen, [{ timeoutMs: 200 }, { timeoutMs: 200 }, {}, {}])
  })

  test("한도로 끊길 수 있던 명령도 그 안에 끝났으면 실패한 종료 코드를 그대로 낸다", async (t) => {
    freeze(t)
    const failed: RunResult = { code: 1, stdout: "", stderr: "rejected", timedOut: false }
    const seen: (number | undefined)[] = []
    assert.equal(
      withRun(
        (_argv, o) => (seen.push(o?.timeoutMs), failed),
        () => withRunDeadline(6_000, () => run(ARGV)),
      ),
      failed,
    )
    assert.equal(
      await withRunAsync(
        async (_argv, o) => (seen.push(o?.timeoutMs), failed),
        () => withRunDeadline(6_000, () => runAsync(ARGV)),
      ),
      failed,
    )
    assert.deepEqual(seen, [5_000, 5_000])
  })
})

describe("작업 폴더와 실행 직전의 판정", () => {
  test("흐름의 작업 폴더는 cwd 를 주지 않은 명령에만 쓰고, 준 cwd 를 덮지 않는다", async () => {
    const seen: (string | undefined)[] = []
    await withRunCwd("/flow", async () => {
      withRun(
        (_argv, o) => (seen.push(o?.cwd), ok()),
        () => (run(ARGV), run(ARGV, { cwd: "/own" })),
      )
      await withRunAsync(
        async (_argv, o) => (seen.push(o?.cwd), ok()),
        async () => (await runAsync(ARGV), await runAsync(ARGV, { cwd: "/own" })),
      )
    })
    assert.deepEqual(seen, ["/flow", "/own", "/flow", "/own"])
  })

  test("띄우기 직전의 판정이 부르는 명령은 원래 명령의 한도와 작업 폴더를 물려받지 않는다", async () => {
    const proc = await freshProc()
    const seen: unknown[] = []
    proc.routeLaunches(() => {
      proc.withRun(
        (_argv, o) => (seen.push(o?.cwd, proc.runDeadlineLeft()), ok()),
        () => proc.run(["git", "status"]),
      )
      return { done: ok("routed") }
    })
    const plan = proc.withRunCwd("/flow", () => proc.withRunDeadline(performance.now() + 5_000, () => proc.planLaunch(ARGV)))
    assert.deepEqual(plan, { done: ok("routed") })
    assert.deepEqual(seen, [undefined, undefined])
  })

  test("판정이 결과를 냈으면 명령을 띄우지 않고, 주입한 함수가 다시 부른 runAsync 는 주입으로 돌아오지 않는다", async () => {
    const proc = await freshProc()
    proc.routeLaunches(() => ({ done: ok("routed") }))
    assert.deepEqual(proc.run(["/nonexistent/tool"]), ok("routed"))
    let injected = 0
    const r = await proc.withRunAsync(
      (argv, o) => (injected++, proc.runAsync(argv, o)),
      () => proc.runAsync(["/nonexistent/tool"]),
    )
    assert.deepEqual([r, injected], [ok("routed"), 1])
  })
})

describe("그룹 신호와 stopChildren", () => {
  // 신호를 받으면 react 가 정한 대로 끝나는 가짜 자식. 돌려주는 값이 종료 코드나 신호이고, null 이면 무시한다
  function fakeChild(sent: Sent[], pid: number | undefined, react: (signal: NodeJS.Signals) => number | NodeJS.Signals | null = (signal) => signal) {
    const child = Object.assign(new EventEmitter(), {
      pid,
      exitCode: null as number | null,
      signalCode: null as NodeJS.Signals | null,
      kill: (signal: NodeJS.Signals) => {
        sent.push([pid ?? 0, signal])
        const end = react(signal)
        if (typeof end === "number") child.exitCode = end
        else if (end) child.signalCode = end
        return true
      },
    })
    return child as typeof child & ChildProcess
  }

  // 신호를 받고도 KILL 전에는 끝나지 않는다
  const stubborn = (signal: NodeJS.Signals) => (signal === "SIGKILL" ? signal : null)

  // 가짜 시계를 50ms 씩 밀며 at 이 정한 시각에 일을 벌이고, stopChildren 이 돌아온 시각을 낸다. limit 까지 돌아오지 않으면 null 이다
  async function stoppedAt(t: TestContext, stop: () => Promise<void>, at: Record<number, () => void>, limit: number): Promise<number | null> {
    t.mock.timers.enable({ apis: ["setTimeout", "Date"], now: 0 })
    let done = false
    void stop().then(() => (done = true))
    for (let now = 0; ; now += 50) {
      at[now]?.()
      await new Promise((resolve) => setImmediate(resolve))
      if (done) return now
      if (now >= limit) return null
      t.mock.timers.tick(50)
    }
  }

  test("다른 사용자의 프로세스가 든 그룹(EPERM)은 살아 있고 없는 그룹(ESRCH)은 끝났으며, pid 가 아니라 그룹에 묻는다", (t) => {
    let code = "EPERM"
    const asked: unknown[][] = []
    t.mock.method(process, "kill", (...args: unknown[]) => {
      asked.push(args)
      if (code) throw errno(code)
      return true
    })
    assert.equal(groupAlive(4242), true)
    code = "ESRCH"
    assert.equal(groupAlive(4242), false)
    code = ""
    assert.equal(groupAlive(4242), true)
    assert.deepEqual(asked, [
      [-4242, 0],
      [-4242, 0],
      [-4242, 0],
    ])
  })

  test("이미 사라진 그룹에 신호를 보내도 예외로 끝내기를 멈추지 않는다", (t) => {
    const sent = fakeGroups(t, new Set())
    killGroup(4242, "SIGTERM")
    assert.deepEqual(sent, [[-4242, "SIGTERM"]])
  })

  test("그룹으로 띄운 자식은 그룹 전체를, 아닌 자식은 그 자식만 TERM 으로 끝내고 끝난 것에는 KILL 을 보내지 않는다", async (t) => {
    const proc = await freshProc()
    const groups = new Set([100])
    const sent = fakeGroups(t, groups, (pid) => groups.delete(pid))
    proc.trackChild(fakeChild(sent, 100), true)
    // 신호로 끝난 자식과, 신호를 받아 정리하고 스스로 0 으로 끝난 자식이다. 파이프가 아직 닫히지 않아 close 는 오지 않았다
    proc.trackChild(fakeChild(sent, 200), false)
    proc.trackChild(
      fakeChild(sent, 300, () => 0),
      false,
    )
    await proc.stopChildren("SIGTERM", 0)
    assert.deepEqual(sent, [
      [-100, "SIGTERM"],
      [200, "SIGTERM"],
      [300, "SIGTERM"],
    ])
  })

  test("TERM 을 무시한 자식과, 띄운 자식은 끝났지만 손자가 남은 그룹에는 KILL 을 보낸다", async (t) => {
    const proc = await freshProc()
    const sent = fakeGroups(t, new Set([100]))
    const leader = fakeChild(sent, 100)
    leader.exitCode = 0
    proc.trackChild(leader, true)
    proc.trackChild(fakeChild(sent, 200, stubborn), false)
    assert.equal(await stoppedAt(t, () => proc.stopChildren("SIGTERM", 0), {}, 500), 0)
    assert.deepEqual(sent, [
      [-100, "SIGTERM"],
      [200, "SIGTERM"],
      [-100, "SIGKILL"],
      [200, "SIGKILL"],
    ])
  })

  test("이미 닫힌 자식의 pid 는 다른 프로세스가 다시 쓸 수 있어 신호를 보내지 않고, 띄우지 못한 자식은 기억하지 않는다", async (t) => {
    const proc = await freshProc()
    const sent = fakeGroups(t, new Set([100]))
    const closed = [fakeChild(sent, 100), fakeChild(sent, 200)]
    proc.trackChild(closed[0], true)
    proc.trackChild(closed[1], false)
    for (const child of closed) child.emit("close", 0, null)
    proc.trackChild(fakeChild(sent, undefined), false)
    await proc.stopChildren("SIGTERM", 0)
    assert.deepEqual(sent, [])
  })

  test("유예 안에 모두 끝나면 바로 돌아오고, 하나만 끝났을 때는 남은 자식을 더 기다린다", async (t) => {
    const proc = await freshProc()
    const sent = fakeGroups(t, new Set())
    const [early, late] = [fakeChild(sent, 200, stubborn), fakeChild(sent, 300, stubborn)]
    for (const child of [early, late]) proc.trackChild(child, false)
    const at = await stoppedAt(t, () => proc.stopChildren("SIGTERM", 1_000), { 100: () => (early.exitCode = 0), 300: () => (late.exitCode = 0) }, 3_000)
    assert.ok(at !== null && at >= 300 && at <= 400, `${at}ms 에 돌아왔다`)
    assert.deepEqual(sent, [
      [200, "SIGTERM"],
      [300, "SIGTERM"],
    ])
  })

  test("끝나지 않는 자식은 유예가 지난 뒤에만 KILL 하고 더 기다리지 않는다", async (t) => {
    const proc = await freshProc()
    const sent = fakeGroups(t, new Set())
    proc.trackChild(fakeChild(sent, 200, stubborn), false)
    let before: Sent[] = []
    const at = await stoppedAt(t, () => proc.stopChildren("SIGTERM", 1_000), { 950: () => (before = [...sent]) }, 3_000)
    assert.deepEqual(before, [[200, "SIGTERM"]], "유예가 끝나기 전에 KILL 을 보냈다")
    assert.ok(at !== null && at >= 1_000 && at <= 1_100, `${at}ms 에 돌아왔다`)
    assert.deepEqual(sent.at(-1), [200, "SIGKILL"])
  })

  test("끝내는 중에는 runAsync 가 새 명령을 띄우지 않고, 신호를 다시 받아도 처음 받은 신호의 종료 코드를 낸다", async () => {
    const proc = await freshProc()
    assert.equal(proc.stopping(), null)
    await proc.stopChildren("SIGINT", 0)
    await proc.stopChildren("SIGTERM", 0)
    assert.equal(proc.stopping(), "SIGINT")
    assert.deepEqual(await proc.runAsync(["/nonexistent/tool"]), { code: 130, stdout: "", stderr: "/nonexistent/tool 를 띄우지 않았다: SIGINT 를 받아 끝내는 중이다", timedOut: false })
  })
})

describe("runAsync 로 끊은 그룹에 남은 손자", () => {
  type Proc = typeof import("./proc.ts")

  function world(t: TestContext, proc: Proc, grandchild: Grandchild, opts: WorldOptions = {}) {
    const w = groupWorld(t, grandchild, opts)
    let result: RunResult | null = null
    const run = (given: RunOptions, stopAtDeadline = false) => void proc.runAsyncWith(w.start, ARGV, given, stopAtDeadline).then((r) => (result = r))
    return { ...w, run, result: () => result }
  }

  test("onStart 를 주면 pid 로 부르고, 그 일이 끝난 뒤에 input 을 보낸다. 던지면 보내지 않고 stdin 을 닫으며 이유를 stderr 에 남긴다", async (t) => {
    for (const fails of [false, true]) {
      const w = world(t, await freshProc(), "none", { pipesFree: true })
      const sent: string[] = []
      w.child.stdin.end = ((input?: string) => void sent.push(input ?? "닫음")) as () => void
      let pid = 0
      let ready = () => {}
      const onStart = async (started: number) => {
        pid = started
        await new Promise<void>((resolve) => (ready = resolve))
        if (fails) throw new Error("빌드가 돈다")
      }
      w.run({ group: true, input: "go\n", onStart })
      await w.settle()
      assert.deepEqual([pid, sent], [PID, []], "끝나기 전에 보냈다")
      ready()
      await w.settle()
      assert.deepEqual(sent, [fails ? "닫음" : "go\n"])
      w.end(fails ? 125 : 0, null)
      assert.deepEqual(w.groups.size, 0)
      await w.settle()
      assert.deepEqual(w.result(), { code: fails ? 125 : 0, stdout: "", stderr: fails ? "빌드가 돈다\n" : "", timedOut: false })
      t.mock.reset()
    }
  })

  const TERM: Sent = [-PID, "SIGTERM"]
  const KILL: Sent = [-PID, "SIGKILL"]

  for (const how of ["시간 초과", "signal", "출력 한도 초과"] as const) {
    test(`${how}: 결과는 바로 내고, TERM 을 무시한 손자에는 유예가 지난 뒤 KILL 을 한 번 보낸다`, async (t) => {
      const w = world(t, await freshProc(), "stubborn")
      const stop = new AbortController()
      w.run({ group: true, timeoutMs: how === "시간 초과" ? 300 : 60_000, maxBuffer: 4, signal: stop.signal })
      if (how === "시간 초과") await w.pass(300)
      if (how === "signal") stop.abort()
      if (how === "출력 한도 초과") w.child.stdout.emit("data", Buffer.from("12345"))
      await w.settle()
      assert.equal(w.result()?.code, { "시간 초과": 124, signal: 143, "출력 한도 초과": 1 }[how])
      assert.equal(w.result()?.timedOut, how === "시간 초과")
      await w.pass(9_950)
      assert.deepEqual(w.sent, [TERM], "유예가 끝나기 전에 KILL 을 보냈다")
      await w.pass(20_000)
      assert.deepEqual(w.sent, [TERM, KILL])
      assert.equal(w.exitHandlers().length, 0)
    })
  }

  test("손자가 없으면 시간 초과 결과를 기다림 없이 내고, 뒤에 남기는 것이 없다", async (t) => {
    const w = world(t, await freshProc(), "none")
    w.run({ group: true, timeoutMs: 300 })
    await w.pass(250)
    assert.equal(w.result(), null)
    await w.pass(50)
    assert.deepEqual(w.result(), { code: 124, stdout: "", stderr: "", timedOut: true })
    assert.equal(w.holding(), 0, "KILL 유예 타이머가 남아 부른 명령이 늦게 끝난다")
    assert.equal(w.exitHandlers().length, 0)
    const asked = w.asked()
    await w.pass(20_000)
    assert.equal(w.asked(), asked, "끝난 그룹을 계속 확인한다")
    assert.deepEqual(w.sent, [TERM])
  })

  test("유예 안에 그룹이 비면 잊는다. 그 번호를 다른 그룹이 다시 써도 신호를 보내지 않는다", async (t) => {
    const proc = await freshProc()
    const w = world(t, proc, "stubborn")
    w.run({ group: true, timeoutMs: 300 })
    await w.pass(1_000)
    w.groups.delete(PID)
    await w.pass(50)
    w.groups.add(PID)
    await w.pass(20_000)
    await proc.stopChildren("SIGTERM", 0)
    assert.deepEqual(w.sent, [TERM])
    assert.equal(w.exitHandlers().length, 0)
  })

  test("비어 있는 것을 보기 전에 번호가 다시 쓰였으면, 끝난 자식의 pid 가 살아 있는 것으로 알아보고 신호를 보내지 않는다", async (t) => {
    const proc = await freshProc()
    const w = world(t, proc, "stubborn")
    w.run({ group: true, timeoutMs: 300 })
    await w.pass(1_000)
    // 그룹 100 은 여전히 있지만 pid 100 의 새 프로세스가 만든 것이다
    w.groups.add(-PID)
    for (const listener of w.exitHandlers()) listener.call(process, 0)
    await proc.stopChildren("SIGTERM", 0)
    await w.pass(20_000)
    assert.deepEqual(w.sent, [TERM])
  })

  test("유예 중에 이 프로세스가 끝나면 남은 그룹에 KILL 을 보낸다", async (t) => {
    const w = world(t, await freshProc(), "stubborn")
    w.run({ group: true, timeoutMs: 300 })
    await w.pass(1_000)
    assert.equal(w.exitHandlers().length, 1)
    w.exitHandlers()[0].call(process, 0)
    assert.deepEqual(w.sent, [TERM, KILL])
  })

  test("결과를 낸 뒤에도 stopChildren 이 남은 그룹을 끝낸다", async (t) => {
    const proc = await freshProc()
    const w = world(t, proc, "stubborn")
    w.run({ group: true, timeoutMs: 300 })
    await w.pass(1_000)
    await proc.stopChildren("SIGTERM", 0)
    await w.pass(20_000)
    assert.deepEqual(w.sent, [TERM, TERM, KILL])
  })

  test("스스로 끝난 명령이 남긴 손자에는 신호를 보내지 않는다", async (t) => {
    const w = world(t, await freshProc(), "stubborn")
    w.run({ group: true, timeoutMs: 60_000 })
    w.end(3, null)
    // 손자가 쥔 파이프는 2초 뒤에 닫는다
    await w.pass(1_950)
    assert.equal(w.result(), null)
    await w.pass(50)
    assert.equal(w.result()?.code, 3)
    await w.pass(80_000)
    assert.deepEqual(w.sent, [])
    assert.equal(w.exitHandlers().length, 0)
  })

  test("남은 그룹을 기다리는 타이머는 이 프로세스가 끝나는 것을 막지 않는다", async (t) => {
    const w = world(t, await freshProc(), "stubborn")
    w.run({ group: true, timeoutMs: 300 })
    assert.equal(w.holding(), 1, "시간 제한 타이머를 세지 못했다")
    await w.pass(300)
    assert.equal(w.result()?.code, 124)
    assert.equal(w.holding(), 0)
    await w.pass(10_000)
    assert.deepEqual(w.sent, [TERM, KILL], "기다리지 않고 잊었다")
  })

  test("출력 한도를 넘어 끊은 뒤 시간 제한이 겹쳐도 TERM 을 다시 보내지 않고, KILL 은 처음 끊은 때부터 유예를 센다", async (t) => {
    const w = world(t, await freshProc(), "stubborn", { ignoresTerm: true })
    w.run({ group: true, timeoutMs: 300, maxBuffer: 4 })
    await w.pass(100)
    w.child.stdout.emit("data", Buffer.from("12345"))
    await w.pass(9_950)
    assert.deepEqual(w.sent, [TERM])
    await w.pass(50)
    assert.deepEqual(w.sent, [TERM, KILL])
    await w.pass(20_000)
    assert.deepEqual(w.sent, [TERM, KILL])
  })

  test("함께 쓰는 한도로 끊을 때(stopAtDeadline)는 유예 없이 마감 시각에 바로 KILL 을 보낸다", async (t) => {
    const w = world(t, await freshProc(), "stubborn", { ignoresTerm: true })
    w.run({ group: true, timeoutMs: 300 }, true)
    await w.pass(250)
    assert.deepEqual(w.sent, [])
    await w.pass(50)
    assert.deepEqual(w.sent, [KILL])
    assert.deepEqual(w.result(), { code: 124, stdout: "", stderr: "", timedOut: true })
  })

  test("KILL 뒤에도 그룹이 남아 보이면 더 확인하지 않고 잊는다", async (t) => {
    const proc = await freshProc()
    const w = world(t, proc, "stuck")
    w.run({ group: true, timeoutMs: 300 })
    await w.pass(10_350)
    assert.deepEqual(w.sent, [TERM, KILL])
    assert.equal(w.exitHandlers().length, 0)
    const asked = w.asked()
    await w.pass(20_000)
    assert.equal(w.asked(), asked, "KILL 을 보낸 그룹을 계속 확인한다")
    await proc.stopChildren("SIGTERM", 0)
    assert.deepEqual(w.sent, [TERM, KILL])
  })

  test("그룹이 아닌 명령은 TERM 을 무시해도 끊는 중인 그룹으로 기억하지 않고, 유예 뒤 자식에만 KILL 을 보낸다", async (t) => {
    const w = world(t, await freshProc(), "stubborn", { ignoresTerm: true })
    w.run({ timeoutMs: 300 })
    await w.pass(5_000)
    assert.equal(w.result(), null)
    assert.equal(w.exitHandlers().length, 0)
    await w.pass(5_300)
    assert.equal(w.result()?.code, 124)
    assert.deepEqual(w.sent, [
      [PID, "SIGTERM"],
      [PID, "SIGKILL"],
    ])
  })

  test("그룹이 아닌 명령은 자식에만 TERM 을 보내고 남은 손자를 찾지 않는다", async (t) => {
    const w = world(t, await freshProc(), "stubborn")
    w.run({ timeoutMs: 300 })
    await w.pass(300)
    assert.equal(w.result()?.code, 124)
    await w.pass(20_000)
    assert.deepEqual(w.sent, [[PID, "SIGTERM"]])
    assert.equal(w.exitHandlers().length, 0)
  })
})

describe("띄우는 순간에 던진 오류", () => {
  // Node 의 spawn 은 E2BIG, ENOTDIR 를 error 이벤트로 알리지 않고 던진다
  const throwing = (code: string) => (_file: string, _args: string[], _options: SpawnOptions) => {
    throw errno(code, `spawn ${code}`)
  }

  for (const code of ["E2BIG", "ENOTDIR", "ENOENT"]) {
    test(`runAsync 는 ${code} 를 예외로 내지 않고 동기 실행과 같은 결과로 낸다`, async () => {
      const sync = syncResult(ARGV, { status: null, signal: null, error: errno(code, `spawn ${code}`) }, 1024)
      const controller = new AbortController()
      assert.deepEqual(await runAsyncWith(throwing(code), ARGV, { group: true, signal: controller.signal }, false), sync)
    })
  }

  test("실행 직전에 바꾼 실행 파일이면 그 판정이 정한 실패를 내고, 실패를 보는 함수도 부른다", async () => {
    const proc = await freshProc()
    const seen: unknown[] = []
    proc.routeLaunches(() => ({ bin: "/real/tool", failure: (e) => ({ code: 9, stdout: "", stderr: e.message, timedOut: false }) }))
    proc.watchFailures({ bin: () => ARGV[0], seen: (args, result) => void seen.push([args, result.code]) })
    const r = await proc.runAsyncWith(throwing("E2BIG"), ARGV, {}, false)
    assert.deepEqual([r.code, r.stderr, seen], [9, "spawn E2BIG", [[["x"], 9]]])
  })

  test("runInherit 는 이유를 stderr 에 쓰고 종료 코드를 낸다", async (t) => {
    let stderr = ""
    const write = t.mock.method(process.stderr, "write", (text: string) => ((stderr += text), true))
    const done = [await runInheritWith(throwing("E2BIG"), ARGV, {}), await runInheritWith(throwing("ENOENT"), ARGV, {})]
    write.mock.restore()
    assert.deepEqual(done, [
      { code: 1, timedOut: false },
      { code: 127, timedOut: false },
    ])
    assert.equal(stderr, "/bin/tool 를 실행하지 못했다: E2BIG spawn E2BIG\n/bin/tool 를 실행하지 못했다: ENOENT spawn ENOENT\n")
  })

  test("launchDetached 는 ok: false 와 이유를 낸다", async () => {
    assert.deepEqual(await launchDetachedWith(throwing("ENOTDIR"), ARGV, "/w", 1), { ok: false, error: "spawn ENOTDIR" })
  })
})

describe("파일을 더 열 수 없어 띄우지 못한 자식", () => {
  // Node 의 spawn 은 EMFILE 이면 던지지 않고 pid 와 파이프가 없는 자식을 돌려준 뒤, 다음 틱에 error 와 close 를 낸다
  const starved = () => {
    const child = new EventEmitter()
    process.nextTick(() => {
      child.emit("error", errno("EMFILE", "spawn EMFILE"))
      child.emit("close", -24, null)
    })
    return child as ChildProcess
  }

  test("runAsync 는 예외 없이 동기 실행과 같은 결과를 내고, 실패를 보는 함수를 한 번만 부른다", async () => {
    const proc = await freshProc()
    const seen: unknown[] = []
    proc.watchFailures({ bin: () => ARGV[0], seen: (args, result) => void seen.push([args, result.code]) })
    const sync = syncResult(ARGV, { status: null, signal: null, error: errno("EMFILE", "spawn EMFILE") }, 1024)
    assert.deepEqual(await proc.runAsyncWith(starved, ARGV, { group: true, input: "i", signal: new AbortController().signal }, false), sync)
    await new Promise((resolve) => setImmediate(resolve))
    assert.deepEqual(seen, [[["x"], 1]])
  })
})

describe("run 의 결과 읽기(syncResult)", () => {
  test("자식의 종료 코드와 stdout, stderr 를 낸다", () => {
    assert.deepEqual(syncResult(ARGV, { status: 3, signal: null, stdout: "out", stderr: "err" }, 1024), { code: 3, stdout: "out", stderr: "err", timedOut: false })
  })

  test("자식이 stdin 을 읽지 않고 끝나 EPIPE 가 붙어도 자식의 종료 코드다", () => {
    assert.equal(syncResult(ARGV, { status: 3, signal: null, error: errno("EPIPE") }, 1024).code, 3)
  })

  test("없는 실행 파일은 127 이고 이유가 stderr 에 있다", () => {
    const r = syncResult(ARGV, { status: null, signal: null, error: errno("ENOENT", "spawnSync /bin/tool ENOENT") }, 1024)
    assert.equal(r.code, 127)
    assert.match(r.stderr, /\/bin\/tool 를 실행하지 못했다: ENOENT/)
    assert.equal(r.timedOut, false)
  })

  test("시간을 넘기면 함께 온 SIGTERM 보다 앞서 124 와 timedOut 이다", () => {
    assert.deepEqual(syncResult(ARGV, { status: null, signal: "SIGTERM", error: errno("ETIMEDOUT"), stdout: "o" }, 1024), { code: 124, stdout: "o", stderr: "", timedOut: true })
  })

  test("출력이 한도를 넘으면 함께 온 SIGTERM 보다 앞서 1 과 ENOBUFS 이유다", () => {
    const r = syncResult(ARGV, { status: null, signal: "SIGTERM", error: errno("ENOBUFS") }, 1024)
    assert.equal(r.code, 1)
    assert.match(r.stderr, /ENOBUFS: 출력이 한도 1024 바이트를 넘어/)
    assert.equal(r.timedOut, false)
  })

  test("신호로 죽으면 128 + 신호 번호이고 종료 코드가 없으면 1 이다", () => {
    assert.equal(syncResult(ARGV, { status: null, signal: "SIGKILL" }, 1024).code, 137)
    assert.equal(syncResult(ARGV, { status: null, signal: null }, 1024).code, 1)
  })
})

describe("runAsync 의 결과 읽기(asyncResult)", () => {
  const base = { timedOut: false, overflowed: false, exited: null, closed: { status: 0, signal: null }, stdout: "out", stderr: "err", maxBuffer: 1024 }

  test("자식의 종료 코드와 출력을 낸다", () => {
    assert.deepEqual(asyncResult({ ...base, closed: { status: 4, signal: null } }), { code: 4, stdout: "out", stderr: "err", timedOut: false })
  })

  test("시간을 넘겨 끊었으면 124 와 timedOut 이다", () => {
    assert.deepEqual(asyncResult({ ...base, timedOut: true, closed: { status: null, signal: "SIGTERM" } }), { code: 124, stdout: "out", stderr: "err", timedOut: true })
  })

  test("출력이 한도를 넘어 끊었으면 1 과 ENOBUFS 이유다", () => {
    const r = asyncResult({ ...base, overflowed: true, closed: { status: null, signal: "SIGTERM" } })
    assert.equal(r.code, 1)
    assert.match(r.stderr, /^err\nENOBUFS/)
  })

  test("signal 로 끊은 자식은 TERM 의 143 이고 timedOut 이 아니다", () => {
    assert.deepEqual([asyncResult({ ...base, closed: { status: null, signal: "SIGTERM" } }).code, asyncResult({ ...base, closed: { status: null, signal: "SIGTERM" } }).timedOut], [143, false])
  })

  test("자식이 끝난 뒤 손자가 파이프를 쥐어 늦게 닫혀도 자식의 종료 코드로 돌아오고, 끝난 자식은 124 가 아니다", () => {
    assert.equal(asyncResult({ ...base, exited: { status: 3, signal: null }, closed: { status: null, signal: null } }).code, 3)
  })

  test("신호로 죽은 자식은 128 + 신호 번호이고 종료 코드가 없으면 1 이다", () => {
    assert.equal(asyncResult({ ...base, exited: { status: null, signal: "SIGKILL" } }).code, 137)
    assert.equal(asyncResult({ ...base, closed: { status: null, signal: null } }).code, 1)
  })
})

describe("runInherit 와 runGroup 의 결과 읽기", () => {
  test("runInherit 는 시간 초과면 124, 신호면 128 + 신호 번호, 그 밖은 자식의 종료 코드다", () => {
    assert.equal(inheritCode(false, { status: 3, signal: null }), 3)
    assert.equal(inheritCode(true, { status: null, signal: "SIGTERM" }), 124)
    assert.equal(inheritCode(false, { status: null, signal: "SIGTERM" }), 143)
    assert.equal(inheritCode(false, { status: null, signal: null }), 1)
  })

  test("runGroup 은 셸이 스스로 끝나면 종료 코드를 exit 로 내고, 끊었으면 그 까닭을 종류로 낸다", () => {
    assert.deepEqual(groupOutcome(null, { status: 0, signal: null }, 5_000, 1024), { kind: "exit", code: 0 })
    assert.deepEqual(groupOutcome(null, { status: 1, signal: null }, 5_000, 1024), { kind: "exit", code: 1 })
    assert.deepEqual(groupOutcome(null, { status: null, signal: "SIGKILL" }, 5_000, 1024), { kind: "exit", code: 137 })
    assert.deepEqual(groupOutcome("timeout", { status: null, signal: "SIGTERM" }, 1_500, 1024), { kind: "timeout", reason: "2초 안에 끝나지 않아 끊었다" })
    assert.deepEqual(groupOutcome("overflow", { status: null, signal: "SIGTERM" }, 5_000, 1024), { kind: "overflow", reason: "출력이 한도 1024 바이트를 넘어 끊었다" })
  })

  test("좀비만 남은 그룹은 살아 있지 않은 것으로 본다", () => {
    const ps = ["  1 Ss", " 42 Z", " 42 Z+", " 77 S"].join("\n")
    assert.equal(liveInGroup(ps, 42), false)
    assert.equal(liveInGroup(ps + "\n 42 S+", 42), true)
    assert.equal(liveInGroup(ps, 77), true)
    assert.equal(liveInGroup("", 42), false)
  })
})

describe("결과 조각", () => {
  test("띄우지 못한 자식은 없으면 127, 그 밖은 1 이고 앞 stderr 뒤에 이유를 붙인다", () => {
    assert.deepEqual(spawnFailure(ARGV, errno("ENOENT", "spawn ENOENT"), "o", ""), { code: 127, stdout: "o", stderr: "/bin/tool 를 실행하지 못했다: ENOENT spawn ENOENT", timedOut: false })
    assert.equal(spawnFailure(ARGV, errno("EACCES"), "", "before").stderr, "before\n/bin/tool 를 실행하지 못했다: EACCES EACCES")
    assert.equal(spawnFailure(ARGV, errno("EACCES"), "", "").code, 1)
  })

  test("한도를 넘은 출력은 1 이고 한도를 이유에 적는다", () => {
    assert.deepEqual(overflow("o", "", 10), { code: 1, stdout: "o", stderr: "ENOBUFS: 출력이 한도 10 바이트를 넘어 자식을 끝냈다", timedOut: false })
  })

  test("신호 번호는 셸과 같고 모르는 신호는 128 이다", () => {
    assert.deepEqual([signalCode("SIGTERM"), signalCode("SIGKILL"), signalCode("SIGNOPE" as NodeJS.Signals)], [143, 137, 128])
  })
})

describe("childEnv", () => {
  test("env 는 process.env 위에 덮이고 undefined 인 키는 자식 환경에서 빠지며, 없으면 물려받는다", () => {
    const saved = { keep: process.env.ORCH_SPEC_KEEP, drop: process.env.ORCH_SPEC_DROP }
    process.env.ORCH_SPEC_KEEP = "keep"
    process.env.ORCH_SPEC_DROP = "drop"
    try {
      const env = childEnv({ ORCH_SPEC_ADD: "add", ORCH_SPEC_DROP: undefined })!
      assert.deepEqual({ keep: env.ORCH_SPEC_KEEP, drop: "ORCH_SPEC_DROP" in env, add: env.ORCH_SPEC_ADD }, { keep: "keep", drop: false, add: "add" })
      assert.equal(process.env.ORCH_SPEC_DROP, "drop", "process.env 를 바꿨다")
      assert.equal(childEnv(undefined), undefined)
    } finally {
      for (const [key, value] of [
        ["ORCH_SPEC_KEEP", saved.keep],
        ["ORCH_SPEC_DROP", saved.drop],
      ] as const) {
        if (value === undefined) delete process.env[key]
        else process.env[key] = value
      }
    }
  })
})

describe("scriptCommand", () => {
  test("확장자로 인터프리터를 고르고 .ts 는 이 프로세스의 node 로 띄운다", () => {
    assert.deepEqual(scriptCommand("/s/a.ts", ["x"]), [process.execPath, "--disable-warning=ExperimentalWarning", "/s/a.ts", "x"])
    assert.deepEqual(scriptCommand("/s/a.py", ["x"]), ["python3", "/s/a.py", "x"])
    assert.deepEqual(scriptCommand("/s/a.sh", []), ["bash", "/s/a.sh"])
    assert.deepEqual(scriptCommand("/s/a.zsh", ["x", "y"]), ["zsh", "/s/a.zsh", "x", "y"])
  })

  test("확장자 없는 파일과 모르는 확장자는 옛 명령처럼 python3 으로 띄운다", () => {
    assert.deepEqual(scriptCommand("/s/tool", ["x"]), ["python3", "/s/tool", "x"])
    assert.deepEqual(scriptCommand("/s/a.rb", []), ["python3", "/s/a.rb"])
  })
})

describe("execCommand 의 실행 파일 찾기", () => {
  let tmp = ""
  before(() => {
    tmp = realpathSync(mkdtempSync(join(tmpdir(), "lib-proc-")))
  })
  after(() => rmSync(tmp, { recursive: true, force: true }))

  // 바꾸지 못한 경우만 부른다. 바꾸면 이 프로세스가 그 명령이 된다
  function refused(argv: string[]): { code: number; stderr: string } {
    let stderr = ""
    const write = process.stderr.write
    process.stderr.write = ((text: string) => ((stderr += text), true)) as typeof process.stderr.write
    try {
      return { code: execCommand(argv, "label"), stderr }
    } finally {
      process.stderr.write = write
    }
  }

  test("실행 권한이 있어도 #! 나 실행 파일 형식이 아니면 abort 하지 않고 이유와 1 을 낸다", () => {
    const script = join(tmp, "no-shebang")
    writeFileSync(script, "echo ran\n", { mode: 0o755 })
    assert.deepEqual(findExecutable(script), { code: 1 })
    assert.deepEqual(refused([script]), { code: 1, stderr: `label: exec format error: ${script}\n` })
  })

  test("앞 2바이트가 #! 인 스크립트와 실행 파일(이 node)은 넘긴다", () => {
    const good = join(tmp, "shebang")
    writeFileSync(good, "#!/bin/sh\necho ran\n", { mode: 0o755 })
    assert.deepEqual(findExecutable(good), { path: good })
    assert.deepEqual(findExecutable(process.execPath), { path: process.execPath })
  })

  test("실행 권한이 없으면 126, 없으면 127 이다", () => {
    const plain = join(tmp, "plain")
    writeFileSync(plain, "#!/bin/sh\n", { mode: 0o644 })
    assert.deepEqual(refused([plain]), { code: 126, stderr: `label: command is not executable: ${plain}\n` })
    assert.deepEqual(refused([join(tmp, "missing")]), { code: 127, stderr: `label: command not found: ${join(tmp, "missing")}\n` })
  })

  test("이름이면 PATH 를 앞에서부터 보고, 실행할 수 없는 앞 폴더는 건너뛴다", () => {
    const first = join(tmp, "p1")
    const second = join(tmp, "p2")
    for (const dir of [first, second]) mkdirSync(dir)
    writeFileSync(join(first, "tool"), "#!/bin/sh\n", { mode: 0o644 })
    writeFileSync(join(second, "tool"), "#!/bin/sh\n", { mode: 0o755 })
    const saved = process.env.PATH
    process.env.PATH = `${first}:${second}`
    try {
      assert.deepEqual(findExecutable("tool"), { path: join(second, "tool") })
      assert.deepEqual(findExecutable("nope"), { code: 127 })
    } finally {
      process.env.PATH = saved
    }
  })

  function withPath<T>(path: string | undefined, action: () => T): T {
    const saved = process.env.PATH
    if (path === undefined) delete process.env.PATH
    else process.env.PATH = path
    try {
      return action()
    } finally {
      process.env.PATH = saved
    }
  }

  // PATH 에 둘 폴더. files 는 이름마다 [내용, 권한]이고, null 이면 그 이름의 폴더를 만든다
  function bin(files: Record<string, [string, number] | null>): string {
    const dir = mkdtempSync(join(tmp, "bin-"))
    for (const [name, file] of Object.entries(files)) {
      if (file) writeFileSync(join(dir, name), file[0], { mode: file[1] })
      else mkdirSync(join(dir, name))
    }
    return dir
  }

  const GOOD: [string, number] = ["#!/bin/sh\n", 0o755]

  test("명령과 이름이 같은 폴더는 실행 파일로 넘기지 않고, 뒤 폴더의 실행 파일을 쓴다", () => {
    const folder = bin({ tool: null })
    const good = bin({ tool: GOOD })
    assert.deepEqual(findExecutable(join(folder, "tool")), { code: 126 })
    assert.deepEqual(
      withPath(`${folder}:${good}`, () => findExecutable("tool")),
      { path: join(good, "tool") },
    )
  })

  test("앞 폴더가 없거나 그 안에 명령이 없어도 뒤 폴더를 본다", () => {
    const good = bin({ tool: GOOD })
    assert.deepEqual(
      withPath([join(tmp, "no-such-dir"), bin({}), good].join(":"), () => findExecutable("tool")),
      { path: join(good, "tool") },
    )
  })

  test("쓸 수 있는 파일이 없으면 PATH 에서 처음 만난 실패의 종료 코드를 낸다", () => {
    const denied = bin({ tool: ["#!/bin/sh\n", 0o644] })
    const malformed = bin({ tool: ["echo ran\n", 0o755] })
    const find = (dirs: string[]) => withPath(dirs.join(":"), () => findExecutable("tool"))
    assert.deepEqual([find([denied, malformed]), find([malformed, denied])], [{ code: 126 }, { code: 1 }])
  })

  test("주석(#)으로 시작하고 #! 가 없는 스크립트는 실행 파일로 넘기지 않는다", () => {
    assert.deepEqual(findExecutable(join(bin({ tool: ["# 설명\necho ran\n", 0o755] }), "tool")), { code: 1 })
  })

  test("읽기 권한 없이 실행 권한만 있는 바이너리는 형식을 읽지 못해도 넘긴다", (t) => {
    const path = join(bin({ tool: ["binary", 0o755] }), "tool")
    const open = fs.openSync
    // 관리자 권한으로 도는 CI 에서는 권한으로 읽기 실패를 만들 수 없어 여는 호출만 바꾼다
    fs.openSync = (...args) => {
      if (args[0] === path) throw errno("EACCES")
      return open(...args)
    }
    syncBuiltinESMExports()
    t.after(() => {
      fs.openSync = open
      syncBuiltinESMExports()
    })
    assert.deepEqual(findExecutable(path), { path })
  })

  test("PATH 의 빈 칸은 현재 폴더이고, PATH 가 없으면 /usr/bin 과 /bin 에서 찾는다", (t) => {
    const cwd = process.cwd()
    t.after(() => process.chdir(cwd))
    process.chdir(bin({ tool: GOOD }))
    assert.deepEqual(
      withPath(`${join(tmp, "no-such-dir")}:`, () => findExecutable("tool")),
      { path: "tool" },
    )
    const sh = withPath(undefined, () => findExecutable("sh"))
    assert.match("path" in sh ? sh.path : String(sh.code), /^(?:\/usr)?\/bin\/sh$/)
  })

  test("이름으로 부른 명령은 PATH 에서 찾은 경로로 바꾸고, 인자와 환경은 받은 그대로 넘긴다", (t) => {
    // 실제로 바꾸면 이 테스트 프로세스가 사라진다. 넘긴 값만 적는다
    const calls: unknown[][] = []
    t.mock.method(process as { execve: (...args: unknown[]) => void }, "execve", (...args: unknown[]) => void calls.push(args))
    const good = bin({ tool: GOOD })
    withPath(good, () => execCommand(["tool", "a", "b c"], "label"))
    assert.deepEqual(
      calls.map(([path, argv]) => [path, argv]),
      [[join(good, "tool"), ["tool", "a", "b c"]]],
    )
    assert.equal(calls[0][2], process.env)
  })
})

test("주입한 실행 함수는 넘긴 argv 와 옵션을 그대로 받는다", () => {
  const calls: [string[], RunOptions | undefined][] = []
  const r = withRun(
    (argv, opts) => (calls.push([argv, opts]), ok("x")),
    () => run(["git", "status"], { cwd: "/w", input: "i" }),
  )
  assert.deepEqual(r, ok("x"))
  assert.deepEqual(calls, [[["git", "status"], { cwd: "/w", input: "i" }]])
})
