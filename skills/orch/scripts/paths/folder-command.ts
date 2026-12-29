// orch paths folder [try|revert|enable|scan <폴더>|ignore-session <pid>]. 저장소의 작업 폴더 이름(.orch, .foreman)을 보고, 옮기고, 되돌린다.
//   (없음)            지금 이름, 마지막 결과, 맡긴 일, 옮기지 못하는 이유, 이동을 모르는 버전이 남았는지를 낸다. 아무것도 바꾸지 않는다
//   try               이 저장소만 옮긴다. 보류도 푼다. 상주 루프가 돌면 루프에 맡긴다
//   revert            옛 이름으로 되돌리고 이 저장소를 보류한다. worker, 머지 큐, 마무리가 돌면 거절한다. 상주 루프가 돌면 루프에 맡긴다
//   enable            보류만 푼다
//   scan <폴더>        그 아래에서 작업 폴더의 자료가 있는 저장소를 찾아 이동 대상에 더한다
//   ignore-session    쓰지 않는다고 확인한 세션을 옛 버전 확인에서 뺀다
// 종료 코드: 0 했거나 루프에 맡겼거나 냈다, 2 사용법 오류, 3 옮기거나 되돌리지 않았다
import { statSync } from "node:fs"
import { setTimeout as sleep } from "node:timers/promises"
import { resolve } from "node:path"
import { folderState, workFolder } from "../lib/folder-place.ts"
import { mainCheckout } from "../lib/git.ts"
import { folderProblem, moveFolderWhenIdle, moveWorktreesWhenIdle, passesSoon, placeProblem, REAL_LOOKS, versionProblem, worktreesLeft, type FolderLooks } from "../lib/layout/folder-check.ts"
import { everMoved, folderHeld, markFolderNotified, readFolderAsk, readFolderResult, setFolderAsk, setFolderHold, type FolderAnswer } from "../lib/layout/folder-move.ts"
import { FOLDER_WAIT_REASON, waitingForFolder } from "../lib/layout/folder-wait.ts"
import { ignoreSession } from "../lib/layout/folder-process.ts"
import { folderResultText, partsMovedText } from "../lib/layout/folder-report.ts"
import { scanRepos } from "../lib/layout/folder-scan.ts"
import { loopRuns } from "../lib/layout/move-check.ts"
import { NEW_FOLDER, OLD_FOLDER } from "../lib/work-folder.ts"

type Out = (line: string) => void
export type FolderCommandOptions = { looks?: FolderLooks; looping?: (main: string) => boolean; pauseMs?: number }

// 훅처럼 잠깐 도는 명령 때문에 막히면 다시 보는 횟수
const TRIES = 8

const BUSY = "다른 프로세스가 작업 폴더나 상태를 옮기는 중이다. 잠시 뒤 다시 부른다"

// 사용법이 틀렸으면 null 이다
export async function folderCommand(repo: string, words: readonly string[], out: Out, options: FolderCommandOptions = {}): Promise<number | null> {
  const [action, value] = words
  if (words.length > 2 || (value !== undefined) !== (action === "scan" || action === "ignore-session")) return null
  const looks = options.looks ?? REAL_LOOKS
  switch (action) {
    case undefined:
      return show(mainCheckout(repo), looks, out)
    case "try":
    case "revert":
      return change(repo, action, looks, options, out)
    case "enable":
      return enable(mainCheckout(repo), out)
    case "scan":
      return scan(resolve(value), out)
    case "ignore-session":
      return /^\d+$/.test(value) ? ignore(Number(value), looks, out) : null
    default:
      return null
  }
}

// ---- 조회 ----

