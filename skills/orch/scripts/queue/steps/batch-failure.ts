// 묶음 PR 이 통과하지 못했을 때의 처리(docs/features/merge/batch-merge/design.md 의 「CI 가 실패할 때」).
// CI 나 합친 사본 검사가 실패하면 실패한 잡을 한 번 다시 돌리고, 새 시도가 끝날 때까지 기다린 뒤, 그래도 실패하면 반으로 나눠 원인 PR 만 뺀다.
// 기준 커밋도 같은 체크가 실패했거나, 증거 없이 혼자 실패한 PR 이 둘이면 묶음을 멈춘다.
// 묶음 PR 을 만들거나 머지하지 못한 것(other)은 나누지 않고 남은 PR 을 모두 원래 상태로 남긴다.

import { onSend } from "../../lib/pr/guarded-port.ts"
import { withBatchLock } from "../../lib/queue/batch-store.ts"
import { localPreflight, protectedRuntime, settled } from "../../lib/pr/guarded-write.ts"
import { checkGroup, requireKnown } from "../../lib/queue/protection.ts"
import type { Batch, BatchEvidence, BatchPull } from "../../core/batches.schema.ts"
import { actionsIds, currentChecks, failedCheck, judgeChecks } from "../../core/checks.ts"
import { baseContentTree, checkOutcome, mergedPartners, nextSplit, VERIFY_CHECK, type CheckView, type SplitAction, type SplitFacts } from "../../core/batch-split.ts"
import { GhRateLimit } from "../../lib/github/gh-call.ts"
import { stopping } from "../../lib/proc.ts"
import { github } from "../../lib/github/port.ts"
import type { RepoRef } from "../../lib/github/types.ts"
import { cleanPulls, retired } from "./batch-clean.ts"
import { why } from "./batch-make.ts"
import { editBatch, inPhase, memberOf, nowIso, readRecord, Regroup, stays, withMember, withPull, type BatchRun } from "./batch-record.ts"
import { removeMembers, tellRemoved } from "./batch-tell.ts"
import { LimitStop, LimitWaits } from "./limit.ts"
import { CheckStop, WorkerFix } from "./model.ts"
import type { StepContext, StepState } from "./model.ts"
import { log, nap, out, stop } from "./runtime.ts"

// cause 가 ci 면 묶음 PR 의 CI 나 합친 사본 검사 때문이고, other 면 묶음 PR 을 만들거나 머지하지 못한 것이다
export type BatchTrouble = { cause: "ci" | "other"; reason: string }

export function batchFailed(stepContext: StepContext, state: StepState, run: BatchRun, { cause, reason }: BatchTrouble): void {
  const repo = state.repoDir
  const batch = readRecord(repo, run.id)
  const here = (batch.current?.prs ?? batch.pending[0] ?? []).filter((pr) => stays(memberOf(batch, pr)))
  const later = batch.pending.flat().filter((pr) => !here.includes(pr))
  const together = here.map((pr) => `#${pr}`).join(", ")
  removeMembers(state, run.id, here, cause === "ci" ? `${together} 를 함께 검사한 묶음이 통과하지 못했다. 어느 PR 때문인지는 모른다: ${reason}` : reason, cause)
  removeMembers(state, run.id, later, "앞 묶음이 끝나지 못해 검사하지 않았다")
  editBatch(repo, run.id, retired)
  cleanPulls(state, run.id, run.rules.ref)
  tellRemoved(stepContext, state, run.id, true)
}

// again 은 실패한 잡을 다시 돌린 묶음 PR 을, recheck 는 실패가 사라져 다시 돌리지 않은 묶음 PR 을 다시 검사하는 것이다. next 는 남은 순서를 이어 가는 것, stop 은 묶음을 멈춘 것, legacy 는 나누지 않고 모두 빼는 것이다.
// landed 는 그사이 묶음 PR 이 이미 머지돼 뒤처리만 남은 것이다
export type CiFailureAction = "again" | "recheck" | "landed" | "next" | "stop" | "legacy"

// 머지된 묶음 PR 의 통과한 체크를 증거로 적는다. 같은 묶음 PR 을 두 번 적지 않는다
export function recordNewPasses(state: StepState, run: BatchRun): void {
  const batch = readRecord(run.repo, run.id)
  for (const pull of batch.past) {
    if (!pull.merged || pull.pr === null) continue
    if (batch.evidence.some((item) => item.kind === "batch" && item.pr === pull.pr)) continue
    const checks = passedNames(state, pull)
    if (checks.length === 0) continue
    editBatch(run.repo, run.id, (current) => remember(current, { kind: "batch", baseCommit: pull.baseCommit, checks, pr: pull.pr, at: nowIso() }))
  }
}

