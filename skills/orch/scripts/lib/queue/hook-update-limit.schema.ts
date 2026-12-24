// store/merge/hook-update-limit.json 의 형식. 읽고 쓰는 곳은 lib/queue/hook-update-limit.ts 다.
// 누가 큐를 걸었든 머지 큐가 쓰고, 상주 루프는 자동 머지와 최신화 판정에 읽기만 한다
import { isObject } from "../../core/json.ts"

export const STORED = {
  path: "store/merge/hook-update-limit.json",
  summary: "before-merge 핸들러의 base 합치기 요청이 한도를 넘어 머지 큐가 보류한 PR 을 적어, 상주 루프가 같은 HEAD 를 다시 걸거나 최신화하지 않게 한다.",
  cleanup: "머지 큐가 그 PR 을 머지하면 항목을 지운다. 닫힌 PR 의 항목은 남는다. 한도 보류는 드물고 항목이 작아 정리 규칙을 두지 않는다.",
}

export type HookUpdateLimit = {
  // 한도로 보류할 때의 PR HEAD(40자리 SHA). 큐가 마지막으로 합친 HEAD 다. 지금 HEAD 와 다르면 새 push 로 보고 항목을 무시한다
  head: string
  // 보류한 시각(ISO 8601 UTC)
  at: string
  // 핸들러가 마지막 요청에 낸 이유
  reason: string
}

// 열쇠는 PR 번호다
export type HookUpdateLimits = Record<string, HookUpdateLimit>

function isEntry(value: unknown): value is HookUpdateLimit {
  return isObject(value) && typeof value.head === "string" && value.head !== "" && typeof value.at === "string" && typeof value.reason === "string"
}

// 객체가 아니면 빈 기록이고, 열쇠가 숫자가 아니거나 형식이 틀린 항목은 뺀다
export function parseHookUpdateLimits(value: unknown): HookUpdateLimits {
  if (!isObject(value)) return {}
  const found: HookUpdateLimits = {}
  for (const [key, entry] of Object.entries(value)) if (/^\d+$/.test(key) && isEntry(entry)) found[key] = entry
  return found
}
