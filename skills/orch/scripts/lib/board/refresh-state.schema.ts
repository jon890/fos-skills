import type { Conditions } from "./issue-conditions.ts"
import { isObject } from "../../core/json.ts"
import type { Snapshot } from "../github/refresh-query.ts"

export const STORED = {
  path: "~/.cache/orch/board-refresh/<보드 해시>/<저장소 해시>/state.json",
  summary: "저장 보드별 마지막 조회와 남은 페이지, 외부 업무 상태, 후보별 전달 결과, 이슈의 조건으로 닫을 목록을 기록한다.",
  cleanup: "연결이 사라진 조회는 다음 회차에 지우고 전달 기록은 같은 근거를 다시 보내지 않도록 남긴다.",
}
export type Result = {
  revision: string
  lastRevision?: string
  last?: Snapshot
  at?: number
  detailAt?: number
  // 외부 업무를 마지막으로 시도한 시각. 회차 상한에 밀린 업무를 먼저 읽는다
  tried?: number
  progress?: Snapshot
  // unsupported 는 읽었지만 비교할 수 없는 연결이다. 실패로 세지 않는다
  status: "ok" | "failed" | "deferred" | "unsupported"
  reason?: string
}
// keys 는 근거로 쓴 대상, at 은 그 근거로 마지막에 확인한 시각이다. 근거를 다시 읽지 못한 회차에도 후보를 남기는 데 쓴다
// closable 은 자동 닫기의 대상이다. hold 는 마지막으로 닫지 못한 이유, approval 은 쓰기 권한자가 이슈에 달면 근거가 인정되는 댓글이다
export type Finding = { peer?: string; key: string; reason: string; revision: string; keys?: string[]; at?: number; closable?: true; hold?: string; approval?: string }
export type State = {
  auto?: number
  finished?: number
  pending: string[]
  results: Record<string, Result>
  // 외부 업무 조회 결과. GitHub 대기열과 따로 돈다
  tasks: Record<string, Result>
  candidates: Finding[]
  // 수신 Run과 근거별 영수증. 전송을 시작했으면 영수증이 없더라도 다시 보내지 않는다.
  // 자동 닫기를 켠 저장소에만 있다. armed 는 닫을 목록을 알리고 난 시각이고, 그 뒤 회차부터 닫는다. tried 는 이슈마다 마지막으로 닫으려 한 결과다
  closing?: { armed?: number; tried: Record<string, { at: number; hold?: string; approval?: string }> }
  // 이슈의 끝나는 조건으로 닫을 목록. 설정 issues.close_by_conditions 를 켠 저장소에만 있다
  conditions?: Conditions
  delivery: Record<string, { status: "unknown" | "failed" | "sent"; receipt?: string }>
}

export function parseState(text?: string): State {
  if (text === undefined) return { pending: [], results: {}, tasks: {}, candidates: [], delivery: {} }
  const value = JSON.parse(text)
  if (!isObject(value) || !isObject(value.delivery) || !isObject(value.results) || !Array.isArray(value.pending) || !Array.isArray(value.candidates)) throw new Error("새로 고침 기록을 읽지 못했다")
  return { ...value, tasks: isObject(value.tasks) ? value.tasks : {} } as State
}
