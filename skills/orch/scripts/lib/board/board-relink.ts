// 보드의 worker 줄을 새 dispatch 로 바꾼다. worker 를 새 dispatch 로 다시 띄운 명령(takeover 의 Run 옮기기, worker resume)이 쓴다.
// 줄이 옛 dispatch 를 가리키면 옛 것이 failed 로 닫힐 때 새 dispatch 가 성공해도 끊김으로 남는다(2026-12-05 fos-assistant 의 끊김 15줄).
// 바꾼 dispatch 는 보드가 없거나 옛 dispatch 의 줄이 없어도 dispatch-links.ts 에 남긴다. 그때 보드는 고치지 않는다. 바꾸거나 남기지 못하면 이유 한 줄을 돌려주고, 그 밖에는 null 이다.

import { basename } from "node:path"
import { boardWorkerRows } from "../../core/board-workers.ts"
import { readBoard } from "./board.ts"
import { recordDispatchLink } from "./dispatch-links.ts"
import { boardPath, writeBoard } from "./board-file.ts"
import { oneLine } from "../output.ts"
import { existsMoved } from "../folder-paths.ts"

export function relinkBoard(repo: string, worktree: string, branch: string | null, before: string, after: string): string | null {
  let unrecorded: string | null = null
  try {
    recordDispatchLink(repo, before, after)
  } catch (e) {
    unrecorded = `새 dispatch ${after} 의 연결 기록을 남기지 못했다: ${oneLine(String(e))}`
  }
  const file = boardPath(repo)
  if (!existsMoved(file)) return unrecorded
  let items
  try {
    items = readBoard(file)
  } catch (e) {
    return [unrecorded, `보드를 읽지 못했다: ${oneLine(String(e))}`].filter(Boolean).join(" / ")
  }
  for (const item of items) {
    const row = boardWorkerRows(item).find((r) => r.dispatch === before)
    if (!row) continue
    const done = writeBoard(file, [{ kind: "worker-add", id: String(item.id), role: row.role, fields: { worktree: basename(worktree), ...(branch ? { branch } : {}) }, dispatch: after }])
    if (done.code === 0) return unrecorded
    return [unrecorded, `보드 ${String(item.id)} 의 worker 줄을 새 dispatch ${after} 로 바꾸지 못했다: ${oneLine(done.stderr || done.stdout)}`].filter(Boolean).join(" / ")
  }
  return unrecorded
}
