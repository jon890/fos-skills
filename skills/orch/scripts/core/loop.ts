import { DEFAULT_TICK_SEC, PIPELINE } from './config-keys.ts'
import type { StallTickState } from './config-keys.ts'
import { readFrom } from './config-zone.ts'

// 기본값은 키 정의 표(config-keys.ts)가 갖는다
export { DEFAULT_STALL_TICKS, DEFAULT_TICK_SEC } from './config-keys.ts'
export type { StallTickState } from './config-keys.ts'
export const MIN_DEAD_SEC = 120

export type LoopState = {
  bundle_version?: string | null
  pid: number
  run: string | null
  runs?: string[]
  repo: string
  tick_sec: number
  started_at: string
  alive_at: string
  last_tick: string | null
  ticks: number
  errors: Record<string, string | null>
  [key: string]: unknown
}

export type LoopStatus = { alive: true; state: LoopState } | { alive: false; reason: string; recheck?: true }

export type RunEntry = { run: string; specs_dir: string | null; registered_at: string; coordinator_terminal: string | null }

// 파일 이름에 쓸 Run. 머리 주석의 「<Run>」
export function runKey(run: string): string {
  return run.replace(/[^A-Za-z0-9_.-]/g, '_')
}

export function judgeLoop(state: LoopState | null, now: number, pidAlive: boolean, loopProcess: boolean | null = null): LoopStatus {
  if (!state) return { alive: false, reason: '없음' }
  const pid = Number(state.pid)
  if (!pidAlive) return { alive: false, reason: `pid ${String(state.pid)} 종료` }
  const tick = typeof state.tick_sec === 'number' && Number.isFinite(state.tick_sec) && state.tick_sec > 0 ? state.tick_sec : DEFAULT_TICK_SEC
  const at = typeof state.alive_at === 'string' ? Date.parse(state.alive_at) : Number.NaN
  if (!Number.isFinite(at) || now - at > Math.max(3 * tick, MIN_DEAD_SEC) * 1000) {
    const reason = `alive_at ${String(state.alive_at ?? '-')} 이후 응답 없음`
    return loopProcess !== false ? { alive: false, reason, recheck: true } : { alive: false, reason }
  }
  return { alive: true, state }
}

// pipeline.stall_ticks 를 읽는다. 생략이면 기본값이고, 판정은 키 정의 표의 stallTicksForm 이 한다. 틀리면 타입 구역의 한 꼴로 ConfigError 다
export function stallTicks(value: unknown): Record<StallTickState, number> {
  return readFrom(PIPELINE, 'pipeline', { pipeline: value === undefined ? {} : { stall_ticks: value } }, ['stall_ticks']).stall_ticks as Record<StallTickState, number>
}
