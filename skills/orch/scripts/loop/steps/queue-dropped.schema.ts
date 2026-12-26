// store/notices/queue-dropped.json 의 형식. 읽고 쓰는 곳은 loop/steps/queue-turns.ts 와 loop/steps/batch-notices.ts 다.
import { isObject } from "../../core/json.ts"

export const STORED = {
  path: "store/notices/queue-dropped.json",
  summary: "머지 큐가 뺀 PR 가운데 루프 로그에 옮기고 `QUEUE-DROPPED` 로 알린 것을 적어 같은 이유를 두 번 알리지 않게 한다.",
  cleanup: "끝난 큐의 차례 기록을 지울 때 그 pid 의 `<pid>:<PR>` 열쇠를 함께 지운다. `reason:` 열쇠는 명령이 지우지 않는다. 파일을 지우면 남은 차례 기록의 PR 을 한 번 더 알린다.",
}

export type QueueDropped = {
  // 열쇠는 두 가지고, 값은 모두 적은 시각(ISO 8601 UTC)이다.
  //   <큐 pid>:<PR 번호>            그 큐의 차례 기록에서 루프 로그로 옮겼다
  //   reason:<PR 번호>:<뺀 이유>    그 PR 을 그 이유로 알렸다. 큐를 다시 돌려도, 묶음 기록에 같은 이유가 남아도 다시 알리지 않는다
  [key: string]: string
}

// 객체가 아니면 빈 기록이고, 값이 문자열이 아닌 항목은 뺀다. 같은 줄이나 알림이 한 번 더 갈 뿐이다
export function parseQueueDropped(value: unknown): QueueDropped {
  if (!isObject(value)) return {}
  return Object.fromEntries(Object.entries(value).filter((entry): entry is [string, string] => typeof entry[1] === "string"))
}
