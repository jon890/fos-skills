// 머신 폴더 capacity/samples.json 의 형식. 읽고 쓰는 곳은 lib/machine/machine-capacity.ts 의 addSample 이다. 시각이 이른 것부터 놓은 표본 목록이다.
// 두 표본의 차이로 CPU 여유를 센다(cpuIdlePct)
import { isObject } from "../../core/json.ts"

export const STORED = {
  path: "~/.cache/orch/capacity/samples.json",
  summary: "맥 상태를 판단할 때 CPU 여유를 세는 최근 3분의 CPU 누적 시간 표본이다.",
  cleanup: "새 표본을 더할 때 3분이 지났거나 부팅 시각이 다른 표본을 뺀다. 깨진 파일은 읽을 때 지운다.",
}

export type Sample = {
  // 잰 시각(ms)
  at: number
  // 부팅 시각(epoch 초를 10초 단위로 내린 값). 재부팅하면 누적값이 처음부터 다시 세어지므로 지금과 다른 표본은 버린다
  boot: number
  // 모든 코어가 일한 누적 시간(ms). os.cpus() 의 user, nice, sys, irq 합이다
  busy: number
  // 모든 코어가 논 누적 시간(ms)
  idle: number
}

// 목록이 아니면 빈 목록이고, 네 칸이 모두 수가 아닌 항목은 뺀다
export function parseSamples(value: unknown): Sample[] {
  if (!Array.isArray(value)) return []
  return value.filter((sample): sample is Sample => isObject(sample) && ["at", "boot", "busy", "idle"].every((key) => typeof sample[key] === "number"))
}
