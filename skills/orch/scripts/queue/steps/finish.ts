// 머지 뒤 이벤트, worker 알림과 정리 넘기기.

import { protectedRuntime } from "../../lib/pr/guarded-write.ts"
import { readyCommand } from "../../core/verification.ts"
import { scriptPath } from "../../lib/commands.ts"
import { ConfigError } from "../../lib/config.ts"
import type { FireContext } from "../../lib/coordinator/events.ts"
import { fire } from "../../lib/coordinator/events.ts"
import { followBase } from "../../lib/queue/follow-base.ts"
import type { GitRun } from "../../lib/queue/follow-base.ts"
import { git, mainCheckout } from "../../lib/git.ts"
import { baseRefspec, retryRefLock } from "../../lib/pr/merge-readiness.ts"
import { oneLine, shortEnv } from "../../lib/output.ts"
import { NO_LIMIT_MS, runInherit, scriptCommand, stopping } from "../../lib/proc.ts"
import { sendNotice } from "../../lib/coordinator/run-notice.ts"
import { tellBranchWorker } from "../../lib/pr/tell-worker.ts"
import type { StepContext, StepResult } from "./model.ts"
import type { StepState } from "./model.ts"
import { runArg } from "./options.ts"
import { dropPending, stagePending } from "./pending.ts"
import { failLabel, failed, log, out } from "./runtime.ts"

// 머지 뒤 이벤트 결과와 최종 상태 조각을 진입 파일에 넘긴다.
export async function afterQueue(stepContext: StepContext, state: StepState): Promise<StepResult<{ kind: "done" | "failed" } | { kind: "config"; error: ConfigError }>> {
  const changes = () => ({ merged: state.merged, afterFailed: state.afterFailed })
  try {
    await runAfterMerged(stepContext, state)
    return { kind: state.afterFailed ? "failed" : "done", changes: changes() }
  } catch (error) {
    if (!(error instanceof ConfigError)) throw error
    return { kind: "config", error, changes: changes() }
  }
}

// 머지한 PR 이 있으면 after-queue 를 base 마다 한 번 낸다. 앞 큐가 돌리지 못하고 남긴 PR(steps/pending.ts)도 든다
async function runAfterMerged(stepContext: StepContext, state: StepState): Promise<void> {
  if (!(state.merged.length > 0 && state.hooks.has("after-queue"))) return
  if (protectedRuntime()) {
    protectedRuntime()?.report("별도 머지 뒤 명령은 격리 확인 전까지 보류한다")
    state.afterFailed = true
    return
  }
  const groups = new Map<string, StepState["merged"]>()
  for (const one of state.merged) {
    const base = state.mergedBases.get(one[0]) || "main"
    groups.set(base, [...(groups.get(base) ?? []), one])
  }
  state.merged = []
  for (const [base, prs] of groups) await runForBase(state, base, prs)
}

const ending = (state: StepState) => (state.stopped ?? stopping()) !== null

async function runForBase(state: StepState, base: string, prs: StepState["merged"]): Promise<void> {
  // 신호를 받았으면 핸들러가 뜨지 않는다. 기록을 남겨 다음 큐가 이어 하게 한다
  if (ending(state)) return
  const merged = prs.map(([n]) => n)
  const code = prs.filter(([, kind]) => kind === "code").map(([n]) => n)
  const mergedPrs = merged.join(" ")
  const codePrs = code.join(" ")
  log(`머지 뒤 명령(머지 ${mergedPrs}, 코드 ${codePrs || "없음"}): hooks/after-queue.ts`)
  const input = { merged_prs: merged.map(Number), code_prs: code.map(Number), held_prs: state.held.map(Number) }
  const ctx: FireContext = { repo: state.repoDir, base, run: null }
  let label: string | null = null
  try {
    const main = mainCheckout(state.repoDir)
    const synced = syncBaseForHook((args) => {
      const done = git(main, args)
      return { code: done.code, out: done.stdout, err: done.stderr }
    }, base)
    if (synced.line) log(synced.line)
    if (!synced.run) {
      out("HOOK-FAIL after-queue base-stale")
      label = "base-stale"
    } else {
      stagePending(state, merged, "started")
      const done = await fire("after-queue", input, ctx)
      if (failed(done)) label = failLabel(done)
    }
  } catch (e) {
    // 설정 오류는 사용법 오류로 올린다. 그 밖의 오류는 머지 결과를 바꾸지 않고 실패로 남긴다
    if (e instanceof ConfigError) {
      // fire 는 핸들러를 띄우기 전에만 설정 오류를 낸다
      stagePending(state, merged, "merged")
      out(`경고: 설정 오류로 머지한 PR ${mergedPrs} 의 after-queue 를 돌리지 못했다. 다음 큐가 이어 한다`)
      throw e
    }
    process.stderr.write(`after-queue 를 내지 못했다: ${(e as Error)?.message ?? String(e)}\n`)
    out("HOOK-FAIL after-queue error")
    label = "error"
  }
  // 도는 중에 신호를 받아 끊겼으면 끝까지 돌았는지 모른다. 기록을 남겨 다음 큐가 알리게 한다
  if (!ending(state)) dropPending(state, merged)
  if (label !== null) {
    out(`AFTER-MERGED-FAILED ${label}`)
    state.afterFailed = true
  }
}

