// 끝난 PR 의 from-workers 산출물을 아직 읽는 worker 가 있는지 본다. 정기 정리(state.ts)와 `orch cleanup handoff`(handoff-cleanup.ts)가 함께 쓴다.

import { existsSync, readFileSync } from "node:fs"
import { basename } from "node:path"
import { prsOf } from "../../lib/cleanup/folder-retention.ts"
import type { RetentionCandidate } from "../../lib/cleanup/folder-retention.ts"
import { launchesAt } from "../../lib/launch/launched.ts"
import type { Launch } from "../../lib/launch/launched-workers.schema.ts"
import { reviewPrOf } from "../../lib/review/review.ts"
import { isLive } from "../../lib/worker/worker-state.ts"
import { prCandidates, prefetchHeads, prList } from "./prs.ts"
import { rebasingBranch } from "./shared.ts"
import type { Args } from "./shared.ts"
import { workersAt } from "./terminals.ts"

// 그 워크트리의 PR 을 찾을 head 이름. rebase 로 멈춘 워크트리는 브랜치가 없어 rebase 상태와 띄우기 기록의 브랜치로 찾는다
function headsOf(repo: string, worktree: string, branch: string, launches: readonly Launch[]): string[] {
  const branches = branch ? [branch] : [...new Set([rebasingBranch(worktree), ...launches.map((launch) => launch.branch ?? "")])].filter(Boolean)
  return branches.flatMap((name) => prCandidates(repo, name).flatMap(([head, sure]) => (sure ? [head] : [])))
}

// 끝난 PR 가운데 그 브랜치의 워크트리에 살아 있는 worker 가 있는 번호. 그 worker 가 pr-<번호>/ 를 읽고 있을 수 있다. 조회하지 못하면 null 이다.
// listed 는 기본 체크아웃을 뺀 [경로, 브랜치] 목록(shared.ts 의 worktrees)이다
export async function livePrs(
  repo: string,
  listed: readonly [string, string][],
  ended: ReadonlySet<number>,
  worktreeWorkers: Args["worktreeWorkers"],
  terminals: Parameters<typeof workersAt>[2],
): Promise<Set<number> | null> {
  const found = new Set<number>()
  if (!ended.size) return found
  // prepare.ts 는 살아 있는 worker 의 워크트리와 브랜치가 없는 워크트리의 이름을 미리 읽지 않는다. 여기서 한 번에 읽는다
  prefetchHeads(
    repo,
    listed.flatMap(([worktree, branch]) => headsOf(repo, worktree, branch, launchesAt(repo, worktree))),
  )
  for (const [worktree, branch] of listed) {
    const prs = new Set<number>()
    // 리뷰 worker 의 워크트리에는 브랜치가 없다. 그 지시서가 보는 PR 을 읽는다
    const launches = launchesAt(repo, worktree)
    for (const { spec } of launches) {
      const pr = spec ? reviewPrOf(basename(spec), existsSync(spec) ? readFileSync(spec, "utf8") : null) : null
      if (pr !== null && ended.has(pr)) prs.add(pr)
    }
    for (const head of headsOf(repo, worktree, branch, launches)) {
      const list = prList(repo, head)
      if (!list.ok) return null
      for (const pr of list.prs) if (ended.has(Number(pr.number))) prs.add(Number(pr.number))
    }
    if (!prs.size) continue
    try {
      if (workersAt(await worktreeWorkers(worktree), worktree, terminals).some(isLive)) for (const pr of prs) found.add(pr)
    } catch {
      return null
    }
  }
  return found
}

// 그 PR 의 산출물을 남기는 이유. 옮겨도 되면 빈 문자열이다. owned 는 livePrs 의 결과다
export function livePrHold(candidate: RetentionCandidate, owned: ReadonlySet<number> | null): string {
  const prs = prsOf(candidate)
  if (!prs.length) return ""
  if (owned === null) return "살아 있는 worker 의 PR 을 조회하지 못했다"
  const pr = prs.find((n) => owned.has(n))
  return pr === undefined ? "" : `PR ${pr} 의 worker 가 아직 살아 있다`
}
