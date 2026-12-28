// 작업 폴더의 store-gate/folder-ask.json 의 형식. orch paths folder 가 도는 상주 루프에 맡긴 일이다. 쓰는 곳은 lib/layout/folder-move.ts 이고 loop/folder-move-tick.ts 가 틱 사이에 한다.
import { objectOr } from "../../core/json.ts"

export const STORED = {
  path: "store-gate/folder-ask.json",
  summary: "작업 폴더를 옮기거나 되돌려 달라고 상주 루프에 맡긴 일과, 아직 하지 못한 이유를 적는다.",
  cleanup: "루프가 그 일을 끝내면 지운다. `try`, `revert`, `enable` 을 다시 부르면 바꾸거나 지운다.",
}

export type FolderAsk = {
  action: "try" | "revert"
  // 맡긴 ISO 시각
  at: string
  // 루프가 마지막으로 본, 하지 못한 이유
  reason: string | null
}

export function parseFolderAsk(value: unknown): FolderAsk | null {
  const saved = objectOr(value)
  if ((saved.action !== "try" && saved.action !== "revert") || typeof saved.at !== "string") return null
  return { action: saved.action, at: saved.at, reason: typeof saved.reason === "string" ? saved.reason : null }
}