// 실패한 묶음을 다시 돌리거나 나누거나 멈춘다. 묶음 PR 의 체크를 읽지 못하면 legacy 다.
// 정하는 동안 오래 기다릴 수 있다. 나누거나, 멈추거나, 빼거나, 다시 묶기 전에 묶음 PR 이 이미 머지됐는지 landed 로 본다
export async function handleCiFailure(stepContext: StepContext, state: StepState, run: BatchRun, error: unknown, landed: () => Promise<boolean>): Promise<CiFailureAction> {
  let action: Awaited<ReturnType<typeof chooseAction>>
  try {
    action = await chooseAction(stepContext, state, run, error)
  } catch (caught) {
    if (caught instanceof Regroup && (await landed())) return "landed"
    throw caught
  }
  // 다시 돌린 묶음 PR 은 부르는 쪽이 처음부터 다시 읽는다
  if (action === "again") return action
  if (await landed()) return "landed"
  // 묶음 PR 을 읽는 사이 수정 요청을 받은 PR 이 있으면 정한 것을 버리고 다시 묶는다
  if (memberLeft(run)) throw new Regroup("묶음 PR 의 상태를 확인하는 동안 구성 PR 이 빠졌다")
  if (typeof action === "string") return action
  if (action.kind === "stop") {
    stopBatch(stepContext, state, run, action.reason)
    return "stop"
  }
  if (!protectedRuntime()) {
    const pull = readRecord(run.repo, run.id).current
    requireKnown(pull)
    localPreflight({ cwd: run.repo, repo: run.rules.ref, kind: "rerun", number: pull.pr ?? undefined, branch: pull.branch, oid: pull.head })
  } else {
    const batch = readRecord(run.repo, run.id)
    requireKnown(batch.current && batch.phase === "checking")
    requireKnown(settled({ kind: "rerun", branch: batch.current.branch, number: batch.current.pr ?? undefined, oid: batch.current.head }), "앞 실행 결과를 확인 중이다")
    checkGroup(run.repo, run.rules.ref, batch, batch.current)
  }
  if (action.kind === "split") splitBatch(state, run, action.front, action.back)
  else dropOne(state, run, action)
  return "next"
}

// 실패한 묶음을 어떻게 할지 정한다. 실패한 잡을 다시 돌리는 것만 여기서 하고, 나누거나 멈추거나 빼는 일은 정한 값으로 돌려준다
async function chooseAction(stepContext: StepContext, state: StepState, run: BatchRun, error: unknown): Promise<"again" | "recheck" | "legacy" | Exclude<SplitAction, { kind: "rerun" }>> {
  const batch = readRecord(run.repo, run.id)
  const pull = batch.current
  if (!pull?.pr) return "legacy"
  const copy = error instanceof WorkerFix
  const failed = copy ? [{ name: VERIFY_CHECK, outcome: "failure" as const, run: null }] : await failedThroughLimits(stepContext, state, run, pull)
  if (!failed) return "legacy"
  // 실패를 보고 멈췄는데 다시 읽는 사이 사라졌으면 같은 묶음 PR 을 다시 본다.
  // 건너뛴 필수 체크, 대기 초과, 나타나지 않은 체크로 막혔으면 다시 봐도 같으므로 나누지 않고 모두 남긴다
  if (failed.length === 0) return error instanceof CheckStop && error.failed ? "recheck" : "legacy"
  const baseRead = copy ? { ok: true, checks: [] as CheckView[] } : readBase(state, run.rules.ref, pull.baseCommit)
  const baseChecks = baseRead.checks
  if (!copy) rememberBase(run, pull.baseCommit, baseChecks)
  const facts = splitFacts(readRecord(run.repo, run.id), pull, failed, baseChecks)
  let action = nextSplit(facts)
  if (action.kind === "rerun") {
    // 아직 도는 실행을 다시 돌리면 GitHub 가 403 으로 거절하고, 거절을 실패로 보면 재실행 없이 나눈다
    const seen = await waitUntilSettled(stepContext, state, run, action.runs)
    const current = readRecord(run.repo, run.id).current
    if (!current?.pr) return "legacy"
    const reread = copy ? failed : await failedThroughLimits(stepContext, state, run, current)
    // 한 번 못 읽으면 이미 본 실패로 다시 돌린다. 못 읽었다고 구성 PR 을 모두 빼지 않는다
    const fresh = reread ?? failed
    if (!fresh) return "legacy"
    // 실패한 체크가 없으면 같은 묶음 PR 을 다시 본다. 재실행 기록은 없다
    if (fresh.length === 0) return "recheck"
    const runs = [...new Set(fresh.flatMap((check) => (check.run === null ? [] : [check.run])))]
    // 기다리는 동안 기준 커밋의 체크가 바뀌었을 수 있다. 조회가 성공했을 때만 아까 본 목록을 바꾼다
    const baseNow = copy ? { ok: true, checks: [] as CheckView[] } : readBase(state, run.rules.ref, current.baseCommit)
    if (!baseNow.ok) baseNow.checks = baseChecks
    if (!copy && baseNow.ok) rememberBase(run, current.baseCommit, baseNow.checks)
    const factsNow = splitFacts(readRecord(run.repo, run.id), current, fresh, baseNow.checks)
    // 끝난 조회에서 본 시도 번호만 적는다. 여기서 한 번 더 읽으면 그 사이 끝난 다음 시도를 직전 시도로 잡아 한도까지 기다린다.
    // seen 이 null 이면 진행 중으로 확인한 실행이 한도 안에 끝나지 않았다. 다시 돌리지 않고 나눈다.
    // 빈 객체는 실행을 읽지 못한 것이다. 그 경우는 바로 다시 돌린다
    const before = attemptsNoted(seen, runs)
    if (!before) action = nextSplit({ ...factsNow, reran: true })
    else {
      const posted = await requestRerun(stepContext, state, run, current.branch, runs, before)
      if (posted === "again") return "again"
      action = nextSplit({ ...factsNow, reran: true })
    }
  }
  return action.kind === "rerun" ? "legacy" : action
}

