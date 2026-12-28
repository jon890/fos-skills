// 다른 저장소의 주인 없는 것(틱 4-0): 루프가 꺼진 저장소마다 cleanup-sweep --repo <저장소> --other-repo --orphans --apply --until <기한> [--at-least-one] [--notice-run <주 Run>] 를 띄운다.
//     설계는 docs/features/orch/orphan-cleanup/design.md 의 "루프 없는 저장소" 다. 자식은 판정하고, 지울 예정으로 적은 것을 지우고, 알린다.
//     머신 잠금을 쥔 루프 하나만 돈다. 못 잡으면 이 틱은 건너뛴다(lib/cleanup/orphan-repos.ts).
//     저장소마다 30분에 한 번, 오래 못 본 순서로 본다. 본 시각은 자식을 띄우기 전에 적어 늘 실패하는 저장소가 다른 저장소를 막지 않게 한다.
//     시작한 지 2분(느린 틱을 따로 돌지 않으면 30초)이 지나면 새 저장소를 시작하지 않는다. 남은 저장소는 다음 틱에 먼저 본다.
//     자식의 새 삭제도 같은 기한을 지킨다(--until). 기한에 걸려 못 지웠으면(ORPHAN-DEFERRED) 다음 틱에 30분을 기다리지 않고 먼저 보고, 하나는 지운다(--at-least-one).
//     이 루프가 ORCH_DIR 를 쓰면 다른 저장소의 기록이 어디 있는지 알 수 없어 돌지 않는다.
//     건너뛴 이유와 실패는 loop.log 와 orphan-repos.json 에만 남긴다. 이 루프의 코디네이터가 고칠 일이 아니라 알리지 않는다.

