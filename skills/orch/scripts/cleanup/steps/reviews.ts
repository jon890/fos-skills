// 리뷰 흔적 (저장소마다 워크트리와 로컬 브랜치 정리 뒤에 한 번. --run 이 없어도 한다):
//     리뷰 worker 는 PR 을 열지 않아 prs.ts 파일 맨 위 설명의 「PR 찾기」 로는 그 브랜치를 찾지 못한다. 이름과 지시서 줄로 PR 번호를 읽는다(lib/review/review.ts).
//     후보는 리뷰 브랜치(`pr-<N>`, `review/pr-<N>[-<꼬리>]`)와, --specs-dir 를 줬으면 그 폴더 바로 아래의 리뷰 지시서
//     (`spec-review-pr-<N>[-<꼬리>].md` 이거나 본문에 `리뷰 PR: #<N>` 줄이 있는 것)다.
//     남은 워크트리가 쓰는 브랜치는 후보가 아니다. detached 워크트리는 그것을 만든 브랜치(lib/review/review.ts 의 originBranch)를 쓰는 것으로 본다.
//     PR 번호마다 `gh pr view <N> --json state,headRefOid` 를 한 번 읽고, 아래를 모두 채우면 그 번호의 후보를 지운다.
//       - state 가 MERGED 나 CLOSED 다. OPEN 이면 줄 없이 남긴다
//       - 그 리뷰 dispatch 가 끝났다. --run 과 상관없이 모든 Run 의 살아 있는 dispatch 지시서(lib/spec/spec.ts 의 allLiveSpecPaths) 가운데
//         같은 번호의 리뷰 지시서가 없다. 후보가 있을 때만 이 목록을 읽는다. 목록을 읽지 못하면 그 번호를 남긴다(lib/review/review.ts 의 reviewKeepReason)
//     브랜치는 아래를 모두 채울 때만 지운다. 확인한 뒤 끝 커밋이 바뀌었으면 남긴다(lib/cleanup/delete-branch.ts).
//       - 기준 브랜치, `release/*`, 다른 열린 PR 의 base 가 아니다(worktrees.ts 파일 맨 위 설명의 「실행 순서」 의 보호와 같다)
//       - 그 브랜치 이름(upstream, `branch.<b>.merge`, 로컬 이름)을 head 로 둔 열린 PR 이 없다. 조회가 실패하면 남긴다
//       - 끝 커밋이 origin/<기준> 이나 PR headRefOid(로컬에 없으면 `refs/pull/<N>/head` 를 받는다)의 조상이다
//     리뷰 브랜치는 PR head 의 사본이거나 기준 브랜치에서 갓 만든 것이라, 그 밖의 커밋이 있으면 누군가의 작업이다.
//     지시서는 deleteSpecs 로 휴지통(args.trash)에 옮긴다. 바로 지우지 않는다. 원격 브랜치는 건드리지 않는다.
//     출력은 `리뷰 브랜치를 지울 것 <브랜치> (#<N> <state>)`, `리뷰 브랜치 삭제 <브랜치> (#<N> <state>)`, `리뷰 브랜치 남김 <브랜치>: <이유>`,
//     `리뷰 흔적 남김 #<N>: <이유>` 와 deleteSpecs 의 줄이다.
//

import type { Args, Log } from "./shared.ts"
import type { StepContext, StepResult, StepState } from "./context.ts"
import { allLiveSpecPaths, deleteSpecs } from "../../lib/spec/spec.ts"
import { brokenOwnerReason } from "../../lib/cleanup/owner-records.ts"
import { deleteBranch } from "../../lib/cleanup/delete-branch.ts"
import { dirname, join } from "node:path"
import { git, lines, readText, worktrees } from "./shared.ts"
import { branchTip, hasCommit, prCandidates, prList, protectedReason } from "./prs.ts"
import { liveReviewPrs, originBranch, reviewKeepReason, reviewPrOf, reviewPrOfBranch, reviewPrState } from "../../lib/review/review.ts"
import { readdirSync } from "node:fs"
import { realPath } from "../../lib/fs.ts"

// 리뷰 브랜치를 남길 이유. 끝 커밋이 기준 브랜치나 PR head 의 조상이면 null 이다(reviews.ts 파일 맨 위 설명의 「리뷰 흔적」)
function reviewBranchKept(repo: string, tip: string, base: string, n: number, head: string): string | null {
  if (!tip) return "끝 커밋을 읽지 못했다"
  if (git(repo, "merge-base", "--is-ancestor", tip, `origin/${base}`).code === 0) return null
  if (head) {
    if (!hasCommit(repo, head)) git(repo, "fetch", "-q", "origin", `refs/pull/${n}/head`)
    if (hasCommit(repo, head) && git(repo, "merge-base", "--is-ancestor", tip, head).code === 0) return null
  }
  return "기준 브랜치에도 PR head 에도 없는 커밋이 있다"
}

