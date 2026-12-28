// 정리 단계를 순서대로 실행하고 저장소별 결과를 모은다. 기본은 dry-run 이다.
// ORCH_SWEEP_CACHE 가 있으면 들어가는 단계 이름을 그 폴더의 stage 파일에 덮어쓴다(markStage). 루프가 시간 초과를 알릴 때 어느 단계였는지 적는다.
// 끝까지 돌면 2 로 끝내는 이유의 목록도 같은 폴더에 쓴다(lib/cleanup/sweep-failures.ts)
import type { Args, Log, Terminal } from "./steps/shared.ts"
import { ConfigError } from "../lib/config.ts"
import { RepoError, err } from "./steps/shared.ts"
import type { Runner } from "../lib/proc.ts"
import type { StepContext, StepState } from "./steps/context.ts"
import type { WorkerRow } from "../lib/cleanup/ownership.ts"
import { writeSweepFailures } from "../lib/cleanup/sweep-failures.ts"
import { cleanupBranches } from "./steps/branches.ts"
import { cleanupDocker } from "./steps/docker.ts"
import { cleanupFeedback } from "./steps/feedback.ts"
import { cleanupOrphans } from "./steps/orphans.ts"
import { cleanupRemoteBranches } from "./steps/remote-branches.ts"
import { cleanupReviews } from "./steps/reviews.ts"
import { cleanupSpecs } from "./steps/specs.ts"
import { cleanupState } from "./steps/state.ts"
import { cleanupWorktrees } from "./steps/worktrees.ts"
import { fire } from "../lib/coordinator/events.ts"
import { prepare } from "./steps/prepare.ts"
import { withNext } from "../lib/help/next.ts"
import { prepareSession } from "./steps/cli.ts"
import { forgetLookups } from "./steps/prs.ts"
import { forgetReleased } from "./steps/terminals.ts"
import { withRun } from "../lib/proc.ts"
import { defaultBase } from "../lib/git.ts"
import { withCleanupDocker } from "../lib/cleanup/docker-endpoint.ts"
import { allLaunches } from "../lib/launch/launched.ts"
import { writeFileSync } from "node:fs"
import { join } from "node:path"

export type { Host } from "./steps/processes.ts"
export { waitFree, stopHolders } from "./steps/processes.ts"
export type { SweepContext } from "./steps/output.ts"
export { sweepLine } from "./steps/output.ts"

// 들어가는 단계를 적는다. 쓰지 못해도 정리는 계속한다
function markStage(name: string): void {
  const dir = process.env.ORCH_SWEEP_CACHE
  if (!dir) return
  try {
    writeFileSync(join(dir, "stage"), `${name}\n`)
  } catch {
    /* 단계 기록은 알림 보조라 정리를 막지 않는다 */
  }
}

async function sweepRepo(repo: string, args: Args, workers: WorkerRow[], terminals: Terminal[], log: Log, failures: string[]): Promise<void> {
  const ctx: StepContext = { repo, args, workers, terminals, log }
  const state: StepState = {
    report: { removed: [], skipped: [] },
    listed: [],
    remaining: new Set(),
    specsDir: null,
    owners: () => null,
    workerBranches: new Set(allLaunches(repo).flatMap((launch) => (launch.branch ? [launch.branch] : []))),
    failures,
  }
  if (args.otherRepo) {
    markStage("orphans")
    Object.assign(state, await cleanupOrphans(ctx, state))
    if (state.report.removed.length) await fireAfterCleanup(ctx, state, defaultBase(repo) ?? args.base, null)
    return
  }
  markStage("prepare")
  Object.assign(state, await prepare(ctx, state))
  markStage("worktrees")
  Object.assign(state, await cleanupWorktrees(ctx, state))
  if (ctx.args.guardWorktrees?.has(repo)) return
  markStage("branches")
  Object.assign(state, await cleanupBranches(ctx, state))
  markStage("reviews")
  Object.assign(state, await cleanupReviews(ctx, state))
  markStage("specs")
  Object.assign(state, await cleanupSpecs(ctx, state))
  markStage("remote-branches")
  Object.assign(state, await cleanupRemoteBranches(ctx, state))
  markStage("orphans")
  Object.assign(state, await cleanupOrphans(ctx, state))
  markStage("state")
  Object.assign(state, await cleanupState(ctx, state))
  markStage("feedback")
  Object.assign(state, await cleanupFeedback(ctx, state))
  markStage("docker")
  Object.assign(state, await cleanupDocker(ctx, state))
  if (ctx.args.apply) await fireAfterCleanup(ctx, state, args.base, args.run)
}

async function fireAfterCleanup({ repo, log }: StepContext, { report }: StepState, base: string, run: string | null): Promise<void> {
  markStage("after-cleanup")
  try {
    // 실패와 시간 초과는 HOOK-FAIL 줄만 남긴다. 정리의 2 는 사용법 오류와 저장소 조회 실패를 뜻한다.
    await fire("after-cleanup", { removed: report.removed, skipped: report.skipped }, { repo, base, run, out: log })
  } catch (e) {
    process.stderr.write(`cleanup-sweep: after-cleanup 을 내지 못했다: ${(e as Error)?.message ?? String(e)}\n`)
  }
}

export function main(argv: string[], runner?: Runner): Promise<number> {
  return withCleanupDocker(() => (runner ? withRun(runner, () => executeMain(argv)) : executeMain(argv)))
}

async function executeMain(argv: string[]): Promise<number> {
  forgetReleased()
  forgetLookups()
  markStage("session")
  const session = await prepareSession(argv)
  if ("code" in session) return session.code
  const { repos, args, workers, terminals, log, brief, tally } = session
  const failures: string[] = []
  for (const repo of repos) {
    try {
      await sweepRepo(repo, args, workers, terminals, log, failures)
    } catch (e) {
      if (!(e instanceof RepoError || e instanceof ConfigError)) throw e
      err(`cleanup-sweep: ${e.message}`)
      failures.push(e.message)
    }
  }
  if (brief) {
    const next = !args.apply && tally.removed > 0 ? "지울 것을 확인하고 같은 명령에 --apply 를 붙인다" : null
    process.stdout.write(`${withNext(`${args.apply ? "SWEEP" : "SWEEP-DRY"} ${tally.removed} ${tally.kept}`, next)}\n`)
  }
  writeSweepFailures(failures)
  return failures.length > 0 ? 2 : 0
}

export function reportError(e: unknown): void {
  err(`cleanup-sweep: ${(e as Error)?.stack ?? String(e)}`)
  process.exitCode = 1
}

if (import.meta.main) {
  main(process.argv.slice(2)).then((code) => {
    process.exitCode = code
  }, reportError)
}
