// store/notices/queue-stuck.json 의 형식. 읽고 쓰는 곳은 loop/steps/queue-turns.ts 다.
import { isObject } from "../../core/json.ts"

export const STORED = {
  path: "store/notices/queue-stuck.json",
  summary: "상주 루프가 `QUEUE-STUCK` 으로 이미 알린 멈춘 머지 큐를 적어 같은 멈춤을 두 번 알리지 않게 한다.",
  cleanup: "틱마다 도는 머지 큐가 아닌 pid 의 열쇠를 지운다.",
}

export type QueueStuck = {
  // 열쇠는 `<큐 pid>:<차례 PR 번호>:<단계를 시작한 시각>` 이고 lib/queue/queue-turn.ts 의 stuckKey 가 만든다. 값은 알린 시각(ISO 8601 UTC)이다.
  // 같은 큐가 다음 단계에서 다시 멈추면 시작 시각이 달라 새로 알린다
  [key: string]: string
}

// 객체가 아니면 빈 기록이고, 값이 문자열이 아닌 항목은 뺀다. 같은 알림이 한 번 더 갈 뿐이다
export function parseQueueStuck(value: unknown): QueueStuck {
  if (!isObject(value)) return {}
  return Object.fromEntries(Object.entries(value).filter((entry): entry is [string, string] => typeof entry[1] === "string"))
}
