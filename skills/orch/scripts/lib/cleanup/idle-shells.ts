// 워크트리를 붙잡은 것이 Orca 기본 셸뿐인지 판정하는 한 벌이다.
//
// Orca 는 워크트리를 화면에서 열 때 에이전트 없는 셸 터미널(「Terminal 1」, `zsh -l`)을 띄운다. 코디네이터가 끝난 worker 터미널을
// 닫았을 때도 그 탭에 같은 셸을 다시 연다. 이 셸이 워크트리를 작업 디렉터리로 쥐고 있으면 `git worktree remove` 앞의 점유 확인이
// 거부한다. 어느 dispatch 의 것도 아니어서 cleanup-sweep.ts 의 남은 프로세스 끄기도 건너뛰었다(2026-11-04 ai-analysis).
//
// 사용처: cleanup-sweep.ts(끝난 워크트리의 남은 셸), remove-worktree.ts(점유 프로세스 대기 전),
//         launch-worker.ts(--worktree 로 띄우기 전 남은 터미널 검사 앞).
//
// 셸이 끝난 탭: 컴퓨터를 재부팅하면 Orca 는 프로그램 없는 탭을 목록에 남긴다(2026-12-28 에 터미널 41개 가운데 17개). 셸이 없으므로 쥔 프로세스와 비교하지 않고 닫는다.
// 끝났는지는 terminalExited 하나로 정한다. 연결만 끊긴 셸은 살아 있을 수 있어 끝난 탭이 아니다.
//
// 판정(idleShellVerdict, 위에서부터 처음 걸린 것이 남길 이유다. 4 부터는 끝난 탭을 뺀 터미널을 센다):
//     1  그 경로의 Orca 터미널이 없다                                   남긴다. 닫을 터미널이 없다
//     2  그 경로의 터미널 가운데 agentIdentity 가 있는 것이 있다          남긴다. 에이전트 터미널이다
//     3  그 경로의 터미널 가운데 claimed 에 든 것이 있다                  남긴다. 살아 있는 worker 나 다른 Run 의 터미널이다
//     4  그 경로를 작업 디렉터리로 쓰는 프로세스를 읽지 못했다             남긴다
//     5  끝난 탭뿐이고 그 경로를 쓰는 프로세스가 없다                      탭을 닫는다
//     6  끝난 탭뿐인데 그 경로를 쓰는 프로세스가 있다                      남긴다. Orca 밖의 것이다
//     7  그 경로를 작업 디렉터리로 쓰는 프로세스가 없다                    남긴다. 연결만 끊겼거나 작업 폴더를 옮긴 셸이다
//     8  그 프로세스 가운데 로그인 셸(argv[0] 이 `-zsh`, `-/bin/zsh` 꼴)이 아니거나 자식이 있는 것이 있다
//                                                                      남긴다. 무언가 돌고 있다
//     9  셸 수가 터미널 수보다 적다                                     남긴다. 작업 폴더를 옮긴 터미널이 있다
//     그 밖                                                            그 경로의 터미널을 끝난 탭까지 모두 닫는다
//     남길 이유에는 막은 터미널의 handle 과 할 일을 적는다.
//     고른 터미널은 closeRechecked 로만 닫는다. 끝난 탭이 있으면 하나씩 닫기 바로 앞에서 목록을 다시 읽는다.
//     경로는 터미널의 worktreePath 와 글자 그대로 비교한다. `orca terminal list` 가 워크트리 경로를 그대로 준다.
//
// 끝난 worker 의 터미널은 endedShellVerdict 가 worker 행으로 먼저 고르고, 위의 판정은 닫기 직전에 한다(cleanup/steps/ended-shells.ts).
//
// idleShellVerdict 는 조회하지 않는다. 터미널은 orcaTerminals, 프로세스는 holderRows 로 읽어 넘긴다.

import { basename } from "node:path"
import { orcaJson } from "../orca.ts"
import { run } from "../proc.ts"
import { heldDispatches, isFinished, isLive } from "../worker/worker-state.ts"
import { rowHandles, workerWorktree, type WorkerRow } from "./ownership.ts"
import { isObject, objectOr } from "../../core/json.ts"

