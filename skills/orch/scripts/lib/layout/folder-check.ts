// 작업 폴더의 이름을 바꾸거나 되돌려도 되는지 보고, 되면 lib/layout/folder-move.ts 를 부른다. 하나라도 확인하지 못하면 이유를 내고 아무것도 바꾸지 않는다.
// 설계: docs/features/orch/foreman-folder/design.md 「이동 조건」 「되돌리기」.
//
// 옮길 때 보는 것(되돌릴 때는 4 부터 본다):
//   1. 폴더의 모양(placeProblem): 기본 위치의 실제 폴더이고, 추적 파일 PR 을 받았고, 새 이름을 다른 도구가 쓰지 않고, 주 checkout 의 .git 이 폴더다.
//      추적 목록을 읽을 수 있는지는 되돌릴 때도 본다
//   2. 이 컴퓨터의 세션이 모두 이동을 아는 버전이다. 훅이 남긴 표시(lib/machine/session-version.ts)로 보고, 표시가 없으면 옛 버전이다
//   3. 상주 루프와 도는 orch 명령이 모두 이동을 아는 번들에서 돈다. 다른 저장소의 것도 본다. 모르는 번들은 공유한 보드를 고칠 때 사용 표시를 남기지 않는다
//   4. 이 저장소의 살아 있는 worker, 머지 큐, 마무리와 오래 쥐는 잠금이 없다. 클라우드 작업은 세지 않는다
//   5. 이 저장소에서 도는 orch 명령과 훅이 없다. 상태와 보드 밖의 파일은 사용 표시 없이 쓰기 때문이다
// worker 목록은 Orca 를 불러 오래 걸리므로 진행 기록을 쓰기 전에 읽고, 그 뒤에는 띄운 기록이 그대로인지만 본다. 나머지는 진행 기록을 쓴 뒤 모두 다시 본다.
// 그때 사용자가 기다리는 사이 맡긴 일을 바꾸거나 이동을 보류했는지도 본다(calledOff).
//
// 워크트리의 worker-specs 와 scratch 는 폴더를 옮긴 뒤 따로 옮긴다(moveWorktreesWhenIdle). 같은 진행 기록으로 저장소의 명령을 멈춰 두고 4, 5 를 다시 본다.

import { existsSync, lstatSync, statSync } from "node:fs"
import { join } from "node:path"
import { allWorkers, LookupError, workerWorktree, type WorkerRow } from "../cleanup/ownership.ts"
import { everMoved, folderHeld, moveFolder, movePartsHeld, partsLeft, readFolderAsk, type FolderAnswer, type FolderAsk } from "./folder-move.ts"
import { folderState, isWorktree, trackedIn, trackedProblem, untrackedIn, workFolder } from "../folder-place.ts"
import { inside, namesIn, realPath } from "../fs.ts"
import { git, mainCheckout } from "../git.ts"
import { allLaunches } from "../launch/launched.ts"
import type { Launch } from "../launch/launched-workers.schema.ts"
import { givenRoot } from "../paths.ts"
import { readState, stateFile } from "../state-layout.ts"
import { moveUnfinished } from "../state-move.ts"
import { isLive } from "../worker/worker-state.ts"
import { ownWorktree } from "../worker/worktree-scope.ts"
import { NEW_FOLDER, OLD_FOLDER, type WorkFolderName } from "../work-folder.ts"
import { commandsIn, unawareRuns, unawareSessions } from "./folder-process.ts"
import { busy, processTable, withIdleLocks, type Process } from "./move-check.ts"

// 바깥을 보는 자리. 테스트가 프로세스 목록과 worker 목록을 준다
export type FolderLooks = { table: () => Process[] | null; cwds?: () => ReadonlyMap<number, string> | null; workers: () => Promise<WorkerRow[]> }
export const REAL_LOOKS: FolderLooks = { table: processTable, workers: () => allWorkers() }

const shown = (paths: readonly string[], most = 3): string => paths.slice(0, most).join(", ") + (paths.length > most ? ` 외 ${paths.length - most}개` : "")
const pids = (rows: readonly { pid: number }[]): string => shown(rows.map((one) => String(one.pid)))

const COMMAND_RUNS = "이 저장소에서 orch 명령이나 훅이 돈다"
const GIT_RUNS = "이 저장소에서 git 명령이 돈다"

