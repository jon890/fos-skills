// store/workers/stall-retries.json 의 형식. 읽고 쓰는 곳은 lib/worker/stall-retry.ts 다.
import { isObject } from "../../core/json.ts"

export const STORED = {
  path: "store/workers/stall-retries.json",
  summary: "`state=error` 로 멈춘 worker 에게 상주 루프가 '계속 진행해' 를 보낸 횟수를 dispatch 마다 적는다.",
  cleanup: "명령이 지우지 않는다. 지우면 횟수를 처음부터 센다.",
}

// 열쇠는 dispatch id 다
export type StallRetries = Record<
  string,
  {
    // 상주 루프가 그 멈춤을 처음 본 시각(ISO 8601 UTC, loop/steps/stalls.ts 의 since). 같으면 같은 멈춤이라 이어 세고, 바뀌면 처음부터 센다
    since: string
    // 그 멈춤에 보낸 횟수. 보내기 전에 올리므로 보내기가 실패해도 센다. 상한은 설정 pipeline.stall_error_retries 다
    tries: number
  }
>

// 객체가 아니면 빈 기록이라 처음부터 센다. 항목 안은 확인하지 않으므로 읽는 쪽이 since 를 비교하고 tries 가 정수인지 본다
export function parseStallRetries(value: unknown): StallRetries {
  return isObject(value) ? (value as StallRetries) : {}
}
