// worker 상태 판정 한 벌이다. 한 워크트리(또는 한 dispatch)의 worker 행, PR, 앞선 커밋 수, 터미널 화면을 받아 넷 가운데 하나로 정한다.
// 사용처: cleanup-sweep.ts(일하는 중 먼저 건너뛰기, PR 없이 끝난 워크트리, 남은 프로세스 끄기), orch-doctor.ts(--run 의 WORKER-STATE 줄),
// wait-important.ts(화면이 작업 중인 worker 를 끊긴 것으로 보지 않기).
// 예전에는 스크립트마다 dispatch 상태, PR 상태, 터미널 소유를 따로 읽어, 같은 worker 를 한쪽은 끝났다고, 다른 쪽은 아니라고 봤다.
//
// 상태:
//     working     일하는 중. 치우지 않는다
//     done        끝남. 치워도 된다(워크트리, 터미널, 남은 프로세스)
//     taken_over  사용자가 넘겨받음. 코디네이터가 건드리지 않는다
//     unknown     판정 못 함. reason 에 이유를 둔다
//
// 행의 분류:
//     살아 있음   workerState 가 working, ready 이거나, dispatchStatus 가 pending, dispatched, running 이고 workerState 가
//                abandoned, failed, stopped 가 아니며 반납(released)되지 않았다
//     끝남       살아 있지 않고, dispatchStatus 가 completed, failed, canceled 이거나 workerState 가 succeeded, fenced 이거나
//                반납됐다(terminalState 나 resource.releaseState 가 released). failed 도 끝난 것으로 본다(사용자 결정 2026-10-30).
//                같은 워크트리로 다시 맡길 일이 있으면 새 워크트리로 띄운다.
//                다만 정리 도구는 그 경로의 가장 최근 dispatch 가 끊긴(lost) failed 면 워크트리를 남긴다(아래 「failed 의 이유」, 사용자 결정 2026-11-20)
//     그 밖      끊긴 dispatch(dispatched 인데 workerState 가 abandoned 같은 것)다
//
// 넘겨받은 터미널: resource.ownershipState 가 user_owned 이고 그 행의 터미널 handle 이 own(호출자가 코디네이터 것으로 확인한 handle)에 없다.
// 에이전트 작업 중 화면: core/screen.ts 의 working(작업 중)과 permission(권한 확인 창에서 기다림)이다.
//
// 판정 (위에서부터 처음 걸린 것):
//     1  행이 없다                                                    unknown     그 경로의 dispatch 를 모른다
//     2  살아 있는 행 가운데 넘겨받지 않은 것이 있다                   working     살아 있는 dispatch
//     3  살아 있는 행의 화면이 에이전트 작업 중이다                    working     user_takeover 표시지만 화면이 작업 중이다.
//                                                                                새 세션에서 띄운 worker 를 Orca 가 이렇게 적는다(실측 2026-10-29)
//     4  살아 있는 행이 있다(모두 넘겨받았고 화면이 작업 중이 아니다)  taken_over
//     5  살아 있지 않은 행의 읽은 화면이 넘겨받은 터미널이다           taken_over  끝난 dispatch 의 터미널에 사용자가 들어왔다
//     6  살아 있지 않은 행의 화면이 에이전트 작업 중이다               working     dispatch 상태와 달리 에이전트가 돌고 있다
//     7  끝나지 않은 행이 있다                                         unknown     끝나지 않은 dispatch
//     8  PR 을 보지 않았다 / 조회 실패                                 unknown
//     9  PR 이 MERGED 다                                               done
//     10 PR 이 OPEN 이다                                               working     worker 가 머지까지 맡는다
//     11 PR 이 머지 없이 CLOSED 다                                     unknown
//     12 PR 이 없고 앞선 커밋을 세지 않았거나 세지 못했다              unknown
//     13 PR 이 없고 base 보다 앞선 커밋이 0 개다                       done
//     14 PR 이 없고 앞선 커밋이 있다                                   unknown
//     화면은 screens 에 든 handle 만 본다. 없는 handle 은 화면을 읽지 못했거나 터미널이 없는 것이다.
//     5 와 6 은 화면을 읽은 터미널에만 걸린다. 닫힌 터미널의 옛 소유 표시로 끝난 worker 를 붙잡지 않는다.
//
// judge 는 조회하지 않는다. 화면이 필요한 handle 은 screenHandles 로 고르고 readScreens 로 읽어 넘긴다.
//
// failed 의 이유(failedKind. dispatchStatus 가 failed 인 행만):
//     lost     projection.stage.detail 이 LOST_DETAILS 가운데 하나다.
//              terminal_missing: Orca 가 재시작 복구에서 worker 터미널을 잃고 닫은 dispatch 다.
//              실측(2026-11-20, 모든 Run 의 terminal_missing 48행): dispatch 의 lastFailure 가 모두
//              「The assigned worker terminal is no longer live after orchestration recovery.」 였고, Run 에는 stopReason lost 인 멈춤 보고가 왔다
//              process_exited: 에이전트 프로세스가 스스로 끝나 닫힌 dispatch 다(Orca 의 「Agent process lost」).
//              2026-12-06 에 오류로 보고 정리해, 다시 띄우기 전에 워크트리가 지워졌다(docs/features/orch/machine-load/spec.md REQ10).
//              행의 detail 만으로는 사람이나 코디네이터가 터미널을 닫은 것과 구분하지 못한다(실측 2026-11-20 74건 가운데 68건이
//              「Terminal closed by operator request」). 그래서 heldDispatch 는 PR 이 MERGED 인 경로에서는 process_exited 를 남기지 않는다.
//              보드도 머지 뒤 process_exited 를 done 으로 본다(core/board-workers.ts 의 exitedAfterMerge)
//     error    detail 이 ERROR_DETAILS 가운데 하나다. worker 보고(settled), 코디네이터 중지(process_stopped), 버림(abandoned),
//              띄우기 실패(agent_readiness, dispatch_input)
//     unknown  detail 이 없거나 모르는 값이다. 끊김인지 오류인지 몰라 정리 도구는 lost 처럼 남긴다
// heldDispatch 는 경로의 worker 행을 Run 마다 나눠 각 Run 의 가장 최근 행(worker-list 는 최신 dispatch 를 먼저 낸다)을 본다.
//     하나라도 lost 나 unknown 이면 그 행을 낸다. Run 사이의 순서는 확인하지 못해 남기는 쪽으로 본다.
//     살아 있지도 끝나지도 않은 행(dispatched 인데 workerState 가 abandoned 같은 것)도 unknown 이다. 복구가 failed 로 닫기 전의 끊김일 수 있다.
//     같은 Run 에서 resume 이나 새 dispatch 가 떴으면 가장 최근 행이 그것이라 그 Run 은 보통 규칙으로 돌아간다
// unsuccessfulEnd 는 같은 방식으로 각 Run 의 가장 최근 행을 보고, 성공으로 끝나지 않은 행(dispatchStatus 가 failed, canceled)을 낸다.
//     띄우기 실패(START_FAILURE_DETAILS), 코디네이터 중지(process_stopped), 실패 보고, 버림이 모두 든다.
//     정리 도구는 PR 이 머지되지 않은 그 워크트리를 치우더라도 지시서는 남긴다. 다시 띄울 때 같은 지시서를 쓴다.
//     예전에는 띄우기 실패만 남겨 worker-stop 으로 멈춘 worker 의 지시서가 사라졌다(2026-12-04 ctx_bfacb742816e)

