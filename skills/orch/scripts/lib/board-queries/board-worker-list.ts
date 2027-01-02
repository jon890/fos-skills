// 보드에서 쓰는 worker 목록. 명령 실행은 호출자가 맡는다.

import { readWorkers, workerPage } from "../worker/worker-pages.ts"
import type { WorkerMemory } from "../worker/worker-lists.schema.ts"
import type { PageRequest } from "../worker/worker-pages.ts"

const LIVE_DISPATCH = new Set(["pending", "dispatched", "running"])

// 끝난 dispatch. 새 모양은 outcome 이 succeeded·failed 이거나 state 가 abandoned 다
const ENDED_OUTCOME = new Set(["succeeded", "failed"])

type WorkerRow = {
  dispatchId?: string
  dispatchStatus?: string
  workerState?: string
  agentTerminalHandle?: string
  resource?: { worktreeId?: string }
  outcome?: string
  state?: string
  terminal?: string
  workspace?: string
  projection?: {
    host?: { id?: string }
    stage?: { activity?: string }
    evidence?: { liveStatus?: string }
    liveness?: { verdict?: string }
  }
}

// 일하는 dispatch 인가. 옛 모양은 dispatchStatus, structured 모드의 새 모양은 outcome 과 state 로 본다.
function isLiveWorker(value: unknown): value is WorkerRow {
  if (!value || typeof value !== "object") return false
  const w = value as WorkerRow
  if (w.dispatchStatus !== undefined) return LIVE_DISPATCH.has(w.dispatchStatus)
  if (w.outcome === undefined && w.state === undefined) return false
  return (w.outcome === undefined || !ENDED_OUTCOME.has(w.outcome)) && w.state !== "abandoned"
}

export function boardWorkers(workers: readonly unknown[]) {
  return workers.filter(isLiveWorker).map((w) => {
    const tree = (w.resource && w.resource.worktreeId) || w.workspace || ""
    const path = tree.includes("::") ? (tree.split("::").pop() ?? "") : tree
    const projection = w.projection
    const fresh = projection?.evidence?.liveStatus === "fresh" && projection.liveness?.verdict === "live"
    return {
      id: w.dispatchId,
      terminal: w.agentTerminalHandle || w.terminal || "",
      state: w.workerState || (w.dispatchStatus === undefined ? w.state : "") || "",
      worktree: path.split("/").filter(Boolean).pop() || "",
      ...(fresh && typeof projection.stage?.activity === "string" ? { activity: projection.stage.activity } : {}),
      ...(typeof projection?.host?.id === "string" && projection.host.id ? { host: projection.host.id } : {}),
    }
  })
}

// 멈춤 판정(board-worker-marks.ts)에 넘길 행. 판정이 읽는 칸만 남긴다. 판정은 옛 모양(dispatchStatus)만 본다
export type OpenRow = { dispatchId: string; dispatchStatus: string; agentTerminalHandle: string; resource: { worktreeId: string }; projection: { liveness: { verdict: string } } }

function openRows(workers: readonly unknown[]): OpenRow[] {
  return workers.filter(isLiveWorker).flatMap((w) =>
    w.dispatchId && w.dispatchStatus !== undefined
      ? [
          {
            dispatchId: w.dispatchId,
            dispatchStatus: w.dispatchStatus,
            agentTerminalHandle: w.agentTerminalHandle ?? "",
            resource: { worktreeId: w.resource?.worktreeId ?? "" },
            projection: { liveness: { verdict: w.projection?.liveness?.verdict ?? "" } },
          },
        ]
      : [],
  )
}

// 끝까지 읽은 행의 기억(lib/worker/worker-pages.ts). 보드 창은 한 프로세스에서 계속 돌아 메모리에 둔다. 창이 보는 Run 하나만 남긴다
export type BoardWorkerMemory = Map<string, WorkerMemory>
const shared: BoardWorkerMemory = new Map()

// worker-list 는 페이지를 나눌 수 있다. 한 페이지만 읽어 살아 있는 dispatch 를 빠뜨리면 닫힌 질문이 보드에 남는다.
// workers 는 창이 그리는 값, open 은 같은 행으로 멈춤 판정에 넘길 값이다. 판정이 목록을 다시 읽지 않게 함께 낸다
export async function readBoardWorkerList(runId: string, run: (argv: string[]) => Promise<string>, memories: BoardWorkerMemory = shared, belongs?: (row: WorkerRow) => boolean) {
  const cursors = new Set<string>()
  const fetch = async ({ state, cursor }: PageRequest) => {
    // 좁힌 조회와 전체 조회는 커서 값이 같을 수 있어 상태와 함께 본다
    const key = JSON.stringify([state, cursor])
    if (cursor && cursors.has(key)) throw new Error("worker 목록의 다음 페이지가 앞 페이지와 같아요")
    if (cursor) cursors.add(key)
    const args = ["orca", "orchestration", "worker-list", "--run", runId, ...(state ? ["--terminal-state", state] : []), "--full", ...(cursor ? ["--cursor", cursor] : []), "--json"]
    const data = JSON.parse(await run(args))
    if (data?.ok === false) throw new Error("worker 목록 조회 실패")
    const result = data?.result || data
    const rows = result.workers || result.dispatches
    if (!Array.isArray(rows)) throw new Error("worker 목록을 읽지 못했어요")
    return workerPage(result, rows)
  }
  const reading = readWorkers(memories.get(runId) ?? null, Date.now(), false)
  let step = reading.next()
  while (!step.done) {
    const request = step.value
    // 좁힌 조회의 실패는 끝까지 읽기로 돌아간다
    step = reading.next(request.state ? await fetch(request).catch(() => null) : await fetch(request))
  }
  const { rows, memory } = step.value
  if (memory) {
    memories.clear()
    memories.set(runId, memory)
  }
  const scoped = belongs ? rows.filter(isLiveWorker).filter(belongs) : rows
  return { workers: boardWorkers(scoped), open: openRows(scoped) }
}

export async function readBoardWorkers(runId: string, run: (argv: string[]) => Promise<string>, belongs?: (row: WorkerRow) => boolean) {
  return (await readBoardWorkerList(runId, run, shared, belongs)).workers
}
