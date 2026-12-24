// 머신 폴더의 session-reclaim.json 의 형식. 읽고 쓰는 곳은 loop/steps/session-reclaim.ts 다.
// 기록 폴더의 실제 경로와 ORCH_DIR 이 같은 루프끼리 시각을 함께 보고 하루 한 번만 훑는다. 둘 가운데 하나라도 다르면 지울 대상이 달라 따로 적는다.
// 지워져도 한 번 더 훑을 뿐이라 머신 폴더에 둔다. session-reclaim.lock 을 쥔 루프만 옆 파일에 쓴 뒤 rename 하고, 읽기는 잠금 없이도 한다.
import { isObject } from "../../core/json.ts"

export const STORED = {
  path: "~/.cache/orch/session-reclaim.json",
  summary: "사라진 orch 워크트리의 대화 기록 회수를 마지막으로 끝낸 시각을 기록 폴더와 `ORCH_DIR` 마다 적어, 조건이 같은 루프끼리 하루 한 번만 훑게 한다.",
  cleanup: "지우지 않는다. 회수를 끝낼 때 하루가 지난 항목을 빼고 다시 쓴다. 지워지면 다음 느린 틱이 한 번 더 훑는다.",
}

export type ReclaimRun = {
  // 회수를 끝까지 돈 시각(ms). 도중에 실패하거나 멈췄거나 잠금을 잡지 못한 틱은 적지 않는다
  finished_at: number
  // 그 회수가 쓴 보관 일수. 지금 설정과 다르면 하루를 기다리지 않고 새 기간으로 다시 훑는다
  keep_days: number
}

// 키는 session-reclaim.ts 의 reclaimScope 가 만든다. JSON 배열 글자 `[기록 폴더의 실제 경로, ORCH_DIR 또는 null]` 이다
export type ReclaimRuns = Record<string, ReclaimRun>

export type SessionReclaim = {
  // 판단 조건마다 마지막으로 끝낸 회수. 하루가 지난 항목은 다음에 쓸 때 뺀다
  runs: ReclaimRuns
}

const isNumber = (value: unknown): value is number => typeof value === "number" && Number.isFinite(value)

// 형식이 틀리면 돈 적이 없는 것(빈 맵)이다. 항목 하나가 틀리면 그 항목만 뺀다
export function parseSessionReclaim(value: unknown): ReclaimRuns {
  if (!isObject(value) || !isObject(value.runs)) return {}
  return Object.fromEntries(
    Object.entries(value.runs).flatMap(([scope, run]) =>
      isObject(run) && isNumber(run.finished_at) && isNumber(run.keep_days) ? [[scope, { finished_at: run.finished_at, keep_days: run.keep_days }]] : [],
    ),
  )
}
