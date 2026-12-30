// 상주 부모 하나에 확인 자식 하나만 둔다. 틱을 닫아도 이미 보낸 명령의 응답 연결은 남긴다.
import type { ChildProcess } from "node:child_process"
import { listen, startGate, type Request } from "../lib/launch/start-channel.ts"
import type { RunOptions, RunResult } from "../lib/proc.ts"
import { log, oneLine, relay, type Prs } from "./steps/shared.ts"
import { launchWaitRoot } from "../lib/launch/launch-queue.ts"

export const CHECK = "ORCH_LAUNCH_CHECK"
type Snapshot = { tick: string; repo: string; root?: string; branches: string[] | null }

export function publishPrs(repo: string, prs: Prs) {
  const tick = process.env.ORCH_START_TICK
  if (!tick || !process.connected || !process.send) return
  const snapshot: Snapshot = { tick, repo, root: launchWaitRoot(repo), branches: prs.ok ? prs.mine.map((pr) => pr.branch) : null }
  process.send(snapshot, (error) => {
    if (error) log("LAUNCH-WAIT-ERROR " + oneLine(error))
  })
}

export function snapshotOf(value: unknown, tick: string, repo: string): Snapshot | undefined {
  if (!value || typeof value !== "object") return
  const s = value as Snapshot
  if (s.tick !== tick || s.repo !== repo || (s.root !== undefined && typeof s.root !== "string")) return
  if (s.branches === null || (Array.isArray(s.branches) && s.branches.every((b) => typeof b === "string"))) return s
}

export function overlapChecks(start: (request: Request, ms: number, signal: AbortSignal) => Promise<RunResult>) {
  // 일반 틱 종료에는 두고, 인계와 루프 종료에서만 이 부모가 보낸 그룹을 끊는다.
  const pending = new Map<AbortController, Promise<RunResult>>()
  const track = (launch: (signal: AbortSignal) => Promise<RunResult>) => {
    const control = new AbortController()
    const task = launch(control.signal).finally(() => pending.delete(control))
    pending.set(control, task)
    return task
  }
  const execute = (request: Request, ms: number) => track((signal) => start(request, ms, signal))
  let closeTick: (() => void) | undefined
  const stop = async () => {
    closeTick?.()
    for (const control of pending.keys()) control.abort()
    await Promise.allSettled(pending.values())
  }
  let busy = false
  let pid: number | undefined
  function begin(tick: string, repo: string, intervalMs: number, owns: () => boolean, run: (opts: RunOptions) => Promise<RunResult>) {
    let open = true
    let snapshot: Snapshot | undefined
    let timer: NodeJS.Timeout | undefined
    const active = () => open && owns()
    const end = startGate(tick, active, execute)
    const close = () => {
      open = false
      clearInterval(timer)
      end.close()
    }
    closeTick = close
    const check = async () => {
      if (!open || busy || !snapshot) return
      busy = true
      const gate = startGate(tick, active, execute, Date.now, true)
      try {
        if (!active()) return
        const result = await track((signal) =>
          run({
            signal,
            env: { [CHECK]: "1", ORCH_START_TICK: tick },
            input: JSON.stringify(snapshot),
            spawned: (child) => {
              pid = child
            },
            ipc: (child) => listen(child, gate.accept, gate.close),
          }),
        )
        relay(result)
        if (result.code !== 0 && !result.stderr.trim() && !/^LAUNCH-WAIT-ERROR .+/m.test(result.stdout)) log("LAUNCH-WAIT-ERROR " + result.code)
      } catch (error) {
        log("LAUNCH-WAIT-ERROR " + oneLine(error))
      } finally {
        gate.close()
        busy = false
        pid = undefined
      }
    }
    const connect = (child: ChildProcess) => {
      listen(child, end.accept, close)
      if (intervalMs <= 0) return
      child.on("message", (msg) => {
        if (open) snapshot ??= snapshotOf(msg, tick, repo)
      })
      timer = setInterval(() => void check(), intervalMs)
    }
    return { connect, close }
  }
  return { begin, stop, pid: () => pid }
}
