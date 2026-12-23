// slot/heavy-slot.ts 의 main 을 이 프로세스에서 부를 때 쓰는 가짜들이다. 프로세스를 띄우지 않는다.
// heavy-slot.ts 의 SlotDeps 자리에 넣는다. 운영체제가 맡는 동작(flock, 지킴이 띄우기, 그룹 신호, 프로세스 교체, 신호 받기)을 메모리에서 흉내 낸다.
//   memoryLock  파일 이름마다 하나씩 잡는 잠금. 테스트가 hold 로 먼저 쥐면 다른 호출은 놓을 때까지 기다린다.
//               기다리는 중에 stop 의 깨우기가 불리면 stop.error() 로 거절한다(lib/flock.ts 의 locked 와 같은 약속)
//   children    지킴이로 띄운 명령. 부른 argv 와 옵션을 남기고, decide 가 정한 대로 끝난다(종료 코드, 또는 hold 로 테스트가 끝낼 때까지 산다)
//               killGroup 으로 TERM 을 받으면 신호로 끝난다. ignoreTerm 이면 TERM 을 무시하고 KILL 에만 끝난다
//   signals     main 이 건 신호 처리기. send 로 신호가 온 것처럼 부른다

import { EventEmitter } from "node:events"
import type { ChildProcess, SpawnOptions } from "node:child_process"
import type { LockStop } from "../../scripts/lib/flock.ts"
import type { SlotDeps } from "../../scripts/slot/heavy-slot.ts"

export function memoryLock() {
  const held = new Map<string, Promise<void>>()
  const waiting = new Map<string, number>()
  const acquire = (file: string): { ready: Promise<void>; release: () => void } => {
    const before = held.get(file) ?? Promise.resolve()
    let release!: () => void
    const mine = new Promise<void>((resolve) => {
      release = resolve
    })
    const chained = before.then(() => mine)
    held.set(file, chained)
    chained.then(() => {
      if (held.get(file) === chained) held.delete(file)
    })
    return { ready: before, release }
  }
  const lock = async <T>(file: string, fn: () => T, stop?: LockStop): Promise<T> => {
    const { ready, release } = acquire(file)
    waiting.set(file, (waiting.get(file) ?? 0) + 1)
    let wake: (() => void) | undefined
    try {
      await new Promise<void>((resolve, reject) => {
        let acquired = false
        if (stop && !stop.stopped()) {
          wake = () => {
            if (!acquired) reject(stop.error())
          }
          stop.add(wake)
        }
        ready.then(() => {
          acquired = true
          resolve()
        })
      })
    } catch (e) {
      // 기다림을 멈췄다. 차례가 오면 바로 놓아 뒤의 호출을 막지 않는다
      ready.then(release)
      throw e
    } finally {
      waiting.set(file, (waiting.get(file) ?? 1) - 1)
      if (wake && stop) stop.remove(wake)
    }
    try {
      return await fn()
    } finally {
      release()
    }
  }
  return {
    lock: lock as SlotDeps["lock"],
    // 테스트가 먼저 쥔다. 놓는 함수를 돌려준다
    hold: (file: string): (() => void) => acquire(file).release,
    // file 을 기다리는 호출 수
    waiters: (file: string): number => waiting.get(file) ?? 0,
  }
}

export type Spawned = { command: string; args: string[]; options: SpawnOptions; pid: number; child: FakeChild }
// 띄운 명령을 어떻게 끝낼지. 숫자면 그 종료 코드로 바로 끝나고, hold 면 finish 나 신호가 올 때까지 산다
export type Decide = (call: Spawned) => number | "hold" | "ignore-term"

export class FakeChild extends EventEmitter {
  pid: number
  exitCode: number | null = null
  signalCode: NodeJS.Signals | null = null
  ignoreTerm = false
  constructor(pid: number) {
    super()
    this.pid = pid
  }
  finish(code: number | null, signal: NodeJS.Signals | null = null): void {
    if (this.exitCode !== null || this.signalCode !== null) return
    this.exitCode = code
    this.signalCode = signal
    setImmediate(() => {
      this.emit("exit", code, signal)
      this.emit("close", code, signal)
    })
  }
}

export function children(decide: Decide = () => 0) {
  const spawned: Spawned[] = []
  const sent: string[] = []
  let next = 70_000
  const spawn = (command: string, args: string[], options: SpawnOptions): ChildProcess => {
    const child = new FakeChild(next++)
    const call: Spawned = { command, args, options, pid: child.pid, child }
    spawned.push(call)
    const how = decide(call)
    if (how === "ignore-term") child.ignoreTerm = true
    else if (how !== "hold") child.finish(how)
    return child as unknown as ChildProcess
  }
  const killGroup = (pid: number, signal: NodeJS.Signals): void => {
    sent.push(`${signal} ${pid}`)
    const call = spawned.find((s) => s.pid === pid)
    if (!call) return
    if (signal === "SIGTERM" && call.child.ignoreTerm) return
    call.child.finish(null, signal)
  }
  return { spawn, killGroup, spawned, sent }
}

// 지킴이(perl -e GUARD <유예초> ...명령)로 감싼 argv 에서 명령만 꺼낸다
export function guardedCommand(call: Spawned): string[] {
  return call.args.slice(3)
}

export function signals() {
  let handler: ((signal: NodeJS.Signals) => void) | null = null
  return {
    onSignals: (h: (signal: NodeJS.Signals) => void) => {
      handler = h
    },
    send: (signal: NodeJS.Signals) => {
      if (!handler) throw new Error("main 이 신호 처리기를 걸지 않았다")
      handler(signal)
    },
    armed: () => handler !== null,
  }
}