import { mkdtempSync, rmSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { dueRepos, loadTurns, otherRepos, saveTurns, skipReason, withReposLock } from "../../lib/cleanup/orphan-repos.ts"
import type { RepoTurn } from "../../lib/cleanup/orphan-repos.schema.ts"
import { scriptPath } from "../../lib/commands.ts"
import { git } from "../../lib/git.ts"
import { remoteHost } from "../../lib/github/gh-call.ts"
import { ghHostTicks } from "../../lib/github/gh-tick.ts"
import { runAsync, scriptCommand, stopping } from "../../lib/proc.ts"
import type { StepContext, StepResult, StepState } from "./context.ts"
import { iso, lines, log, oneLine, SWEEP_TIMEOUT_MS } from "./shared.ts"

// 새 저장소를 시작할 수 있는 시간
const START_LIMIT_MS = 120_000
// 모든 단계가 한 틱에 도는 루프에서는 CI 감시와 자동 머지를 덜 늦춘다
const START_LIMIT_SHARED_MS = 30_000

// 자식 출력에서 loop.log 에 남길 줄. 대상마다의 줄은 그 저장소의 기록에 있다
const KEPT_LINE = /^(?:주인 없음 (?:합계|건너뜀:|알림:|알림 실패:|지움|지우지 않음|지우지 않고|삭제 멈춤:|다음 차례로 넘김:)|빈 셸 터미널 닫|남김 표시 (?:풂|풀기 실패)|ORPHAN-DEFERRED )/

export async function sweepOtherRepos(ctx: StepContext, _state: StepState, ending: typeof stopping = stopping): Promise<StepResult> {
  if (process.env.ORCH_DIR) return {}
  try {
    await withReposLock(() => sweepDue(ctx, ending))
  } catch (e) {
    log(`orch-loop: 다른 저장소의 주인 없는 워크트리를 보지 못했다: ${oneLine(e)}`)
  }
  return {}
}

async function sweepDue(ctx: StepContext, ending: typeof stopping): Promise<void> {
  const listed = otherRepos(ctx.repo)
  if (!listed.ok) return log(`orch-loop: 저장소 목록을 읽지 못해 다른 저장소를 보지 않는다: ${oneLine(listed.error)}`)
  const before = loadTurns()
  // Orca 에서 빠진 저장소의 기록은 지운다
  const turns = Object.fromEntries(listed.repos.flatMap((repo) => (before[repo] ? [[repo, before[repo]]] : [])))
  const start = Date.now()
  const limit = ctx.slowSec === null ? START_LIMIT_SHARED_MS : START_LIMIT_MS
  const hosts = ghHostTicks()
  // 모든 Run 의 worker 목록을 자식끼리 나눠 쓴다
  const cacheDir = mkdtempSync(join(tmpdir(), "orch-sweep-"))
  try {
    for (const repo of dueRepos(listed.repos, turns, start)) {
      // 종료 신호를 받은 뒤에는 자식이 뜨지 않는다. 보지 않은 저장소에 시각을 적지 않아 다음 루프가 이어 본다
      if (ending() || Date.now() - start >= limit) break
      const host = remoteHost(git(repo, ["remote", "get-url", "origin"]).stdout.trim()) ?? "github.com"
      // 본 것이 아니므로 시각을 적지 않는다. 연결되면 다음 틱에 바로 본다
      if (hosts.offline(host)) {
        log(`orch-loop: ${repo} 건너뜀: ${host} 에 연결하지 못했다`)
        continue
      }
      const first = turns[repo]?.deferred === true
      const turn: RepoTurn = { checked_at: iso() }
      turns[repo] = turn
      saveTurns(turns)
      const { skipped, deferred } = await sweepOne(ctx, repo, { ORCH_SWEEP_CACHE: cacheDir, ...hosts.env(host) }, ["--until", String(start + limit), ...(first ? ["--at-least-one"] : [])])
      // 먼저 본 저장소는 이어서 다시 표시하지 않는다. 늘 기한에 걸리는 저장소가 다른 저장소를 막지 않게 한다
      if (deferred && !first) turn.deferred = true
      if (skipped !== null) {
        log(`orch-loop: ${repo} 건너뜀: ${skipped}`)
        turn.skipped = skipped
      }
      if (turn.deferred || turn.skipped) saveTurns(turns)
    }
  } finally {
    hosts.close()
    rmSync(cacheDir, { recursive: true, force: true })
  }
}

// 저장소 하나를 본다. skipped 는 보지 못한 이유이고, deferred 는 삭제가 기한에 걸렸다는 것이다
async function sweepOne(ctx: StepContext, repo: string, env: Record<string, string>, limits: string[]): Promise<{ skipped: string | null; deferred: boolean }> {
  let deferred = false
  const skip = (skipped: string | null) => ({ skipped, deferred })
  try {
    const reason = skipReason(repo)
    if (reason) return skip(reason)
    const args = ["--repo", repo, "--other-repo", "--orphans", "--apply", ...limits, ...(ctx.primary ? ["--notice-run", ctx.primary] : [])]
    const done = await runAsync(scriptCommand(process.env.CLEANUP_SWEEP || scriptPath("cleanup-sweep"), args), {
      cwd: ctx.repo,
      timeoutMs: SWEEP_TIMEOUT_MS,
      env: { ...env, ORCH_DIR: undefined, GH_REPO: undefined, GIT_DIR: undefined, GIT_WORK_TREE: undefined },
    })
    const kept = lines(done.stdout).filter((line) => KEPT_LINE.test(line))
    for (const line of kept) log(`orch-loop: ${repo} ${line}`)
    deferred = kept.some((line) => line.startsWith("ORPHAN-DEFERRED "))
    if (done.timedOut) return skip("시간 초과")
    if (done.code !== 0) return skip(`종료 코드 ${done.code}: ${oneLine(lines(done.stderr)[0] ?? "")}`)
    return skip(kept.find((line) => line.startsWith("주인 없음 건너뜀: "))?.slice("주인 없음 건너뜀: ".length) ?? null)
  } catch (e) {
    return skip(oneLine(e))
  }
}
