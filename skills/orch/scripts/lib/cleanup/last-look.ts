// 삭제 명령(cleanup/remove-worktree.ts)이 `git worktree remove` 바로 앞에서 다시 보는 값. 규칙은 docs/features/orch/orphan-cleanup/design.md 의 "지우기 바로 앞의 확인" 이 갖는다.
// 판정하는 쪽이 마지막 확인을 시작하기 전에 읽어 넘긴다. 그러면 그 확인보다 먼저 생긴 것은 확인이 보고, 뒤에 생긴 것은 값이 달라 드러난다.
// 여기에 드는 것은 git 이 `git worktree remove` 에서 막지 않는데 워크트리와 함께 사라지는 것이다. 남길 무시 파일은 하나도 없어야 지우므로 값에 넣지 않고 keptIgnored 가 있는지만 본다.

import { createHash } from "node:crypto"
import { readKeys } from "../../core/config-zone.ts"
import { loadConfig } from "../config.ts"
import { inside, realPath } from "../fs.ts"
import { git } from "../git.ts"
import { oneLine } from "../output.ts"
import { cwdHolders } from "../process.ts"
import { classifyIgnored } from "./disposable.ts"
import { orphanContainers } from "./docker.ts"
import { orcaTerminals } from "./idle-shells.ts"
import { nestedRepos } from "./nested-repos.ts"
import { REQUIRE_UNUSED_WORKTREE } from "./ownership.ts"
import { gitPlace, worktreeRefs } from "./worktree-refs.ts"

export type Look = { ok: true; value: string } | { ok: false; reason: string }

// 끝 커밋과 브랜치, HEAD reflog 전체, 전용 ref, 안에 든 저장소를 섞은 값. missing 이면 폴더가 사라지고 등록만 남은 워크트리다
export function lookAt(repo: string, path: string, missing = false): Look {
  try {
    const at = gitPlace(repo, path, missing)
    // 판정(worktree-refs.ts)도 등록이 없으면 사라질 것이 없다고 본다
    if (at === null) return { ok: true, value: "등록 없음" }
    const read = (...args: string[]) => {
      const done = git(at, args)
      if (done.code !== 0) throw new Error(oneLine(done.stderr) || `git ${args[0]} 종료 코드 ${done.code}`)
      return done.stdout
    }
    // 폴더를 훑는 데 오래 걸리므로 먼저 본다
    const repos = missing ? { ok: true as const, found: [] } : nestedRepos(path)
    if (!repos.ok) return repos
    const refs = worktreeRefs(repo, path, missing)
    if (!refs.ok) return refs
    const moves = read("reflog", "show", "--format=%H %gd", "--date=unix", "HEAD")
    const seen = [read("rev-parse", "--verify", "HEAD^{commit}"), read("branch", "--show-current"), moves, refs.refs, repos.found]
    if (!missing && process.env[REQUIRE_UNUSED_WORKTREE] === realPath(path)) {
      const reason = keptIgnored(repo, path, repo) ?? worktreeUseReason(path)
      if (reason) return { ok: false, reason }
    }
    return { ok: true, value: createHash("sha256").update(JSON.stringify(seen)).digest("hex") }
  } catch (e) {
    return { ok: false, reason: `지우기 바로 앞의 상태를 읽지 못했다: ${oneLine((e as Error).message)}` }
  }
}

// 유예를 건너뛸 때는 쓰는 경로를 확인한다. 끝난 작업이 만든 컨테이너나 빈 셸도 보이면 남긴다.
export function worktreeUseReason(path: string): string | null {
  const target = realPath(path)
  const docker = orphanContainers(target, false, [], undefined, { requireReadable: true })
  if (docker.state !== "pass") return docker.reason
  const terminals = orcaTerminals()
  if (!terminals || terminals.some((t) => t.worktreePath && typeof t.worktreePath !== "string")) return "터미널 목록 조회 실패"
  if (terminals.some((t) => typeof t.worktreePath === "string" && t.worktreePath && inside(realPath(t.worktreePath), target))) return "그 경로에 터미널이 있다"
  const users = cwdHolders(target)
  if (!users.ok) return users.error
  return users.holders.length ? "그 경로를 쓰는 프로세스가 있다" : null
}

// 남길 무시 파일이 있거나 읽지 못한 이유. 없으면 null 이다. main 은 주 checkout 이다
export function keptIgnored(repo: string, path: string, main: string): string | null {
  try {
    const rebuildable = readKeys(loadConfig(repo), "cleanup", ["orphan"]).orphan?.rebuildable ?? []
    const ignored = classifyIgnored({ worktree: path, main, rebuildable })
    if (!ignored.ok) return ignored.reason
    return ignored.keep.length ? `남길 무시 파일이 있다: ${ignored.keep[0]}${ignored.keep.length > 1 ? ` 외 ${ignored.keep.length - 1}개` : ""}` : null
  } catch (e) {
    return `남길 무시 파일을 확인하지 못했다: ${oneLine((e as Error).message)}`
  }
}