function splitFacts(batch: Batch, pull: BatchPull, failed: readonly CheckView[], baseChecks: readonly CheckView[]): SplitFacts {
  const prs = pull.prs.filter((pr) => stays(memberOf(batch, pr)))
  return {
    pull: pull.pr,
    prs,
    failed,
    baseChecks,
    reran: pull.rerun !== null,
    evidence: batch.evidence,
    failedAlone: batch.members.flatMap((one) => (one.failedAlone ? [{ pr: one.pr, checks: one.failedAlone.checks }] : [])),
    passed: batch.past
      .filter((one) => one.merged)
      .map((one) => ({
        tree: one.tree,
        baseCommit: one.baseCommit,
        pr: one.pr,
        checks: batch.evidence.find((item) => (item.kind === "batch" || item.kind === "same-content") && item.pr === one.pr)?.checks ?? [],
      })),
    mergedPartners: prs.length === 1 ? mergedPartners(batch, prs[0]) : [],
    baseCommit: pull.baseCommit,
    tree: pull.tree,
    baseTree: baseContentTree(batch, pull.baseCommit),
  }
}

// 실패한 체크만 준다. 체크를 읽지 못하면 null 이다. 실패한 체크가 없으면 빈 목록이고 호출하는 쪽이 나누지 않는다.
// GitHub 한도는 던진다. 실패를 나누는 쪽은 그때 나누지 않고, 재실행을 기다리는 쪽은 한도가 풀릴 때까지 기다린다
function failedViews(state: StepState, pull: BatchPull): CheckView[] | null {
  const read = { cwd: state.repoDir, cache: false as const }
  const got = github().checks.rollup(String(pull.pr), pull.head, { ...read, refresh: true })
  if (!got.ok) {
    log(`묶음 PR #${pull.pr} 의 체크를 다시 읽지 못했다: ${why(got.failure)}`)
    return null
  }
  const judged = judgeChecks(currentChecks(got.value.statusCheckRollup, got.value.headRefOid || pull.head), {
    required: state.requiredChecks,
    allowFail: state.o.allowFail,
    allowNoChecks: false,
  })
  return judged.checks
    .filter((check) => check.name && failedCheck(check) && !state.o.allowFail.includes(check.name))
    .map((check) => ({ name: check.name, outcome: "failure" as const, run: actionsIds(check.url)?.run ?? null }))
}

