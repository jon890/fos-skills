// store/board/refresh-summary.json 의 형식. 쓰는 곳은 lib/board/refresh-summary.ts 이고, 보드 창이 이 파일만 읽어 결과 줄을 그린다.
import { isObject } from "../../core/json.ts"

export const STORED = {
  path: "store/board/refresh-summary.json",
  summary: "마지막 보드 새로 고침이나 대조 답이 끝난 때와 바꾼 수, 확인할 것의 수, 실패 이유를 적는다.",
  cleanup: "지우지 않는다. 새로 고침이나 대조 답이 끝날 때마다 덮어쓴다.",
}

export type RefreshSummary = {
  // 이 결과를 만든 회차나 대조 답의 번호
  round: string
  // 대조 답이면 그 자료를 만든 회차의 번호. 회차의 결과면 칸이 없다
  answers?: string[]
  // 끝난 때와 마지막으로 성공한 때(ISO 8601 UTC). 성공한 적이 없으면 success 가 없다
  at: string
  success?: string
  // 이번에 닫은 이슈와 체크한 조건의 수. 실패했어도 바꾼 것이 있으면 센다
  closed: number
  checked: number
  // 메인 세션의 답을 기다리는 PR 수
  comparing: number
  // `q` 가 물을 후보의 수
  confirm: number
  // 끝까지 하지 못한 이유. 성공했으면 칸이 없다
  error?: string
}

// 형식이 틀리면 null 이다. 다음 쓰기가 고친다
export function parseSummary(value: unknown): RefreshSummary | null {
  if (!isObject(value) || typeof value.round !== "string" || typeof value.at !== "string") return null
  return [value.closed, value.checked, value.comparing, value.confirm].every((one) => typeof one === "number") ? (value as RefreshSummary) : null
}