async function show(main: string, looks: FolderLooks, out: Out): Promise<number> {
  // 옮기던 프로세스가 죽었으면 여기서 끝낸다. 살아 있으면 기다리지 않고 그대로 낸다
  try {
    workFolder(main, 0)
  } catch {
    /* 아래에서 이유를 낸다 */
  }
  const state = folderState(main)
  if (state.kind !== "use") {
    out(state.kind === "moving" ? `FOLDER moving ${main} 의 작업 폴더를 옮기는 중이다(${state.record})` : `FOLDER blocked ${state.reason}`)
    return 0
  }
  const { name } = state
  out(`FOLDER ${name === NEW_FOLDER ? "new" : "old"}(${name}) ${main}`)
  const last = readFolderResult(main, name)
  if (last) out(`FOLDER-LAST ${folderResultText(main, last)}`)
  const ask = readFolderAsk(main, name)
  if (ask) out(`FOLDER-ASKED ${ask.action === "try" ? "옮기는" : "되돌리는"} 일을 상주 루프에 맡겼다`)
  if (waitingForFolder(main)) out(`FOLDER-WAIT ${FOLDER_WAIT_REASON}`)
  if (folderHeld(main, name)) out("FOLDER-HOLD 되돌린 저장소라 스스로 옮기지 않는다. 다시 켜기: orch paths folder enable")
  const reason = name === OLD_FOLDER ? await folderProblem(main, "new", looks) : ask ? await folderProblem(main, "old", looks) : null
  if (reason !== null) out(`FOLDER-WAIT ${reason}`)
  else if (name === OLD_FOLDER) out("FOLDER-READY 지금 옮길 수 있다. 옮기기: orch paths folder try")
  const table = looks.table()
  const old = table === null ? "프로세스 목록을 읽지 못했다" : versionProblem(table, looks)
  // 위에서 이미 낸 이유면 되풀이하지 않는다
  if (old === null) out("FOLDER-VERSIONS 이 컴퓨터의 세션, 루프, 명령이 모두 작업 폴더의 이동을 아는 버전이다")
  else if (old !== reason) out(`FOLDER-VERSIONS ${old}`)
  const left = everMoved(main, name) ? worktreesLeft(main, name) : []
  if (left.length > 0) out(`FOLDER-WORKTREES worker-specs 나 scratch 가 옛 이름의 폴더에 남은 워크트리 ${left.length}개. 두 자리를 모두 읽는다. 그 워크트리의 worker 가 끝나면 상주 루프가 옮긴다`)
  return 0
}

// ---- 옮기기와 되돌리기 ----

async function change(repo: string, action: "try" | "revert", looks: FolderLooks, options: FolderCommandOptions, out: Out): Promise<number> {
  const main = mainCheckout(repo)
  const to = action === "try" ? "new" : "old"
  const kept = (reason: string): number => {
    out(`FOLDER-KEPT ${main} ${action === "try" ? "옮기지" : "되돌리지"} 않았다. ${reason}`)
    return 3
  }
  const name = workFolder(main)
  if (name === (to === "new" ? NEW_FOLDER : OLD_FOLDER)) return already(repo, action, looks, out)
  const shape = placeProblem(main, to)
  if (shape !== null && !passesSoon(shape)) return kept(shape)
  if (action === "try" && !setFolderHold(main, name, false)) return kept(BUSY)
  if ((options.looping ?? ((at) => loopRuns({ repo: at })))(main)) {
    const reason = await folderProblem(repo, to, looks)
    // 되돌리기는 도는 일이 있으면 맡기지 않고 거절한다. 언제 되돌아갈지 모르는 채 다른 일을 시작하지 않게 하려는 것이다
    if (action === "revert" && reason !== null && !passesSoon(reason)) return kept(reason)
    if (action === "revert" && !setFolderHold(main, name, true)) return kept(BUSY)
    if (!setFolderAsk(main, name, { action, at: new Date().toISOString(), reason: null })) return kept(BUSY)
    out(`FOLDER-ASKED ${main} ${action === "try" ? "옮기는" : "되돌리는"} 일을 상주 루프에 맡겼다. 틱이 끝나면 하고 결과를 알린다`)
    // 도는 틱이나 훅은 곧 끝나므로 기다리는 이유로 알리지 않는다
    if (reason !== null && !passesSoon(reason)) out(`FOLDER-WAIT 지금은 기다린다. ${reason}`)
    return 0
  }
  let answer: FolderAnswer
  for (let n = 1; ; n++) {
    answer = await moveFolderWhenIdle(repo, to, looks)
    if (answer.kind === "done" || n >= TRIES || !passesSoon(answer.reason)) break
    await sleep(options.pauseMs ?? 1_000)
  }
  if (answer.kind === "deferred") return kept(answer.reason)
  out(`${action === "try" ? "FOLDER-MOVED" : "FOLDER-REVERTED"} ${folderResultText(main, answer.result)}`)
  // 부른 사람이 결과를 봤다. 루프가 다시 알리지 않는다
  markFolderNotified(main, workFolder(main), answer.result.at)
  await parts(repo, looks, out)
  return 0
}

