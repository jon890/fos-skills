// 틱과 재실행 자식의 전용 연결. 수동 실행만 직접 호출한다.
// 요청을 보낸 뒤 연결이 끊기면 접수 여부를 모르므로 미전송과 구별한다.
import type { ChildProcess } from "node:child_process"
import { randomUUID } from "node:crypto"
import { AsyncLocalStorage } from "node:async_hooks"
import type { CodexJob } from "../cloud/codex-run.ts"
import { orcaBin, orcaJson, withFull, terminalResult } from "../orca.ts"
import { runAsync, type RunResult } from "../proc.ts"

export const CHANNEL = "ORCH_START_CHANNEL"
export const UNSENT = "LAUNCH-NOT-SENT"
export const UNCERTAIN = "LAUNCH-UNCERTAIN"
export const RETRY_TIMEOUT_MS = 60 * 60_000
export type OpenSnapshot = { count: number; branches: string[] } | null
export type Ticket = { open?: OpenSnapshot; tick: string; repo: string; root?: string; id: string; cloudReturned?: boolean; until: number }
type Command = { kind: "worker" | "terminal"; args: string[]; timeoutMs: number } | { kind: "codex"; job: CodexJob }
export type Request = Ticket & { attempt: number; command: Command; cwd: string; env: NodeJS.ProcessEnv }
export type Reply = RunResult | "unsent" | "unknown"
const incoming = process.env[CHANNEL]
delete process.env[CHANNEL]
const ticket: Ticket | undefined = incoming ? JSON.parse(incoming) : undefined
const scope = new AsyncLocalStorage<Ticket>()
export const currentTicket = () => scope.getStore() ?? ticket
export const withTicket = <T>(value: Ticket, action: () => T) => scope.run(value, action)

// 겹친 확인의 저장소 순회와 클라우드, 일반 재실행이 같은 전송 여부를 본다.
const single = new AsyncLocalStorage<{ sent: boolean }>()
export const withSingleStart = <T>(action: () => T) => single.run({ sent: false }, action)
export const singleStarted = () => single.getStore()?.sent === true
export const checkingSingle = () => single.getStore() !== undefined

export function sendUp(request: Request, parent: Pick<NodeJS.Process, "connected" | "send" | "on" | "off" | "once"> = process): Promise<Reply> {
  const check = single.getStore()
  if (check) check.sent = true
  if (!parent.connected || !parent.send) return Promise.resolve("unsent")
  const key = randomUUID()
  return new Promise((resolve) => {
    const finish = (reply: Reply) => {
      parent.off("disconnect", lost)
      parent.off("message", receive)
      resolve(reply)
    }
    const lost = () => finish("unknown")
    const receive = (msg: any) => {
      if (msg?.key === key) finish(msg.reply)
    }
    parent.on("message", receive)
    parent.once("disconnect", lost)
    try {
      parent.send!({ key, request }, (error) => {
        if (error) lost()
      })
    } catch {
      lost()
    }
  })
}

export function listen(child: ChildProcess, handle: (request: Request) => Promise<Reply>, close: () => void) {
  child.once("exit", close)
  child.once("error", close)
  child.once("disconnect", close)
  child.on("message", async (msg: any) => {
    if (typeof msg?.key !== "string" || !msg.request) return
    let reply: Reply = "unknown"
    try {
      reply = await handle(msg.request)
    } catch {
      /* 전송을 배제할 수 없다 */
    }
    if (child.connected)
      child.send({ key: msg.key, reply }, (error) => {
        if (error && child.connected) child.disconnect()
      })
  })
}

