import { LIVE_DISPATCH } from "./workers.ts"
import { objectOr as obj } from "./json.ts"

export type Json = Record<string, any>
export type Lost = [string, unknown]
export const LIVE_STATUSES = LIVE_DISPATCH
export const LOST_WORKER_STATES = new Set(["abandoned", "failed", "stopped"])
const SETTLED_TASK = new Set(["completed", "failed", "abandoned", "canceled", "cancelled"])

// 해제됐거나 비활성인 dispatch 는 살아 있는 worker 가 아니다. questions.ts 가 질문을 닫는 조건과 같다.
export function dispatchReleased(row: Json): boolean {
  const resource = obj(row.resource)
  return (
    row.dispatchStatus === "released" ||
    row.dispatchStatus === "dispatch_inactive" ||
    row.terminalState === "released" ||
    resource.ownershipState === "released" ||
    resource.releaseState === "released"
  )
}

// Orca 는 재시작 복구에서 터미널을 잃은 dispatch 를 failed 로 닫으며 같은 때 반납한다(lib/worker/worker-state.ts 의 「failed 의 이유」).
// 그 반납은 일부러 끝낸 것이 아니다. process_exited 는 행만으로 사람이 닫은 것과 구분하지 못해 여기 넣지 않는다
const lostInRecovery = (row: Json): boolean => row.dispatchStatus === "failed" && obj(obj(row.projection).stage).detail === "terminal_missing"

export function lostWorkers(rows: Json[], watched: Set<unknown>): Lost[] {
  const lost: Lost[] = []
  for (const w of rows) {
    if (!w.dispatchId || !watched.has(w.dispatchId)) continue
    // 정리로 터미널이 사라져도 이미 끝난 dispatch 는 끊김이 아니다
    if (w.dispatchStatus === "completed" || w.dispatchStatus === "abandoned") continue
    if (dispatchReleased(w) && !lostInRecovery(w)) continue
    const projection = obj(w.projection)
    if (projection.outcome === "succeeded" || projection.outcome === "cancelled") continue
    const detail = obj(projection.stage).detail
    if (LOST_WORKER_STATES.has(String(w.workerState)) || w.dispatchStatus === "failed" || detail === "terminal_missing") {
      lost.push([String(w.dispatchId), detail || w.workerState])
    } else if (LIVE_STATUSES.has(String(w.dispatchStatus)) && obj(projection.liveness).verdict === "exited") {
      // 열린 dispatch 인데 worker 프로세스가 끝났다. 보낸 답을 받을 쪽이 없다(머리 주석의 「끊긴 worker」)
      lost.push([String(w.dispatchId), "liveness_exited"])
    }
  }
  return lost
}

export function retriedLost(rows: Json[], lost: Lost[]): Set<string> {
  const liveByTask = new Map<unknown, Set<unknown>>()
  for (const w of rows) {
    if (!w.taskId || !w.dispatchId || !LIVE_STATUSES.has(String(w.dispatchStatus))) continue
    liveByTask.set(w.taskId, new Set([...(liveByTask.get(w.taskId) ?? []), w.dispatchId]))
  }
  const taskOf = new Map(rows.map((w) => [w.dispatchId, w.taskId]))
  const retried = new Set<string>()
  for (const [dispatch] of lost) {
    const live = liveByTask.get(taskOf.get(dispatch))
    if (live && [...live].some((d) => d !== dispatch)) retried.add(dispatch)
  }
  return retried
}

export function deliberateEnd(dispatch: Json): string | null {
  const termination = dispatch.terminationReason || dispatch.termination_reason
  if (termination === "operator_close" || termination === "worker_report") return termination
  let failure = dispatch.lastFailure || dispatch.last_failure
  if (failure === "abandoned") return "abandoned"
  if (typeof failure === "string") {
    try {
      failure = JSON.parse(failure)
    } catch {
      failure = null
    }
  }
  return obj(failure).provenance === "worker_report" ? "worker_report" : null
}

// 끝난 task 의 끊김은 알리지 않는다. failed 도 끝난 일이다. questions.ts 의 SETTLED 와 같은 상태다.
export function taskClosed(task: Json): boolean {
  return SETTLED_TASK.has(String(task.status ?? ""))
}