// failedViews 를 읽되 GitHub 한도에 걸리면 풀리기를 기다렸다가 다시 읽는다. 끝내 풀리지 않으면 읽지 못한 것과 같이 null 이다.
// 기다리는 동안 구성 PR 이 빠지면 더 기다리지 않고 다시 묶게 한다. 마지막으로 자는 사이 빠진 것도 놓치지 않게 다 읽은 뒤 한 번 더 본다. 재실행 기록을 남긴 뒤 처음부터 다시 부르면 안 되므로 조회만 감싼다
async function failedThroughLimits(stepContext: StepContext, state: StepState, run: BatchRun, pull: BatchPull): Promise<CheckView[] | null> {
  const stopIfLeft = (): void => {
    if (memberLeft(run)) throw new Regroup("실패한 체크를 읽는 동안 구성 PR 이 빠졌다")
  }
  const watching: StepContext = {
    ...stepContext,
    slept: (seconds) => {
      stepContext.slept?.(seconds)
      stopIfLeft()
    },
  }
  let failed: CheckView[] | null = null
  try {
    failed = await new LimitWaits(watching, state, String(pull.pr)).through("실패한 체크를 조회", () => failedViews(state, pull))
  } catch (error) {
    if (!(error instanceof LimitStop)) throw error
    log(error.message)
  }
  stopIfLeft()
  return failed
}

// 기준 커밋의 체크. ok 는 체크 실행 목록을 빠짐없이 읽었는가이다. 아니면 보인 실패만 담는다.
// 커밋 상태는 더해도 되고, 실패해도 체크 실행을 다 읽었으면 성공이다. Actions 체크는 커밋 상태에 없는 경우가 많다
function readBase(state: StepState, ref: RepoRef, sha: string): { ok: boolean; checks: CheckView[] } {
  const read = { cwd: state.repoDir, cache: false as const }
  const checks: CheckView[] = []
  let got: ReturnType<ReturnType<typeof github>["repos"]["rest"]>
  let statuses: ReturnType<ReturnType<typeof github>["checks"]["commitStatuses"]>
  try {
    got = github().repos.rest(ref.host, `repos/${ref.slug}/commits/${sha}/check-runs?per_page=100`, read, false)
    statuses = github().checks.commitStatuses(ref, sha, read)
  } catch (error) {
    if (error instanceof GhRateLimit) return { ok: false, checks }
    throw error
  }
  let complete = false
  if (got.ok) {
    const body = got.value as { total_count?: unknown; check_runs?: unknown } | null
    const runs = Array.isArray(body?.check_runs) ? body.check_runs : null
    complete = !!runs && body?.total_count === runs.length
    // 이름마다 가장 큰 id 만 본다. 진행 중인 최신 run 은 실패도 성공도 아니다. 옛 실패가 최신 성공을 지우지 않게 한다
    for (const row of latestRuns(runs ?? [])) addView(checks, row, "name", "conclusion", complete)
  }
  if (statuses.ok) {
    const list = (statuses.value as { statuses?: unknown } | null)?.statuses
    for (const row of firstRows(Array.isArray(list) ? list : [], "context")) addView(checks, row, "context", "state", true)
  }
  return { ok: complete, checks }
}

// 체크 이름마다 id 가 가장 큰 run. 그 run 이 아직 끝나지 않았으면 뺀다
function latestRuns(rows: readonly unknown[]): unknown[] {
  const best = new Map<string, { id: number; row: Record<string, unknown> }>()
  for (const row of rows) {
    if (!row || typeof row !== "object") continue
    const record = row as Record<string, unknown>
    const name = record.name
    const id = typeof record.id === "number" ? record.id : typeof record.id === "string" && /^[0-9]+$/u.test(record.id) ? Number(record.id) : Number.NaN
    if (typeof name !== "string" || !name || !Number.isFinite(id)) continue
    const known = best.get(name)
    if (!known || id > known.id) best.set(name, { id, row: record })
  }
  return [...best.values()].flatMap(({ row }) => {
    const status = row.status
    if (typeof status === "string" && status.toLowerCase() !== "completed") return []
    return [row]
  })
}

// 같은 이름의 첫 행만 남긴다. 커밋 상태는 합친 응답이 맥락마다 최신 하나다
function firstRows(rows: readonly unknown[], key: string): unknown[] {
  const seen = new Set<string>()
  const picked: unknown[] = []
  for (const row of rows) {
    if (!row || typeof row !== "object") continue
    const name = (row as Record<string, unknown>)[key]
    if (typeof name !== "string" || !name || seen.has(name)) continue
    seen.add(name)
    picked.push(row)
  }
  return picked
}