import { objectOr } from "../../core/json.ts"
import { orcaJson } from "../orca.ts"
import { readScreen, screenLines, screenRendered } from "../../core/screen.ts"
import type { ScreenState } from "../../core/screen.ts"

type Row = Record<string, unknown>

export type WorkerState = "working" | "done" | "taken_over" | "unknown"
export type Verdict = { state: WorkerState; reason: string }
// PR 이 없으면 'none', 조회가 실패했으면 'error' 다
export type PrFact = { state: string; number?: unknown } | "none" | "error"
export type Facts = {
  rows: Row[]
  // 보지 않았으면 undefined 다. PR 이 필요한 판정(8 부터)은 unknown 이 된다
  pr?: PrFact
  // base 보다 앞선 커밋 수. 세지 않았으면 undefined, 세지 못했으면 null 이다
  ahead?: number | null
  screens?: ReadonlyMap<unknown, ScreenState>
  own?: ReadonlySet<unknown>
}

export const LIVE_WORKER = new Set(["working", "ready"])
export const LIVE_DISPATCH = new Set(["pending", "dispatched", "running"])
export const LOST_WORKER = new Set(["abandoned", "failed", "stopped"])
export const FINISHED_DISPATCH = new Set(["completed", "failed", "canceled"])
export const FINISHED_WORKER = new Set(["succeeded", "fenced"])
const AGENT_BUSY = new Set<ScreenState>(["working", "permission"])

