import { DEFAULT_TICK_SEC, PIPELINE } from "./config-keys.ts"
import type { StallTickState } from "./config-keys.ts"
import { readFrom } from "./config-zone.ts"
import type { LoopState } from "./loop.schema.ts"

// 기본값은 키 정의 표(config-keys.ts)가 갖는다
export { DEFAULT_STALL_TICKS, DEFAULT_TICK_SEC } from "./config-keys.ts"
export type { StallTickState } from "./config-keys.ts"
export const MIN_DEAD_SEC = 120

export type LoopStatus = { alive: true; state: LoopState } | { alive: false; reason: string; recheck?: true }

// 등록 파일 이름에 쓸 Run(core/loop-runs.schema.ts)
export function runKey(run: string): string {
  return run.replace(/[^A-Za-z0-9_.-]/g, "_")
}

// loopProcess 는 pid 가 이 저장소의 루프인지다. 판정하지 못했거나(null) 보지 않았으면 루프로 본다
export function judgeLoop(state: LoopState | null, now: number, pidAlive: boolean, loopProcess: boolean | null = null): LoopStatus {
  if (!state) return { alive: false, reason: "없음" }
  if (!pidAlive) return { alive: false, reason: `pid ${String(state.pid)} 종료` }
  const tick = typeof state.tick_sec === "number" && Number.isFinite(state.tick_sec) && state.tick_sec > 0 ? state.tick_sec : DEFAULT_TICK_SEC
  const at = typeof state.alive_at === "string" ? Date.parse(state.alive_at) : Number.NaN
  if (!Number.isFinite(at) || now - at > Math.max(3 * tick, MIN_DEAD_SEC) * 1000) {
    const reason = `alive_at ${String(state.alive_at ?? "-")} 이후 응답 없음`
    return loopProcess !== false ? { alive: false, reason, recheck: true } : { alive: false, reason }
  }
  if (loopProcess === false) return { alive: false, reason: `pid ${String(state.pid)} 를 다른 프로그램이 쓴다` }
  return { alive: true, state }
}

// pipeline.stall_ticks 를 읽는다. 생략이면 기본값이고, 판정은 키 정의 표의 stallTicksForm 이 한다. 틀리면 타입 구역의 한 꼴로 ConfigError 다
export function stallTicks(value: unknown): Record<StallTickState, number> {
  return readFrom(PIPELINE, "pipeline", { pipeline: value === undefined ? {} : { stall_ticks: value } }, ["stall_ticks"]).stall_ticks as Record<StallTickState, number>
}
