// 같은 세션을 도는 다른 터미널 찾기. `orch worker resume` 이 에이전트를 출발시키기 전과, 상주 루프가 이어 띄운 worker 를 살필 때 쓴다.
// 찾기만 한다. 닫거나 연결할지는 부르는 쪽(worker/resume-worker.ts, loop/steps/resume-twins.ts)이 closable 로 정한다.
//
// 찾는 법: Orca 의 terminal list 에는 세션 id 가 없다. 자기 사용자의 프로세스에서 실행 줄이 `claude … --resume <세션>` 이나 `codex resume <세션>` 인 것을 고르고,
//     그 환경의 ORCA_TERMINAL_HANDLE 로 터미널을 안다. 환경 문자열은 대조에만 쓰고 출력하거나 남기지 않는다.
//     터미널의 dispatch 는 worker-list 행에서, 그 dispatch 가 어느 dispatch 의 후속인지(followUpOf)와 터미널 소유(ownershipState, retainedReason)는 worker-show 에서 읽는다.
//     끝난 dispatch 에 후속 지시를 보내면 Orca 가 같은 세션을 새 터미널에서 다시 열고 새 Task 를 만든다. 그 dispatch 의 followUpOf 가 옛 dispatch 다.
// 결과:
//     none      같은 세션을 도는 다른 터미널이 없다
//     found     있다. 세션과 워크트리가 모두 같은 터미널만 담는다
//     unknown   확인하지 못했다. 조회 실패, 워크트리가 다른 터미널, 터미널을 모르는 프로세스, 아직 프로세스가 보이지 않는 후속 dispatch 다. terminals 는 알릴 터미널이다. lookup 이면 조회 실패라 다음에 풀릴 수 있다
// 부하: 루프는 onlyBeside 를 준다. 같은 워크트리에 다른 터미널이 없으면 프로세스를 조회하지 않는다.

import { resolve } from "node:path"
import { classify, screenLines, screenTail } from "../../core/screen.ts"
import type { ScreenState } from "../../core/screen.ts"
import { objectOr } from "../../core/json.ts"
import { real } from "../fs.ts"
import { orcaJson } from "../orca.ts"
import { lostReason, noReceipt } from "../pr/conflicts.ts"
import { run as runCommand } from "../proc.ts"
import { terminalRows } from "../worker/sessions.ts"
import { LIVE_DISPATCH, workerRows } from "../worker/workers.ts"
import { sendToWorker } from "../../worker/send-to-worker.ts"
import { allLaunches, saveUndelivered } from "./launched.ts"
import type { Undelivered } from "./launched-workers.schema.ts"

type Json = Record<string, unknown>
const SEND_TIMEOUT_MS = 45_000
// worker-stop 이 끝나지 않은 worker 의 상태
const STOPPING_WORKER = new Set(["stopping", "stop_unknown"])

export type Twin = { terminal: string; dispatch: string | null; task: string | null; followUpOf: string | null; ownership: string | null; pinned: boolean; state: ScreenState }
export type TwinCheck = { kind: "none" } | { kind: "found"; twins: Twin[] } | { kind: "unknown"; reason: string; terminals: string[]; lookup: boolean }

export type TwinQuery = {
  session: string
  worktree: string
  run: string
  // 이 세션을 이어받는 dispatch. 이 dispatch 의 후속만 Orca 가 되살린 것으로 본다
  from: string
  // 세션을 돌아도 되는 터미널(옛 터미널, 새 터미널)
  mine: string[]
  // 루프용. 같은 워크트리에 다른 터미널이 없으면 바로 none 이다. mine 이 정말 이 세션을 도는지도 확인한다
  onlyBeside?: boolean
  // 이미 읽은 worker 행과 터미널 목록. 없으면 읽는다
  rows?: Json[]
  terminals?: Json[]
}

const text = (value: unknown): string => (typeof value === "string" ? value : "")
const escape = (value: string): string => value.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")
const open = (t: Json): boolean => t.connected !== false && t.status !== "exited"

// 그 세션을 도는 프로세스의 터미널 handle. 환경에 handle 이 없으면 빈 글이다. 프로세스를 조회하지 못하면 null
export function sessionTerminals(session: string): Set<string> | null {
  const uid = typeof process.getuid === "function" ? String(process.getuid()) : null
  if (!uid) return null
  const listed = runCommand(["ps", "-E", "-U", uid, "-o", "pid=,command="])
  if (listed.code !== 0) return null
  const resumed = new RegExp(`\\s(?:--resume[ =]|-r |resume )['"]?${escape(session)}['"]?(?=\\s|$)`)
  const found = new Set<string>()
  for (const line of listed.stdout.split("\n")) {
    const command = /^\s*\d+\s+(.*)$/.exec(line)?.[1] ?? ""
    if (/^(?:\S*\/)?(?:claude|codex)\s/.test(command) && resumed.test(command)) found.add(/\sORCA_TERMINAL_HANDLE=([\w-]+)(?=\s|$)/.exec(command)?.[1] ?? "")
  }
  return found
}

