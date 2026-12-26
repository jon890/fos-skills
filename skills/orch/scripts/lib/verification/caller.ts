// `orch verification` 을 부른 쪽이 메인 코디네이터인지, 어느 dispatch 의 worker 인지 정한다(설계 docs/features/merge/verify-before-merge/design.md 의 "명령").
// 확인하지 못하면 통과시키지 않는다. 조회 실패, Run 없는 셸, 읽지 못한 기록은 모두 error 다. guardWrite 는 그 경우를 허용하므로 여기서 쓰지 않는다.
//
// worker: ORCA_TERMINAL_HANDLE 이 띄우기 기록이나 Orca 의 worker 목록에 있다. worker 도 코디네이터와 같은 Run 에 묶여 있어 Run 보다 먼저 본다.
//   메인도 worker 의 워크트리에 들어가므로 작업 폴더만으로 worker 라고 보지 않는다.
// 메인 코디네이터: worker 가 아니고, run-current 의 Run 이 저장소의 메인 Run 과 같다. 등록된 Run 이 하나도 없는 저장소에서는 Run 이 있으면 받는다.
//   메인 터미널이 끊긴 저장소에서는 메인이 없을 때 대상 브랜치의 worker 를 띄웠고 그 뒤 다른 Run 이 이어받지 않은 Run 만 받는다. 메인이 없던 저장소에 띄운 worker 는 띄운 쪽이 끝까지 맡는다(orch-main-coordinator 스펙의 REQ13, DECISION25).
// 구현에 쓰였는가(implementer): 그 터미널이나 워크트리의 띄우기 기록 가운데 하나가 대상 브랜치이거나, 그 워크트리나 작업 폴더가 지금 그 브랜치를 열고 있다.

import { readdirSync, readFileSync } from "node:fs"
import type { VerificationCaller } from "../../core/verification.ts"
import type { Assignee } from "../../core/verifications.schema.ts"
import { registeredRuns } from "../coordinator/loop.ts"
import { findMain } from "../coordinator/main-coordinator.ts"
import { callerRun, legacyOwned, readRebindRun, runRebindCommand, runRebindTarget } from "../coordinator/main-guard.ts"
import { namesIn, realPath, textOf } from "../fs.ts"
import { receiptFile } from "../coordinator/main-guard-context.ts"
import { parseNotMain } from "../coordinator/not-main.schema.ts"
import { git, mainCheckout } from "../git.ts"
import { launchHistory } from "../launch/launch-history.ts"
import { allLaunches, launchUnreadable } from "../launch/launched.ts"
import type { Launch } from "../launch/launched-workers.schema.ts"
import { readState, stateFile } from "../state-layout.ts"
import { branchesOf } from "../spec/spec.ts"
import { APPROVAL_STATES, lookupWorkerTerminals } from "../worker/worker-terminal.ts"
import { branchWorktree } from "../worker/workers.ts"

// rebind 는 메인 터미널이 끊긴 저장소에서 거절했을 때 Run 을 다시 묶는 명령이다
export type CallerRead = { ok: true; caller: VerificationCaller } | { ok: false; error: string; rebind?: string }

const LOOKUP_MS = 90_000

// 최신순. 이력 파일은 오래된 것부터 쌓인다
const launches = (repo: string): Launch[] => [...allLaunches(repo), ...launchHistory(repo).sort((a, b) => String(b.at).localeCompare(String(a.at)))]

// 띄우기 기록의 브랜치. 칸이 없으면 지시서에서 읽고, 그래도 모르면 null 이다
function branchOf(launch: Launch): string | null {
  if (launch.branch) return launch.branch
  if (!launch.spec) return null
  try {
    return branchesOf(readFileSync(launch.spec, "utf8"))[0] ?? null
  } catch {
    return null
  }
}

// 작업 폴더가 든 워크트리. 다른 워크트리가 주 checkout 폴더 아래에 있을 수 있어 경로 앞부분으로 비교하지 않는다
function worktreeOf(folder: string): string | null {
  const done = git(folder, ["rev-parse", "--show-toplevel"])
  return done.code === 0 ? realPath(done.stdout.trim()) : null
}

// own 의 터미널이나 워크트리가 branch 의 구현에 쓰였는가. here 는 worker 가 명령을 부른 워크트리다. 알 수 없으면 던진다
function implemented(repo: string, branch: string, rows: Launch[], own: Launch[], here: string | null): boolean {
  const main = realPath(mainCheckout(repo))
  const terminals = new Set(own.flatMap((launch) => (launch.terminal ? [launch.terminal] : [])))
  const worktrees = new Set(own.map((launch) => realPath(launch.worktree)).filter((path) => path !== main))
  const related = rows.filter((launch) => (launch.terminal && terminals.has(launch.terminal)) || worktrees.has(realPath(launch.worktree)))
  const branches = related.map(branchOf)
  if (branches.includes(branch)) return true
  const opened = branchWorktree(repo, branch)
  if (!opened.ok) throw new Error(`${branch} 를 연 워크트리를 읽지 못했다: ${opened.error}`)
  const path = opened.found ? realPath(opened.found.path) : null
  if (path !== null && (worktrees.has(path) || here === path)) return true
  const unknown = related.find((_, i) => branches[i] === null)
  if (unknown) throw new Error(`${unknown.dispatch} 가 어느 브랜치의 일이었는지 기록에 없다`)
  return false
}