// 리뷰 브랜치 자체를 지키는 이유. 기준이나 release 브랜치, 다른 열린 PR 의 base, 그 브랜치를 head 로 둔 열린 PR 이 있으면 남긴다
function reviewBranchGuard(repo: string, branch: string, base: string): string | null {
  const guarded = protectedReason(repo, branch, base)
  if (guarded) return guarded
  for (const [name] of prCandidates(repo, branch).filter(([, exact]) => exact)) {
    const listed = prList(repo, name)
    if (!listed.ok) return "그 브랜치의 PR 을 읽지 못했다"
    const open = listed.prs.find((pr) => pr.state === "OPEN")
    if (open) return `그 브랜치를 head 로 둔 열린 PR #${open.number} 가 있다`
  }
  return null
}

// 리뷰 worker 의 브랜치와 지시서를 PR 이 닫히고 그 dispatch 가 끝난 뒤 지운다(reviews.ts 파일 맨 위 설명의 「리뷰 흔적」)
async function sweepReviews(repo: string, args: Args, checkedOut: Set<string>, specsDir: string | null, log: Log): Promise<void> {
  const listed = git(repo, "for-each-ref", "--format=%(refname:short)", "refs/heads/")
  if (listed.code !== 0) return
  const used = new Set(checkedOut)
  for (const [path, branch] of worktrees(repo)) {
    const origin = branch ? null : originBranch(path)
    if (origin) used.add(origin)
  }
  const found = new Map<number, { branches: string[]; specs: string[] }>()
  const entry = (n: number) => found.get(n) ?? found.set(n, { branches: [], specs: [] }).get(n)!
  for (const branch of lines(listed.out)) {
    const n = reviewPrOfBranch(branch)
    if (n !== null && !used.has(branch)) entry(n).branches.push(branch)
  }
  if (specsDir) {
    let names: string[] = []
    try {
      names = readdirSync(specsDir)
        .filter((name) => name.endsWith(".md"))
        .sort()
    } catch {
      // 폴더가 없으면 지시서 후보가 없다
    }
    for (const name of names) {
      const n = reviewPrOf(name, readText(join(specsDir, name)))
      if (n !== null) entry(n).specs.push(join(specsDir, name))
    }
  }
  if (found.size === 0) return
  // 열린 PR 만 있으면 전체 Run 을 조회하지 않는다. 실제 삭제 후보가 있을 때 한 번 읽는다.
  let livePaths: Set<string> | null | undefined
  for (const [n, { branches, specs }] of [...found].sort(([a], [b]) => a - b)) {
    const pr = reviewPrState(repo, n)
    if (pr === null) {
      log(`리뷰 흔적 남김 #${n}: PR 을 읽지 못했다`)
      continue
    }
    if (pr.state === "OPEN") continue
    if (livePaths === undefined) livePaths = await (args.allLiveSpecs ?? allLiveSpecPaths)()
    const live = liveReviewPrs(livePaths)
    const keep = reviewKeepReason(pr, n, live)
    if (keep === "PR 이 열려 있다") continue
    if (keep || pr === null) {
      log(`리뷰 흔적 남김 #${n}: ${keep}`)
      continue
    }
    for (const branch of branches) {
      // 아래 확인보다 먼저 읽는다. 확인하는 사이에 생긴 커밋이 있으면 deleteBranch 가 브랜치를 남긴다
      const tip = branchTip(repo, branch)
      const kept = reviewBranchGuard(repo, branch, args.base) ?? reviewBranchKept(repo, tip, args.base, n, pr.head) ?? brokenOwnerReason(repo, { branch })
      if (kept) {
        log(`리뷰 브랜치 남김 ${branch}: ${kept}`)
      } else if (!args.apply) {
        log(`리뷰 브랜치를 지울 것 ${branch} (#${n} ${pr.state})`)
      } else {
        const done = deleteBranch(repo, branch, tip)
        if (done.kind === "deleted") log(`리뷰 브랜치 삭제 ${branch} (#${n} ${pr.state})`)
        else if (done.kind === "gone") log(`리뷰 브랜치 이미 없음 ${branch}`)
        else log(`리뷰 브랜치 ${done.kind === "moved" ? "남김" : "삭제 실패"} ${branch}: ${done.reason}`)
      }
    }
    if (specs.length > 0 && specsDir) {
      deleteSpecs({ root: dirname(realPath(specsDir)), specs, prBodies: [], live: livePaths, mode: { trash: args.trash }, apply: args.apply, log: (line) => log(`  ${line}`) })
    }
  }
}

export async function cleanupReviews(ctx: StepContext, state: StepState): Promise<StepResult> {
  await sweepReviews(ctx.repo, ctx.args, state.remaining, state.specsDir, ctx.log)
  return {}
}
