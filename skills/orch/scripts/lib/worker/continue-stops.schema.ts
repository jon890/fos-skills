// store/workers/continue-stops.json 의 형식. 읽고 쓰는 곳은 lib/worker/continue-worker.ts 다.
import { isObject } from "../../core/json.ts"

export const STORED = {
  path: "store/workers/continue-stops.json",
  summary: "`orch worker continue` 가 보고 없이 턴을 끝낸 worker 에게 이어 하라고 보낸 횟수를 브랜치와 단계마다 적는다.",
  cleanup: "명령이 지우지 않는다. 지우면 횟수를 처음부터 센다.",
}

export type ContinueStops = {
  // 열쇠는 PR 이 있으면 `<브랜치>#pr<번호>`, 아직 없으면 `<브랜치>#nopr` 이다. PR 이 열리면 열쇠가 바뀌어 처음부터 센다.
  // 값은 보낸 횟수다. 전송이 성공한 뒤에만 올리고, STOP_LIMIT 번이면 더 보내지 않는다.
  // PR 을 열기 전에 온 완료 보고를 상주 루프가 되돌린 횟수는 세지 않는다
  [key: string]: number
}

// 객체가 아니면 빈 기록이라 처음부터 센다. 값은 확인하지 않으므로 올리는 쪽이 정수가 아니면 0 으로 본다
export function parseContinueStops(value: unknown): ContinueStops {
  return isObject(value) ? (value as ContinueStops) : {}
}