// 등록 파일 수와 읽은 Run 수가 다르면 메인을 모르는 것이다. registeredRuns 는 읽지 못한 폴더와 깨진 파일을 등록이 없는 것으로 본다
function unreadRegistration(repo: string): string | null {
  return readState(repo, (state) => {
    const folder = state.at("loop-runs")
    let files: number
    try {
      files = readdirSync(folder).filter((name) => name.endsWith(".json")).length
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === "ENOENT") return null
      return `등록된 Run 을 읽지 못했다: ${folder}`
    }
    return files === registeredRuns(repo).length ? null : `등록된 Run 가운데 읽지 못한 것이 있다: ${folder}`
  })
}

// run 이 살아 있는 메인을 우회해 worker 명령을 부른 적이 있는가. 읽지 못한 우회 기록이 있으면 그렇다고 본다.
// 띄우기 기록의 not_main 은 대기열을 거치면 빠지고 메인이 없을 때도 남아 쓰지 않는다. 우회 기록은 guardWrite 가 우회할 때만 먼저 쓰고 지우지 않는다
function bypassedMain(repo: string, run: string): boolean {
  let names: string[]
  try {
    names = stateFile(repo, "launched-workers", "not-main").read((folder) => readdirSync(folder))
  } catch (error) {
    return (error as NodeJS.ErrnoException).code !== "ENOENT"
  }
  return names.some((name) => {
    if (!name.endsWith(".json")) return false
    try {
      const row = parseNotMain(JSON.parse(textOf(receiptFile(repo, name)) ?? ""))
      return row !== null && row.caller_run === run && row.command.startsWith("worker ")
    } catch {
      return true
    }
  })
}

// 메인이 끊긴 저장소에서 run 에게 branch 의 검증을 맡기지 않는 까닭. 맡겨도 되면 null 이다.
// guardWrite 의 예외와 같은 조건(legacyOwned)이라 메인이 있을 때 띄운 기록은 메인이 맡는다. 이어 띄우면 앞 기록의 표지(main=null)만 물려받아
// 메인을 우회한 것이 가려지므로, 이 저장소에서 worker 명령으로 메인을 우회한 적이 있는 Run 은 받지 않는다
// 다른 Run 이 나중에 이어받았으면 앞에 띄운 Run 에게 권한이 돌아가지 않는다. 옛 기록도 다시 쓰여(dropUndelivered) 수정 시각은 믿지 못하므로
// 덧붙이기만 하는 이력의 시각으로 앞뒤를 정하고, 이력에 없는 다른 Run 의 기록이나 읽지 못한 기록이 있으면 거절한다
function notLauncher(repo: string, branch: string, run: string): string | null {
  const broken = namesIn(stateFile(repo, "launched-workers")).find((name) => name.endsWith(".json") && launchUnreadable(repo, name.slice(0, -".json".length)))
  if (broken) return `띄우기 기록 ${broken.slice(0, -".json".length)} 을 읽지 못해 ${branch} 의 worker 를 띄운 Run 인지도 확인하지 못했다`
  const launched = allLaunches(repo).filter((launch) => branchOf(launch) === branch)
  if (launched.length === 0) return `${branch} 의 worker 를 띄운 기록도 없다`
  const worktrees = new Set(launched.map((launch) => realPath(launch.worktree)))
  // 브랜치를 모르는 기록은 같은 워크트리면 이 브랜치의 것일 수 있다
  const served = launches(repo).filter((launch) => (branchOf(launch) ?? (worktrees.has(realPath(launch.worktree)) ? branch : null)) === branch)
  const own = launched.filter((launch) => legacyOwned(launch, run))
  if (own.length === 0) {
    if (launched.some((launch) => launch.run === run)) return `${branch} 의 worker 를 메인이 없을 때 띄운 것으로 확인되지 않아 메인이 맡는다`
    return `${branch} 의 worker 를 띄운 Run(${[...new Set(launched.map((launch) => launch.run ?? "모름"))].join(", ")})도 이 터미널의 Run(${run})이 아니다`
  }
  if (bypassedMain(repo, run)) return `이 터미널의 Run(${run})이 메인을 우회해 worker 를 다룬 적이 있어 ${branch} 의 검증은 메인이 맡는다`
  const at = new Map(launchHistory(repo).map((row) => [row.dispatch, Date.parse(row.at)]))
  // 메인이 이어받은 뒤에도 앞에 띄운 Run 은 옛 dispatch 에 후속 지시를 보낼 수 있어, 마지막이 아니라 처음 띄운 시각과 비교한다
  const first = Math.min(...served.filter((launch) => legacyOwned(launch, run)).map((launch) => at.get(launch.dispatch) ?? -Infinity))
  const later = served.find((launch) => !legacyOwned(launch, run) && !((at.get(launch.dispatch) ?? Infinity) < first))
  return later ? `${branch} 의 worker 를 Run ${later.run ?? "모름"} 이 나중에 이어받았거나(${later.dispatch}) 띄운 순서를 확인하지 못했다` : null
}

