// 확인 중으로 남은 시작이 실제로 만든 dispatch 가 있는지 모든 Run 에서 찾는다(work-assignment.ts 의 releaseStalePending 이 쓴다).
// 같은 작업을 두 번 띄우지 않으려는 확인이라, 하나라도 읽지 못하거나 형식이 다르면 없는 것으로 보지 않는다.
// Run 을 주지 않은 worker-list 는 부른 터미널에 묶인 Run 만 줄 수 있어 run-list 로 Run 마다 읽는다.
//
// 끝까지 일한 dispatch 는 그 dispatch 의 Task 가 같은 지시서를 쓸 때만 그 시작으로 본다. 한 워크트리에서 다른 지시서를 이어 시키기도 한다.
// Orca 는 끝난 옛 dispatch 의 resource 를 비우기도 한다. 어느 워크트리에서 일했는지 모르는 행도 Task 의 지시서로 가른다.
// 그런 행이 있다는 것만으로 막으면 옛 기록이 남은 컴퓨터에서는 표시가 영영 풀리지 않는다.
import { LIVE_DISPATCH } from "../../core/workers.ts"
import { runWorkers, workerRuns, workerWorktree, type WorkerRow } from "../cleanup/ownership.ts"
import { realPath } from "../fs.ts"
import { allLiveSpecPaths } from "../spec/spec.ts"
import { LIVE_WORKER } from "../worker/worker-state.ts"
import { brokenRow } from "../worker/workers.ts"
import type { StartProbe } from "./work-assignment.ts"

// 끝난 행의 Task 가 쓴 지시서. 살아 있는 행으로 바꿔 물으면 그 행의 Task 를 찾지 못했을 때 null 이 된다.
// 그 Run 의 살아 있는 Task 의 지시서도 함께 오므로 살아 있는 지시서를 먼저 가린 뒤에 부른다
const doneSpecs = (run: string, rows: WorkerRow[]) => allLiveSpecPaths({ runs: [run], workers: rows.map((row) => ({ ...row, runId: run, dispatchStatus: "running" })) })

// spec 은 지시서, worktree 는 이번 요청의 워크트리다. 표시에 적힌 워크트리는 함께 본다
export function startProbe(spec: string, worktree: string): StartProbe {
  return async (pending) => {
    const unread = (reason: string) => ({ clear: false as const, reason: `그 시작의 worker 가 있는지 확인하지 못했다(${reason}). 조회가 되면 다시 부른다` })
    // --environment local 로 띄워도 아래 조회는 환경 변수가 고른 원격으로 간다. 그곳에 없는 것은 이 컴퓨터에 없다는 뜻이 아니다
    const { ORCA_PAIRING_CODE: pairing, ORCA_ENVIRONMENT: environment } = process.env
    if (pairing || (environment && environment !== "local")) return unread("환경 변수가 원격 Orca 를 고른다")
    try {
      const source = realPath(spec)
      const places = new Set([pending.worktree, worktree].map((path) => realPath(path)))
      const runs = [...new Set((await workerRuns()).map((run) => run.id))]
      const workers: WorkerRow[] = []
      const done: { run: string; here: WorkerRow[]; unplaced: WorkerRow[] }[] = []
      for (const run of runs) {
        const rows = await runWorkers(run)
        if (rows.some(brokenRow)) return unread(`Run ${run} 의 worker 행 형식`)
        const ended = { run, here: [] as WorkerRow[], unplaced: [] as WorkerRow[] }
        for (const row of rows) {
          const place = workerWorktree(row)
          const live = LIVE_DISPATCH.has(String(row.dispatchStatus)) || LIVE_WORKER.has(String(row.workerState ?? ""))
          if (live && place !== null && places.has(place)) return { clear: false, reason: `그 워크트리에서 dispatch ${String(row.dispatchId)} 가 일하고 있다` }
          if (live || row.dispatchStatus !== "completed" || pending.prior_dispatches.includes(String(row.dispatchId))) continue
          if (place === null) ended.unplaced.push(row)
          else if (places.has(place)) ended.here.push(row)
        }
        done.push(ended)
        workers.push(...rows.map((row) => ({ ...row, runId: run })))
      }
      const live = allLiveSpecPaths({ runs, workers })
      if (live === null) return unread("살아 있는 Task 목록")
      if (live.has(source)) return { clear: false, reason: "같은 지시서의 worker 가 다른 곳에서 돌고 있다" }
      // 시작을 확인하지 못했을 뿐 이미 끝까지 일한 dispatch 가 있으면, 풀었을 때 끝난 작업을 한 번 더 한다
      for (const { run, here, unplaced } of done) {
        for (const [rows, reason] of [
          [here, "이미 끝났다"],
          [unplaced, "이미 끝났는데 어느 워크트리에서 일했는지 확인하지 못했다"],
        ] as const) {
          if (rows.length === 0) continue
          const specs = doneSpecs(run, rows)
          if (specs === null) return unread(`Run ${run} 에서 끝난 dispatch 의 Task`)
          if (specs.has(source)) return { clear: false, reason: `Run ${run} 에서 같은 지시서의 dispatch(${rows.map((row) => String(row.dispatchId)).join(", ")} 중 하나)가 ${reason}. 결과를 확인한다` }
        }
      }
      return { clear: true }
    } catch (error) {
      return unread((error as Error).message)
    }
  }
}
