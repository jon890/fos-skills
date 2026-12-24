// 이미 띄운 지시서의 worker 가 실제로 고친 파일. spec-lint 의 겹침 검사가 선언한 담당 경로 대신 이 목록을 본다.
// 워크트리는 띄운 기록(launched.ts)에서 지시서 경로로 찾는다. 기록이나 워크트리, git 을 읽지 못하면 null 이라 부르는 쪽이 막는다.

import { existsSync } from "node:fs"
import { realPath } from "../fs.ts"
import { git } from "../git.ts"
import { allLaunches } from "./launched.ts"
import type { Launch } from "./launched-workers.schema.ts"

// worker 가 직접 한 커밋이 바꾼 것, 커밋하지 않은 것, 추적하지 않는 새 파일.
// 직접 한 커밋은 bases 어디에도 없는 커밋이다. 합치기 커밋은 모든 부모와 다른 파일만 센다(양쪽이 같은 파일을 고쳐 자동으로 합친 것도 든다).
// 그 파일 가운데 own(그 worker 의 기준) 과 갈라진 때의 내용으로 되돌려 놓은 것은 뺀다
function worktreeChanges(worktree: string, bases: string[], own: string[]): string[] | null {
  const committed = git(worktree, ["log", "-c", "--format=", "--name-only", "--no-renames", "-z", "HEAD", "--not", ...bases])
  if (committed.code !== 0) return null
  let files = names(committed.stdout)
  for (const ref of own) {
    const forked = git(worktree, ["merge-base", ref, "HEAD"])
    const kept = forked.code === 0 ? git(worktree, ["diff", "--name-only", "--no-renames", "-z", forked.stdout.trim(), "HEAD"]) : forked
    if (kept.code !== 0) return null
    const differs = new Set(names(kept.stdout))
    files = files.filter((file) => differs.has(file))
  }
  const listed = [
    ["diff", "--name-only", "--no-renames", "-z", "HEAD"],
    ["ls-files", "-z", "--others", "--exclude-standard"],
  ].map((args) => git(worktree, args))
  if (listed.some((done) => done.code !== 0)) return null
  return [...files, ...listed.flatMap((done) => names(done.stdout))]
}

const names = (out: string) => out.split(/[\0\n]/).filter(Boolean)

// bases 에 없는 커밋을 합친 적이 있는지. 기준 브랜치가 squash 로 머지되고 지워졌으면, 그 전에 다시 합친 기준 브랜치의 커밋이 이렇게 남는다
function mergedUnknown(worktree: string, bases: string[]): boolean {
  const log = git(worktree, ["log", "--format=%H %P", "HEAD", "--not", ...bases])
  if (log.code !== 0) return true
  const rows = log.stdout.split("\n").flatMap((line) => (line.trim() ? [line.trim().split(" ")] : []))
  const own = new Set(rows.map(([sha]) => sha))
  return rows.some(([, , ...merged]) => merged.some((sha) => own.has(sha)))
}

const known = (worktree: string, ref: string) => git(worktree, ["rev-parse", "--verify", "--quiet", `${ref}^{commit}`]).code === 0

// 기준 브랜치는 그 worker 의 것이다. 지시서의 pr_base, 없으면 띄운 기록, 없으면 저장소 기본 브랜치 순이다.
// worker 가 기본 브랜치를 합쳤을 수 있어 기본 브랜치의 커밋도 뺀다.
// 기준 브랜치가 지워졌으면 띄울 때 적은 커밋(base_commit)을 쓴다. 그것도 없거나, 띄운 뒤 그 기준 브랜치를
// 다시 합쳤으면 남의 변경과 가를 수 없어 null 이다. 합치기 커밋 없이 앞으로만 옮긴(fast-forward) 것은 가려내지 못한다.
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
    const alive = known(worktree, base)
    if (!alive && !commits.length) return null
    const bases = [...new Set([base, main])].filter((ref) => known(worktree, ref)).concat(commits)
    if (!alive && mergedUnknown(worktree, bases)) return null
    const files = worktreeChanges(worktree, bases, alive ? [base] : commits)
    if (files === null) return null
    for (const file of files) changed.add(file)
  }
  return [...changed].sort()
}
