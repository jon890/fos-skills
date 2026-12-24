// store/merge/refresh.json 의 형식. 읽고 쓰는 곳은 lib/queue/refresh.ts 고, 기록의 판정(core/refresh.ts 의 inFlight)이 core 에 있어 여기에 둔다.
import { isObject } from "./json.ts"

export const STORED = {
  path: "store/merge/refresh.json",
  summary: "상주 루프가 뒤처진 PR 마다 마지막으로 건 최신화를 적어 같은 base 에 두 번 걸지 않고, 아직 CI 가 도는 최신화의 수를 세게 한다.",
  cleanup: "이번 틱의 내 열린 PR 이 아닌 PR 의 항목은 최신화 단계가 지운다. 갔는지 모른다고 아직 알리지 못한 항목은 PR 이 닫혔어도 알릴 때까지 남긴다.",
}

export type RefreshRecord = {
  // 걸 때의 base SHA. 같은 (PR, base SHA) 에는 다시 걸지 않는다
  base: string
  // 걸 때의 PR HEAD
  from: string
  // 건 시각(ISO 8601 UTC)
  at: string
  // update 는 GitHub 의 update-branch, worker 는 살아 있는 worker 에게 보낸 합치기 지시다
  action: "update" | "worker"
  // 결과. update 는 `updated` 나 `failed`, worker 는 보낸 dispatch id 나 `orphan`(보낼 worker 가 없다)이다.
  // worker 에게 갔는지 모르면 코디네이터에게 알릴 때까지 `<dispatch id> unsure <알릴 Run 또는 -> <까닭>` 이고, 알린 뒤에는 dispatch id 만 남는다
  value: string
}

// 열쇠는 PR 번호다. PR 마다 마지막으로 건 것 하나만 두고, 번호 순서로 쓴다
export type RefreshRecords = Record<string, RefreshRecord>

function isRecord(value: unknown): value is RefreshRecord {
  return (
    isObject(value) &&
    typeof value.base === "string" &&
    typeof value.from === "string" &&
    typeof value.at === "string" &&
    (value.action === "update" || value.action === "worker") &&
    typeof value.value === "string"
  )
}

// 객체가 아니면 빈 기록이고, 열쇠가 숫자가 아니거나 형식이 틀린 항목은 뺀다
export function parseRefresh(value: unknown): RefreshRecords {
  if (!isObject(value)) return {}
  return Object.fromEntries(Object.entries(value).filter((entry): entry is [string, RefreshRecord] => /^\d+$/.test(entry[0]) && isRecord(entry[1])))
}