function given(value: unknown): boolean {
  return value !== undefined && value !== null && value !== ""
}

function handlesOf(row: Row): unknown[] {
  return [...new Set([objectOr(row.resource).terminalHandle, row.agentTerminalHandle].filter(given))]
}

function released(row: Row): boolean {
  return row.terminalState === "released" || objectOr(row.resource).releaseState === "released"
}

export function isLive(row: Row): boolean {
  const worker = String(row.workerState ?? "")
  if (LIVE_WORKER.has(worker)) return true
  return LIVE_DISPATCH.has(String(row.dispatchStatus ?? "")) && !LOST_WORKER.has(worker) && !released(row)
}

export function isFinished(row: Row): boolean {
  if (isLive(row)) return false
  return FINISHED_DISPATCH.has(String(row.dispatchStatus ?? "")) || FINISHED_WORKER.has(String(row.workerState ?? "")) || released(row)
}

function takenOver(row: Row, own: ReadonlySet<unknown>): boolean {
  return objectOr(row.resource).ownershipState === "user_owned" && !handlesOf(row).some((h) => own.has(h))
}

function id(row: Row): string {
  return String(row.dispatchId ?? "?")
}

function ids(rows: Row[]): string {
  return rows.map(id).join(", ")
}

function mark(row: Row): string {
  const resource = objectOr(row.resource)
  return String(resource.retainedReason ?? resource.ownershipState ?? "")
}

// 그 행의 터미널 가운데 화면이 busy 인 handle. 없으면 undefined 다
function busyHandle(row: Row, screens: ReadonlyMap<unknown, ScreenState>): unknown {
  return handlesOf(row).find((h) => AGENT_BUSY.has(screens.get(h) as ScreenState))
}

function screenOf(row: Row, screens: ReadonlyMap<unknown, ScreenState>): string {
  const seen = handlesOf(row).filter((h) => screens.has(h))
  return seen.length ? seen.map((h) => `${String(h)} ${screens.get(h)}`).join(", ") : "못 읽음"
}

// 머리 주석의 「판정」.
export function judge(facts: Facts): Verdict {
  const { rows, pr, ahead } = facts
  const screens = facts.screens ?? new Map<unknown, ScreenState>()
  const own = facts.own ?? new Set<unknown>()
  if (rows.length === 0) return { state: "unknown", reason: "그 경로의 dispatch 를 모른다" }

  const live = rows.filter(isLive)
  const plain = live.filter((row) => !takenOver(row, own))
  if (plain.length) return { state: "working", reason: `살아 있는 dispatch ${ids(plain)}` }
  for (const row of live) {
    const busy = busyHandle(row, screens)
    if (busy !== undefined) {
      return { state: "working", reason: `${mark(row)} 표시지만 화면이 작업 중이다(${id(row)}, ${String(busy)})` }
    }
  }
  if (live.length) {
    return { state: "taken_over", reason: `사용자가 넘겨받은 터미널(${live.map((row) => `${id(row)} ${mark(row)}, 화면 ${screenOf(row, screens)}`).join("; ")})` }
  }

  const seen = rows.filter((row) => handlesOf(row).some((h) => screens.has(h)))
  const taken = seen.filter((row) => takenOver(row, own))
  if (taken.length) return { state: "taken_over", reason: `끝난 dispatch 의 터미널을 사용자가 넘겨받았다(${taken.map((row) => `${id(row)} ${mark(row)}`).join(", ")})` }
  for (const row of seen) {
    const busy = busyHandle(row, screens)
    if (busy !== undefined) return { state: "working", reason: `dispatch ${id(row)} 가 ${String(row.dispatchStatus ?? row.workerState)} 지만 화면이 작업 중이다(${String(busy)})` }
  }
  const open = rows.filter((row) => !isFinished(row))
  if (open.length) return { state: "unknown", reason: `끝나지 않은 dispatch ${ids(open)}` }

  const done = `끝난 dispatch ${ids(rows)}`
  if (pr === undefined) return { state: "unknown", reason: `${done}, PR 을 보지 않았다` }
  if (pr === "error") return { state: "unknown", reason: `${done}, PR 조회 실패` }
  if (pr !== "none") {
    const number = given(pr.number) ? ` #${String(pr.number)}` : ""
    if (pr.state === "MERGED") return { state: "done", reason: `${done}, PR${number} MERGED` }
    if (pr.state === "OPEN") return { state: "working", reason: `${done}, PR${number} 이 열려 있어 worker 가 머지까지 맡는다` }
    return { state: "unknown", reason: `${done}, PR${number} 이 머지 없이 ${pr.state}` }
  }
  if (ahead === undefined) return { state: "unknown", reason: `${done}, PR 없음, 앞선 커밋을 세지 않았다` }
  if (ahead === null) return { state: "unknown", reason: `${done}, PR 없음, base 보다 앞선 커밋을 세지 못했다` }
  if (ahead === 0) return { state: "done", reason: `${done}, PR 없음, base 보다 앞선 커밋 0 개` }
  return { state: "unknown", reason: `${done}, PR 없음, base 보다 앞선 커밋 ${ahead} 개` }
}

