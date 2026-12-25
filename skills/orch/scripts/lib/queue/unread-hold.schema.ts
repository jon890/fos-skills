// store/merge/unread-holds.json 의 형식. 읽고 쓰는 곳은 lib/queue/unread-hold.ts 다.
import { isObject } from "../../core/json.ts"

export const STORED = {
  path: "store/merge/unread-holds.json",
  summary: "처음 확인한 뒤 올라온 커밋을 아무도 읽지 않아 머지 큐가 보류한 PR 을 적어, 그 HEAD 의 리뷰가 생기거나 사람이 다시 걸 때까지 상주 루프가 걸지 않게 한다.",
  cleanup: "그 PR 을 다시 건 큐가 시작할 때와 머지했을 때 항목을 지운다. 닫힌 PR 의 항목은 남는다. 이 보류는 드물고 항목이 작아 정리 규칙을 두지 않는다.",
}

export type UnreadHold = {
  // 큐가 처음 확인한 HEAD(40자리 SHA). 이 커밋까지는 확인했다. 큐를 걸 때 HEAD 를 읽지 못해 보류했으면 빈 글이다
  checked: string
  // 보류할 때의 PR HEAD(40자리 SHA). checked 뒤에 읽지 않은 커밋이 있거나, 있는지 알 수 없다.
  // 원격을 받지 못해 새 커밋을 확인하지 못했으면 새 HEAD 가 아니라 checked 와 같은 값이다(임시 기록)
  head: string
  // 보류한 시각(ISO 8601 UTC)
  at: string
}

// 열쇠는 PR 번호다
export type UnreadHolds = Record<string, UnreadHold>

function isEntry(value: unknown): value is UnreadHold {
  return isObject(value) && typeof value.checked === "string" && typeof value.head === "string" && value.head !== "" && typeof value.at === "string"
}

// 객체가 아니면 빈 기록이고, 열쇠가 숫자가 아니거나 형식이 틀린 항목은 뺀다
export function parseUnreadHolds(value: unknown): UnreadHolds {
  if (!isObject(value)) return {}
  const found: UnreadHolds = {}
  for (const [key, entry] of Object.entries(value)) if (/^\d+$/.test(key) && isEntry(entry)) found[key] = entry
  return found
}