function readCoordinator(repo: string, branch: string): CallerRead {
  const caller = callerRun()
  if (caller.kind === "unknown") return { ok: false, error: `이 터미널의 Run 을 읽지 못했다: ${caller.error}` }
  if (!caller.run) return { ok: false, error: "이 셸은 Run 에 묶이지 않아 메인 코디네이터인지 확인하지 못했다" }
  const unread = unreadRegistration(repo)
  if (unread) return { ok: false, error: unread }
  const main = findMain(repo)
  if (main.kind === "unknown") return { ok: false, error: `메인 코디네이터를 읽지 못했다: ${main.error}` }
  if (main.kind === "main") {
    if (main.run === caller.run) return { ok: true, caller: { kind: "coordinator", run: caller.run } }
    return { ok: false, error: `이 터미널의 Run(${caller.run})은 이 저장소의 메인 Run(${main.run})이 아니다` }
  }
  // 끊긴 등록의 Run 은 메인 자신이다. 다시 묶으면 메인으로 돌아오므로 띄운 Run 으로 받지 않는다
  const own = main.stale.includes(caller.run)
  const refused = main.stale.length === 0 || own ? null : notLauncher(repo, branch, caller.run)
  if (!own && refused === null) return { ok: true, caller: { kind: "coordinator", run: caller.run } }
  const target = runRebindTarget(repo, caller.run)
  return {
    ok: false,
    error: `이 저장소의 메인 코디네이터 터미널이 끊겨 있다${refused ? `. ${refused}` : ""}`,
    ...(target ? { rebind: runRebindCommand(repo, target.run, readRebindRun(target.run)) } : {}),
  }
}

export async function readCaller(repo: string, branch: string): Promise<CallerRead> {
  const terminal = process.env.ORCA_TERMINAL_HANDLE
  if (!terminal) return { ok: false, error: "ORCA_TERMINAL_HANDLE 이 없어 어느 세션이 불렀는지 확인하지 못했다" }
  try {
    const rows = launches(repo)
    let own = rows.filter((launch) => launch.terminal === terminal)
    let dispatches = own.map((launch) => launch.dispatch)
    if (own.length === 0) {
      const found = await lookupWorkerTerminals([terminal], { states: APPROVAL_STATES, deadline: Date.now() + LOOKUP_MS })
      if (!found.ok) return { ok: false, error: `Orca 의 worker 목록을 읽지 못했다: ${found.error}` }
      const hit = found.found.get(terminal)
      if (!hit) return readCoordinator(repo, branch)
      if (!hit.dispatchId) return { ok: false, error: "이 터미널이 맡은 dispatch 를 Orca 가 알려 주지 않았다" }
      dispatches = [hit.dispatchId]
      own = rows.filter((launch) => dispatches.includes(launch.dispatch))
    }
    return { ok: true, caller: { kind: "worker", dispatches: [...new Set(dispatches)], implementer: implemented(repo, branch, rows, own, worktreeOf(process.cwd())) } }
  } catch (error) {
    return { ok: false, error: `부른 worker 를 확인하지 못했다: ${(error as Error).message}` }
  }
}

// 이 터미널이나 워크트리가 branch 의 구현에 쓰였는가. 검증 worker 를 그 자리에 띄우기 전에 본다. 알 수 없으면 던진다
export function usedForImplementation(repo: string, branch: string, place: { terminal: string | null; worktree: string }): boolean {
  return implemented(repo, branch, launches(repo), [{ dispatch: "", run: null, ...place }], null)
}

// `--assign` 의 dispatch 를 담당자로 바꾼다. 띄우기 기록이 없거나 같은 브랜치의 구현에 쓰인 세션이면 error 다
export function readAssignee(repo: string, branch: string, dispatch: string): { ok: true; assignee: Assignee } | { ok: false; error: string } {
  try {
    const rows = launches(repo)
    const own = rows.filter((launch) => launch.dispatch === dispatch)
    if (own.length === 0) return { ok: false, error: `${dispatch} 의 띄우기 기록이 이 저장소에 없다` }
    if (implemented(repo, branch, rows, own, null)) return { ok: false, error: `${dispatch} 의 터미널이나 워크트리가 ${branch} 의 구현에 쓰여 검증을 맡기지 못한다` }
    return { ok: true, assignee: { kind: "worker", dispatch, terminal: own.find((launch) => launch.terminal)?.terminal ?? null } }
  } catch (error) {
    return { ok: false, error: `${dispatch} 가 구현에 쓰였는지 확인하지 못했다: ${(error as Error).message}` }
  }
}