function addView(checks: CheckView[], row: unknown, nameKey: string, conclusionKey: string, keepSuccess: boolean): void {
  if (!row || typeof row !== "object") return
  const record = row as Record<string, unknown>
  const name = record[nameKey]
  const conclusion = record[conclusionKey]
  if (typeof name !== "string" || !name) return
  const outcome = checkOutcome(typeof conclusion === "string" ? conclusion : null)
  if (!keepSuccess && outcome === "success") return
  checks.push({ name, outcome, run: null })
}

function rememberBase(run: BatchRun, baseCommit: string, checks: readonly CheckView[]): void {
  const names = [...new Set(checks.filter((check) => check.outcome === "success").map((check) => check.name))]
  if (names.length === 0) return
  editBatch(run.repo, run.id, (batch) => remember(batch, { kind: "base-check", baseCommit, checks: names, pr: null, at: nowIso() }))
}

function remember(batch: Batch, item: BatchEvidence): Batch {
  const same = batch.evidence.find((one) => one.kind === item.kind && one.baseCommit === item.baseCommit && one.pr === item.pr)
  if (!same) return { ...batch, evidence: [...batch.evidence, item] }
  const checks = [...new Set([...same.checks, ...item.checks])]
  if (checks.length === same.checks.length) return batch
  return { ...batch, evidence: batch.evidence.map((one) => (one === same ? { ...one, checks } : one)) }
}

function passedNames(state: StepState, pull: BatchPull): string[] {
  if (pull.pr === null) return []
  let got: ReturnType<ReturnType<typeof github>["checks"]["rollup"]>
  try {
    got = github().checks.rollup(String(pull.pr), pull.head, { cwd: state.repoDir, refresh: true })
  } catch (error) {
    if (error instanceof GhRateLimit) return []
    throw error
  }
  if (!got.ok) return []
  const rows = currentChecks(got.value.statusCheckRollup, got.value.headRefOid || pull.head)
  return rows.flatMap((row) => {
    const name = typeof row.name === "string" ? row.name : typeof row.context === "string" ? row.context : ""
    const conclusion = typeof row.conclusion === "string" ? row.conclusion : typeof row.state === "string" ? row.state : null
    return name && checkOutcome(conclusion) === "success" ? [name] : []
  })
}

// 다시 돌린 실행의 새 시도가 끝나기 전에는 옛 실패로 나누지 않는다.
// 롤업이 아직 옛 실패를 보여도, 롤업을 읽지 못해도, 실행이 그대로 끝나 있거나 새 시도가 진행 중이면 기다린다.
// 새 시도가 실패로 끝났거나 기다리는 시간이 다 되면 돌아간다. 그다음 검사가 실패를 확정한다
export async function awaitRerun(stepContext: StepContext, state: StepState, run: BatchRun): Promise<void> {
  const pull = readRecord(run.repo, run.id).current
  if (!pull?.pr || !pull.rerun || pull.rerun.runs.length === 0) return
  const runs = pull.rerun.runs.filter((id) => !skippedRuns(pull).has(id))
  if (runs.length === 0) return
  const noted = attemptsBefore(pull)
  const limit = Math.max(0, Number(state.o.checkTimeout) * 60)
  const baseline = new Map<number, number>()
  let waited = 0
  let announced = false
  for (;;) {
    let failed: CheckView[] | null | "rate" = "rate"
    try {
      failed = failedViews(state, pull)
    } catch (caught) {
      if (!(caught instanceof GhRateLimit)) throw caught
    }
    // 읽기에 성공했고 실패한 체크가 없을 때만 바로 돌아간다. 실패(null)와 한도는 옛 롤업으로 나가지 않는다
    if (failed !== null && failed !== "rate" && failed.length === 0) return
    if (newAttemptsDone(state, run.rules.ref, runs, noted, baseline)) return
    if (waited >= limit) return
    if (!announced) {
      announced = true
      log(`실패한 잡 ${runs.join(", ")} 의 새 시도를 기다린다`)
    }
    const step = Math.min(Math.max(Number(state.o.pollMinSec) || 60, 1), limit - waited)
    await nap(stepContext, step)
    waited += step
  }
}

// 요청이 거절된 실행. 스키마 밖 칸이다. 이 실행의 새 시도는 오지 않으므로 기다리지 않는다
function skippedRuns(pull: BatchPull): Set<number> {
  const extra = (pull.rerun as { skipped?: unknown } | null)?.skipped
  const ids = new Set<number>()
  if (!Array.isArray(extra)) return ids
  for (const value of extra) {
    if (typeof value === "number" && Number.isInteger(value) && value > 0) ids.add(value)
  }
  return ids
}

