// 자동 이동을 실제로 시도하는 루프만 하루를 세기 시작한다. 띄우기와 조회는 현재 조건으로 다시 판단한다.
import { mainCheckout } from "../git.ts"
import { OLD_FOLDER } from "../work-folder.ts"
import { passesSoon, placeProblem } from "./folder-check.ts"
import { folderHeld, readFolderWait, resetFolderWait, updateFolderWait } from "./folder-move.ts"
import type { FolderWait } from "./folder-wait.schema.ts"

// 머신 설정은 다음 단계에서 연결한다. 설정이 없으면 기존 띄우기에서 파일도 열지 않는다.
export const folderAutomation = { enabled: (): boolean => false }

const DAY = 24 * 60 * 60 * 1000
export const FOLDER_WAIT_REASON = "작업 폴더를 하루 동안 옮기지 못해 새 worker 가 이동을 기다린다. 이 저장소에서 orch paths folder revert 로 이동을 보류하면 대기가 풀린다"

function eligible(main: string): boolean {
  if (folderHeld(main, OLD_FOLDER)) return false
  const problem = placeProblem(main, "new")
  return problem === null || passesSoon(problem)
}

function elapsed(wait: FolderWait | null, now: number): boolean {
  return wait !== null && Number.isSafeInteger(now) && now >= wait.checked && now - wait.since >= DAY
}

export function waitingForFolder(repo: string): boolean {
  try {
    if (!folderAutomation.enabled()) return false
    const main = mainCheckout(repo)
    return elapsed(readFolderWait(main), Date.now()) && eligible(main)
  } catch {
    return false
  }
}

// true 면 이 틱에서 자동 이동을 시도한다. 시계가 뒤로 가면 지금부터 다시 센다.
export function beginFolderAttempt(main: string): boolean {
  if (!folderAutomation.enabled() || !eligible(main)) {
    resetFolderWait(main)
    return false
  }
  const now = Date.now()
  updateFolderWait(main, (before) => {
    if (!Number.isSafeInteger(now) || now <= 0) return null
    return before && before.checked <= now ? { ...before, checked: now } : { since: now, checked: now, notified: false }
  })
  return true
}

export function notifyFolderWait(main: string, notify: (kind: string, text: string) => boolean): void {
  const wait = readFolderWait(main)
  if (!wait || wait.notified || !waitingForFolder(main)) return
  if (notify("FOLDER-WAIT", `${main} ${FOLDER_WAIT_REASON}`)) {
    updateFolderWait(main, (current) => (current?.since === wait.since ? { ...current, notified: true } : current))
  }
}
