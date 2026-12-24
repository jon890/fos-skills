// routing 기록 (--apply일 때, --run과 무관):
//     최근 띄우기 이력의 브랜치에서 머지 없이 닫힌 PR과 마무리 표시가 없는 머지 PR만 기록한다.
//     마무리가 worker 종료를 기다리는 동안에는 finish-pr이 기록하도록 맡긴다. 기록 실패는 정리를 막지 않는다.
//     ORCA_USAGE_DIR로 토큰 사용량 폴더를 바꾼다. 기록 형식과 수집은 lib/usage/routing-log.ts가 소유한다.
//
// 기준 브랜치 따라가기 (저장소마다 맨 처음):
//     기본 체크아웃이 기준 브랜치에 있고 origin/<기준> 의 조상이면 `git merge --ff-only` 로 맞춘다.
//     로컬에만 있는 커밋이 있거나 다른 브랜치가 체크아웃돼 있으면 건드리지 않고 이유를 낸다.
//     기준 브랜치가 뒤처지면 그 위에서 계획한 worker 가 옛 코드를 본다.
//
// 기준 브랜치를 받지 못했을 때:
//     전체 fetch 가 실패했거나 remote.origin.fetch 가 기준 브랜치를 담지 않으면 기준 브랜치만 다시 받아 본다.
//     그것도 실패하면 이유를 한 줄로 내고, 그 회차에는 origin/<기준> 에 들어갔는지로 지우는 판정을 하지 않는다(shared.ts 의 git). 원격에서 다시 쓴 기준에는 그 커밋이 없을 수 있다.
//     PR 이 MERGED 인 것은 기준 브랜치를 보지 않으므로 그대로 정리한다. 다음 회차는 다시 받아 판단한다.
//     이번에 받지 못한 다른 원격 브랜치에 커밋이 있다는 것도 지우는 근거로 쓰지 않는다(shared.ts 의 trustedRefs).
//
import type { Args, Log, Report } from "./shared.ts"
import { RepoError, err, fetchBase, fetchOrigin, git, lines, markBase, markRemotes, worktrees } from "./shared.ts"
import type { StepContext, StepResult, StepState } from "./context.ts"
import { defaultBase } from "../../lib/git.ts"
import { baseRefspec } from "../../lib/pr/merge-readiness.ts"
import { followBase } from "../../lib/queue/follow-base.ts"
import { isAbsolute, join } from "node:path"
import { isLive } from "../../lib/worker/worker-state.ts"
import { ownersOf, prefetchPrs } from "./prs.ts"
import { realPath } from "../../lib/fs.ts"
import { requireMigrated } from "../../lib/paths.ts"
import { sweepRouting } from "../../lib/usage/routing-log.ts"
import { workersAt } from "./terminals.ts"

// 기본 체크아웃이 기준 브랜치에 있으면 origin/<기준> 으로 fast-forward 한다. 판단은 lib/queue/follow-base.ts 가 한다
function followRepoBase(repo: string, base: string, apply: boolean, log: Log): void {
  const got = followBase((args) => git(repo, ...args), base, apply)
  if (got.kind === "ahead" || got.kind === "diverged") log(`기준 브랜치를 맞추지 않는다: ${base} 에 origin/${base} 에 없는 커밋이 있다`)
  else if (got.kind === "would-update") log(`기준 브랜치를 fast-forward 할 것 ${base} ${got.range}`)
  else if (got.kind === "updated") log(`기준 브랜치 fast-forward ${base} ${got.range}`)
  else if (got.kind === "failed") log(`기준 브랜치 fast-forward 실패 ${base}: ${got.error}`)
}

// 전체 fetch 가 쓰는 refspec. 앞의 + 는 뗀다. 빼는 refspec(^)이 있으면 무엇을 받는지 단정하지 않고 빈 목록을 낸다
function refspecs(repo: string): string[] {
  const listed = git(repo, "config", "--get-all", "remote.origin.fetch")
  const specs = listed.code === 0 ? lines(listed.out).map((spec) => spec.trim().replace(/^\+/, "")) : []
  return specs.some((spec) => spec.startsWith("^")) ? [] : specs
}

const ALL_HEADS = "refs/heads/*:refs/remotes/origin/*"

// 그 refspec 들이 갱신하는 원격 추적 ref(shared.ts 의 trustedRefs)
function updatedRefs(specs: string[]): string[] {
  if (specs.includes(ALL_HEADS)) return ["refs/remotes/"]
  return specs.map((spec) => (spec.split(":")[1] ?? "").replace(/\/\*$/, "/")).filter((ref) => ref.startsWith("refs/remotes/") && !ref.includes("*"))
}