// ---- 폴더의 모양 ----

// 지금 이름과 폴더의 모양 때문에 옮기거나 되돌릴 수 없는 이유. 기다리지 않는다
export function placeProblem(main: string, to: "new" | "old"): string | null {
  const given = givenRoot(main, process.env.ORCH_DIR)
  if (given && !given.moves) return `ORCH_DIR 이 다른 위치(${given.root})를 가리켜 옮기지 않는다`
  const state = folderState(main)
  if (state.kind === "moving") return "다른 프로세스가 작업 폴더를 옮기는 중이다"
  if (state.kind === "blocked") return state.reason
  const [old, fresh] = [join(main, OLD_FOLDER), join(main, NEW_FOLDER)]
  if (to === "old") {
    if (state.name === OLD_FOLDER) return "이미 옛 위치를 쓴다"
    return statSync(old, { throwIfNoEntry: false })?.isDirectory() ? `옛 브랜치를 꺼내 ${old} 폴더가 있다. 지금 브랜치를 꺼낸 뒤 다시 부른다` : trackedProblem(main)
  }
  if (state.name === NEW_FOLDER) return "이미 새 위치를 쓴다"
  const stat = lstatSync(old, { throwIfNoEntry: false })
  if (!stat) return "옮길 작업 폴더가 없다"
  if (!stat.isDirectory()) return `${old} 가 링크라 옮기지 않는다`
  // 저장된 경로를 바꾸는 코드(lib/folder-paths.ts, lib/usage-mark.ts)가 .git 이 파일인 곳을 워크트리로 봐, 옮기면 옛 경로의 지시서와 보드를 찾지 못한다
  if (isWorktree(main)) return `${join(main, ".git")} 이 파일이라 옮기지 않는다. 서브모듈이나 --separate-git-dir 저장소는 옛 위치를 그대로 쓴다`
  if (moveUnfinished(old)) return "상태 파일을 옮기는 일이 끝나지 않았다"
  const freshStat = lstatSync(fresh, { throwIfNoEntry: false })
  if (freshStat && !freshStat.isDirectory()) return `${fresh} 가 폴더가 아니다. 다른 도구가 쓰는 이름이면 옮기지 못한다`
  const unread = trackedProblem(main)
  if (unread !== null) return unread
  if (freshStat && untrackedIn(main, NEW_FOLDER)) return `${fresh} 에 git 이 추적하지 않는 파일이 있다. 다른 도구가 쓰는 폴더면 옮기지 못한다`
  const waiting = trackedIn(main, OLD_FOLDER)
  if (waiting.length > 0) return `추적 파일 PR 을 기다린다. git 이 ${OLD_FOLDER} 의 ${shown(waiting)} 을 추적한다`
  const both = trackedIn(main, NEW_FOLDER).filter((rel) => existsSync(join(fresh, rel)) && existsSync(join(old, rel)))
  if (both.length > 0) return `같은 파일이 두 폴더에 함께 있다: ${shown(both)}. 하나로 합친 뒤 다시 부른다`
  if (existsSync(join(main, ".git", "index.lock"))) return GIT_RUNS
  return null
}

// ---- 도는 것 ----

// 이동을 모르는 버전이 아직 도는지. orch paths folder 가 추적 파일 PR 을 받기 전의 확인으로도 낸다
export function versionProblem(table: Process[], looks: FolderLooks): string | null {
  const sessions = unawareSessions(table)
  if (sessions.length > 0) return `작업 폴더의 이동을 모르는 버전의 세션이 열려 있다(pid ${pids(sessions)}). 다시 열거나, 이 저장소를 쓰지 않으면 orch paths folder ignore-session <pid> 로 뺀다`
  const runs = unawareRuns(table, looks.cwds)
  return runs.length > 0 ? `작업 폴더의 이동을 모르는 버전의 루프나 명령이 돈다(pid ${pids(runs)})` : null
}

function commandProblem(main: string, table: Process[], looks: FolderLooks): string | null {
  const runs = commandsIn(main, table, looks.cwds)
  if (runs.length === 0) return null
  const names = [...new Set(runs.map((one) => one.script.split("/").at(-1)!))]
  return `${COMMAND_RUNS}(${shown(names)}, pid ${pids(runs)})`
}

