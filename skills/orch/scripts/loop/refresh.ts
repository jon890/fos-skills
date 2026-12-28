// 느린 틱과도 독립된 자식이다. 부모는 저장한 시작 시각만 보고 원격 조회나 회차 잠금을 기다리지 않는다.
import { existsSync } from "node:fs"
import { fileURLToPath } from "node:url"
import { boardPath } from "../lib/board/board-file.ts"
import { due, refreshStore } from "../lib/board/refresh-state.ts"
import { withGhCaller } from "../lib/github/gh-caller.ts"
import { BUSY_EXIT } from "../lib/github/refresh-budget.ts"
import { RunDeadline, runAsync, withRunDeadline } from "../lib/proc.ts"

function ready(repo: string) {
  const file = boardPath(repo)
  return existsSync(file) && due(refreshStore(file, repo).read(), Date.now())
}

const SOON = 15000
// 첫 호출 전에 실패하면 시작 시각이 남지 않는다. 그런 실패를 틱마다 되풀이하지 않게 쉬는 시간이다
const REST = 600000

export function refreshWatcher(repo: string, log: (text: string) => void, check = ready) {
  let controller: AbortController | undefined
  let retry = 0
  const reported = new Set<string>()
  function tick(now = Date.now()) {
    if (controller || now < retry) return
    retry = now + SOON
    // 같은 이유는 성공할 때까지 한 번만 적는다
    const fail = (reason: string) => {
      retry = now + REST
      if (!reported.has(reason)) log("BOARD-REFRESH " + reason)
      reported.add(reason)
    }
    try {
      if (!check(repo)) return
      controller = new AbortController()
      const args = [process.execPath, fileURLToPath(import.meta.url), "--repo", repo]
      const signal = controller.signal
      void withRunDeadline(performance.now() + 30000, () => runAsync(args, { cwd: repo, signal, group: true }))
        .then((result) => {
          if (signal.aborted || result.code === BUSY_EXIT) return
          if (result.code === 0) reported.clear()
          else fail(result.stderr.trim() || "새로 고침 보류")
        })
        .catch((error) => fail(error instanceof RunDeadline ? "30초가 지나 중단했다" : error.message))
        .finally(() => {
          controller = undefined
        })
    } catch (error) {
      controller = undefined
      fail((error as Error).message)
    }
  }
  return { tick, close: () => controller?.abort() }
}

if (import.meta.main) {
  const { main } = await import("../board/board-refresh.ts")
  process.exitCode = await withGhCaller("board auto-refresh", () => main(process.argv.slice(2), true))
}
