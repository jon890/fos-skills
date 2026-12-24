// store/notes/feedback-board-cache.json 의 형식. 읽고 쓰는 곳은 lib/records/feedback-loop.ts 다. fos-skills 저장소의 상태에만 있다
import { isObject } from "../../core/json.ts"

export const STORED = {
  path: "store/notes/feedback-board-cache.json",
  summary: "마지막 `orch feedback collect` 결과 가운데 보낼 알림을 적어 보드의 `f` 개수가 GitHub 조회 없이 센다.",
  cleanup: "collect 와 notify 가 덮어쓴다. 30분이 지난 값은 보드가 세지 않는다.",
}

// 보낼 알림 하나. 셋이 모두 지금 후보와 같을 때만 센다
export type FeedbackBoardEntry = {
  // 후보가 있는 저장소의 실경로
  repo: string
  // 후보 파일의 이름
  slug: string
  // 적을 때 후보의 상태
  status: string
}

export type FeedbackBoardCache = {
  // collect 결과를 적은 시각(ms)
  at: number
  entries: FeedbackBoardEntry[]
}

// 시각이나 목록이 없으면 null 이다. 항목은 검사하지 않는다. 칸의 값이 틀린 항목은 지금 후보와 맞지 않아 세지 않지만, null 인 항목이 있으면 세는 쪽이 오류를 낸다
export function parseFeedbackBoardCache(value: unknown): FeedbackBoardCache | null {
  return isObject(value) && typeof value.at === "number" && Array.isArray(value.entries) ? { at: value.at, entries: value.entries } : null
}
