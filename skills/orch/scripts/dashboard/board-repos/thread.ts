// 동기 조회를 다른 스레드에서 끝내고, 제한 시간이 지나면 그 스레드를 멈춘다.
// 결과는 호출자가 검사한다. 시간이 넘거나 스레드가 실패하면 ok: false 만 돌려준다.

import { Worker } from "node:worker_threads"

export function runOffThread(url: URL, timeoutMs: number): Promise<unknown> {
  return new Promise((resolve) => {
    const worker = new Worker(url)
    let settled = false
    const finish = (value: unknown) => {
      if (settled) return
      settled = true
      clearTimeout(timer)
      void worker.terminate()
      resolve(value)
    }
    const timer = setTimeout(() => finish({ ok: false }), timeoutMs)
    worker.once("message", (value) => finish(value))
    worker.once("error", () => finish({ ok: false }))
    worker.once("exit", () => {
      if (!settled) finish({ ok: false })
    })
  })
}
