import { isObject } from "../../core/json.ts"
import type { Snapshot } from "../github/refresh-query.ts"

export const STORED = {
  path: "~/.cache/orch/board-refresh/<보드 해시>/<저장소 해시>/state.json",
  summary: "저장 보드별 마지막 조회와 남은 페이지, 후보별 전달 결과를 기록한다.",
  cleanup: "연결이 사라진 조회는 다음 회차에 지우고 전달 기록은 같은 근거를 다시 보내지 않도록 남긴다.",
}
export type Result = {
  revision: string
  lastRevision?: string
  last?: Snapshot
  at?: number
  detailAt?: number
  progress?: Snapshot
  // unsupported 는 읽었지만 비교할 수 없는 연결이다. 실패로 세지 않는다
  status: "ok" | "failed" | "deferred" | "unsupported"
  reason?: string
}
export type Finding = { peer?: string; key: string; reason: string; revision: string }
export type State = {
  auto?: number
  finished?: number
  pending: string[]
  results: Record<string, Result>
  candidates: Finding[]
  // 수신 Run과 근거별 영수증. 전송을 시작했으면 영수증이 없더라도 다시 보내지 않는다.
  delivery: Record<string, { status: "unknown" | "failed" | "sent"; receipt?: string }>
}

export function parseState(text?: string): State {
  if (text === undefined) return { pending: [], results: {}, candidates: [], delivery: {} }
  const value = JSON.parse(text)
  if (!isObject(value) || !isObject(value.delivery) || !isObject(value.results) || !Array.isArray(value.pending) || !Array.isArray(value.candidates)) throw new Error("새로 고침 기록을 읽지 못했다")
  return value as State
}