// 원격 추적 브랜치를 모두 받는다. 기준 브랜치를 받지 못했으면 그 이유다
function fetchAll(repo: string, base: string): string | null {
  const all = fetchOrigin(repo, "--prune", "origin")
  const specs = all.code === 0 ? refspecs(repo) : []
  markRemotes(repo, updatedRefs(specs))
  const covered = specs.includes(ALL_HEADS) || specs.includes(baseRefspec(base).slice(1))
  markBase(repo, base, covered)
  if (covered) return null
  // 다른 브랜치만 받는 클론에서는 전체 fetch 가 성공해도 기준이 옛 값이라 기준만 받는다.
  // 다른 ref 때문에 늘 실패하는 저장소에서 정리가 멈추지 않게 하려는 것이기도 하다. 시간을 넘겼으면 다시 기다리지 않는다
  const done = all.timedOut ? all : fetchBase(repo, base)
  if (done.code === 0) return null
  return done.timedOut ? "시간 초과" : done.stderr.trim().split("\n")[0] || `종료 코드 ${done.code}`
}

export async function prepare(ctx: StepContext, state: StepState): Promise<StepResult> {
  const { repo, workers, log } = ctx
  const given = ctx.args
  const base = given.base || (defaultBase(repo) ?? "main")
  const args: Args = { ...given, base }
  ctx.args = args
  if (!args.specsDir && !requireMigrated(repo, "cleanup-sweep", "지시서 폴더를 --specs-dir 로 직접 준다")) {
    throw new RepoError(`${repo}: orch 작업 폴더를 옮기기 전이라 건너뛴다`)
  }
  const specsDir = args.specsDir ? (isAbsolute(args.specsDir) ? args.specsDir : join(repo, args.specsDir)) : null
  const scoped = args.guardWorktrees?.get(repo)
  // Run 범위로 좁힌 정리는 받지 않고 있는 origin/<기준> 을 쓴다
  if (scoped) {
    markBase(repo, base, true)
    markRemotes(repo, null)
  }
  const unread = scoped ? null : fetchAll(repo, base)
  log(`cleanup-sweep ${args.apply ? "apply" : "dry-run"}: ${repo} (base ${base})`)
  if (unread !== null) log(`기준 브랜치를 맞추지 않는다: origin/${base} 을 받지 못했다 (${unread}). 여기에 들어갔는지로 지우는 것은 남기고 다음 회차에 다시 판단한다`)
  else if (!scoped) followRepoBase(repo, base, args.apply, log)
  // 폴더가 이미 없는 워크트리 등록을 먼저 지운다. 남으면 그 브랜치 삭제가 `used by worktree` 로 거절된다
  // -v 의 목록은 stderr 로 나온다
  const pruned = scoped ? "" : git(repo, "worktree", "prune", "-v", ...(args.apply ? [] : ["-n"])).err
  for (const line of lines(pruned)) log(`prune: ${line}`)
  const report: Report = { removed: [], skipped: [] }
  const owners = ownersOf(repo, (why) => {
    err(`cleanup-sweep: ${repo}: 내 PR 의 작성자를 정하지 못해 원격 브랜치 정리와 CLOSED PR 의 터미널 정리를 하지 않는다: ${why}`)
    state.code = 2
  })
  if (args.apply && !scoped) await sweepRouting(repo)
  // scoped 는 실제 이름이고 git 은 등록할 때 쓴 경로를 준다
  const listed = worktrees(repo).filter(([worktree]) => !scoped || scoped.has(realPath(worktree)))
  // PR 을 찾을 브랜치(살아 있는 worker 의 워크트리를 뺀 것과 워크트리 없는 로컬 브랜치)의 이름을 한 번에 읽어 둔다(lib/pr/pr-lookup.ts)
  const locals = lines(git(repo, "for-each-ref", "--format=%(refname:short)", "refs/heads/").out)
  const checkedOut = new Set([...listed.map(([, branch]) => branch), git(repo, "branch", "--show-current").out])
  prefetchPrs(repo, [
    ...listed.filter(([path, branch]) => branch && !workersAt(workers, path).some(isLive)).map(([, branch]) => branch),
    ...(scoped ? [] : locals.filter((branch) => !checkedOut.has(branch) && branch !== base && !branch.startsWith("release/"))),
  ])
  return { report, listed, specsDir, owners }
}