export type ShellTerminal = Record<string, unknown>
// 그 경로를 작업 디렉터리로 쓰는 프로세스. command 는 `ps -o command=` 의 값이다.
// unread 는 프로세스를 읽지 못했다는 표시다. 빈 목록으로 주면 쓰는 프로세스가 없는 것과 구분되지 않는다
export type Holder = { pid: string; command: string; hasChildren: boolean; loginParent?: string; unread?: true }
// exited 는 close 가운데 셸이 끝난 탭이다
export type Closing = { close: string[]; exited: string[] }
export type IdleShellVerdict = Closing | { keep: string }

export const SHELLS: ReadonlySet<string> = new Set(["sh", "bash", "zsh", "fish", "dash", "ksh"])

function given(value: unknown): boolean {
  return value !== undefined && value !== null && value !== "" && value !== false
}

// 로그인 셸이면 true. 로그인 셸은 argv[0] 이 `-` 로 시작한다(`-/bin/zsh`, `-zsh`)
export function loginShell(command: string): boolean {
  const argv0 = command.trim().split(/\s+/)[0] ?? ""
  return argv0.startsWith("-") && SHELLS.has(basename(argv0.slice(1)))
}

// 셸이 끝난 것이 확인된 터미널. Orca 는 셸이 끝난 터미널도 목록에 낸다.
// 연결만 끊긴 것(connected 가 false)은 셸이 살아 있을 수 있어 끝난 것으로 보지 않는다. 다른 곳의 판정(sessions.ts 의 openTerminals)은 둘을 함께 닫힌 것으로 본다
export function terminalExited(terminal: ShellTerminal): boolean {
  if (terminal.connected === true) return false
  return [terminal.status, terminal.verdict, objectOr(terminal.liveness).verdict].includes("exited")
}

// 닫아도 되는 끝난 탭. 에이전트 터미널은 셸이 끝났어도 남긴다
export function exitedTab(terminal: ShellTerminal): boolean {
  return terminalExited(terminal) && !given(terminal.agentIdentity)
}

// 터미널이 막았을 때 적는 할 일
export function closeHint(handles: readonly unknown[]): string {
  return `다 쓴 터미널이면 \`orca terminal close --terminal ${handles.length === 1 ? String(handles[0]) : "<터미널>"}\` 로 닫는다`
}

export function protectedShellReason(terminals: readonly ShellTerminal[], claimed?: ReadonlySet<unknown>): string | null {
  const agent = terminals.find((t) => given(t.agentIdentity))
  if (agent) return `에이전트 터미널 ${String(agent.handle)}. ${closeHint([agent.handle])}`
  const worker = terminals.find((t) => claimed?.has(t.handle))
  return worker ? `worker 터미널 ${String(worker.handle)}. 그 worker 가 끝나면 닫을 수 있다` : null
}

// 머리 주석의 판정. claimed 는 닫으면 안 되는 터미널 handle(살아 있는 worker, 다른 Run 의 worker)이다
export function idleShellVerdict(input: { path: string; terminals: readonly ShellTerminal[]; holders: readonly Holder[]; claimed?: ReadonlySet<unknown> }): IdleShellVerdict {
  const here = input.terminals.filter((t) => t.worktreePath === input.path && typeof t.handle === "string" && t.handle)
  if (here.length === 0) return { keep: "그 경로에 Orca 터미널이 없다" }
  const protectedReason = protectedShellReason(here, input.claimed)
  if (protectedReason) return { keep: protectedReason }
  if (input.holders.some((h) => h.unread)) return { keep: "그 경로를 쓰는 프로세스를 읽지 못했다" }
  const all = here.map((t) => String(t.handle))
  const exited = here.filter(terminalExited).map((t) => String(t.handle))
  const open = all.filter((handle) => !exited.includes(handle))
  if (open.length === 0) {
    if (input.holders.length === 0) return { close: all, exited }
    return { keep: `Orca 터미널 ${all.join(", ")} 은 셸이 끝난 탭인데 다른 프로세스가 그 경로를 쓴다(pid ${input.holders.map((h) => h.pid).join(", ")}). 그 프로세스를 끝낸다` }
  }
  const blocked = `(터미널 ${open.join(", ")}). ${closeHint(open)}`
  if (input.holders.length === 0) return { keep: `터미널의 셸이 그 경로에서 보이지 않는다. 연결만 끊겼거나 작업 폴더를 옮긴 셸일 수 있다${blocked}` }
  const busy = input.holders.find((h) => !loginShell(h.command) || h.hasChildren)
  if (busy) {
    const name = basename((busy.command.trim().split(/\s+/)[0] ?? "").replace(/^-+/, ""))
    return { keep: `${busy.hasChildren && loginShell(busy.command) ? `자식이 있는 셸 ${busy.pid}` : `셸이 아닌 프로세스 ${busy.pid} ${name}`}${blocked}` }
  }
  if (input.holders.length < open.length) return { keep: `셸 수가 터미널 수보다 적다. 작업 폴더를 옮긴 터미널이 있다${blocked}` }
  return { close: all, exited }
}