// 다시 돌리기 직전에 적어 둔 시도 번호. 없거나 숫자가 아니면 처음 본 시도로 기준을 잡는다
function attemptsBefore(pull: BatchPull): Map<number, number> {
  const extra = (pull.rerun as { before?: unknown } | null)?.before
  const noted = new Map<number, number>()
  if (!extra || typeof extra !== "object" || Array.isArray(extra)) return noted
  for (const [key, value] of Object.entries(extra)) {
    const id = Number(key)
    if (Number.isInteger(id) && id > 0 && typeof value === "number" && Number.isFinite(value)) noted.set(id, value)
  }
  return noted
}

// 다시 돌린 실행이 모두 직전 시도보다 큰 번호로 끝났는가. 한도이거나 아직 모르면 더 기다린다.
// 직전 번호를 기록해 뒀으면 첫 조회가 이미 끝난 다음 시도여도 바로 참이다. 재시작으로 번호를 모르면 처음 본 끝난 시도를 기준으로 삼는다
function newAttemptsDone(state: StepState, ref: RepoRef, runs: readonly number[], noted: ReadonlyMap<number, number>, baseline: Map<number, number>): boolean {
  for (const id of runs) {
    const row = runAttempt(state, ref, id)
    if (row === "wait") return false
    const known = noted.get(id) ?? baseline.get(id)
    if (row.status !== "completed") {
      if (known === undefined) baseline.set(id, row.attempt - 1)
      return false
    }
    if (known === undefined) {
      baseline.set(id, row.attempt)
      return false
    }
    if (row.attempt <= known) return false
  }
  return true
}

function runAttempt(state: StepState, ref: RepoRef, id: number): { status: string; attempt: number } | "wait" {
  try {
    const got = github().checks.run(ref, id, { cwd: state.repoDir, cache: false })
    if (!got.ok || !got.value || typeof got.value !== "object") return "wait"
    const body = got.value as Record<string, unknown>
    const status = typeof body.status === "string" ? body.status.toLowerCase() : ""
    const attempt = typeof body.run_attempt === "number" ? body.run_attempt : Number(body.run_attempt)
    if (!status || !Number.isFinite(attempt)) return "wait"
    return { status, attempt }
  } catch (caught) {
    if (caught instanceof GhRateLimit) return "wait"
    throw caught
  }
}

// 다시 돌리기 전에 그 실행이 끝나기를 기다린다. 한도, 끝내는 신호, 구성 PR 이 빠지는 경우는 새 시도를 기다리는 쪽과 같다.
// 끝났으면 그때 본 시도 번호다. 읽지 못한 실행은 번호 없이 바로 돌아간다. holdUnreadable 이면 번호를 읽을 때까지 기다린다.
// 진행 중으로 확인한 실행이 한도 안에 끝나지 않으면 null 이고, 부르는 쪽은 다시 돌리지 않고 지금 실패로 나눈다
async function waitUntilSettled(stepContext: StepContext, state: StepState, run: BatchRun, runs: readonly number[], holdUnreadable = false): Promise<Record<string, number> | null> {
  const limit = Math.max(0, Number(state.o.checkTimeout) * 60)
  let waited = 0
  let announced = false
  for (;;) {
    if (state.stopped ?? stopping()) stop(`묶음 ${run.id} 을 다시 돌리기 전에 끝내는 신호를 받았다`)
    if (memberLeft(run)) throw new Regroup("다시 돌리기 전에 구성 PR 이 빠졌다")
    const seen = completedAttempts(state, run.rules.ref, runs, holdUnreadable)
    if (seen) return seen
    if (waited >= limit) {
      log(`실패한 잡 ${runs.join(", ")} 의 실행이 기다리는 시간 안에 끝나지 않았다`)
      return null
    }
    if (!announced) {
      announced = true
      log(`실패한 잡 ${runs.join(", ")} 의 실행이 끝나기를 기다린다`)
    }
    const step = Math.min(Math.max(Number(state.o.pollMinSec) || 60, 1), Math.max(limit - waited, 1))
    await nap(stepContext, step)
    waited += step
  }
}

const someLeft = (batch: Batch): boolean => !batch.current || batch.current.prs.some((pr) => !stays(memberOf(batch, pr)))

const memberLeft = (run: BatchRun): boolean => someLeft(readRecord(run.repo, run.id))

