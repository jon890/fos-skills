// 옛 wait 의 끊김 판정을 루프에서 재사용한다. 일부러 끝낸 작업, 끝난 task, 해제된 dispatch, 작업 중인 화면은 알리지 않는다.
// 그 Run 의 기록이 없으면 이미 끊긴 dispatch 를 기록만 하고 보내지 않는다. 같은 틱의 새 끊김은 WORKER-LOST 하나로 보낸다.
// 기록 파일을 읽지 못하거나 JSON 객체가 아니면 던지고 파일을 덮지 않는다. 빈 기록으로 보면 새 끊김을 이력으로 묻고 다른 Run 의 기록도 지운다.

import { writeFileAtomic } from "../../../../../modules/kit/atomic-write.ts"
import { isObject, objectOr } from "../../core/json.ts"
import { lostWorkers, retriedLost, deliberateEnd, taskClosed } from "../../core/lost-workers.ts"
import type { Json, Lost } from "../../core/lost-workers.ts"
import { orcaJson } from "../orca.ts"
import { workerRows } from "./workers.ts"
import { judge, readScreens, screenHandles } from "./worker-state.ts"
import { lostOfRun, parseWaitImportantLost, type WaitImportantLost } from "./wait-important-lost.schema.ts"
import { savedText } from "../fs.ts"
import { makeParent } from "../paths.ts"
import { stateFile, StateUnavailable, type StateFile } from "../state-layout.ts"
import { fire } from "../coordinator/events.ts"
import { notifyRun } from "../coordinator/run-notice.ts"
import { lostNotice } from "../coordinator/notice-digest.ts"
import { orphanNote, orphansAt } from "../cleanup/orphans.ts"
import { RunDeadline } from "../proc.ts"

const err = (line: string) => console.error(line)

function orcaResult(args: string[]): Json | null {
  const got = orcaJson<Json>(["orchestration", ...args])
  if (!got.ok) throw new Error(got.error)
  return got.data
}

function latestDispatch(taskId: unknown): Json {
  return objectOr(orcaResult(["dispatch-show", "--task", String(taskId)])?.dispatch)
}

// 파일이 없을 때만 빈 기록이다
function loadState(file: StateFile): WaitImportantLost {
  try {
    const text = savedText(file)
    if (text === null) return {}
    const value: unknown = JSON.parse(text)
    if (!isObject(value)) throw new Error("JSON 객체가 아니다")
    return parseWaitImportantLost(value)
  } catch (e) {
    // 상태를 옮기는 중이면 기록이 깨진 것이 아니다
    if (e instanceof StateUnavailable) throw e
    throw new Error(`끊김 기록을 읽지 못했다: ${file}: ${(e as Error).message}`, { cause: e })
  }
}

function loadReported(file: StateFile, runId: string): Record<string, string> {
  return lostOfRun(loadState(file), runId)
}

function saveReported(file: StateFile, runId: string, kinds: Record<string, string>, repo: string, touch = false): boolean {
  if (Object.keys(kinds).length === 0 && !touch) return true
  try {
    return file.write((path) => {
      const data = loadState(file)
      const now = new Date().toISOString().replace(/\.\d{3}Z$/, "Z")
      const entry = lostOfRun(data, runId)
      data[runId] = entry
      for (const [dispatch, kind] of Object.entries(kinds)) {
        if (kind === "handled" || !Object.hasOwn(entry, dispatch)) entry[dispatch] = `${kind} ${now}`
      }
      makeParent(path, repo)
      // 쓰는 도중에 끊겨도 앞 내용이 깨지지 않게 옆 파일에 쓰고 바꾼다
      writeFileAtomic(path, `${JSON.stringify(data, null, 1)}\n`)
      return true
    })
  } catch (e) {
    err(`wait-important: 판정한 dispatch 를 ${file} 에 적지 못했다: ${(e as Error).message}`)
    return false
  }
}

function unhandledLost(runId: string, rows: Json[], ignore: Set<unknown>): { found: Lost[]; deliberate: Record<string, string> } {
  const lost = lostWorkers(rows, new Set(rows.map((w) => w.dispatchId))).filter(([d]) => !ignore.has(d))
  const retried = retriedLost(rows, lost)
  const candidates = lost.filter(([d]) => !retried.has(d))
  if (candidates.length === 0) return { found: [], deliberate: {} }
  const tasks = orcaResult(["task-list", "--run", runId])?.tasks
  if (!Array.isArray(tasks)) return { found: [], deliberate: {} }
  const byTask = new Map(tasks.map((value) => objectOr(value)).map((t) => [t.id, t]))
  const taskOf = new Map(rows.map((w) => [w.dispatchId, w.taskId]))
  const found: Lost[] = []
  const deliberate: Record<string, string> = {}
  const latestOf = new Map<unknown, Json>()
  for (const [dispatch, stage] of candidates) {
    const taskId = taskOf.get(dispatch)
    const task = byTask.get(taskId)
    if (!task || taskClosed(task)) continue
    if (!latestOf.has(taskId)) latestOf.set(taskId, latestDispatch(taskId))
    const latest = latestOf.get(taskId) ?? {}
    if (latest.id !== dispatch) continue
    const reason = deliberateEnd(latest)
    if (reason) deliberate[dispatch] = reason
    else found.push([dispatch, stage])
  }
  return { found, deliberate }
}