// 이미 그 이름을 쓴다. 반대로 맡긴 일이 있으면 지운다
async function already(repo: string, action: "try" | "revert", looks: FolderLooks, out: Out): Promise<number> {
  const main = mainCheckout(repo)
  const name = workFolder(main)
  // 작업 폴더가 없는 저장소에는 store-gate 도 없다. 되돌릴 것도 보류할 것도 없다
  if (statSync(`${main}/${name}`, { throwIfNoEntry: false })?.isDirectory() !== true) {
    out(`FOLDER-NONE ${main} 에 작업 폴더가 없다`)
    return 0
  }
  if (!setFolderHold(main, name, action === "revert") || !setFolderAsk(main, name, null)) {
    out(`FOLDER-KEPT ${main} ${BUSY}`)
    return 3
  }
  out(action === "try" ? `FOLDER-NEW ${main} 이미 ${NEW_FOLDER} 을 쓴다` : `FOLDER-OLD ${main} 이미 ${OLD_FOLDER} 를 쓴다. 스스로 옮기지 않게 보류했다. 다시 켜기: orch paths folder enable`)
  await parts(repo, looks, out)
  return 0
}

async function parts(repo: string, looks: FolderLooks, out: Out): Promise<void> {
  const done = await moveWorktreesWhenIdle(repo, looks)
  if (done.moved.length > 0) out(`FOLDER-WORKTREES ${partsMovedText(done.moved)}`)
  if (done.reason !== null) out(`FOLDER-WORKTREES 워크트리의 worker-specs 와 scratch 는 아직 옮기지 않았다. ${done.reason}. 두 자리를 모두 읽으므로 그대로 써도 된다`)
}

function enable(main: string, out: Out): number {
  const name = workFolder(main)
  const held = folderHeld(main, name)
  const reverting = readFolderAsk(main, name)?.action === "revert"
  if ((held && !setFolderHold(main, name, false)) || (reverting && !setFolderAsk(main, name, null))) {
    out(`FOLDER-KEPT ${main} ${BUSY}`)
    return 3
  }
  out(held ? `FOLDER-ENABLED ${main} 보류를 풀었다. 지금 옮기려면 orch paths folder try 를 부른다` : `FOLDER-ENABLED ${main} 보류한 적이 없다`)
  return 0
}

// ---- 대상과 세션 ----

function scan(dir: string, out: Out): number {
  if (statSync(dir, { throwIfNoEntry: false })?.isDirectory() !== true) {
    out(`FOLDER-SCAN ${dir} 가 폴더가 아니다`)
    return 2
  }
  const { added, all } = scanRepos(dir)
  for (const repo of added) out(`FOLDER-ADDED ${repo}`)
  out(`FOLDER-SCAN 이동 대상에 더한 저장소 ${added.length}개, 지금 목록 ${all.length}개`)
  return 0
}

function ignore(pid: number, looks: FolderLooks, out: Out): number {
  const table = looks.table()
  if (table !== null && ignoreSession(pid, table)) {
    out(`FOLDER-IGNORED pid ${pid} 세션을 옛 버전 확인에서 뺐다. 그 세션이 끝나면 저절로 무효가 된다`)
    return 0
  }
  out(`FOLDER-KEPT ${table === null ? "프로세스 목록을 읽지 못했다" : `pid ${pid} 의 Claude 나 Codex 세션이 없다`}`)
  return 3
}