function worktreeOf(row: Json): string {
  const id = text(objectOr(row.resource).worktreeId)
  const at = id.indexOf("::")
  return at >= 0 ? real(resolve(id.slice(at + 2))) : ""
}

function screenState(handle: string): ScreenState {
  const got = orcaJson<Json>(["terminal", "read", "--terminal", handle, "--screen", "--limit", "40"])
  return got.ok ? classify(screenTail(screenLines(got.data), 20)) : "unknown"
}

export function findTwins(query: TwinQuery): TwinCheck {
  const { session, from, mine } = query
  const worktree = real(resolve(query.worktree))
  const unknown = (reason: string, terminals: string[] = []): TwinCheck => ({ kind: "unknown", reason, terminals, lookup: false })
  const unread = (reason: string, terminals: string[] = []): TwinCheck => ({ kind: "unknown", reason, terminals, lookup: true })
  let terminals: Json[]
  try {
    terminals = (query.terminals ?? terminalRows()).filter(open)
  } catch (error) {
    return unread(`터미널 목록을 읽지 못했다: ${(error as Error).message}`)
  }
  const beside = terminals.filter((t) => text(t.worktreePath) && real(resolve(text(t.worktreePath))) === worktree && !mine.includes(text(t.handle)))
  if (query.onlyBeside && beside.length === 0) return { kind: "none" }

  let rows = query.rows
  if (!rows) {
    const listed = workerRows(query.run, undefined, { remember: "live" })
    if (!listed.ok)
      return unread(
        `worker 목록을 읽지 못했다: ${listed.error}`,
        beside.map((t) => text(t.handle)),
      )
    rows = listed.rows
  }
  const live = rows.filter((row) => LIVE_DISPATCH.has(text(row.dispatchStatus)) && worktreeOf(row) === worktree && text(row.dispatchId) !== from && !mine.includes(text(row.agentTerminalHandle)))
  const twins = new Map<string, Twin>()
  const followUps: string[] = []
  for (const row of live) {
    const dispatch = text(row.dispatchId)
    const shown = orcaJson<Json>(["orchestration", "worker-show", "--dispatch", dispatch])
    if (!shown.ok) return unread(`dispatch ${dispatch} 를 읽지 못했다: ${shown.error}`, [text(row.agentTerminalHandle)].filter(Boolean))
    const followUpOf = text(objectOr(shown.data.dispatch).followUpOf) || null
    const terminal = text(row.agentTerminalHandle) || text(objectOr(shown.data.worker).agentTerminalHandle)
    if (followUpOf === from) followUps.push(terminal)
    const resource = { ...objectOr(row.resource), ...objectOr(shown.data.terminalResource) }
    const pinned = resource.retainedReason === "user_requested"
    if (terminal) twins.set(terminal, { terminal, dispatch, task: text(row.taskId) || null, followUpOf, ownership: text(resource.ownershipState) || null, pinned, state: "unknown" })
  }

  const running = sessionTerminals(session)
  if (running === null) {
    const agents = beside.filter((t) => t.agentIdentity).map((t) => text(t.handle))
    return agents.length || followUps.length ? unread("프로세스를 조회하지 못해 같은 세션인지 모른다", [...new Set([...agents, ...followUps.filter(Boolean)])]) : { kind: "none" }
  }
  const others = [...running].filter((handle) => !mine.includes(handle))
  const here = new Set(beside.map((t) => text(t.handle)))
  const strange = others.filter((handle) => !here.has(handle))
  if (strange.length) return unknown("같은 세션을 도는 프로세스가 있지만 이 워크트리의 터미널이 아니거나 터미널을 모른다", strange.filter(Boolean))
  const starting = followUps.filter((handle) => !others.includes(handle))
  if (starting.length) return unknown(`${from} 의 후속 dispatch 가 살아 있지만 같은 세션을 도는 프로세스를 확인하지 못했다`, starting.filter(Boolean))
  if (others.length === 0) return { kind: "none" }
  if (query.onlyBeside && !mine.some((handle) => running.has(handle))) return unknown("이어 띄운 터미널이 이 세션을 도는지 확인하지 못했다", others)
  return {
    kind: "found",
    twins: others.map((terminal) => ({ ...(twins.get(terminal) ?? { terminal, dispatch: null, task: null, followUpOf: null, ownership: null, pinned: false }), state: screenState(terminal) })),
  }
}

// Orca 가 옛 dispatch 의 후속으로 되살려 스스로 갖고 있는 터미널인가. 아니면 사용자가 연 터미널일 수 있어 닫거나 옮기지 않는다.
// 사용자가 열어 두기로 한 터미널(pinned)도 소유는 owned 라 따로 뺀다
export function revivedBy(twin: Twin, from: string): twin is Twin & { dispatch: string; task: string } {
  return !!twin.dispatch && !!twin.task && twin.followUpOf === from && twin.ownership === "owned" && !twin.pinned
}