// 판정이 고른 터미널을 하나씩 닫고, 다 닫지 못했으면 워크트리를 남길 이유를 낸다. 부르는 쪽이 다시 확인을 빠뜨리지 않게 여기서 함께 한다.
// 끝난 탭이 있으면 하나를 닫을 때마다 바로 앞에서 목록을 다시 읽는다. 아직 닫지 않은 끝난 탭의 셸이 다시 열렸거나 목록을 읽지 못하면 거기서 멈춘다.
// 그사이 사라진 터미널은 건너뛴다. 한계: 목록을 읽고 닫기 요청이 실행되기까지의 순간에 다시 열린 셸은 막지 못한다
export function closeRechecked(verdict: Closing, close: (handle: string) => void, read: () => ShellTerminal[] | null = orcaTerminals): string | null {
  const exited = new Set(verdict.exited)
  for (const handle of verdict.close) {
    if (verdict.exited.length) {
      const listed = read()
      if (listed === null) return "터미널 목록 조회 실패"
      const now = new Map(listed.map((t) => [t.handle, t] as const))
      const revived = [...exited].filter((one) => now.has(one) && !exitedTab(now.get(one)!))
      if (revived.length) return `확인하는 사이 끝난 탭에서 셸이 다시 열렸다(터미널 ${revived.join(", ")}). ${closeHint(revived)}`
      exited.delete(handle)
      if (!now.has(handle)) continue
    }
    close(handle)
  }
  return null
}

// orch 가 띄운 worker 의 터미널을 닫아도 되는지 worker 행으로 본다. launched 는 그 터미널로 띄운 기록이 있는 dispatch 다.
// 닫아도 되면 그 터미널을 쓴 dispatch 를 돌려준다. 부르는 쪽이 그 dispatch 들이 끝난 시각을 마저 본다.
// 끝난 터미널에 사람이 입력하면 Orca 가 소유를 user_owned 로 바꾼다. owned 이고 남긴 이유가 없는 것만 입력이 없었다고 본다.
// external, released 와 값이 없는 것은 입력을 알 수 없어 남긴다
export function endedShellVerdict(input: { path: string; handle: string; launched: ReadonlySet<string>; rows: readonly WorkerRow[] }): { dispatches: string[] } | { keep: string } {
  const { path, handle, launched } = input
  const rows = input.rows.filter((row) => rowHandles(row).has(handle) || workerWorktree(row) === path)
  const ids = (some: readonly WorkerRow[]) => some.map((row) => String(row.dispatchId ?? "?"))
  const live = rows.filter(isLive)
  if (live.length) return { keep: `살아 있는 dispatch (${ids(live).join(", ")})` }
  const held = heldDispatches([...rows])
  if (held.length) return { keep: `끊긴 dispatch 를 이어 갈 수 있다 (${held.map((one) => one.dispatch).join(", ")})` }
  const used = rows.filter((row) => rowHandles(row).has(handle))
  if (!ids(used).some((id) => launched.has(id))) return { keep: "이 터미널로 띄운 dispatch 를 worker 목록에서 찾지 못했다" }
  const open = used.filter((row) => !isFinished(row))
  if (open.length) return { keep: `끝났는지 모르는 dispatch (${ids(open).join(", ")})` }
  for (const row of used) {
    const { ownershipState, retainedReason } = objectOr(row.resource)
    if (ownershipState !== "owned" || given(retainedReason)) return { keep: `사람이 입력하지 않았는지 알 수 없다 (${[ownershipState, retainedReason].filter(given).join(", ") || "소유 상태 없음"})` }
  }
  return { dispatches: ids(used) }
}

// pid 마다 명령과 자식 유무. ps 를 읽지 못하면 null 이다. 목록에 없는 pid(그사이 끝났다)는 뺀다
export function holderRows(pids: readonly string[]): Holder[] | null {
  const rows = shellProcessRows()
  return rows && holdersFromRows(pids, rows)
}

