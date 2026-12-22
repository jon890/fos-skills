// 이미 띄운 지시서의 worker 가 실제로 고친 파일. spec-lint 의 겹침 검사가 선언한 담당 경로 대신 이 목록을 본다.
// 워크트리는 띄운 기록(launched.ts)에서 지시서 경로로 찾는다. 기록이나 워크트리, git 을 읽지 못하면 null 이라 부르는 쪽이 막는다.

import { existsSync } from "node:fs"
import { realPath } from "../fs.ts"
import { git } from "../git.ts"
import { allLaunches } from "./launched.ts"

// 기준 브랜치와 갈라진 뒤 커밋한 것, 커밋하지 않은 것, 추적하지 않는 새 파일
function worktreeChanges(worktree: string, baseRef: string): string[] | null {
  const base = git(worktree, ["merge-base", baseRef, "HEAD"])
  if (base.code !== 0) return null
  const listed = [
    ["diff", "--name-only", "--no-renames", "-z", base.stdout.trim(), "HEAD"],
    ["diff", "--name-only", "--no-renames", "-z", "HEAD"],
    ["ls-files", "-z", "--others", "--exclude-standard"],
  ].map((args) => git(worktree, args))
  if (listed.some((done) => done.code !== 0)) return null
  return listed.flatMap((done) => done.stdout.split("\0").filter(Boolean))
}

export function launchedChanges(repo: string, specPath: string, baseRef: string): string[] | null {
  const target = realPath(specPath)
  let worktrees: string[]
  try {
    worktrees = [
      ...new Set(
        allLaunches(repo)
          .filter((launch) => launch.spec && realPath(launch.spec) === target)
          .map((launch) => launch.worktree),
      ),
    ].filter((worktree) => existsSync(worktree))
  } catch {
    return null
  }
  if (worktrees.length === 0) return null
  const changed = new Set<string>()
  for (const worktree of worktrees) {
    const files = worktreeChanges(worktree, baseRef)
    if (files === null) return null
    for (const file of files) changed.add(file)
  }
  return [...changed].sort()
}
