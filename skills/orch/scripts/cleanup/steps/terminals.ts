import type { Args, Log, Pr, Terminal } from "./shared.ts"
import { LookupError, rowHandles, workerWorktree } from "../../lib/cleanup/ownership.ts"
import { REAL_HOST, describe, holderPids, onlyIdleShells } from "./processes.ts"
import { RUN_TIMEOUT_SEC, resourceOf, run, truthy } from "./shared.ts"
import type { WorkerRow } from "../../lib/cleanup/ownership.ts"
import { closeTerminal as closeOrcaTerminal, orcaBin, withFull } from "../../lib/orca.ts"
import { isFinished, isLive } from "../../lib/worker/worker-state.ts"
import { closeRechecked, exitedTab } from "../../lib/cleanup/idle-shells.ts"
import { isObject } from "../../core/json.ts"
import { readLaunch } from "../../lib/launch/launched.ts"
import { realPath } from "../../lib/fs.ts"

// `orca <args> --json` 응답의 result. 실패하거나 result 가 없으면 null 이다.
function orcaResult(args: string[]): unknown {
  const done = run([orcaBin(), ...withFull(args), "--json"])
  if (done.code !== 0) return null
  try {
    const data: unknown = JSON.parse(done.out)
    return isObject(data) && data.ok !== false ? (data.result ?? null) : null
  } catch {
    return null
  }
}

// 다른 Run 의 worker 가 쥔 살아 있는 터미널 handle 집합. 모든 Run 의 worker 를 읽지 못하면 null 이다.
export async function foreignHandles(runId: string, workers: () => Promise<WorkerRow[]>): Promise<Set<unknown> | null> {
  try {
    const handles = new Set<unknown>()
    for (const w of await workers()) {
      if (w.runId !== runId && w.terminalState === "active") for (const h of rowHandles(w)) handles.add(h)
    }
    return handles
  } catch (e) {
    if (e instanceof LookupError) return null
    throw e
  }
}

// 그 경로에서 이 Run 이 닫으면 안 되는 터미널. --run 이 없으면 빈 목록이다.
export function foreignAt(args: Args, mine: WorkerRow[], terminals: Terminal[], path: string): string[] {
  if (!args.run) return []
  const here = terminalsAt(terminals, path)
  if (args.foreign === null) {
    const own = new Set(mine.map((w) => w.agentTerminalHandle))
    return here.filter((h) => !own.has(h))
  }
  const foreign = args.foreign
  return here.filter((h) => foreign.has(h))
}

export function workersAt(workers: WorkerRow[], path: string, terminals: Terminal[] = []): WorkerRow[] {
  const target = realPath(path)
  const handles = new Set<unknown>(terminalsAt(terminals, path))
  return workers.filter((row) => workerWorktree(row) === target || (isLive(row) && [...rowHandles(row)].some((handle) => handles.has(handle))))
}

// 살아 있는 터미널 목록. 조회에 실패하거나 목록이 잘렸으면 null 이다. 잘린 목록은 있는 터미널을 가린다
export function liveTerminals(): Terminal[] | null {
  const result = orcaResult(["terminal", "list", "--limit", "10000"])
  if (!isObject(result) || !Array.isArray(result.terminals) || result.truncated === true) return null
  return result.terminals.filter(isObject)
}

// 터미널이 열린 워크트리의 실제 경로. 모르면 null 이다.
// Orca 는 워크트리를 찾지 못한 터미널에 빈 문자열을 답한다. realPath 는 그것을 지금 폴더로 바꾸므로 먼저 거른다
export function terminalPath(terminal: Terminal): string | null {
  return typeof terminal.worktreePath === "string" && terminal.worktreePath ? realPath(terminal.worktreePath) : null
}

// 그 워크트리에 열린 터미널. 링크를 거친 경로로 연 터미널도 찾게 실제 경로로 비교한다
export function terminalsAt(terminals: Terminal[] | null, path: string): string[] {
  const target = realPath(path)
  const handles: string[] = []
  for (const t of terminals ?? []) {
    if (typeof t.handle === "string" && t.handle && terminalPath(t) === target) handles.push(t.handle)
  }
  return handles
}

// terminalsAt 에서 셸이 끝난 탭을 뺀 것. 워크트리를 남길지는 이것으로 본다
export function openAt(terminals: Terminal[], path: string): string[] {
  return terminalsAt(
    terminals.filter((t) => !exitedTab(t)),
    path,
  )
}

