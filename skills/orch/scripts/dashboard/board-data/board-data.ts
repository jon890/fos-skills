import { Worker } from "node:worker_threads"
import type { Target } from "./live.ts"
import type { Part, collect } from "./source.ts"

export { readPlan, type PlanFile } from "./plan.ts"
export type { Part, Target }
export type BoardResult = Awaited<ReturnType<typeof collect>>

export function environment(root: string) {
  const env = { ...process.env }
  for (const key of Object.keys(env)) if (/^(ORCH_|GIT_|GH_REPO$|GH_HOST$|GH$|ORCA_(RUN|TERMINAL|PANE|AGENT|WORKTREE))/.test(key)) delete env[key]
  return { ...env, PWD: root, GIT_OPTIONAL_LOCKS: "0" }
}

// 스레드마다 모듈 캐시와 환경을 새로 만든다. plan은 서버가 보관하고 화면에 보내지 않는다.
export function readBoardData(target: Target, part: Part): Promise<BoardResult> {
  return new Promise((resolve) => {
    const error = { state: "error" as const, data: null, message: "자료를 읽지 못했습니다." }
    const worker = new Worker(new URL("./source.ts", import.meta.url), { env: environment(target.root), workerData: { boardQuery: true, target, part } })
    const timer = setTimeout(() => {
      resolve(error)
      void worker.terminate()
    }, 25000)
    worker.once("message", (value) => {
      clearTimeout(timer)
      resolve(value)
    })
    worker.once("error", () => resolve(error))
    worker.once("exit", () => {
      clearTimeout(timer)
      resolve(error)
    })
  })
}
