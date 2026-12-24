// 확인 중으로 남은 시작이 실제로 만든 dispatch 가 있는지 모든 Run 에서 찾는다(work-assignment.ts 의 releaseStalePending 이 쓴다).
// 같은 작업을 두 번 띄우지 않으려는 확인이라, 하나라도 읽지 못하거나 형식이 다르면 없는 것으로 보지 않는다.
// Run 을 주지 않은 worker-list 는 부른 터미널에 묶인 Run 만 줄 수 있어 run-list 로 Run 마다 읽는다.
import { LIVE_DISPATCH } from "../../core/workers.ts"
import { workerRuns, workerWorktree } from "../cleanup/ownership.ts"
import { realPath } from "../fs.ts"
import { allLiveSpecPaths, runSpecPaths } from "../spec/spec.ts"
import { LIVE_WORKER } from "../worker/worker-state.ts"
import { workerRows } from "../worker/workers.ts"
import type { StartProbe } from "./work-assignment.ts"

// spec 은 지시서, worktrees 는 이번 요청의 워크트리다. 표시에 적힌 워크트리는 함께 본다
export function startProbe(spec: string, worktree: string): StartProbe {
  return async (pending) => {
    const unread = (reason: string) => ({ clear: false as const, reason: `그 시작의 worker 가 있는지 확인하지 못했다(${reason}). 조회가 되면 다시 부른다` })
    try {
      const source = realPath(spec)
      const places = new Set([pending.worktree, worktree].map((path) => realPath(path)))
      const runs = [...new Set((await workerRuns()).map((run) => run.id))]
      const workers: Record<string, unknown>[] = []
      for (const run of runs) {
        const listed = workerRows(run, undefined, { requireShape: true })
        if (!listed.ok) return unread(listed.error)
        workers.push(...listed.rows.map((row) => ({ ...row, runId: run })))
      }
      for (const row of workers.filter((entry) => places.has(workerWorktree(entry) ?? ""))) {
        const dispatch = String(row.dispatchId)
        if (LIVE_DISPATCH.has(String(row.dispatchStatus)) || LIVE_WORKER.has(String(row.workerState ?? ""))) return { clear: false, reason: `그 워크트리에서 dispatch ${dispatch} 가 일하고 있다` }
        // 시작을 확인하지 못했을 뿐 이미 끝까지 일한 dispatch 다. 풀면 끝난 작업을 한 번 더 한다
        if (row.dispatchStatus !== "completed" || pending.prior_dispatches.includes(dispatch)) continue
        const specs = runSpecPaths(String(row.runId))
        if (specs === null) return unread(`Run ${String(row.runId)} 의 Task 목록`)
        if (specs.has(source)) return { clear: false, reason: `그 시작의 dispatch ${dispatch} 가 이미 끝났다. 결과를 확인한다` }
      }
      const live = allLiveSpecPaths({ runs, workers })
      if (live === null) return unread("살아 있는 Task 목록")
      return live.has(source) ? { clear: false, reason: "같은 지시서의 worker 가 다른 곳에서 돌고 있다" } : { clear: true }
    } catch (error) {
      return unread((error as Error).message)
    }
  }
}