export function startGate(tick: string, owns: () => boolean, execute: (r: Request, ms: number) => Promise<RunResult>, now = Date.now, one = false) {
  let selected: string | undefined
  let open = true
  const sent = new Map<string, Promise<Reply>>()
  const rejected = new Set<string>()
  const firstKind = new Map<string, Command["kind"]>()
  const refused = new Set<string>()
  const opened = new Set<string>()
  const accept = (r: Request): Promise<Reply> => {
    if (r.tick !== tick) return Promise.resolve("unsent")
    const cmd = r.command
    const row = JSON.stringify([r.repo, r.root, r.id])
    const first = JSON.stringify([row, cmd.kind, 1])
    const key = JSON.stringify([row, cmd.kind, r.attempt])
    const previous = sent.get(key)
    if (previous) return previous
    if (one && selected !== undefined && (selected !== row || r.attempt !== 2)) return Promise.resolve("unsent")
    // 터미널 생성 뒤 세션 없이 닫힌 경우에는 대기열에서 확인한 복귀 표시까지 필요하다.
    const prior = firstKind.get(row)
    if (prior && prior !== cmd.kind && !(cmd.kind === "worker" && (refused.has(row) || (opened.has(row) && r.cloudReturned)))) return Promise.resolve("unknown")
    if (!open || !owns() || (r.attempt !== 1 && !(r.attempt === 2 && cmd.kind === "worker" && rejected.has(first)))) return Promise.resolve("unsent")
    const left = r.until - now()
    if (!(left > 0)) return Promise.resolve("unsent")
    // 판정부터 spawn까지 await를 두지 않는다. 동기 예외도 다시 보내지 않는다.
    selected = row
    if (!prior) firstKind.set(row, cmd.kind)
    sent.set(key, Promise.resolve("unknown"))
    const result = execute(r, Math.min(left, cmd.kind === "codex" ? left : cmd.timeoutMs))
      .then((reply): Reply => {
        if (cmd.kind !== "worker") {
          if (!reply.timedOut && reply.code < 128) {
            if (cmd.kind === "terminal") {
              const result = terminalResult(cmd.args, reply)
              if (result.ok) opened.add(row)
              else if (result.rejected) refused.add(row)
            } else if (reply.code === 1) refused.add(row)
          }
          return reply
        }
        if (reply.code === 0) return reply
        if (reply.timedOut || reply.code >= 128) return "unknown"
        // 전송 오류를 START-FAIL로 쓰면 대기열이 확정 거절로 읽는다.
        const parsed = JSON.parse(reply.stdout)
        const error = parsed?.error ?? parsed?.result?.error
        const raw = typeof error === "string" ? error : error?.code
        const code = typeof raw === "string" ? raw.trim() : ""
        const stage = parsed?.failedStage ?? parsed?.result?.failedStage
        if (code === "agent_session_operation_unknown" || (!code && !(typeof stage === "string" && stage.trim()))) return "unknown"
        if (r.attempt === 1 && code === "selector_not_found") rejected.add(key)
        return reply
      })
      .catch(() => "unknown" as const)
    sent.set(key, result)
    return result
  }
  return {
    accept,
    close: () => {
      open = false
    },
  }
}

export function executeStart(r: Request, timeoutMs: number, codex: (job: CodexJob, env: NodeJS.ProcessEnv) => Promise<boolean>, signal?: AbortSignal): Promise<RunResult> {
  const cmd = r.command
  const env: NodeJS.ProcessEnv = { ...r.env }
  for (const name of Object.keys(process.env)) if (!(name in env)) env[name] = undefined
  if (cmd.kind === "codex") return codex(cmd.job, env).then((ok) => ({ code: ok ? 0 : 1, stdout: "", stderr: "", timedOut: false }))
  const [group, action] = cmd.args
  if (!(cmd.kind === "worker" ? group === "orchestration" && action === "worker-start" : group === "terminal" && action === "create")) throw new Error("시작 명령이 아니다")
  return runAsync([r.env.ORCA || orcaBin(), ...withFull(cmd.args)], { cwd: r.cwd, env, timeoutMs, group: true, signal })
}

function commandEnv() {
  const env = { ...process.env }
  delete env.ORCH_START_TICK
  delete env.ORCH_START_HOLD
  delete env.ORCH_OWNER_NOTICE
  return env
}

export function requestStart(command: Command, attempt = 1) {
  const value = currentTicket()
  if (!value) throw new Error("시작 요청의 연결이 없다")
  return sendUp({ ...value, attempt, command, cwd: process.cwd(), env: commandEnv() })
}

export class NotSent extends Error {}

export async function createTerminal<T>(args: string[], timeoutMs = 60_000) {
  if (!currentTicket()) return orcaJson<T>(args, { timeoutMs })
  const answer = await requestStart({ kind: "terminal", args: [...args, "--json"], timeoutMs })
  if (answer === "unsent") throw new NotSent()
  if (answer === "unknown" || answer.timedOut || answer.code >= 128) return { ok: false as const, error: "시작 응답을 확인하지 못했다", rejected: false }
  return terminalResult<T>(args, answer)
}
