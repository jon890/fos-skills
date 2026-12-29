// 상주 루프가 틱 사이에 작업 폴더의 이동을 알리고, 맡은 일(orch paths folder try, revert)을 하고, 남은 워크트리를 옮긴다.
// 설계: docs/features/orch/foreman-folder/design.md 「이동 단계」. 조건은 lib/layout/folder-check.ts, 옮기는 일은 lib/layout/folder-move.ts 가 맡는다.
//
// 부르는 때: 상태 옮기기(state-move-tick.ts)와 같다. 틱 자식과 느린 틱이 모두 끝났고 스스로 다시 뜰 일이 없을 때다.
// 하는 일:
//   1. 아직 알리지 않은 결과가 있으면 알리고 true 를 낸다. 다른 명령이 이어서 끝낸 결과도 여기서 나간다. 부모는 자신을 다시 띄운다
//   2. 맡은 일이 있으면 조건을 보고 한다. 하지 못하면 이유를 적고 다음 틱에 다시 본다. 조건을 보는 사이 사용자가 취소하거나 바꿨으면 하지 않는다
//   3. 옮긴 적이 있으면 워크트리의 worker-specs 와 scratch 를 저장소의 이름에 맞춘다
// 알렸다는 표시를 적은 뒤에만 true 다. 표시 없이 다시 뜨면 틱마다 다시 뜬다.
//
// 알림: FOLDER-MOVED(옮겼다), FOLDER-REVERTED(되돌렸다)

import { OLD_FOLDER } from "../lib/work-folder.ts"
import { beginFolderAttempt, notifyFolderWait } from "../lib/layout/folder-wait.ts"
import { mainCheckout } from "../lib/git.ts"
import { folderState, workFolder } from "../lib/folder-place.ts"
import { moveFolderWhenIdle, moveWorktreesWhenIdle, REAL_LOOKS, type FolderLooks } from "../lib/layout/folder-check.ts"
import { markFolderNotified, readFolderAsk, readFolderResult, setFolderAsk } from "../lib/layout/folder-move.ts"
import { folderResultText, partsMovedText } from "../lib/layout/folder-report.ts"

export type FolderMoveHost = {
  // 등록된 Run 에 보낸다. 한 곳에라도 보냈거나 보낼 Run 이 없으면 true
  notify: (kind: string, text: string) => boolean
  log: (line: string) => void
  looks?: FolderLooks
}

export async function moveFolderTick(repo: string, host: FolderMoveHost): Promise<boolean> {
  const main = mainCheckout(repo)
  try {
    // 정할 수 없는 폴더는 틱 자식이 이미 이유를 알린다
    if (folderState(main).kind === "blocked") return false
    if (report(main, host)) return true
    const name = workFolder(main)
    const looks = host.looks ?? REAL_LOOKS
    const ask = readFolderAsk(main, name)
    const automatic = name === OLD_FOLDER && beginFolderAttempt(main)
    if (ask !== null || automatic) {
      const answer = await moveFolderWhenIdle(repo, ask?.action === "revert" ? "old" : "new", looks, ask ?? undefined)
      if (answer.kind === "done") return report(main, host)
      if (automatic) notifyFolderWait(main, host.notify)
      if (!ask || answer.reason === ask.reason) return false
      host.log(`FOLDER-WAIT ${answer.reason}`)
      // Orca 를 기다리는 사이 사용자가 맡긴 일을 바꿨으면 그 일을 덮지 않는다
      if (readFolderAsk(main, name)?.at === ask.at) setFolderAsk(main, name, { ...ask, reason: answer.reason })
      return false
    }
    const parts = await moveWorktreesWhenIdle(repo, looks)
    if (parts.moved.length > 0) host.log(`FOLDER-WORKTREES ${partsMovedText(parts.moved)}`)
  } catch (error) {
    host.log(`FOLDER-MOVE-FAIL ${main}: ${(error instanceof Error ? error.message : String(error)).replace(/\s+/g, " ")}`)
  }
  return false
}

function report(main: string, host: FolderMoveHost): boolean {
  const name = workFolder(main)
  const result = readFolderResult(main, name)
  if (result === null || result.notified) return false
  const text = folderResultText(main, result)
  const kind = result.outcome === "moved" ? "FOLDER-MOVED" : "FOLDER-REVERTED"
  if (!host.notify(kind, text)) return false
  host.log(`${kind} ${text}`)
  return markFolderNotified(main, name, result.at)
}