export type FailedKind = "lost" | "error" | "unknown"
export type Held = { kind: "lost" | "unknown"; dispatch: string; detail: string; row: Row }

export const EXITED_DETAIL = "process_exited"
export const LOST_DETAILS = new Set(["terminal_missing", EXITED_DETAIL])

// 에이전트나 터미널이 사라진 근거가 행에 있는가. Orca 의 생존 판정(liveness)이 exited 이거나, 끊긴 이유가 위의 둘이다.
// 터미널을 읽지 못한 것이나 unverifiable 판정만으로는 사라졌다고 하지 않는다
export function terminalGone(row: Row): boolean {
  const { stage, liveness } = objectOr(row.projection)
  return LOST_DETAILS.has(String(objectOr(stage).detail)) || objectOr(liveness).verdict === "exited"
}

export const ERROR_DETAILS = new Set(["settled", "process_stopped", "abandoned", "agent_readiness", "dispatch_input"])
export const START_FAILURE_DETAILS = new Set(["agent_readiness", "dispatch_input"])

// 머리 주석의 「failed 의 이유」. failed 가 아니면 null 이다
export function failedKind(row: Row): FailedKind | null {
  if (row.dispatchStatus !== "failed") return null
  const detail = objectOr(objectOr(row.projection).stage).detail
  if (typeof detail === "string" && LOST_DETAILS.has(detail)) return "lost"
  return typeof detail === "string" && ERROR_DETAILS.has(detail) ? "error" : "unknown"
}

// 머리 주석의 「failed 의 이유」 의 heldDispatch. rows 는 한 경로의 worker 행이고 worker-list 순서 그대로다
// merged 는 그 경로 브랜치의 PR 이 MERGED 라는 뜻이다. 그때 process_exited 는 남기지 않는다(머리 주석의 「failed 의 이유」)
export function heldDispatch(rows: Row[], options: { merged?: boolean } = {}): Held | null {
  // Run 마다 첫 행이 그 Run 의 가장 최근 dispatch 다. Run 사이의 순서는 믿지 않고 하나라도 남길 것이면 남긴다
  const seen = new Set<unknown>()
  for (const row of rows) {
    if (seen.has(row.runId)) continue
    seen.add(row.runId)
    const held = heldRow(row)
    if (held && !(options.merged && held.detail === EXITED_DETAIL)) return held
  }
  return null
}

// 각 Run 의 가장 최근 행 가운데 남길 것을 모두 낸다. 주인 없는 워크트리 판정은 첫 하나만으로 끊김을 정하지 않는다
export function heldDispatches(rows: Row[]): Held[] {
  const seen = new Set<unknown>()
  return rows.flatMap((row) => {
    if (seen.has(row.runId)) return []
    seen.add(row.runId)
    const held = heldRow(row)
    return held ? [held] : []
  })
}

const UNSUCCESSFUL_DISPATCH = new Set(["failed", "canceled"])