// after-queue 는 주 checkout 에서 돈다. 방금 머지한 스크립트로 돌도록 그 checkout 의 기준 브랜치를 먼저 origin 에 맞춘다.
// 맞출 수 없으면(로컬에만 있는 커밋, 받을 파일과 겹치는 작업 중 변경, fetch 실패) 옛 스크립트로 돌지 않게 핸들러를 부르지 않는다.
// 주 checkout 이 다른 브랜치면 그 브랜치를 건드리지 않고 지금처럼 돌린다
export function syncBaseForHook(run: GitRun, base: string): { run: boolean; line: string | null } {
  const current = run(["branch", "--show-current"]).out.trim()
  if (current !== base) return { run: true, line: `주 checkout 이 ${current || "분리된 HEAD"} 에 있어 기준 브랜치(${base})를 맞추지 않고 after-queue 를 돌린다` }
  const stale = (why: string) => ({
    run: false,
    line: `after-queue 를 돌리지 않는다: ${why}. 주 checkout 의 ${base} 브랜치를 origin/${base} 에 맞춘 뒤 머지 뒤 명령을 직접 다시 돌린다`,
  })
  // 이름만 적으면 이름이 같은 태그를 받고 origin/<기준> 은 그대로라 옛 스크립트로 돈다. 다른 프로세스가 같은 ref 를 함께 받다가 난 잠금 충돌이면 다시 받는다
  const fetched = retryRefLock(() => {
    const { code, out, err } = run(["fetch", "-q", "origin", baseRefspec(base)])
    return { code, stdout: out, stderr: err, timedOut: false }
  })
  if (fetched.code !== 0) return stale(`origin/${base} 브랜치를 받아 오지 못했다(${oneLine(fetched.stderr) || `git 종료 코드 ${fetched.code}`})`)
  const got = followBase(run, base, true)
  switch (got.kind) {
    case "current":
      return { run: true, line: null }
    case "updated":
      return { run: true, line: `기준 브랜치 fast-forward ${base} ${got.range}` }
    case "ahead":
      return { run: true, line: `기준 브랜치 ${base} 에 origin/${base} 에 없는 커밋이 있지만 원격 변경은 이미 들어 있어 그대로 돌린다` }
    case "other-branch":
      return { run: true, line: `주 checkout 이 ${got.current || "분리된 HEAD"} 에 있어 기준 브랜치(${base})를 맞추지 않고 after-queue 를 돌린다` }
    case "diverged":
      return stale(`${base} 브랜치에 origin/${base} 에 없는 커밋이 있어 fast-forward 할 수 없다(${got.range})`)
    case "failed":
      return stale(`${base} 브랜치를 fast-forward 하지 못했다(${oneLine(got.error)})`)
    case "no-ref":
    case "would-update":
      return stale(`${base} 브랜치와 origin/${base} 의 커밋을 읽지 못했다`)
  }
}

