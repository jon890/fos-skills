// 작업 폴더의 store-gate/folder-last.json 의 형식. 쓰는 곳은 lib/layout/folder-move.ts 이고, 상주 루프(loop/folder-move-tick.ts)와 orch paths folder 가 읽는다.
import { objectOr, stringsIn } from "../../core/json.ts"

export const STORED = {
  path: "store-gate/folder-last.json",
  summary: "작업 폴더의 이름을 바꾸거나 되돌린 마지막 결과를 적고, 상주 루프가 알렸는지 표시한다.",
  cleanup: "다음 결과가 덮어쓴다.",
}

export type FolderResult = {
  // 끝난 ISO 시각. 결과 하나를 가리키는 열쇠로도 쓴다
  at: string
  outcome: "moved" | "reverted"
  // 옮길 자리에 누가 만든 폴더를 치운 곳(폴더 기준 경로)
  late: string[]
  // 거짓이면 상주 루프가 다음 틱에 알리고 자신을 다시 띄운다
  notified: boolean
}

export function parseFolderResult(value: unknown): FolderResult | null {
  const saved = objectOr(value)
  if (typeof saved.at !== "string" || (saved.outcome !== "moved" && saved.outcome !== "reverted")) return null
  return { at: saved.at, outcome: saved.outcome, late: stringsIn(saved.late), notified: saved.notified === true }
}
