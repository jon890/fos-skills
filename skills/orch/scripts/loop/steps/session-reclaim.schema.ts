// 머신 폴더의 session-reclaim.json 의 형식. 읽고 쓰는 곳은 loop/steps/session-reclaim.ts 다.
// 대화 기록 폴더는 머신에 하나라 여러 저장소의 루프가 이 시각을 함께 보고 하루 한 번만 훑는다.
// 지워져도 한 번 더 훑을 뿐이라 머신 폴더에 둔다. session-reclaim.lock 을 쥔 루프만 옆 파일에 쓴 뒤 rename 하고, 읽기는 잠금 없이도 한다.
import { isObject } from "../../core/json.ts"

export const STORED = {
  path: "~/.cache/orch/session-reclaim.json",
  summary: "사라진 orch 워크트리의 대화 기록 회수를 마지막으로 끝낸 시각을 적어 머신에서 하루 한 번만 훑게 한다.",
  cleanup: "지우지 않는다. 회수를 끝낼 때마다 덮어쓴다. 지워지면 다음 느린 틱이 한 번 더 훑는다.",
}

export type SessionReclaim = {
  // 회수를 끝까지 돈 시각(ms). 도중에 실패하거나 멈췄거나 잠금을 잡지 못한 틱은 적지 않는다
  finished_at: number
  // 그 회수가 쓴 보관 일수. 지금 설정과 다르면 하루를 기다리지 않고 새 기간으로 다시 훑는다
  keep_days: number
}

// 객체가 아니거나 두 값 가운데 하나라도 유한한 수가 아니면 돈 적이 없는 것(null)이다
export function parseSessionReclaim(value: unknown): SessionReclaim | null {
  if (!isObject(value)) return null
  const { finished_at, keep_days } = value
  if (typeof finished_at !== "number" || !Number.isFinite(finished_at)) return null
  if (typeof keep_days !== "number" || !Number.isFinite(keep_days)) return null
  return { finished_at, keep_days }
}