// 머지가 끝난 뒤 cleanup-sweep --apply 로 정리한다. 실패해도 머지 결과는 그대로라 경고만 찍는다
export async function sweep(stepContext: StepContext, state: StepState): Promise<StepResult<{ kind: "done" | "warning" }>> {
  if (protectedRuntime()) {
    protectedRuntime()?.report("별도 정리 명령은 격리 확인 전까지 보류한다")
    return { kind: "warning", changes: {} }
  }
  const sweep = process.env.CLEANUP_SWEEP ?? scriptPath("cleanup-sweep")
  if (state.sweepBases.size === 0) log("머지한 PR 이 없어 정리를 부르지 않는다")
  let ok = true
  // 정리의 출력은 이 큐의 출력에 그대로 이어진다. 짧은 출력이면 정리도 짧은 출력이다
  for (const base of state.sweepBases) {
    const done = await runInherit(scriptCommand(sweep, ["--repo", process.cwd(), "--base", base, "--apply", ...state.o.sweepArgs]), { timeoutMs: NO_LIMIT_MS, env: shortEnv() })
    if (done.code === 0) continue
    ok = false
    out("경고: cleanup-sweep.ts 가 실패했다. 머지 결과는 그대로다")
  }
  return { kind: ok ? "done" : "warning", changes: {} }
}

// 큐 도중의 설정 오류로 멈춘다. 종료 코드 2 다. 이번 실행에서 머지한 PR 이 있으면 그 전에 after-queue 만 돌린다.
// 옛 명령은 보류로 멈춘 자리에서도 앞에서 머지한 PR 의 머지 뒤 명령을 돌리고 정리는 부르지 않았다. 그 규칙을 따른다
export async function stopOnConfig(stepContext: StepContext, state: StepState, e: ConfigError): Promise<number> {
  process.stderr.write(`${e.message}\n`)
  if (state.merged.length === 0) return 2
  try {
    await runAfterMerged(stepContext, state)
  } catch (again) {
    if (!(again instanceof ConfigError)) throw again
    process.stderr.write(`${again.message}\n`)
    out("AFTER-MERGED-FAILED error")
  }
  return 2
}

// 충돌로 뺀 PR 을 상주 루프의 알림 파일에 쓴다. 쓰지 못해도 큐는 이어 간다
export function notifyConflict(stepContext: StepContext, state: StepState, n: string, reason: string): void {
  if (protectedRuntime()) {
    protectedRuntime()?.report(reason)
    return
  }
  const run = runArg(state.o.sweepArgs) ?? null
  try {
    sendNotice("QUEUE-CONFLICT", Number(n), reason, run)
  } catch (e) {
    process.stderr.write(`경고: QUEUE-CONFLICT 알림을 쓰지 못했다: ${(e as Error)?.message ?? String(e)}\n`)
  }
}

// 보류한 PR 의 살아 있는 worker 에게 이유를 보낸다(머리 주석의 「보류」). Run 을 모르거나 worker 가 없으면 로그만 남긴다.
// worker 가 있는데 보내지 못했으면 보류 이유에 붙일 글을 낸다. 상주 루프가 그 이유를 QUEUE-DROPPED 로 코디네이터에게 보내므로 대신 전할 수 있다.
// 시간 초과로 갔는지 모르면 화면을 먼저 확인하라고 붙인다. 바로 대신 전하면 같은 지시가 두 번 갈 수 있다
export async function tellHeld(stepContext: StepContext, state: StepState, n: string, why: string): Promise<string> {
  const run = runArg(state.o.sweepArgs)
  if (protectedRuntime()) {
    protectedRuntime()?.report(why)
    return ""
  }
  const branch = state.pr?.branch ?? ""
  if (!run || !branch) {
    log(`${n} worker 에게 알리지 않는다(${run ? "브랜치 모름" : "Run 모름"})`)
    return ""
  }
  const body = `PR #${n} 을 머지 큐에서 뺐다: ${why}. 고쳐 push 한 뒤 머지 전 검사가 통과하면 ${readyCommand(n)} 로 알린다.`
  const told = await tellBranchWorker(state.repoDir, branch, run, body)
  if ("unknown" in told) {
    log(`${n} 보류 이유가 ${told.skipped}`)
    return `. ${told.skipped}. worker 화면을 확인한 뒤 필요할 때만 전한다`
  }
  log(`${n} ${"sent" in told ? `${told.sent} 에 보류 이유를 보냈다` : `worker 에게 알리지 않았다: ${told.skipped}`}`)
  return "undelivered" in told ? `. ${told.skipped}. 이 이유를 worker 에게 대신 전한다` : ""
}
