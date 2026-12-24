// store/loop/takeover.json 의 형식. 읽고 쓰는 곳은 loop/takeover.ts 다. 옆 파일에 쓴 뒤 이름을 바꾼다.

import { isObject, objectOr } from "../core/json.ts"

export const STORED = {
  path: "store/loop/takeover.json",
  summary: "메인을 넘겨받을 때 아직 옮기지 못한 worker 가 있는 Run 을 적어 `--take-over` 로 다시 옮기게 한다.",
  cleanup: "파일은 지우지 않는다. worker 를 모두 옮긴 Run 은 목록에서 뺀다.",
}

export type Pending = {
  // 옮길 worker 가 있는 Run. 넘겨받기가 등록을 지울 때 더한다. 옮기지 못한 worker 가 있거나 worker 목록을 읽지 못한 Run 이 남고, 터미널 목록을 읽지 못하면 모두 남는다
  from: string[]
  // Run 마다 옮기지 못한 worker. 새 메인이 마지막 보고를 읽기 전용으로 확인하는 데 쓴다. 남은 worker 가 없는 Run 은 쓰지 않는다
  workers?: Record<string, PendingWorker[]>
}

// dispatch id 와 워크트리 경로
export type PendingWorker = { dispatch: string; worktree: string }

// 형식이 다른 칸은 빈 값이다. from 은 빈 문자열이 아닌 문자열만, worker 는 두 칸이 모두 문자열인 것만 남긴다. workers 에는 from 의 Run 마다 목록이 있다
export function parsePending(value: unknown): Required<Pending> {
  const parsed = objectOr(value)
  const from = Array.isArray(parsed.from) ? parsed.from.filter((run): run is string => typeof run === "string" && run !== "") : []
  const workers = Object.fromEntries(
    from.map((run) => {
      const rows = objectOr(parsed.workers)[run]
      return [run, Array.isArray(rows) ? rows.filter((row) => isObject(row) && typeof row.dispatch === "string" && typeof row.worktree === "string") : []]
    }),
  )
  return { from, workers }
}
