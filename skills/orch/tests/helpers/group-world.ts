// 그룹으로 띄운 가짜 자식과 가짜 시계. lib/proc.ts 의 runAsync 와 lib/coordinator/events.ts 의 핸들러 실행이 끊은 그룹을 어떻게 끝내는지 본다.
// 실제 프로세스를 띄우거나 신호를 보내지 않는다. process.kill 을 바꿔 보낸 신호를 적고, 그룹이 남았는지 답한다.

import type { ChildProcess } from "node:child_process"
import { EventEmitter } from "node:events"
import type { TestContext } from "node:test"

export type Sent = [pid: number, signal: NodeJS.Signals | 0 | undefined]
export const errno = (code: string, message = code) => Object.assign(new Error(message), { code })

// 음수 pid(그룹)에 온 신호를 적고, groups 에 남은 그룹만 살아 있다고 답한다. 실제 신호는 보내지 않는다.
// onSignal 이 신호를 받은 그룹을 끝낸다. pid 가 살아 있는 프로세스는 groups 에 -pid 로 둔다
export function fakeGroups(t: TestContext, groups: Set<number>, onSignal: (pid: number, signal: NodeJS.Signals) => void = () => {}): Sent[] {
  const sent: Sent[] = []
  t.mock.method(process, "kill", (pid: number, signal?: NodeJS.Signals | 0) => {
    if (signal !== 0) sent.push([pid, signal])
    if (!groups.has(-pid)) throw errno("ESRCH")
    if (signal) onSignal(-pid, signal)
    return true
  })
  return sent
}

// 이 프로세스가 끝나는 것을 막는 타이머를 센다. 돌거나 지우거나 unref 한 타이머는 뺀다. 가짜 시계의 타이머는 unref 를 기록하지 않아 따로 센다
function countHolding(t: TestContext): () => number {
  const holding = new Set<unknown>()
  for (const [set, clear, once] of [
    ["setTimeout", "clearTimeout", true],
    ["setInterval", "clearInterval", false],
  ] as const) {
    const make = globalThis[set] as (fn: () => void, ms?: number) => NodeJS.Timeout
    const drop = globalThis[clear] as (timer?: NodeJS.Timeout) => void
    t.mock.method(globalThis, set, (fn: () => void, ms?: number) => {
      const timer = make(() => {
        if (once) holding.delete(timer)
        fn()
      }, ms)
      holding.add(timer)
      timer.unref = () => (holding.delete(timer), timer)
      return timer
    })
    t.mock.method(globalThis, clear, (timer?: NodeJS.Timeout) => {
      holding.delete(timer)
      drop(timer)
    })
  }
  return () => holding.size
}

export const PID = 100

// 그룹에 남는 손자.
//   none      손자가 없어 자식과 함께 그룹이 사라진다
//   stubborn  TERM 을 무시하고 KILL 에만 끝난다
//   stuck     KILL 을 받은 뒤에도 그룹이 남아 보인다
export type Grandchild = "none" | "stubborn" | "stuck"
// ignoresTerm 이면 띄운 자식도 TERM 에 끝나지 않는다. pipesFree 면 출력 파이프를 쥔 손자가 없어 자식이 끝날 때 닫힌다.
// 아니면 부른 쪽이 파이프를 닫아야 close 가 온다. 손자가 none 인데 파이프를 쥐었으면 그룹을 벗어난(setsid) 손자다
export type WorldOptions = { ignoresTerm?: boolean; pipesFree?: boolean }

// 띄운 자식의 pid 는 100 이고 TERM 에 바로 끝난다. 시계는 가짜이고 KILL 유예는 기본 10초다
export function groupWorld(t: TestContext, grandchild: Grandchild, opts: WorldOptions = {}) {
  t.mock.timers.enable({ apis: ["setTimeout", "setInterval", "Date"], now: 0 })
  const holding = countHolding(t)
  const groups = new Set([PID])
  const open = new Set(["stdout", "stderr"])
  let closed = false
  const closeIfDone = () => {
    if (closed || open.size > 0 || (child.exitCode === null && child.signalCode === null)) return
    closed = true
    child.emit("close", child.exitCode, child.signalCode)
  }
  const pipe = (name: string) => Object.assign(new EventEmitter(), { destroy: () => (open.delete(name), closeIfDone()) })
  const child = Object.assign(new EventEmitter(), {
    pid: PID,
    exitCode: null as number | null,
    signalCode: null as NodeJS.Signals | null,
    stdin: Object.assign(new EventEmitter(), { end: () => {} }),
    stdout: pipe("stdout"),
    stderr: pipe("stderr"),
    kill: (signal: NodeJS.Signals) => (sent.push([PID, signal]), receive(signal), true),
  })
  const end = (code: number | null, signal: NodeJS.Signals | null) => {
    if (child.exitCode !== null || child.signalCode !== null) return
    child.exitCode = code
    child.signalCode = signal
    if (grandchild === "none") groups.delete(PID)
    child.emit("exit", code, signal)
    if (opts.pipesFree) open.clear()
    closeIfDone()
  }
  const receive = (signal: NodeJS.Signals) => {
    if (signal === "SIGKILL" || !opts.ignoresTerm) end(null, signal)
  }
  const sent = fakeGroups(t, groups, (_pid, signal) => {
    if (signal === "SIGKILL" && grandchild !== "stuck") groups.delete(PID)
    queueMicrotask(() => receive(signal))
  })
  // 테스트가 끝나면 proc.ts 가 process 에 건 처리기를 뗀다. 남기면 실제 종료 때 돈다
  const before = process.listeners("exit")
  const exitHandlers = () => process.listeners("exit").filter((listener) => !before.includes(listener))
  t.after(() => {
    for (const listener of exitHandlers()) process.off("exit", listener)
  })
  const settle = () => new Promise((resolve) => setImmediate(resolve))
  // 시계를 50ms 씩 민다. 그사이의 비동기 처리도 마친다
  const pass = async (ms: number) => {
    for (let left = ms; left > 0; left -= 50) {
      t.mock.timers.tick(Math.min(left, 50))
      await settle()
    }
  }
  // 그룹이 남았는지 묻거나 신호를 보낸 횟수
  const asked = () => (process.kill as unknown as { mock: { callCount: () => number } }).mock.callCount()
  return { groups, child, start: () => child as unknown as ChildProcess, end, sent, settle, pass, asked, exitHandlers, holding }
}
