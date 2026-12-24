import type { Args, Log } from "./shared.ts"
import type { StepContext, StepResult, StepState } from "./context.ts"
import { deleteRemote, longLivedReason, mergeCommits, merged, openHeadReason, openHeadsNow, protectedReason, remotePlan, unpushed } from "./prs.ts"
import type { RemotePlan } from "./prs.ts"
import { git, lines } from "./shared.ts"
import { allLaunches } from "../../lib/launch/launched.ts"

function sweepBranches(repo: string, args: Args, checkedOut: Set<string>, workerBranches: Set<string>, log: Log): void {
  const listed = git(repo, "for-each-ref", "--format=%(refname:short)", "refs/heads/")
  if (listed.code !== 0) return
  const doomed: { branch: string; why: string; plan: RemotePlan }[] = []
  for (const branch of lines(listed.out)) {
    if (checkedOut.has(branch) || protectedReason(repo, branch, args.base)) continue
    const scratch = [...workerBranches].some((base) => branch === `${base}-clean`)
    if (scratch) {
      const remote = git(repo, "ls-remote", "--heads", "origin", `refs/heads/${branch}`)
      const cherry = git(repo, "cherry", `origin/${args.base}`, branch)
      const rows = lines(cherry.out)
      const baseAncestor = git(repo, "merge-base", "--is-ancestor", branch, `origin/${args.base}`).code === 0
      const fullyMerged = baseAncestor || (cherry.code === 0 && rows.length > 0 && rows.every((row) => row.startsWith("-")) && mergeCommits(repo, branch, args.base) === 0)
      if (remote.code === 0 && !remote.out && fullyMerged) {
        if (args.apply) {
          const done = git(repo, "branch", "-D", branch)
          log(done.code === 0 ? `브랜치 삭제 ${branch} (worker 검사용 브랜치, 모든 변경이 ${args.base} 에 있다)` : `브랜치 삭제 실패 ${branch}: ${done.err}`)
        } else log(`브랜치를 지울 것 ${branch} (worker 검사용 브랜치, 모든 변경이 ${args.base} 에 있다)`)
        continue
      }
      if (remote.code === 0 && !remote.out && !baseAncestor && cherry.code === 0) {
        log(`건너뜀 브랜치 ${branch}: worker 검사용 브랜치지만 base 에 없는 변경이 있다`)
        continue
      }
    }
    const m = merged(repo, branch, args.base)
    if (!m.ok) continue
    const lost = unpushed(repo, branch, m.mergedHead, m.mergedHead === null)
    if (lost) {
      log(`건너뜀 브랜치 ${branch}: 원격에 없는 커밋 ${lost > 0 ? lost : "확인 실패"}`)
      continue
    }
    doomed.push({ branch, why: m.why, plan: remotePlan(repo, branch, m.pr) })
  }
  if (!doomed.length) return
  // 지울 브랜치를 모두 모은 뒤 한 번 읽는다(prs.ts 파일 맨 위 설명의 「열린 PR 의 head」)
  const heads = openHeadsNow(repo)
  for (const { branch, why, plan } of doomed) {
    // upstream 이 develop 같은 오래 쓰는 브랜치면 그 이름의 PR 은 이 브랜치의 것이 아니다
    const open = openHeadReason(
      heads,
      plan.names.filter((name) => !longLivedReason(repo, name, args.base)),
    )
    if (open) {
      log(`건너뜀 브랜치 ${branch}: ${open}`)
      continue
    }
    if (args.apply) {
      const done = git(repo, "branch", "-D", branch)
      log(done.code === 0 ? `브랜치 삭제 ${branch} (${why})` : `브랜치 삭제 실패 ${branch}: ${done.err}`)
    } else {
      log(`브랜치를 지울 것 ${branch} (${why})`)
    }
    deleteRemote(repo, plan, heads, args.base, args.apply, log)
  }
}

export async function cleanupBranches(ctx: StepContext, state: StepState): Promise<StepResult> {
  const workerBranches = new Set([...state.workerBranches, ...allLaunches(ctx.repo).flatMap((launch) => (launch.branch ? [launch.branch] : []))])
  sweepBranches(ctx.repo, ctx.args, state.remaining, workerBranches, ctx.log)
  return {}
}