// 끝내라는 명령을 보낸 뒤 그 dispatch 가 지금 어떤가.
//     live     아직 살아 있다
//     ours     worker-stop 이나 worker-abandon 으로 끝났다
//     settled  스스로 끝났다(성공이나 실패). Task 결과가 이미 있으므로 바꾸지 않는다
//     unknown  멈추는 중이거나 멈춘 결과를 모른다. Orca 는 이 동안 dispatch 를 dispatched 로 두고, 나중에 stopped 나 다시 일하는 상태로 바꾼다
export function endOf(dispatch: string): { end: "live" | "ours" | "settled" | "unknown" } | { error: string } {
  const shown = orcaJson<Json>(["orchestration", "worker-show", "--dispatch", dispatch])
  if (!shown.ok) return { error: shown.error }
  const states = [text(objectOr(shown.data.worker).state), text(objectOr(shown.data.dispatch).status)]
  if (states.some((state) => state === "stopped" || state === "abandoned")) return { end: "ours" }
  if (STOPPING_WORKER.has(states[0])) return { end: "unknown" }
  return { end: LIVE_DISPATCH.has(states[1]) ? "live" : "settled" }
}

// 닫거나 옮긴 후속 dispatch 의 Task 를 취소로 끝낸다. 남기면 보드와 worker 수에 두 번 나온다. 실패하면 이유다
export function cancelTask(task: string): string | null {
  const done = orcaJson(["orchestration", "task-update", "--id", task, "--status", "failed", "--result", "cancelled"])
  return done.ok ? null : `후속 Task ${task} 를 취소하지 못했다: ${done.error}`
}

// 지시를 전했다고 확인하지 못한 이유. unsure 면 이미 갔을 수 있어, 알리는 쪽은 그냥 다시 보내라고 하지 않고 worker 화면을 먼저 확인하라고 한다
export type NotForwarded = { why: string; unsure: boolean }

// 이 지시를 이미 보냈지만 갔는지 모른다는 표시. since 없이 notified 만 있는 항목이다.
// 끝났는지 기다리다 알린 항목(loop/steps/resume-twins.ts 의 waitEnding)은 늘 since 를 함께 갖는다
const maybeForwarded = (entry: Undelivered): boolean => entry.notified === true && entry.since === undefined

// from 의 지시를 적어 둔 기록에 위 표시를 남긴다. 쓰지 못해도 결과는 그대로 낸다. 알림은 나가지만 그것도 실패하면 다음 틱이 다시 보낼 수 있다
function markForwarded(repo: string, from: string): void {
  try {
    for (const launch of allLaunches(repo)) {
      const entry = launch.undelivered?.find((one) => one.dispatch === from)
      if (entry) saveUndelivered(repo, launch, { ...entry, since: undefined, notified: true })
    }
  } catch (error) {
    process.stderr.write(`경고: ${from} 의 지시가 갔는지 모른다는 표시를 쓰지 못했다: ${(error as Error).message}\n`)
  }
}

// 닫거나 옮긴 쪽이 받았던 후속 지시서를 남은 worker 에게 보낸다. 보냈으면 null, 아니면 이유다.
// 갔는지 모르면(lib/pr/conflicts.ts 의 lostReason) 기록에 표시한다. 부르는 쪽의 알림이 실패해 다음 틱이 다시 불러도 보내지 않고 이유만 낸다
export async function forwardSpec(repo: string, run: string, to: string, from: string, spec: string | null): Promise<NotForwarded | null> {
  if (!spec) return { why: "지시서 기록이 없다", unsure: false }
  if (allLaunches(repo).some((launch) => launch.undelivered?.some((entry) => entry.dispatch === from && maybeForwarded(entry)))) return { why: "앞서 보낸 결과를 확인하지 못했다", unsure: true }
  const body = `이 대화가 다른 dispatch(${from})로도 열려 있어 그쪽을 끝냈다. 그쪽이 받은 후속 지시서 ${spec} 를 읽고, 워크트리에 남은 변경을 확인한 뒤 이어서 처리한다.`
  const sent = await sendToWorker(["--dispatch", to, "--run", run, "--no-reply", "--body", body], { cwd: repo, timeoutMs: SEND_TIMEOUT_MS })
  if (sent.code === 0) return null
  // 5 는 Orca 가 받아들였지만 새 메시지 id 가 없는 것만 갔는지 모르는 것으로 본다. 끝난 worker 에 보낸 것은 sent 줄 없이 이 5 로 끝난다.
  // 나머지 5 에는 거절이 섞여 있어 지금처럼 다시 보낸다
  const lost = sent.code === 5 && !noReceipt(sent) ? null : lostReason(sent)
  if (!lost) return { why: `종료 코드 ${sent.code}`, unsure: false }
  markForwarded(repo, from)
  return { why: lost, unsure: true }
}

// 사람이 고를 때 보일 줄. 두 터미널의 화면을 보는 명령과 닫는 명령이다
export function chooseCommands(terminals: string[]): string {
  return terminals.map((handle) => `확인 orca terminal read --terminal ${handle} --screen, 닫기 orca terminal close --terminal ${handle}`).join(" / ")
}
