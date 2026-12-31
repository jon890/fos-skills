// 동기 조회를 다른 스레드에서 끝내고, 제한 시간이 지나면 그 스레드를 멈춘다.
// 결과는 호출자가 검사한다. 시간이 넘거나 스레드가 실패하면 ok: false 만 돌려준다.

import { Worker } from "node:worker_threads"

// 부모의 Git 위치는 한 저장소를 가리킨다. 목록은 등록된 저장소마다 git -C 로 읽으므로 그 값을 넘기지 않는다.
const GIT_PLACE = ["GIT_DIR", "GIT_WORK_TREE", "GIT_COMMON_DIR"]

function workerEnv(): Record<string, string> {
  const blocked = new Set(GIT_PLACE)
  const env: Record<string, string> = {}
  for (const [key, value] of Object.entries(process.env)) {
    if (value !== undefined && !blocked.has(key)) env[key] = value
  }
  return env
}

export function runOffThread(url: URL, timeoutMs: number, options?: { env?: NodeJS.ProcessEnv; signal?: AbortSignal; workerData?: unknown }): Promise<unknown> {
  return new Promise((resolve) => {
    const signal = options?.signal
    if (signal?.aborted) return resolve({ ok: false })
    const worker = new Worker(url, { env: options?.env ?? workerEnv(), workerData: options?.workerData })
    let settled = false
    const finish = (value: unknown) => {
      if (settled) return
      settled = true
      clearTimeout(timer)
      signal?.removeEventListener("abort", abort)
      void worker.terminate()
      resolve(value)
    }
    const abort = () => finish({ ok: false })
    signal?.addEventListener("abort", abort, { once: true })
    const timer = setTimeout(() => finish({ ok: false }), timeoutMs)
    worker.once("message", (value) => finish(value))
    worker.once("error", () => finish({ ok: false }))
    worker.once("exit", () => {
      if (!settled) finish({ ok: false })
    })
  })
}
