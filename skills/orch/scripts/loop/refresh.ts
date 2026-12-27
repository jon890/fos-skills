// 느린 틱과도 독립된 자식이다. 부모는 저장한 시작 시각만 보고 원격 조회나 회차 잠금을 기다리지 않는다.
import { existsSync } from "node:fs"
import { fileURLToPath } from "node:url"
import { boardPath } from "../lib/board/board-file.ts"
import { due, refreshStore } from "../lib/board/refresh-state.ts"
import { RunDeadline, runAsync, withRunDeadline } from "../lib/proc.ts"

function ready(repo: string) {
  const file = boardPath(repo)
  return existsSync(file) && due(refreshStore(file, repo).read(), Date.now())
}

export function refreshWatcher(repo: string, log: (text: string) => void, check = ready) {
  let controller: AbortController | undefined
  let retry = 0
  function tick(now = Date.now()) {
    if (controller || now < retry) return
    retry = now + 15000
    try {
      if (!check(repo)) return
      controller = new AbortController()
      const args = [process.execPath, fileURLToPath(import.meta.url), "--repo", repo]
      const signal = controller.signal
      void withRunDeadline(performance.now() + 30000, () => runAsync(args, { cwd: repo, signal, group: true }))
        .then((result) => {
          if (result.code !== 0 && !signal.aborted) log("BOARD-REFRESH " + (result.stderr.trim() || "새로 고침 보류"))
        })
        .catch((error) => log("BOARD-REFRESH " + (error instanceof RunDeadline ? "30초가 지나 중단했다" : error.message)))
        .finally(() => {
          controller = undefined
        })
    } catch (error) {
      controller = undefined
      log("BOARD-REFRESH " + (error as Error).message)
    }
  }
  return { tick, close: () => controller?.abort() }
}

if (import.meta.main) {
  const { main } = await import("../board/board-refresh.ts")
  process.exitCode = await main(process.argv.slice(2), true)
}
