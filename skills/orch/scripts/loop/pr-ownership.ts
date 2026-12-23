// 상대 인스턴스를 등록한 저장소에서 이 인스턴스가 띄웠거나 맡은 브랜치의 PR 만 충돌 알림과 자동 머지 대상으로 고른다. 건너뛴 PR 은 loop.log 의 PEER-PR-SKIP 으로 본다.
import { parseIssueUrl, readClaims } from "../lib/distribution/claims.ts"
import { readRecords, recordedAtOf } from "../lib/distribution/handoff-records.ts"
import { launchHistory } from "../lib/launch/launch-history.ts"
import { allLaunches } from "../lib/launch/launched.ts"
import { readReadinessBoard } from "../lib/pr/merge-readiness.ts"
import { loadMachinePolicy, loadRepoConfig, repoConfigPath } from "../lib/distribution/multi-mac-policy.ts"
import { log } from "./steps/shared.ts"

function localBranches(repo: string): (branch: string) => boolean {
  const config = loadRepoConfig(repoConfigPath(repo))
  if (!config.ok) {
    if (config.missing) return () => true
    throw new Error(config.error)
  }

  const launches = new Set([...allLaunches(repo), ...launchHistory(repo)].map((launch) => launch.branch))
  const handoffs = new Map(
    readRecords(repo)
      .sort((a, b) => recordedAtOf(a) - recordedAtOf(b))
      // 독립 검증 기록을 함께 넘긴 브랜치도 받은 맥이 맡는다. 보낸 맥에는 옛 검증 결과만 남아 그 결과로 머지할 수 있다
      .flatMap((record) => [...new Set([record.branch, ...(record.verifiedBranches ?? [])])].filter(Boolean).map((branch) => [branch, record] as const)),
  )
  const policy = loadMachinePolicy()
  const self = policy.ok ? policy.value.self : undefined
  let board: ReturnType<typeof readReadinessBoard> | undefined

  return (branch) => {
    // 인계는 이전 띄우기 기록보다 우선한다.
    const handoff = handoffs.get(branch)
    if (handoff) return handoff.role === "receive" && (handoff.state === "claimed" || handoff.state === "replied")
    if (launches.has(branch)) return true
    if (!self) return false

    board ??= readReadinessBoard(repo)
    if (!board.ok) throw new Error(board.error)
    for (const item of board.value) {
      if (item.branch !== branch) continue
      const issue = parseIssueUrl(item.issue)
      if (!issue) continue
      const { state } = readClaims({ cwd: repo, issue })
      if (!state.pending && state.holder?.mac === self.id) return true
    }
    return false
  }
}

// CI 감시와 자동 머지, 충돌 단계가 이번 틱의 판정과 로그를 공유한다.
export function peerPrFilter(repo: string): (pr: number, branch: string) => boolean {
  let isLocal: ReturnType<typeof localBranches> | undefined
  const byBranch = new Map<string, boolean>()
  const logged = new Set<number>()
  return (pr, branch) => {
    isLocal ??= localBranches(repo)
    if (!byBranch.has(branch)) byBranch.set(branch, isLocal(branch))
    if (byBranch.get(branch)) return false
    if (!logged.has(pr)) {
      log(`PEER-PR-SKIP #${pr} ${branch} 이 맥의 담당 범위 밖`)
      logged.add(pr)
    }
    return true
  }
}
