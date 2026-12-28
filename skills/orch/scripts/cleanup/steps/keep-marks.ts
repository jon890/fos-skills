// 남김 표시(git worktree lock)를 읽어 조건이 찬 것을 푼다. 조건과 판정은 lib/cleanup/keep-until.ts 가 갖는다.
// 표시마다 표시한 때와 저절로 풀리지 않는 까닭을 orphans.json 의 marks 에 적는다. 오래 남은 표시를 알리는 것은 lib/cleanup/orphan-notice.ts 다.
// PR 의 상태는 이번 정리가 이미 읽은 것을 먼저 쓰고, 나머지만 묶어 한 번 묻는다. 읽지 못한 번호는 다음 차례가 다시 묻는다.

import { statSync } from "node:fs"
import { join } from "node:path"
import { judgeMark, readLock, updateMarks } from "../../lib/cleanup/keep-until.ts"
import { appendHistory, GRACE_MS, loadOrphans, saveEntries } from "../../lib/cleanup/orphan-record.ts"
import type { Entries } from "../../lib/cleanup/orphans.schema.ts"
import { gitPlace } from "../../lib/cleanup/worktree-refs.ts"
import { oneLine } from "../../lib/output.ts"
import { lookupOf } from "./prs.ts"
import { git, lockedWorktrees, worktrees, type Log } from "./shared.ts"
import { realPath } from "../../lib/fs.ts"

// 표시한 때(ms). git 은 표시할 때 등록 자리에 locked 파일을 쓰고 풀 때 지운다. 읽지 못하면 null 이다
function lockedAt(repo: string, path: string): number | null {
  try {
    const place = gitPlace(repo, path, true)
    return place === null ? null : Math.floor(statSync(join(place, "locked")).mtimeMs)
  } catch {
    return null
  }
}

function prStates(repo: string, locks: ReadonlyMap<string, string>): Map<number, string> {
  const numbers = [...locks.values()].flatMap((lock) => {
    const { until } = readLock(lock)
    return until && "pr" in until ? [until.pr] : []
  })
  if (!numbers.length) return new Map()
  const known = lookupOf(repo).knownStates()
  const rest = numbers.filter((number) => !known.has(number))
  return rest.length ? new Map([...known, ...lookupOf(repo).batchStates(rest)]) : known
}

const orUndefined = <T extends object>(value: T): T | undefined => (Object.keys(value).length ? value : undefined)

// entries 는 이번 판정의 항목이다. 푸는 워크트리의 항목은 표시한 것으로 판정돼 이미 빠졌고, 판정한 뒤에 바뀐 것까지 지워 유예를 처음부터 센다
export function releaseMarks(repo: string, entries: Entries, apply: boolean, log: Log, now = Date.now()): void {
  const locks = lockedWorktrees(repo)
  if (!locks) return log("남김 표시 확인 건너뜀: git worktree 목록을 읽지 못했다")
  const states = prStates(repo, locks)
  const found = [...locks].map(([path, lock]) => ({ path, lock, lockedAt: lockedAt(repo, path), state: judgeMark(lock, states, now) }))
  const saved = loadOrphans(repo)
  let marks = updateMarks(saved.marks ?? {}, found, now)
  const branches = new Map(worktrees(repo).map(([path, branch]) => [realPath(path), branch]))
  let released = Object.fromEntries(Object.entries(saved.released ?? {}).filter(([path, at]) => branches.has(path) && !locks.has(path) && now - Date.parse(at) < GRACE_MS))
  if (apply) saveEntries(repo, entries, { marks: orUndefined(marks), released: orUndefined(released) })
  for (const { path, lock, state } of found) {
    if (state.kind !== "release") continue
    if (!apply) {
      log(`남김 표시를 풀 것 ${path}: ${state.why}`)
      continue
    }
    // PR 을 묻는 사이 사람이 풀었거나 다른 이유로 다시 표시했으면 그 표시는 이 조건의 것이 아니다
    if (lockedWorktrees(repo)?.get(path) !== lock) {
      log(`남김 표시를 풀지 않는다 ${path}: 확인하는 사이 표시가 바뀌었다`)
      continue
    }
    const branch = branches.get(path) ?? ""
    const at = new Date(now).toISOString()
    delete entries[path]
    if (branch) delete entries[`branch:${branch}`]
    // 풀기 앞에 적는다. 풀고 나서 끊기면 유예 없이 지우는 정리가 이 워크트리를 바로 지울 수 있다
    released = { ...released, [path]: at }
    saveEntries(repo, entries, { released })
    const done = git(repo, "worktree", "unlock", path)
    if (done.code !== 0) {
      log(`남김 표시 풀기 실패 ${path}: ${oneLine(done.err)}`)
      continue
    }
    log(`남김 표시 풂 ${path}: ${state.why}`)
    const { [path]: _, ...rest } = marks
    marks = rest
    saveEntries(repo, entries, { marks: orUndefined(marks), unmarked: [...(loadOrphans(repo).unmarked ?? []), { path, reason: readLock(lock).reason, until: state.why, at }] })
    const tip = branch ? git(repo, "rev-parse", "--verify", "-q", `refs/heads/${branch}`) : git(path, "rev-parse", "--verify", "-q", "HEAD")
    appendHistory(repo, [{ at, event: "unmarked", key: path, branch, tip: tip.out, reason: `남김 표시의 조건이 찼다: ${state.why}` }])
  }
}
