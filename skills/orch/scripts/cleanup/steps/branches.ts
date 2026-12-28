import type { Args, Log } from "./shared.ts"
import type { StepContext, StepResult, StepState } from "./context.ts"
import { deleteBranch } from "../../lib/cleanup/delete-branch.ts"
import { brokenOwnerReason } from "../../lib/cleanup/owner-records.ts"
import { branchTip, deleteRemote, longLivedReason, merged, openHeadReason, openHeadsNow, protectedReason, remotePlan, sameChangesInBase, unpushed } from "./prs.ts"
import type { RemotePlan } from "./prs.ts"
import { BY_PR, git, lines } from "./shared.ts"
import { allLaunches } from "../../lib/launch/launched.ts"
import { folderDoubt } from "../../lib/folder-place.ts"

// 브랜치를 지우고 결과를 낸다. 남겼으면 false 다. git 이 거절한 것은 `git branch -D` 를 쓸 때처럼 실패 줄로 낸다
function dropBranch(repo: string, branch: string, checked: string, why: string, log: Log): boolean {
  const done = deleteBranch(repo, branch, checked)
  if (done.kind === "deleted") log(`브랜치 삭제 ${branch} (${why})`)
  else if (done.kind === "gone") log(`브랜치 이미 없음 ${branch}`)
  else log(`브랜치 ${done.kind === "moved" ? "남김" : "삭제 실패"} ${branch}: ${done.reason}`)
  return done.kind === "deleted" || done.kind === "gone"
}

function sweepBranches(repo: string, args: Args, checkedOut: Set<string>, workerBranches: Set<string>, log: Log): void {
  const listed = git(repo, "for-each-ref", "--format=%(refname:short)", "refs/heads/")
  if (listed.code !== 0) return
  const doomed: { branch: string; tip: string; why: string; plan: RemotePlan }[] = []
  for (const branch of lines(listed.out)) {
    if (checkedOut.has(branch) || protectedReason(repo, branch, args.base)) continue
    // 아래 확인보다 먼저 읽는다. 확인하는 사이에 생긴 커밋이 있으면 deleteBranch 가 브랜치를 남긴다
    const tip = branchTip(repo, branch)
    if (!tip) continue
    const scratch = [...workerBranches].some((base) => branch === `${base}-clean`)
    if (scratch) {
      const remote = git(repo, "ls-remote", "--heads", "origin", `refs/heads/${branch}`)
      if (remote.code === 0 && !remote.out) {
        const baseAncestor = git(repo, "merge-base", "--is-ancestor", `refs/heads/${branch}`, `refs/remotes/origin/${args.base}`).code === 0
        const change = baseAncestor ? null : sameChangesInBase(repo, branch, args.base)
        if (change && change.kind !== "same") {
          const why = change.kind === "missing" ? "worker 검사용 브랜치지만 base 에 없는 변경이 있다" : change.why
          log(`건너뜀 브랜치 ${branch}: ${why}`)
          continue
        }
        const unread = brokenOwnerReason(repo, { branch })
        if (unread) {
          log(`건너뜀 브랜치 ${branch}: ${unread}`)
          continue
        }
        const why = `worker 검사용 브랜치, 모든 변경이 ${args.base} 에 있다`
        if (args.apply) dropBranch(repo, branch, tip, why, log)
        else log(`브랜치를 지울 것 ${branch} (${why})`)
        continue
      }
    }
    const m = merged(repo, branch, args.base)
    if (!m.ok) continue
    // 유예 없이 지우는 것은 기준 브랜치로 머지한 PR 의 브랜치뿐이다. 나머지는 주인 없는 것의 판정(orphans.ts)이 하루를 기다렸다 지운다
    if (m.why !== BY_PR || m.pr?.baseRefName !== args.base) {
      if (!args.orphans) log(`건너뜀 브랜치 ${branch}: ${m.why}. 바로 지우지 않고 주인 없는 것의 판정(--orphans)에 맡긴다`)
      continue
    }
    const lost = unpushed(repo, branch, args.base, m.mergedHead, m.mergedHead === null)
    if (lost) {
      log(`건너뜀 브랜치 ${branch}: 원격에 없는 커밋 ${lost > 0 ? lost : "확인 실패"}`)
      continue
    }
    doomed.push({ branch, tip, why: m.why, plan: remotePlan(repo, branch, m.pr) })
  }
  if (!doomed.length) return
  // 지울 브랜치를 모두 모은 뒤 한 번 읽는다(prs.ts 파일 맨 위 설명의 「열린 PR 의 head」)
  const heads = openHeadsNow(repo)
  for (const { branch, tip, why, plan } of doomed) {
    // upstream 이 develop 같은 오래 쓰는 브랜치면 그 이름의 PR 은 이 브랜치의 것이 아니다
    const open = openHeadReason(
      heads,
      plan.names.filter((name) => !longLivedReason(repo, name, args.base)),
    )
    // 그 브랜치를 쓸 worker 가 있는지 모르면 로컬과 원격을 모두 남긴다
    const kept = open ?? brokenOwnerReason(repo, { branch })
    if (kept) {
      log(`건너뜀 브랜치 ${branch}: ${kept}`)
      continue
    }
    if (args.apply) {
      // 로컬 브랜치를 남겼으면 누가 쓰고 있을 수 있어 원격 브랜치도 남긴다. 원격만 지우면 upstream 이 사라진 브랜치가 되어 다음 실행이 더 약한 조건으로 판정한다
      if (!dropBranch(repo, branch, tip, why, log)) continue
    } else log(`브랜치를 지울 것 ${branch} (${why})`)
    deleteRemote(repo, plan, heads, args.base, args.apply, log)
  }
}

export async function cleanupBranches(ctx: StepContext, state: StepState): Promise<StepResult> {
  const unsure = folderDoubt(ctx.repo)
  if (unsure) {
    ctx.log(`브랜치 정리 건너뜀: ${unsure}`)
    return {}
  }
  const workerBranches = new Set([...state.workerBranches, ...allLaunches(ctx.repo).flatMap((launch) => (launch.branch ? [launch.branch] : []))])
  sweepBranches(ctx.repo, ctx.args, state.remaining, workerBranches, ctx.log)
  return {}
}
