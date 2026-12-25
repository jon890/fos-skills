// 머신 폴더 capacity/state.json 의 형식. 읽고 쓰는 곳은 lib/machine/machine-capacity.ts 의 observe 이고, 열림과 닫힘을 바꾸는 규칙은 그 파일의 decide 가 갖는다.
// 없거나 깨졌거나 마지막 표본이 2분보다 오래됐으면 닫힘에서 다시 시작한다. 잘못 열리는 쪽보다 늦게 열리는 쪽이 안전하다
import { objectOr } from "../../core/json.ts"

export const STORED = {
  path: "~/.cache/orch/capacity/state.json",
  summary: "이 맥이 새 검사를 받을 수 있는지(열림과 닫힘) 마지막으로 판단한 상태다.",
  cleanup: "지우지 않고 판단마다 덮어쓴다. 깨진 파일은 읽을 때 지운다.",
}

// 닫힌 까닭. CPU 여유가 모자라면 cpu, 메모리가 모자라면 memory 다. 둘 다 모자라면 memory 이고 열렸으면 null 이다.
// 둘 다 넉넉한데 아직 닫혀 있으면 직전 까닭을 두고, 직전 까닭이 없으면 cpu 다
export type Reason = "cpu" | "memory" | null

export type State = {
  // 열렸으면 true
  open: boolean
  // 열림과 닫힘이 마지막으로 바뀐 시각(ms)
  changedAt: number
  reason: Reason
  // 마지막으로 판단한 표본의 시각(ms)
  lastSampleAt: number
  // 메모리를 빼고 CPU 만으로 본 열림. open 과 다를 때만 적는다. 필요한 메모리(heavy.memory_gb)로 판단하는 검사가 쓴다
  cpuOpen?: boolean
}

// open, changedAt, lastSampleAt 가운데 하나라도 형식이 다르면 null 이다. 모르는 까닭은 null 로 읽는다
export function parseState(value: unknown): State | null {
  const state = objectOr(value)
  if (typeof state.open !== "boolean" || typeof state.changedAt !== "number" || typeof state.lastSampleAt !== "number") return null
  const reason = state.reason === "cpu" || state.reason === "memory" ? state.reason : null
  return { open: state.open, changedAt: state.changedAt, reason, lastSampleAt: state.lastSampleAt, ...(typeof state.cpuOpen === "boolean" ? { cpuOpen: state.cpuOpen } : {}) }
}