// 워크트리와 다른 표기의 경로로 열렸고 worker 행이 가리키지 않는 터미널. 사용자가 연 것일 수 있어 닫지 않는다
export function unprovenAt(terminals: Terminal[], path: string, rows: WorkerRow[]): string[] {
  const known = new Set<unknown>(rows.flatMap((row) => [...rowHandles(row)]))
  const same = new Set<unknown>(terminals.filter((t) => t.worktreePath === path).map((t) => t.handle))
  return terminalsAt(terminals, path).filter((handle) => !known.has(handle) && !same.has(handle))
}

// 워크트리를 막은 터미널이 모두 다른 표기의 경로로 열렸을 때 이어서 할 일. 정리가 닫지 않아 사용자가 닫을 때까지 남는다
export function aliasNext(terminals: Terminal[], path: string, blocking: string[] = terminalsAt(terminals, path)): string | null {
  const aliases = new Set(unprovenAt(terminals, path, []))
  return blocking.length && blocking.every((handle) => aliases.has(handle)) ? "쓰지 않는 터미널이면 닫는다. 닫으면 다음 실행에서 다시 보고 치운다" : null
}

export function closeTerminals(handles: string[], apply: boolean, log: Log, what = "터미널"): void {
  for (const handle of handles) {
    if (apply) log(closeOrcaTerminal(handle, { checkResponse: false, timeoutMs: RUN_TIMEOUT_SEC * 1000 }) ? `  ${what} 닫음 ${handle}` : `  ${what} 닫기 실패 ${handle}`)
    else log(`  ${what}을 닫을 것 ${handle}`)
  }
}

const exitedAt = (terminals: Terminal[], path: string): string[] => terminalsAt(terminals.filter(exitedTab), path)

// 그 워크트리에 남은 끝난 탭을 닫는다. 그사이 셸이 다시 열렸거나 목록을 읽지 못했으면 닫지 않고, 워크트리를 남길 이유를 낸다
export function closeExitedTabs(listed: Terminal[], path: string, apply: boolean, log: Log): string | null {
  const exited = exitedAt(listed, path)
  if (!exited.length) return null
  const close = (handles: string[]) => closeTerminals(handles, apply, log, "끝난 탭")
  if (!apply) {
    close(exited)
    return null
  }
  const done = closeRechecked({ close: exited, exited }, close, liveTerminals)
  return "keep" in done ? done.keep : null
}

// 끝난 탭을 닫은 워크트리에 지우기 바로 앞에서 터미널이나 쓰는 프로세스가 남았으면 그 이유. listed 에 끝난 탭이 없었으면 다시 보지 않는다
export function usedAfterTabs(listed: Terminal[], path: string): string | null {
  if (!exitedAt(listed, path).length) return null
  const now = liveTerminals()
  if (now === null) return "터미널 목록 조회 실패"
  const left = terminalsAt(now, path)
  if (left.length) return `끝난 탭을 닫은 뒤에도 Orca 터미널이 있다(${left.join(", ")})`
  const pids = holderPids(path, REAL_HOST)
  return pids.length ? `끝난 탭을 닫은 뒤 그 경로를 쓰는 프로세스 ${pids.length} 개(${describe(pids, REAL_HOST)})` : null
}

// --close-own-taken-over 로 소유 확인에서 뺄 터미널 handle 집합. 조건 하나라도 어긋나면 빈 집합이다.
export function takenOverOwn(args: Args, mine: WorkerRow[], terminals: Terminal[], path: string): Set<unknown> {
  if (!(args.closeOwnTakenOver && args.run)) return new Set()
  const entries = new Map(terminals.map((t) => [t.handle, t] as const))
  const here = new Set<unknown>(terminalsAt(terminals, path))
  const handles = new Set<unknown>()
  for (const w of mine) {
    const resource = resourceOf(w)
    const handle = truthy(resource.terminalHandle) ? resource.terminalHandle : w.agentTerminalHandle
    const entry = entries.get(handle)
    const runId = "runId" in w ? w.runId : args.run
    if (
      runId === args.run &&
      w.dispatchStatus === "completed" &&
      resource.ownershipState === "user_owned" &&
      resource.retainedReason === "user_takeover" &&
      entry &&
      here.has(handle) &&
      !truthy(entry.agentIdentity)
    ) {
      handles.add(handle)
    }
  }
  if (handles.size && !onlyIdleShells(holderPids(path, REAL_HOST), REAL_HOST)) return new Set()
  return handles
}