// 몇 초 뒤면 없어질 이유인지. 직접 부른 명령이 훅 하나 때문에 거절하지 않고 다시 보게 한다
export const passesSoon = (reason: string): boolean => reason.startsWith(COMMAND_RUNS) || reason === GIT_RUNS

// 진행 기록을 쓴 뒤에 다시 보는 조건. 모두 이 컴퓨터의 파일과 프로세스만 본다
function idleProblem(main: string, to: "new" | "old" | "parts", looks: FolderLooks): string | null {
  const table = looks.table()
  if (table === null) return "프로세스 목록을 읽지 못했다"
  return (to === "new" ? versionProblem(table, looks) : null) ?? busy({ repo: main }, table) ?? commandProblem(main, table, looks)
}

// 이 저장소가 띄운 dispatch. 파일 이름만 봐, 읽지 못하는 기록의 worker 도 센다
const launched = (main: string): string[] =>
  namesIn(stateFile(main, "launched-workers"))
    .filter((name) => name.endsWith(".json"))
    .map((name) => name.slice(0, -".json".length))
    .sort()

// 목록을 읽은 뒤 새 worker 가 떴는지 이 글이 바뀐 것으로 안다
const launchStamp = (main: string): string => launched(main).join("\n")

type Workers = { live: { dispatch: string; row: WorkerRow }[]; stamp: string } | { error: string }

// 이 저장소의 살아 있는 worker. 워크트리의 저장소나 이 저장소의 띄운 기록으로 알아본다
async function liveWorkers(main: string, looks: FolderLooks): Promise<Workers> {
  const stamp = launchStamp(main)
  try {
    const own = new Set(launched(main))
    const rows = (await looks.workers()).filter((row) => isLive(row) && (own.has(String(row.dispatchId ?? "")) || ownWorktree(main, row)))
    return { live: rows.map((row) => ({ dispatch: String(row.dispatchId ?? "?"), row })), stamp }
  } catch (error) {
    if (error instanceof LookupError) return { error: `worker 목록을 읽지 못했다: ${error.message}` }
    throw error
  }
}

const launchedSince = (main: string, stamp: string): string | null => (launchStamp(main) === stamp ? null : "그사이 worker 를 띄웠다")

const workerProblem = (workers: Workers): string | null =>
  "error" in workers ? workers.error : workers.live.length > 0 ? `이 저장소의 worker 가 일한다(${shown(workers.live.map((one) => one.dispatch))})` : null

// 지금 옮기거나 되돌리지 못하는 이유. 할 수 있으면 null 이다. 상주 루프가 도는지는 보지 않는다. 루프가 돌면 루프가 한다
export async function folderProblem(repo: string, to: "new" | "old", looks: FolderLooks = REAL_LOOKS): Promise<string | null> {
  const main = mainCheckout(repo)
  return placeProblem(main, to) ?? idleProblem(main, to, looks) ?? workerProblem(await liveWorkers(main, looks))
}

// ---- 옮기기 ----

const deferred = (reason: string): FolderAnswer => ({ kind: "deferred", reason })

// 조건을 보고 네 잠금을 잡은 뒤 이름을 바꾸거나 되돌린다. 죽은 이동이 있으면 먼저 끝낸다.
// ask 는 상주 루프가 읽은 맡긴 일이다. 주지 않으면 지금 적힌 것을 읽는다
export async function moveFolderWhenIdle(repo: string, to: "new" | "old", looks: FolderLooks = REAL_LOOKS, ask?: FolderAsk): Promise<FolderAnswer> {
  const main = mainCheckout(repo)
  const asked = ask ?? readFolderAsk(main, nameBefore(to))
  // 상태 구간을 열면 죽은 상태 옮기기와 죽은 폴더 이동을 이어서 끝낸다
  if (folderState(main).kind !== "blocked") readState({ repo: main }, () => {})
  const early = placeProblem(main, to) ?? idleProblem(main, to, looks)
  if (early !== null) return deferred(early)
  const workers = await liveWorkers(main, looks)
  const problem = workerProblem(workers)
  if (problem !== null) return deferred(problem)
  const { stamp } = workers as { stamp: string }
  return withIdleLocks({ repo: main }, (lost) =>
    moveFolder(main, { to, recheck: () => lost() ?? calledOff(main, to, asked) ?? stillFits(main, to) ?? launchedSince(main, stamp) ?? idleProblem(main, to, looks) }),
  )
}

