// 이미 띄운 지시서의 worker 가 실제로 고친 파일. spec-lint 의 겹침 검사가 선언한 담당 경로 대신 이 목록을 본다.
// 워크트리는 띄운 기록(launched.ts)에서 지시서 경로로 찾는다. 기록이나 워크트리, git 을 읽지 못하면 null 이라 부르는 쪽이 막는다.

import { existsSync } from "node:fs"
import { realPath } from "../fs.ts"
import { git } from "../git.ts"
import { allLaunches, type Launch } from "./launched.ts"

// worker 가 직접 한 커밋이 바꾼 것, 커밋하지 않은 것, 추적하지 않는 새 파일.
// 직접 한 커밋은 bases 어디에도 없는 커밋이다. 합치기 커밋은 양쪽 모두와 다른 파일(충돌을 푼 것)만 센다
function worktreeChanges(worktree: string, bases: string[]): string[] | null {
  const listed = [
    ["log", "-c", "--format=", "--name-only", "--no-renames", "-z", "HEAD", "--not", ...bases],
    ["diff", "--name-only", "--no-renames", "-z", "HEAD"],
    ["ls-files", "-z", "--others", "--exclude-standard"],
  ].map((args) => git(worktree, args))
  if (listed.some((done) => done.code !== 0)) return null
  return listed.flatMap((done) => done.stdout.split(/[\0\n]/).filter(Boolean))
}

const known = (worktree: string, ref: string) => git(worktree, ["rev-parse", "--verify", "--quiet", `${ref}^{commit}`]).code === 0

// 기준 브랜치는 그 worker 의 것이다. 지시서의 pr_base, 없으면 띄운 기록, 없으면 저장소 기본 브랜치 순이다.
// worker 가 기본 브랜치를 합쳤을 수 있어 기본 브랜치의 커밋도 뺀다.
// 기준 브랜치가 지워졌으면 띄울 때 적은 커밋(base_commit)을 쓴다. 그것도 없으면 남의 변경과 가를 수 없어 null 이다.
// 후속 지시의 기록에는 base 가 없을 수 있어 같은 워크트리의 다른 기록도 본다
export function launchedChanges(repo: string, specPath: string, specBase: string | undefined, defaultBranch: string): string[] | null {
  const target = realPath(specPath)
  let all: Launch[]
  let own: Launch[]
  try {
    all = allLaunches(repo)
    own = all.filter((launch) => launch.spec && realPath(launch.spec) === target && existsSync(launch.worktree))
  } catch {
    return null
  }
  if (own.length === 0) return null
  const changed = new Set<string>()
  for (const worktree of new Set(own.map((launch) => launch.worktree))) {
    const records = [...own, ...all].filter((launch) => launch.worktree === worktree)
    const base = `origin/${(specBase ?? records.find((launch) => launch.base)?.base ?? defaultBranch).replace(/^origin\//, "")}`
    const main = `origin/${defaultBranch.replace(/^origin\//, "")}`
    const commits = [...new Set(records.flatMap((launch) => launch.base_commit ?? []))].filter((commit) => known(worktree, commit))
    if (!known(worktree, base) && !commits.length) return null
    const files = worktreeChanges(worktree, [...new Set([base, main])].filter((ref) => known(worktree, ref)).concat(commits))
    if (files === null) return null
    for (const file of files) changed.add(file)
  }
  return [...changed].sort()
}
