// 정리가 지우는 launched-workers 와 별개로, 선택 근거와 실험 배정에 쓰는 영구 이력이다. 형식은 launch-history.schema.ts 가 정의한다.
import { appendFileSync, closeSync, fstatSync, openSync, readSync } from "node:fs"
import { latestTaskLaunch, readLaunch } from "./launched.ts"
import type { Launch } from "./launched-workers.schema.ts"
import { parseLaunchHistory, type LaunchHistory } from "./launch-history.schema.ts"
import { stateFile, type StateFile } from "../state-layout.ts"
import { savedText } from "../fs.ts"
import { livePathOr } from "../folder-paths.ts"

// 할 일 수는 「## 할 일」 절의 맨 앞 번호 목록(`1. `) 수, 절이 없으면 null 이다.
// 파일 수는 지시서 전체의 백틱 조각 가운데 경로 꼴(공백 없이 `/` 가 들어가거나 `이름.확장자`)의 서로 다른 수다. URL 과 `:줄` 꼬리는 뺀다
export function specCounts(text: string): { spec_todos: number | null; spec_files: number } {
  const todo = /^## 할 일[^\n]*\n([\s\S]*?)(?=^## |(?![\s\S]))/m.exec(text)?.[1]
  const files = new Set<string>()
  for (const [, raw] of text.matchAll(/`([^`\n]+)`/g)) {
    const token = raw.replace(/:\d+(?:-\d+)?$/, "")
    if (/\s/.test(token) || /^[a-z]+:\/\//i.test(token) || token.startsWith("-")) continue
    if (/^[\w.~@-]*\/[\w.@[\]/-]*\w/.test(token) || /^[\w.-]+\.[a-z]{1,5}$/i.test(token)) files.add(token)
  }
  return { spec_todos: todo === undefined ? null : todo.split("\n").filter((line) => /^\d+\.\s/.test(line)).length, spec_files: files.size }
}

const historyFile = (repo: string): StateFile => stateFile(repo, "launch-history.jsonl")

// 손상된 줄은 알리고 건너뛴다. 빠진 것이 있는지 알아야 하는 쪽은 skipped 로 받는다
export function launchHistory(repo: string, skipped?: () => void): LaunchHistory[] {
  const file = historyFile(repo)
  const text = savedText(file) ?? ""
  return text.split("\n").flatMap((line, index) => {
    if (!line.trim()) return []
    const row = parseLaunchHistory(line)
    if (row) return [{ ...row, spec: livePathOr(row.spec) }]
    process.stderr.write(`LAUNCH-HISTORY-SKIP ${file}:${index + 1} 손상된 줄을 건너뛴다\n`)
    skipped?.()
    return []
  })
}

export function recordHistory(repo: string, launch: LaunchHistory): void {
  historyFile(repo).write((file) => {
    let separator = ""
    let fd: number | undefined
    try {
      fd = openSync(file, "r")
      const size = fstatSync(fd).size
      if (size) {
        const last = Buffer.alloc(1)
        readSync(fd, last, 0, 1, size - 1)
        if (last[0] !== 10) separator = "\n"
      }
    } catch (e) {
      if ((e as NodeJS.ErrnoException).code !== "ENOENT") throw e
    } finally {
      if (fd !== undefined) closeSync(fd)
    }
    appendFileSync(file, `${separator}${JSON.stringify(launch)}\n`, "utf8")
  })
}

export function latestTerminal(repo: string, terminal: string): LaunchHistory | null {
  return (
    launchHistory(repo)
      .filter((row) => row.terminal === terminal)
      .sort((a, b) => b.at.localeCompare(a.at))
      .at(0) ?? null
  )
}

// 같은 Task 의 가장 최근 띄우기 기록. 영구 이력이 없으면 정리용 기록에서 찾는다
export function lastLaunchOfTask(repo: string, task: string): Launch | null {
  return (
    launchHistory(repo)
      .filter((row) => row.task === task)
      .at(-1) ?? latestTaskLaunch(repo, task)
  )
}

// dispatch 의 띄우기 기록. 시작이 dispatch id 없이 실패하면(Orca 연결이 끊긴 때) Orca 에만 dispatch 가 남고 기록이 없다.
// 그때는 같은 Task 의 앞 기록에서 워크트리, 지시서, Run 을 이어받는다. confirmed 는 Orca 가 그 dispatch 를 그 Task 의 것으로 답했는지다.
// 확인하지 못하면 null 이라, 잘못 적은 dispatch 로 다른 일을 띄우지 않는다
export function launchForRetry(repo: string, dispatch: string, task: string, confirmed: () => boolean): Launch | null {
  const own = launchHistory(repo).find((row) => row.dispatch === dispatch) ?? readLaunch(repo, dispatch)
  if (own) return own
  const last = lastLaunchOfTask(repo, task)
  return last && confirmed() ? { ...last, dispatch, terminal: null } : null
}

// 띄운 시각. 이어 맡기기(origin returned, stopped)로 생긴 dispatch 는 retry_of 를 거슬러 처음 띄운 dispatch 의 시각이다. 다시 띄우기(origin 없음)는 새 일이라 거스르지 않는다.
// 루프가 되돌리는 동안 PR 이 머지되면 mergedAt 이 되돌린 dispatch 의 시각보다 앞서 머지를 놓쳤다(2026-11-29 #687, #689)
// previous 는 이력에 없는 dispatch 의 앞 dispatch 를 낸다. `orch worker resume` 과 메인 교체(loop/takeover.ts)가 만든 dispatch 는 이력에 없다
export function launchedAt(history: ReadonlyMap<string, LaunchHistory>, dispatch: string, previous: (dispatch: string) => string | null = () => null): string | null {
  let at: string | null = null
  let id: string | null = dispatch
  const visited = new Set<string>()
  while (id && !visited.has(id)) {
    visited.add(id)
    const row = history.get(id)
    if (row) at = row.at
    id = row ? (row.origin ? row.retry_of : null) : previous(id)
  }
  return at
}