export function shellProcessRows(): Map<string, [string, string]> | null {
  const done = run(["ps", "-axo", "pid=,ppid=,command="])
  if (done.code !== 0) return null
  const rows = new Map<string, [string, string]>()
  for (const line of done.stdout.split("\n")) {
    if (!line.trim()) continue
    const m = /^\s*(\d+)\s+(\d+)(?:\s+(.*))?$/.exec(line)
    if (!m || rows.has(m[1])) return null
    rows.set(m[1], [m[2], m[3] ?? ""])
  }
  return rows
}

// 다른 폴더에서 일하는 자식도 세야 하므로 점유 PID 로 좁히기 전에 전체 프로세스를 본다.
export function holdersFromRows(pids: readonly string[], rows: ReadonlyMap<string, [string, string]>): Holder[] {
  const children = new Map<string, number>()
  for (const [parent] of rows.values()) children.set(parent, (children.get(parent) ?? 0) + 1)
  const holders: Holder[] = []
  for (const pid of pids) {
    const row = rows.get(pid)
    if (!row) continue
    const [parent, command] = row
    const holder: Holder = { pid, command, hasChildren: children.has(pid) }
    if (children.get(parent) === 1 && rows.get(parent)?.[1].split(/\s+/)[0] === "/usr/bin/login") holder.loginParent = parent
    holders.push(holder)
  }
  return holders
}

// `orca terminal list` 의 터미널. 읽지 못하거나 목록이 잘렸으면 null 이다
export function orcaTerminals(): ShellTerminal[] | null {
  const done = orcaJson<{ terminals?: unknown; truncated?: unknown }>(["terminal", "list", "--limit", "10000"])
  if (!done.ok || typeof done.data !== "object" || done.data === null || !Array.isArray(done.data.terminals) || done.data.truncated === true) return null
  return done.data.terminals.filter((t): t is ShellTerminal => typeof t === "object" && t !== null && !Array.isArray(t))
}

// 진단의 sessionId 는 터미널 목록의 ptyId 와 같다. 진단이 주는 PID 를 실제 점유 PID 와 대조한다.
export function orcaPtyProcesses(): Map<string, string | null> | null {
  const got = orcaJson<{ worktrees?: unknown; truncated?: unknown }>(["diagnostics", "memory"])
  if (!got.ok || !Array.isArray(got.data?.worktrees) || got.data.truncated === true) return null
  const pids = new Map<string, string | null>()
  for (const row of got.data.worktrees) {
    if (!isObject(row) || !Array.isArray(row.sessions)) return null
    for (const session of row.sessions) {
      if (!isObject(session) || typeof session.sessionId !== "string" || !session.sessionId) return null
      const { sessionId, pid } = session
      if (pids.has(sessionId)) return null
      pids.set(sessionId, typeof pid === "number" && Number.isSafeInteger(pid) && pid > 0 ? String(pid) : null)
    }
  }
  return pids
}

export function changedShell(before: ShellTerminal, after: ShellTerminal): boolean {
  return before.ptyId !== after.ptyId || before.incarnationId !== after.incarnationId || before.lastOutputAt !== after.lastOutputAt
}

export function ptyKeepReason(
  terminals: readonly ShellTerminal[],
  holders: readonly Holder[],
  pids: ReadonlyMap<string, string | null> | null,
  listed: readonly ShellTerminal[] = terminals,
): string | null {
  const seen = new Set<string>()
  for (const terminal of terminals) {
    if (terminalExited(terminal)) continue
    const pid = typeof terminal.ptyId === "string" && terminal.ptyId ? pids?.get(terminal.ptyId) : null
    const matches = pid ? holders.filter((one) => one.pid === pid || one.loginParent === pid) : []
    const holder = matches[0]
    const unproven = `터미널 ${String(terminal.handle)} 의 빈 로그인 셸이 이 워크트리를 쓰는지 확인하지 못했다`
    if (listed.filter((other) => !terminalExited(other) && (other.handle === terminal.handle || other.ptyId === terminal.ptyId)).length !== 1) return unproven
    if (!pids || matches.length !== 1 || !holder || seen.has(holder.pid) || holder.unread || !loginShell(holder.command) || holder.hasChildren) return unproven
    // 다른 세션이 같은 셸을 부모 PID 또는 셸 PID 로 가리켜도 일대일이 아니다.
    for (const [session, other] of pids) {
      if (session !== terminal.ptyId && (other === holder.pid || other === holder.loginParent)) return unproven
    }
    seen.add(holder.pid)
  }
  return null
}

export { closeTerminal } from "../orca.ts"
