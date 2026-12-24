// 머신 폴더 heavy-slot/allowance.state 의 형식. 읽고 쓰는 곳은 slot/heavy-slot.ts 의 Queue 이고 queue.lock 아래에서만 고친다. 늘리고 줄이는 규칙은 그 파일 머리 주석의 "허용량" 이 갖는다.
// 맥 상태 방식에서만 쓴다. worker 띄우기의 증원(lib/machine/worker-launch-allowance.schema.ts)과 잠금이 달라 파일을 나눈다
import { objectOr } from "../core/json.ts"
import type { Lane } from "./slot-entry.schema.ts"

export const STORED = {
  path: "~/.cache/orch/heavy-slot/allowance.state",
  summary: "맥 공용 무거운 검사 대기열이 지금 동시에 돌려도 된다고 보는 무게 합과 마지막으로 늘린 시각이다.",
  cleanup: "지우지 않는다. 기다리는 검사가 없을 때 반납하면 값이 줄어든다. 지워지면 허용량 0 에서 다시 늘린다.",
}

export type Allowance = {
  // 동시에 도는 검사의 무게 합이 넘지 않을 값. 안전 상한이 더 작으면 그쪽을 따른다
  capacity: number
  // capacity 를 마지막으로 늘린 시각(ms)
  raisedAt: number
  // 기다림 없이 반납한 자리를 남겨 두는 기한(ms). 한 worker 가 검사를 차례로 돌릴 때 2분씩 기다리지 않게 한다(규칙 7)
  warmUntil?: number
  // 마지막에 자리를 잡은 줄. 두 줄이 번갈아 잡게 한다
  last?: Lane
}

// 형식이 다르거나, raisedAt 이 지금(now)에서 늘리기 간격(raiseMs)보다 먼 미래면 허용량 0 이다.
// 시계가 크게 되돌아가면 그 시각까지 아무도 늘리지 못하므로 깨진 것으로 본다. 형식이 다른 선택 칸은 뺀다
export function parseAllowance(value: unknown, now: number, raiseMs: number): Allowance {
  const { capacity, raisedAt, warmUntil, last } = objectOr(value)
  if (typeof capacity !== "number" || typeof raisedAt !== "number" || !(raisedAt - now <= raiseMs)) return { capacity: 0, raisedAt: 0 }
  return { capacity, raisedAt, ...(typeof warmUntil === "number" ? { warmUntil } : {}), ...(last === "short" || last === "long" ? { last } : {}) }
}
