// store/merge/external-prs.json 의 형식. 읽고 쓰는 곳은 loop/steps/external-prs.ts 다.
import { isObject } from "../../core/json.ts"

export const STORED = {
  path: "store/merge/external-prs.json",
  summary: "감시하는 외부 기여자의 PR 마다 마지막으로 알린 커밋과 답글을 적어 새 커밋과 새 답글만 알리게 한다.",
  cleanup: "머지됐거나 닫혔거나 감시 대상에서 빠진 PR 의 항목은 틱이 지운다.",
}

// 알리지 못한 변화는 반영하지 않는다. 그래야 다음 틱이 다시 알린다
export type WatchEntry = {
  // 마지막으로 알린 PR HEAD. 처음 본 PR 은 그때의 HEAD 를 알리지 않고 적는다
  head: string
  // 작성자의 답글을 마지막으로 확인했을 때의 PR updatedAt. 지금 값과 같으면 답글을 읽지 않는다
  updated_at: string
  // 알렸거나 처음 볼 때 이미 있던 작성자 답글 가운데 마지막 시각(ISO 8601). 답글이 없었으면 null 이다
  reply_at: string | null
}

export type WatchState = {
  // 열쇠는 PR 번호다
  prs: Record<string, WatchEntry>
}

function isEntry(value: unknown): value is WatchEntry {
  return isObject(value) && typeof value.head === "string" && typeof value.updated_at === "string" && (value.reply_at === null || typeof value.reply_at === "string")
}

// 객체가 아니면 빈 기록이고, 형식이 틀린 항목은 뺀다. 빠진 PR 은 처음 본 것으로 다시 적는다
export function parseWatchState(value: unknown): WatchState {
  const prs: Record<string, WatchEntry> = {}
  if (isObject(value) && isObject(value.prs)) for (const [key, entry] of Object.entries(value.prs)) if (isEntry(entry)) prs[key] = entry
  return { prs }
}