function dropWorking(rows: Json[], lost: Lost[]): Lost[] {
  const byDispatch = new Map(rows.map((w) => [w.dispatchId, w]))
  return lost.filter(([dispatch, stage]) => {
    const row = byDispatch.get(dispatch)
    if (!row) return true
    const handles = new Set([row.agentTerminalHandle, objectOr(row.resource).terminalHandle].filter(Boolean))
    // 프로세스가 끝난 열린 dispatch 는 행만으로는 살아 있어 judge 가 늘 working 이다. 화면만 본다
    if (stage === "liveness_exited") {
      const screens = readScreens([...handles])
      const busy = [...screens].find(([, state]) => state === "working" || state === "permission")
      if (!busy) return true
      err(`wait-important: ${dispatch} 는 ${String(stage)} 로 보이지만 끊긴 것으로 보지 않는다: 화면이 작업 중이다(${String(busy[0])} ${busy[1]})`)
      return false
    }
    const verdict = judge({ rows: [row], screens: readScreens(screenHandles([row], new Set(), handles)) })
    if (verdict.state !== "working") return true
    err(`wait-important: ${dispatch} 는 ${String(stage)} 로 보이지만 끊긴 것으로 보지 않는다: ${verdict.reason}`)
    return false
  })
}

// 끊긴 worker 의 워크트리에 남은 부모 없는 프로세스(lib/cleanup/orphans.ts). 워크트리를 모르면 빈 문자열이다
function leftovers(row: Json): string {
  const id = String(objectOr(row.resource).worktreeId ?? "")
  const at = id.indexOf("::")
  const dir = at < 0 ? "" : id.slice(at + 2)
  if (!dir) return ""
  try {
    return orphanNote(orphansAt(dir))
  } catch (e) {
    // 틱 기한 초과는 루프가 처리한다. 그 밖의 예외로 끊김 알림을 막지 않는다
    if (e instanceof RunDeadline) throw e
    return orphanNote({ ok: false, error: (e as Error).message })
  }
}

export async function watchLost(repo: string, run: string, base: string, workers?: ReturnType<typeof workerRows>): Promise<void> {
  const file = stateFile(repo, "wait-important-lost.json")
  const got = workers ?? workerRows(run)
  if (!got.ok) throw new Error(got.error)
  // 기록이 없는 Run 은 처음 보는 것이다. 이미 끊긴 이력은 알리지 않고 적기만 한다.
  const first = !Object.hasOwn(loadState(file), run)
  const reported = loadReported(file, run)
  const found = unhandledLost(run, got.rows, new Set(Object.keys(reported)))
  const lost = dropWorking(got.rows, found.found)
  if (!saveReported(file, run, found.deliberate, repo)) throw new Error("끊김 기록 저장 실패")
  if (first) {
    const history = Object.fromEntries(lost.map(([dispatch]) => [dispatch, "history"]))
    if (!saveReported(file, run, history, repo, true)) throw new Error("끊김 기록 저장 실패")
    return
  }
  if (lost.length === 0) return
  const lines = lost.map(([dispatch, stage]) => {
    const row = got.rows.find((row) => row.dispatchId === dispatch) ?? {}
    return `${dispatch} stage=${String(stage)}${leftovers(row)}`
  })
  const sent = notifyRun(run, "WORKER-LOST", lostNotice(lines))
  if (!sent.ok) throw new Error(`NOTICE-FAIL WORKER-LOST ${sent.error}`)
  // 이벤트 설정 오류가 이미 전송한 메시지의 중복 전송으로 이어지지 않게 먼저 기록한다.
  const recorded = Object.fromEntries(lost.map(([dispatch]) => [dispatch, "lost"]))
  if (!saveReported(file, run, recorded, repo)) throw new Error("끊김 기록 저장 실패")
  for (const [dispatch, stage] of lost) {
    const row = got.rows.find((row) => row.dispatchId === dispatch) ?? {}
    try {
      await fire("worker-lost", { worker: { task: row.taskId ?? null, dispatch, terminal: row.agentTerminalHandle ?? null, worktree: null, spec: null }, stage }, { repo, run, base })
    } catch (error) {
      err(`worker-lost 이벤트 실패: ${String(error)}`)
    }
  }
}

export { LIVE_STATUSES, LOST_WORKER_STATES, lostWorkers, retriedLost, deliberateEnd, taskClosed } from "../../core/lost-workers.ts"
export type { Json, Lost } from "../../core/lost-workers.ts"
