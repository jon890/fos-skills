// 머신 폴더 capacity/last.json 의 형식. 읽고 쓰는 곳은 lib/machine/machine-capacity.ts 의 observe 다.
// 검사 여럿이 짧은 간격으로 부를 때 3초(REUSE_MS) 안의 판단을 다시 재지 않고 그대로 낸다. 기다리는 검사 수만큼 프로세스가 늘지 않게 한다
import { objectOr } from "../../core/json.ts"
import type { Reason } from "./capacity-state.schema.ts"

export const STORED = {
  path: "~/.cache/orch/capacity/last.json",
  summary: "3초 안에 다시 부른 쪽이 재지 않고 쓰는 직전 맥 상태 판단이다.",
  cleanup: "지우지 않고 판단마다 덮어쓴다. 깨진 파일은 읽을 때 지운다.",
}

// 한 번 잰 값과 그 판단. capacity/log.jsonl 의 줄에도 이 칸들이 그대로 든다
export type Observed = {
  // 새 검사를 받을 수 있으면 true
  open: boolean
  // 닫힌 까닭. 열렸으면 null 이다
  reason: Reason
  // 메모리를 빼고 CPU 만으로 본 열림. open 과 다를 때만 붙는다(capacity-state.schema.ts)
  cpuOpen?: boolean
  // CPU 가 논 비율(%). 정수로 반올림한 값이다
  cpuIdlePct: number
  // 메모리 free 비율(%). 읽지 못하면 0 이다
  memFreePct: number
  // memFreePct 가 장비 전체가 아니라 이 계정(cgroup)의 메모리 상한에서 나왔을 때만 붙는 그 상한(바이트). 옛 버전이 쓴 파일에는 없다
  memLimitBytes?: number
  // 1분 load 평균. 판단에 쓰지 않고 기준을 다시 정할 근거로만 남긴다
  load1: number
  // CPU 여유를 센 창의 길이(초)
  windowSec: number
  // 60초 창 대신 짧은 두 번의 측정으로 판단했을 때만 true 로 붙는다
  shortCheck?: true
}

export type Last = {
  // 판단한 시각(ms)
  at: number
  observed: Observed
}

// at 이 수가 아니거나 observed 가 없으면 null 이다. observed 안의 칸은 확인하지 않는다
export function parseLast(value: unknown): Last | null {
  const { at, observed } = objectOr(value)
  return typeof at === "number" && observed ? { at, observed } : null
}