// 코디네이터가 launch-worker.ts 로 띄운 것으로 기록돼 있고 끝난 dispatch 의 터미널 handle.
// worker 행의 dispatchId 에 기록이 있고, 기록한 워크트리가 이 경로이며, 기록한 터미널이 그 행의 터미널이어야 한다.
// 같은 터미널을 아직 끝나지 않은 dispatch 가 이어 쓰면 뺀다. 사람이 연 터미널은 기록이 없어 들지 않는다.
export function launchedOwn(repo: string, mine: WorkerRow[], terminals: Terminal[], path: string): Set<unknown> {
  const here = new Set<unknown>(terminalsAt(terminals, path))
  const own = new Set<unknown>()
  const busy = new Set<unknown>()
  try {
    for (const w of mine) {
      const handles = rowHandles(w)
      const live = [...handles].filter((h) => here.has(h))
      if (!isFinished(w)) {
        for (const h of live) busy.add(h)
        continue
      }
      const record = typeof w.dispatchId === "string" ? readLaunch(repo, w.dispatchId) : null
      if (!record || realPath(record.worktree) !== realPath(path)) continue
      if (record.terminal && !handles.has(record.terminal)) continue
      for (const h of live) own.add(h)
    }
  } catch (e) {
    if (e instanceof LookupError) return new Set()
    throw e
  }
  for (const h of busy) own.delete(h)
  return own
}

// worker-start --terminal 로 이어 쓴 터미널(orch worker resume, launch-worker --terminal)의 handle.
// Orca 는 직접 만들지 않은 터미널이라 ownershipState external, retainedReason external_terminal 로 적는다.
// 그 dispatch 의 띄우기 기록이 바로 그 터미널을 적었을 때만 든다. 터미널이 비어 있는 옛 기록은 어느 터미널인지 몰라 뺀다
export function externalLaunched(repo: string, mine: WorkerRow[]): Set<unknown> {
  const handles = new Set<unknown>()
  for (const w of mine) {
    const resource = resourceOf(w)
    if (resource.ownershipState !== "external" || resource.retainedReason !== "external_terminal") continue
    const record = typeof w.dispatchId === "string" ? readLaunch(repo, w.dispatchId) : null
    if (record?.terminal && rowHandles(w).has(record.terminal)) handles.add(record.terminal)
  }
  return handles
}

export function closeForClosedPr(handles: string[], pr: Pr, apply: boolean, log: Log, indent: string): void {
  const tag = `(CLOSED #${pr.number})`
  for (const handle of handles) {
    if (apply) log(closeOrcaTerminal(handle, { checkResponse: false, timeoutMs: RUN_TIMEOUT_SEC * 1000 }) ? `${indent}터미널 닫음 ${handle} ${tag}` : `${indent}터미널 닫기 실패 ${handle} ${tag}`)
    else log(`${indent}닫을 것: ${handle} ${tag}`)
  }
}

// 이번 실행에서 반납한 dispatch. 끝난 dispatch 를 먼저 반납한 워크트리를 치울 때 같은 dispatch 를 다시 반납하지 않는다
const released = new Set<string>()

// 실행이 시작될 때 비운다. 운영은 실행마다 새 프로세스라 늘 비어 있고, 같은 프로세스에서 main 을 다시 부르는 테스트만 차이가 난다
export function forgetReleased(): void {
  released.clear()
}

export function releaseDispatches(mine: WorkerRow[], apply: boolean, log: Log, indent: string): void {
  for (const w of mine) {
    const dispatch = w.dispatchId
    if (!truthy(dispatch) || resourceOf(w).releaseState === "released" || released.has(String(dispatch))) continue
    if (apply) {
      const done = run([orcaBin(), "orchestration", "worker-release", "--dispatch", String(dispatch), "--json"])
      if (done.code === 0) released.add(String(dispatch))
      log(done.code === 0 ? `${indent}dispatch release ${dispatch}` : `${indent}dispatch release 실패 ${dispatch}`)
    } else {
      log(`${indent}dispatch 를 release 할 것 ${dispatch}`)
    }
  }
}