// 머리 주석의 unsuccessfulEnd. 각 Run 의 가장 최근 행 가운데 성공으로 끝나지 않은 첫 행의 dispatch 와 이유다. 없으면 null 이다.
// why 는 사람이 읽을 이유다(띄우기 실패, 멈춤, 그 밖)
export function unsuccessfulEnd(rows: Row[]): { dispatch: string; detail: string; why: string } | null {
  const seen = new Set<unknown>()
  for (const row of rows) {
    if (seen.has(row.runId)) continue
    seen.add(row.runId)
    const status = String(row.dispatchStatus ?? "")
    if (!UNSUCCESSFUL_DISPATCH.has(status)) continue
    const stage = objectOr(objectOr(row.projection).stage).detail
    const detail = typeof stage === "string" && stage ? stage : `${status}/${String(row.workerState ?? "?")}`
    const why = START_FAILURE_DETAILS.has(detail) ? "띄우기에 실패했다" : detail === "process_stopped" ? "멈췄다" : "성공으로 끝나지 않았다"
    return { dispatch: id(row), detail, why }
  }
  return null
}

function heldRow(row: Row): Held | null {
  const detail = objectOr(objectOr(row.projection).stage).detail
  const shown = given(detail) ? String(detail) : "없음"
  const kind = failedKind(row)
  if (kind === "lost" || kind === "unknown") return { kind, dispatch: id(row), detail: shown, row }
  // 살아 있지도 끝나지도 않은 행(dispatched 인데 workerState 가 abandoned 같은 것)은 복구가 닫기 전의 끊김일 수 있다
  if (kind === null && !isLive(row) && !isFinished(row)) return { kind: "unknown", dispatch: id(row), detail: `${String(row.dispatchStatus ?? "?")}/${String(row.workerState ?? "?")}`, row }
  return null
}

// 끊긴 시각(ms). 행의 resource 반납 시각이다. Orca 는 복구에서 dispatch 를 닫으며 같은 때 반납한다(실측 2026-11-20). 없으면 null
export function heldSince(row: Row): number | null {
  const resource = objectOr(row.resource)
  for (const value of [resource.releaseCompletedAt, resource.releaseRequestedAt]) {
    if (typeof value !== "string" || !value) continue
    // Orca 는 sqlite 꼴 `YYYY-MM-DD HH:MM:SS`(UTC)로 적는다
    const at = Date.parse(/^\d{4}-\d\d-\d\d \d\d:\d\d:\d\d$/.test(value) ? `${value.replace(" ", "T")}Z` : value)
    if (Number.isFinite(at)) return at
  }
  return null
}

// 판정에 화면이 필요한 handle. 살아 있는 행 가운데 넘겨받은 것(판정 3)과, 살아 있지 않은 행 가운데 alive 에 든 터미널(판정 5, 6)이다.
// alive 를 주지 않으면 살아 있지 않은 행의 화면은 고르지 않는다.
export function screenHandles(rows: Row[], own: ReadonlySet<unknown> = new Set(), alive?: ReadonlySet<unknown>): unknown[] {
  const handles = new Set<unknown>()
  for (const row of rows) {
    if (isLive(row)) {
      if (takenOver(row, own)) for (const h of handlesOf(row)) handles.add(h)
    } else if (alive) {
      for (const h of handlesOf(row)) if (alive.has(h)) handles.add(h)
    }
  }
  return [...handles]
}

// 터미널 화면을 읽어 core/screen.ts 의 상태로 낸다. 읽지 못한 handle 은 담지 않는다.
// 화면 대신 지나간 출력이 온 handle(core/screen.ts 의 screenRendered)도 담지 않는다. 지나간 출력은 바뀌지 않아, 작업 중이던 마지막 줄을 믿으면 끊긴 worker 를 계속 일하는 것으로 본다.
// past 면 지나간 출력도 화면처럼 읽는다. 정리(cleanup/steps/worktrees.ts)가 쓴다. 담지 않으면 judge 가 작업 중이라는 근거를 잃고 done 으로 판정해, 아직 일하는 worker 의 터미널과 워크트리를 치울 수 있다
export function readScreens(handles: unknown[], options: { past?: boolean } = {}): Map<unknown, ScreenState> {
  const screens = new Map<unknown, ScreenState>()
  for (const handle of handles) {
    if (typeof handle !== "string" || !handle) continue
    const read = orcaJson<Row>(["terminal", "read", "--terminal", handle, "--screen"])
    if (!read.ok) continue
    const result = objectOr(read.data)
    if (options.past || screenRendered(result)) screens.set(handle, readScreen(screenLines(result)).state)
  }
  return screens
}