// 나누거나 빼기로 정한 뒤 기록을 잠그는 사이에도 다른 프로세스가 수정 요청으로 PR 을 뺄 수 있다. 잠근 채 다시 본다.
// 빠진 PR 을 검사 순서에 되돌리면 큐가 끝나지 않고, 이미 적힌 빠진 이유를 덮어쓰면 수정 요청이 알려지지 않는다
function refuseLeft(batch: Batch): void {
  if (someLeft(batch)) throw new Regroup("기록을 잠그는 동안 구성 PR 이 빠졌다")
}

// 실행이 모두 끝났으면 시도 번호. 진행 중으로 확인한 실행이 있으면 null 이다.
// 읽지 못한 실행은 기다리지 않는다. 실행 본문이 없는 조회를 진행 중으로 보면, 통과하는 재실행도 한도까지 기다린 뒤 나누게 된다.
// holdUnreadable 이면 읽지 못한 실행도 진행 중과 같이 본다. 거절이 아직 도는 실행인지 모를 때 쓴다
function completedAttempts(state: StepState, ref: RepoRef, runs: readonly number[], holdUnreadable = false): Record<string, number> | null {
  const before: Record<string, number> = {}
  for (const id of runs) {
    const row = runAttempt(state, ref, id)
    if (row === "wait") {
      if (holdUnreadable) return null
      continue
    }
    if (row.status !== "completed") return null
    before[String(id)] = row.attempt
  }
  return before
}

// 다시 돌리기 직전 시도 번호. null 이면 진행 중이 한도 안에 끝나지 않아 다시 돌리지 않는다.
// 읽지 못한 실행은 칸이 없다. 돌릴 잡이 있으면 빈 객체라도 돌려, 요청 전에 기록을 남긴다
function attemptsNoted(seen: Record<string, number> | null, runs: readonly number[]): Record<string, number> | null {
  if (!seen || runs.length === 0) return null
  const before: Record<string, number> = {}
  for (const id of runs) {
    const attempt = seen[String(id)]
    if (attempt !== undefined) before[String(id)] = attempt
  }
  return before
}

// 요청 전에 기록을 남긴 뒤 다시 돌린다. again 은 새 시도를 기다리는 것이고 split 은 기록을 남긴 채 지금 실패로 나누는 것이다.
// 하나도 못 돌렸으면 시도 번호를 한 번 더 읽는다. 번호가 올라갔으면 응답만 못 받은 것이라 기다린다. 그대로면 기다리지 않는다.
// 번호를 한 번도 못 봤는데 거절되면 바로 나누지 않는다. 그 실행이 아직 돌 수 있어, 나누면 CI 가 취소된다. 끝날 때까지 기다린 뒤 다시 요청한다
async function requestRerun(stepContext: StepContext, state: StepState, run: BatchRun, branch: string, runs: readonly number[], before: Record<string, number>): Promise<"again" | "split"> {
  const current = readRecord(run.repo, run.id).current
  requireKnown(current?.branch === branch)
  const verify = (id: number) => localPreflight({ cwd: run.repo, repo: run.rules.ref, kind: "rerun", number: current.pr ?? undefined, branch, oid: current.head, run: String(id) })
  verify(runs[0])
  const posted = protectedRuntime()
    ? withBatchLock(run.repo, run.id, (record) => {
        const batch = record.batch
        requireKnown(batch?.current?.branch === branch && batch.phase === "checking")
        return onSend(
          () => record.save(withPull(batch, branch, () => ({ rerun: { runs: [...runs], at: nowIso(), before } }))),
          () => postRerun(state, run.rules.ref, runs, verify),
        )
      })
    : onSend(
        () => saveRerun(run, branch, runs, before),
        () => postRerun(state, run.rules.ref, runs, verify),
      )
  if (posted.accepted.length > 0) {
    if (posted.rejected.length > 0) saveRerun(run, branch, runs, before, posted.rejected)
    return "again"
  }
  const later = readAttempts(state, run.rules.ref, runs)
  const rose = runs.filter((id) => {
    const next = later.get(id)
    const prev = before[String(id)]
    return typeof next === "number" && prev !== undefined && next > prev
  })
  if (rose.length > 0) {
    const skipped = runs.filter((id) => !rose.includes(id))
    if (skipped.length > 0) saveRerun(run, branch, runs, before, skipped)
    return "again"
  }
  if (runs.some((id) => before[String(id)] !== undefined)) return "split"
  // 번호를 못 본 채 거절됐다. 기록을 남겨 두면 오지 않을 시도를 한도까지 기다린다
  editBatch(run.repo, run.id, (batch) => withPull(batch, branch, () => ({ rerun: null })))
  const known = await waitUntilSettled(stepContext, state, run, runs, true)
  if (!known) return "split"
  return requestRerun(stepContext, state, run, branch, runs, known)
}

