// 상대 인스턴스를 등록한 저장소에서 이 인스턴스가 띄웠거나 맡은 브랜치의 PR 만 충돌 알림과 자동 머지 대상으로 고른다. 건너뛴 PR 은 loop.log 의 PEER-PR-SKIP 으로 본다.
// 이 인스턴스가 띄운 클라우드 작업의 PR 도 맡는다. 기록에 적힌 PR 번호 가운데 본문의 작업 표시나 그 세션의 주소로 찾은 것(surePr)만 맡는다. 상대가 같은 이름의 브랜치로 PR 을 열 수 있어 브랜치 이름으로 찾은 번호는 쓰지 않는다.
// 번호와 근거(prBy)는 같은 틱에서 앞서 도는 클라우드 PR 찾기(steps/cloud-prs.ts)가 적는다. 근거가 없는 옛 기록도 그때 지금 본문으로 채운다.
import { issueKey } from "../core/issue-text.ts"
import { cloudRecords, ofFeature, surePr } from "../lib/cloud/records.ts"
import { formalClaims, parseIssueUrl, readClaims } from "../lib/distribution/claims.ts"
import { readRecords, recordedAtOf, type HandoffRecord } from "../lib/distribution/handoff-records.ts"
import { launchHistory } from "../lib/launch/launch-history.ts"
import { allLaunches } from "../lib/launch/launched.ts"
import { readReadinessBoard } from "../lib/pr/merge-readiness.ts"
import { loadMachinePolicy, loadRepoConfig, repoConfigPath } from "../lib/distribution/multi-mac-policy.ts"
import { log, oneLine } from "./steps/shared.ts"

// PR 과 상관없이 담당 범위를 정하지 못한 실패다(저장소 설정, 띄우기와 인계와 클라우드 작업 기록, 보드 읽기)
class ScopeUnread extends Error {}

function localBranches(repo: string): (pr: number, branch: string) => boolean {
  const config = loadRepoConfig(repoConfigPath(repo))
  if (!config.ok) {
    if (config.missing) return () => true
    throw new Error(config.error)
  }

  const launches = new Set([...allLaunches(repo), ...launchHistory(repo)].map((launch) => launch.branch))
  const clouds = cloudRecords(repo)
  // 가장 최근 기록이 앞이다
  const records = readRecords(repo)
    .sort((a, b) => recordedAtOf(b) - recordedAtOf(a))
    .map((record) => ({
      record,
      // 기능 하나는 한 맥이 맡으므로, 넘긴 기능에서 알던 브랜치는 모두 받은 맥의 것이다. 되돌아오면 목록을 지워 다시 이 맥의 것이 된다.
      // 받은 기록과 목록이 없는 옛 기록은 대표 브랜치와 검증 기록을 함께 넘긴 브랜치만 안다
      branches: new Set([record.branch, ...(record.verificationTargets ?? []).map((target) => target.branch), ...(record.verifiedBranches ?? [])].filter(Boolean)),
    }))
  // 되돌아온 기능은 받은 기록의 항목 id 가 보낸 기록과 다르다. 같은 이슈의 인계는 한 기능으로 본다
  const itemsOf = (record: HandoffRecord) =>
    records.flatMap(({ record: other }) => (other === record || (issueKey(record.issue) !== null && issueKey(other.issue) === issueKey(record.issue)) ? [other.item] : []))
  const policy = loadMachinePolicy()
  const self = policy.ok ? policy.value.self : undefined
  let board: ReturnType<typeof readReadinessBoard> | undefined

  return (pr, branch) => {
    const cloud = clouds.find((row) => row.pr === pr && surePr(row))
    // 인계는 이전 띄우기 기록보다 우선한다. 클라우드 PR 은 보드에 없어 인계 기록의 브랜치에서 빠질 수 있으므로, 그 작업의 기능을 넘긴 기록도 본다
    const handoff = records.find(
      ({ record, branches }) => branches.has(branch) || (cloud && (branches.has(cloud.specBranch) || ofFeature(cloud, { ids: itemsOf(record), issue: record.issue, branch: record.branch }))),
    )?.record
    if (handoff) return handoff.role === "receive" && (handoff.state === "claimed" || handoff.state === "replied")
    if (cloud || launches.has(branch)) return true
    if (!self) return false

    try {
      board ??= readReadinessBoard(repo)
    } catch (e) {
      // 보드 위치를 정하는 설정이 틀렸다
      throw new ScopeUnread(oneLine(e))
    }
    if (!board.ok) throw new ScopeUnread(board.error)
    for (const item of board.value) {
      if (item.branch !== branch) continue
      const issue = parseIssueUrl(item.issue)
      if (!issue) continue
      const state = formalClaims(readClaims({ cwd: repo, issue }).state, { mac: self.id })
      if (!state.pending && state.holder?.mac === self.id) return true
    }
    return false
  }
}

// skipPeerPr 이 던진 실패의 이유. PR 과 상관없는 실패에는 번호를 붙이지 않는다. 붙이면 PR 목록이 바뀔 때마다 새 이유로 보고 다시 알린다
export function unreadReason(pr: number, e: unknown): string {
  return e instanceof ScopeUnread ? `담당 범위를 읽지 못했다: ${e.message}` : `#${pr} 의 담당 범위를 읽지 못했다: ${oneLine(e)}`
}

// 이 인스턴스가 맡는 PR 만 고른다. 담당 범위를 읽지 못한 PR 은 unread 로 따로 낸다. 그 PR 하나 때문에 단계 전체를 멈추지 않되,
// 부르는 쪽은 unread 의 기록을 지우지 않는다. 지우면 다시 읽었을 때 같은 일을 또 한다
export function ownedPrs<T extends { number: number; branch: string }>(prs: T[], skip: (pr: number, branch: string) => boolean): { owned: T[]; unread: T[]; errors: string[] } {
  const owned: T[] = []
  const unread: T[] = []
  const errors = new Set<string>()
  for (const pr of prs)
    try {
      if (!skip(pr.number, pr.branch)) owned.push(pr)
    } catch (e) {
      unread.push(pr)
      errors.add(unreadReason(pr.number, e))
    }
  return { owned, unread, errors: [...errors] }
}

// CI 감시와 자동 머지, 충돌 단계가 이번 틱의 판정과 로그를 공유한다.
export function peerPrFilter(repo: string): (pr: number, branch: string) => boolean {
  let isLocal: ReturnType<typeof localBranches> | undefined
  const byPr = new Map<number, boolean>()
  return (pr, branch) => {
    try {
      isLocal ??= localBranches(repo)
    } catch (e) {
      throw new ScopeUnread(oneLine(e))
    }
    let local = byPr.get(pr)
    if (local === undefined) {
      local = isLocal(pr, branch)
      byPr.set(pr, local)
      if (!local) log(`PEER-PR-SKIP #${pr} ${branch} 이 맥의 담당 범위 밖`)
    }
    return !local
  }
}
