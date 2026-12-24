// 머신 폴더 worker-launch/allowance.json 의 형식. 읽고 쓰는 곳은 lib/machine/machine-capacity.ts 의 reserveWorker 다. worker-launch/launch.lock 아래에서만 고친다.
// worker 를 늘리는 간격(머신 설정 capacity.grow_interval_sec)을 이 시각부터 센다. 검사 대기열의 허용량(slot/slot-allowance.schema.ts)과 잠금이 달라 파일을 나눈다
import { objectOr } from "../../core/json.ts"

export const STORED = {
  path: "~/.cache/orch/worker-launch/allowance.json",
  summary: "이 맥이 worker 수를 마지막으로 늘린 시각과 그때의 수다.",
  cleanup: "지우지 않는다. 시작했음을 확인했거나 시한이 지난 예약을 회수할 때 더 늦은 증원으로 덮어쓴다. 깨진 파일은 읽을 때 지운다.",
}

export type WorkerAllowance = {
  // 늘린 뒤의 worker 수
  count: number
  // 늘린 시각(ms). 그 worker 의 시작 시각(startedAt)이다. 시작하지 않은 예약은 여기에 옮기지 않는다
  raisedAt: number
}

// 없거나 형식이 다르거나 raisedAt 이 now 보다 미래면 늘린 적이 없는 것(둘 다 0)으로 본다
export function parseWorkerAllowance(value: unknown, now: number): WorkerAllowance {
  const { count, raisedAt } = objectOr(value)
  return Number.isSafeInteger(count) && Number.isFinite(raisedAt) && raisedAt <= now ? { count, raisedAt } : { count: 0, raisedAt: 0 }
}