const nameBefore = (to: "new" | "old"): WorkFolderName => (to === "new" ? OLD_FOLDER : NEW_FOLDER)

// worker 목록을 기다리는 사이 사용자가 맡긴 일을 취소하거나 바꿨거나 이동을 보류했는지. try 는 보류를 먼저 풀므로, 옮길 때 보류가 있으면 그 뒤에 생긴 것이다.
// 되돌리기의 보류는 맡길 때 함께 적으므로 보지 않는다. 이 확인 뒤에는 mover.lock 을 쥐고 있어 명령이 두 파일을 바꾸지 못하고 다시 부르라고 답한다
function calledOff(main: string, to: "new" | "old", asked: FolderAsk | null): string | null {
  const name = nameBefore(to)
  if (to === "new" && folderHeld(main, name)) return "그사이 이 저장소의 이동을 보류했다"
  return readFolderAsk(main, name)?.at === asked?.at ? null : "그사이 맡긴 일을 취소하거나 바꿨다"
}

// 진행 기록을 쓴 뒤에는 폴더 판단이 "옮기는 중" 이라, 그사이 바뀔 수 있는 추적 파일만 다시 본다
function stillFits(main: string, to: "new" | "old"): string | null {
  const unread = trackedProblem(main)
  if (unread !== null || to === "old") return unread
  if (trackedIn(main, OLD_FOLDER).length > 0) return "그사이 옛 브랜치를 꺼냈다"
  return existsSync(join(main, NEW_FOLDER)) && untrackedIn(main, NEW_FOLDER) ? `그사이 ${NEW_FOLDER} 에 추적하지 않는 파일이 생겼다` : null
}

// ---- 워크트리 ----

function worktrees(main: string): string[] {
  const listed = git(main, ["worktree", "list", "--porcelain"])
  if (listed.code !== 0) return []
  return listed.stdout
    .split("\n")
    .filter((line) => line.startsWith("worktree "))
    .map((line) => line.slice("worktree ".length))
    .filter((top) => existsSync(top) && isWorktree(top))
}

// 옛 이름의 폴더가 남은 워크트리
export function worktreesLeft(main: string, name: WorkFolderName = workFolder(main)): string[] {
  return worktrees(main).filter((top) => partsLeft(top, name))
}

// 그 worker 가 이 워크트리에서 일하는지. 자리를 알 수 없으면 그렇다고 본다
function worksIn(top: string, launches: readonly Launch[], { dispatch, row }: { dispatch: string; row: WorkerRow }): boolean {
  const at = workerWorktree(row) ?? launches.find((launch) => launch.dispatch === dispatch)?.worktree
  return at === undefined || inside(realPath(at), realPath(top))
}

// 살아 있는 worker 가 없는 워크트리의 worker-specs 와 scratch 를 저장소의 이름에 맞춘다. 남은 것이 없으면 Orca 를 부르지 않는다.
// 옮기지 못해도 두 이름을 모두 읽으므로 저장소를 막지 않는다
export async function moveWorktreesWhenIdle(repo: string, looks: FolderLooks = REAL_LOOKS): Promise<{ moved: string[]; reason: string | null }> {
  const main = mainCheckout(repo)
  const name = workFolder(main)
  // 한 번도 옮기지 않은 저장소에는 볼 것이 없다. git 을 띄우기 전에 끝낸다
  if (!everMoved(main, name)) return { moved: [], reason: null }
  const left = worktreesLeft(main, name)
  if (left.length === 0) return { moved: [], reason: null }
  const workers = await liveWorkers(main, looks)
  if ("error" in workers) return { moved: [], reason: workers.error }
  const launches = workers.live.length > 0 ? allLaunches(main) : []
  const free = left.filter((top) => !workers.live.some((worker) => worksIn(top, launches, worker)))
  if (free.length === 0) return { moved: [], reason: workerProblem(workers) }
  const done = movePartsHeld(main, name, free, () => launchedSince(main, workers.stamp) ?? idleProblem(main, "parts", looks))
  return "reason" in done ? { moved: [], reason: done.reason } : { moved: done.moved, reason: null }
}