// 요청 전에 적는다. 요청 직후 꺼지면 다음 큐가 같은 잡을 또 돌리지 않는다.
// before 와 skipped 는 스키마에 없는 칸이다. 검사(shape)는 모르는 칸을 지우지 않는다
function saveRerun(run: BatchRun, branch: string, runs: readonly number[], before: Record<string, number>, skipped: readonly number[] = []): void {
  const note = Object.assign({ runs: [...runs], at: nowIso() }, { before }, skipped.length > 0 ? { skipped: [...skipped] } : {})
  editBatch(run.repo, run.id, (batch) => withPull(batch, branch, () => ({ rerun: note })))
}

function readAttempts(state: StepState, ref: RepoRef, runs: readonly number[]): Map<number, number> {
  const later = new Map<number, number>()
  for (const id of runs) {
    const row = runAttempt(state, ref, id)
    if (row !== "wait") later.set(id, row.attempt)
  }
  return later
}

// 기록에 남긴 뒤에 요청한다. 거절된 실행은 따로 돌려, 그 새 시도를 기다리지 않게 한다
function postRerun(state: StepState, ref: RepoRef, runs: readonly number[], verify: (id: number) => void): { accepted: number[]; rejected: number[] } {
  const accepted: number[] = []
  const rejected: number[] = []
  for (const id of runs) {
    verify(id)
    const done = github().checks.rerunFailed(ref, id, { cwd: state.repoDir })
    if (done.ok) accepted.push(id)
    else {
      rejected.push(id)
      log(`실패한 실행 ${id} 를 다시 돌리지 못했다: ${why(done.failure)}`)
    }
  }
  if (accepted.length > 0) log(`실패한 잡 ${accepted.join(", ")} 을 한 번 다시 돌린다`)
  return { accepted, rejected }
}

function splitBatch(state: StepState, run: BatchRun, front: readonly number[], back: readonly number[]): void {
  editBatch(run.repo, run.id, (batch) => {
    const { current } = batch
    if (!current) return batch
    refuseLeft(batch)
    return inPhase({ ...batch, current: null, past: [...batch.past, current], pending: [[...front], [...back], ...batch.pending] }, "waiting")
  })
  cleanPulls(state, run.id, run.rules.ref)
  out(`BATCH-SPLIT ${run.id} ${front.join(" ")} | ${back.join(" ")}`)
}

function dropOne(state: StepState, run: BatchRun, action: Extract<SplitAction, { kind: "drop" }>): void {
  const at = nowIso()
  editBatch(run.repo, run.id, (batch) => {
    const baseCommit = batch.current?.baseCommit
    if (!baseCommit) return batch
    refuseLeft(batch)
    const next = withMember(batch, action.pr, {
      removed: { reason: action.reason, at, notifiedAt: null, cause: "ci", after: [...action.after] },
      failedAlone: { checks: [...action.checks], baseCommit, at },
    })
    const pending = next.pending.map((group) => group.filter((pr) => pr !== action.pr)).filter((group) => group.length > 0)
    return retired({ ...next, pending })
  })
  cleanPulls(state, run.id, run.rules.ref)
}

function stopBatch(stepContext: StepContext, state: StepState, run: BatchRun, reason: string): void {
  const at = nowIso()
  editBatch(run.repo, run.id, (batch) => {
    const gone = new Set(batch.members.filter((one) => stays(one)).map((one) => one.pr))
    const marked: Batch = {
      ...batch,
      stopped: { reason, at, notifiedAt: null },
      members: batch.members.map((one) => (gone.has(one.pr) ? { ...one, removed: { reason, at, notifiedAt: null, cause: "ci" as const, after: [] } } : one)),
      pending: batch.pending.map((group) => group.filter((pr) => !gone.has(pr))).filter((group) => group.length > 0),
    }
    return retired(marked)
  })
  cleanPulls(state, run.id, run.rules.ref)
  tellRemoved(stepContext, state, run.id, true)
  editBatch(run.repo, run.id, (batch) => (batch.stopped ? { ...batch, stopped: { ...batch.stopped, notifiedAt: nowIso() } } : batch))
}
