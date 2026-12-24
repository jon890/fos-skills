// 상주 루프의 시작과 멈춤을 프로세스 없이 보는 가짜 프로세스 표다(테스트에서 프로세스를 띄우지 않는다, 사용자 결정 2026-12-14).
// host(action) 안에서 lib/process.ts 의 alive 와 signal, lifecycle.ts 의 --foreground 자식 띄우기가 이 표로 간다. ps 는 loop-harness.ts 의 runner 가 ps() 로 보낸다.
//
// 표의 pid 는 운영체제가 주지 않는 900000000 부터 준다. 이 테스트 프로세스가 같은 번호를 받지 않게 하려는 것이다. 표에 없는 pid 는 실제 생존을 본다. ps 는 이 테스트 프로세스(process.pid)만 명령줄에 orch-loop 가 든 루프로 답한다.
//   loopProcess   명령줄에 orch-loop 가 든 살아 있는 프로세스. 루프 프로세스로 보인다(옛 fakeLoop)
//   otherProcess  명령줄에 orch-loop 가 없는 살아 있는 프로세스(옛 otherProcess)
//   failPs        ps 가 1 로 끝난다. 루프 프로세스인지 판정할 수 없는 경우다(옛 failingPs)
// --start 가 띄우는 자식은 lifecycle.ts 의 openLoopAs 로 잠금을 잡고 Run 등록과 loop.json 을 쓴다. 틱은 돌지 않는다.
//   잠금을 다른 루프가 쥐었으면 종료 코드 4 로 끝난 것으로 둔다. 자식을 띄울 때 받은 환경은 spawnedEnv 에 남는다.
//   holdStart 를 켜면 자식이 시작을 미루고 releaseStart() 까지 기다린다. 두 --start 의 경합을 본다.
// TERM 을 받은 루프 자식은 죽고, 실제 루프의 exit 처리기처럼 자기 pid 가 든 잠금만 지운다. ignoreTerm 이면 신호를 무시한다.

import { setImmediate as nextTurn } from "node:timers/promises"
import { lockFile } from "../../scripts/lib/coordinator/loop.ts"
import { withPidTable } from "../../scripts/lib/process.ts"
import type { RunResult } from "../../scripts/lib/proc.ts"
import { releaseLock } from "../../scripts/lib/coordinator/loop-lock.ts"
import { openLoopAs, withLoopSpawner } from "../../scripts/loop/lifecycle.ts"
import type { SpawnedLoop } from "../../scripts/loop/lifecycle.ts"
import type { Context } from "../../scripts/loop/steps/context.ts"

type Entry = { command: string; alive: boolean; repo?: string; ignoreTerm?: boolean; signals: string[] }

const done = (code: number, stdout = "", stderr = ""): RunResult => ({ code, stdout, stderr, timedOut: false })

export class LoopWorld {
  readonly entries = new Map<number, Entry>()
  // --start 가 띄운 자식의 pid 와 받은 환경
  readonly spawnedEnv: { pid: number; env: NodeJS.ProcessEnv }[] = []
  failPs = false
  private next = 900_000_000
  private gate: Promise<void> | null = null
  private open: (() => void) | null = null

  private add(command: string, extra: Partial<Entry> = {}): number {
    const pid = this.next++
    this.entries.set(pid, { command, alive: true, signals: [], ...extra })
    return pid
  }

  loopProcess(): number {
    return this.add("node orch-loop.ts --foreground")
  }

  otherProcess(): number {
    return this.add("sleep 60")
  }

  // 다음 --start 자식들이 releaseStart() 까지 시작을 미룬다
  holdStart(): void {
    this.gate = new Promise((resolve) => (this.open = resolve))
  }

  releaseStart(): void {
    this.open?.()
    this.gate = null
  }

  isAlive(pid: number): boolean {
    const entry = this.entries.get(pid)
    if (entry) return entry.alive
    // 표에 없는 pid 는 실제로 본다. 이 프로세스와 그 부모(틱의 부모 확인)가 살아 있고, 999999 같은 pid 는 죽었다
    try {
      process.kill(pid, 0)
      return true
    } catch (e) {
      return (e as NodeJS.ErrnoException).code === "EPERM"
    }
  }

  kill(pid: number): void {
    const entry = this.entries.get(pid)
    if (entry) entry.alive = false
  }

  signals(pid: number): string[] {
    return this.entries.get(pid)?.signals ?? []
  }

  // ps 의 답. `-p <pid>` 는 그 pid 의 -o 칸(pid, ppid, lstart, command)을, -p 가 없으면 살아 있는 표 전부를 낸다.
  // 이 프로세스의 부모는 실제 부모, 표의 프로세스의 부모는 이 프로세스다. 시작 시각은 고정 값이다
  ps(args: string[]): RunResult {
    if (this.failPs) return done(1, "", "ps: 실패\n")
    const fields = args.flatMap((arg, i) => (/^-\w*o$/.test(args[i - 1] ?? "") ? arg.split(",").map((f) => f.replace(/=$/, "")) : []))
    const row = (pid: number, command: string, parent: number) =>
      fields.map((f) => (f === "pid" ? String(pid) : f === "ppid" ? String(parent) : f === "lstart" ? "Mon Dec 14 00:00:00 2026" : command)).join(" ")
    const at = args.indexOf("-p")
    if (at >= 0) {
      const pid = Number(args[at + 1])
      if (pid === process.pid) return done(0, `${row(pid, "node orch-loop.ts --foreground", process.ppid)}\n`)
      const entry = this.entries.get(pid)
      if (entry) return entry.alive ? done(0, `${row(pid, entry.command, process.pid)}\n`) : done(1)
      return this.isAlive(pid) ? done(0, `${row(pid, "node", 1)}\n`) : done(1)
    }
    return done(
      0,
      [...this.entries]
        .filter(([, e]) => e.alive)
        .map(([pid, e]) => `${row(pid, e.command, process.pid)}\n`)
        .join(""),
    )
  }

  // 표 안에서 action 을 돈다
  host<T>(action: () => T): T {
    return withPidTable({ signal: (pid, sig) => this.signal(pid, sig) }, () => withLoopSpawner((ctx, env) => this.spawn(ctx, env), action))
  }

  private signal(pid: number, sig: NodeJS.Signals | 0): void {
    if (!this.isAlive(pid)) throw Object.assign(new Error(`kill ESRCH ${pid}`), { code: "ESRCH" })
    if (sig === 0 || pid === process.pid) return
    const entry = this.entries.get(pid)!
    entry.signals.push(sig)
    if (entry.ignoreTerm && sig === "SIGTERM") return
    entry.alive = false
    if (entry.repo) releaseLock(lockFile(entry.repo), pid)
  }

  private spawn(ctx: Context, env: NodeJS.ProcessEnv): SpawnedLoop {
    const pid = this.add("node orch-loop.ts --foreground", { repo: ctx.repo })
    this.spawnedEnv.push({ pid, env })
    const spawned: SpawnedLoop = { pid, exited: null, failed: null }
    const gate = this.gate
    // 실제 자식처럼 --start 가 등록 잠금을 놓은 뒤에 시작한다
    void (async () => {
      await nextTurn()
      if (gate) await gate
      try {
        const holder = await openLoopAs(ctx, pid, { ...env })
        if (holder !== null) {
          this.kill(pid)
          spawned.exited = 4
        }
      } catch {
        // 실제 자식이 잡지 않은 예외로 끝난 것과 같다
        this.kill(pid)
        spawned.exited = 1
      }
    })()
    return spawned
  }
}
