// 묶음 PR 이 통과하지 못했을 때의 처리(docs/features/merge/batch-merge/design.md 의 「CI 가 실패할 때」).
// CI 나 합친 사본 검사가 실패하면 실패한 잡을 한 번 다시 돌리고, 그래도 실패하면 반으로 나눠 원인 PR 만 뺀다.
// 기준 커밋도 같은 체크가 실패했거나, 증거 없이 혼자 실패한 PR 이 둘이면 묶음을 멈춘다.
// 묶음 PR 을 만들거나 머지하지 못한 것(other)은 나누지 않고 남은 PR 을 모두 원래 상태로 남긴다.

import type { Batch, BatchEvidence, BatchPull } from "../../core/batches.schema.ts"
import { actionsIds, currentChecks, failedCheck, judgeChecks } from "../../core/checks.ts"
import { checkOutcome, mergedPartners, nextSplit, type CheckView, type SplitAction, type SplitFacts } from "../../core/batch-split.ts"
import { GhRateLimit } from "../../lib/github/gh-call.ts"
import { github } from "../../lib/github/port.ts"
import type { RepoRef } from "../../lib/github/types.ts"
import { cleanPulls, retired } from "./batch-clean.ts"
import { why } from "./batch-make.ts"
import { editBatch, inPhase, memberOf, nowIso, readRecord, stays, withMember, withPull, type BatchRun } from "./batch-record.ts"
import { removeMembers, tellRemoved } from "./batch-tell.ts"
import { WorkerFix } from "./model.ts"
import type { StepContext, StepState } from "./model.ts"
import { log, out } from "./runtime.ts"

// cause 가 ci 면 묶음 PR 의 CI 나 합친 사본 검사 때문이고, other 면 묶음 PR 을 만들거나 머지하지 못한 것이다
export type BatchTrouble = { cause: "ci" | "other"; reason: string }

const VERIFY_CHECK = "verify-merged"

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

// again 은 같은 묶음 PR 을 다시 검사하는 것, next 는 남은 순서를 이어 가는 것, stop 은 묶음을 멈춘 것, legacy 는 나누지 않고 모두 빼는 것이다
export type CiFailureAction = "again" | "next" | "stop" | "legacy"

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

// 실패한 묶음을 다시 돌리거나 나누거나 멈춘다. 묶음 PR 의 체크를 읽지 못하면 legacy 다
export async function handleCiFailure(stepContext: StepContext, state: StepState, run: BatchRun, error: unknown): Promise<CiFailureAction> {
  const batch = readRecord(run.repo, run.id)
  const pull = batch.current
  if (!pull?.pr) return "legacy"
  const copy = error instanceof WorkerFix
  const failed = copy ? [{ name: VERIFY_CHECK, outcome: "failure" as const, run: null }] : failedViews(state, pull)
  if (!failed || failed.length === 0) return "legacy"
  const baseChecks = copy ? [] : readBase(state, run.rules.ref, pull.baseCommit)
  if (!copy) rememberBase(run, pull.baseCommit, baseChecks)
  const facts = splitFacts(readRecord(run.repo, run.id), pull, failed, baseChecks)
  let action = nextSplit(facts)
  if (action.kind === "rerun") {
    const runs = action.runs
    const posted = rerun(state, run.rules.ref, runs)
    editBatch(run.repo, run.id, (current) => withPull(current, pull.branch, () => ({ rerun: { runs: [...runs], at: nowIso() } })))
    if (posted) return "again"
    action = nextSplit({ ...facts, reran: true })
  }
  if (action.kind === "stop") {
    stopBatch(stepContext, state, run, action.reason)
    return "stop"
  }
  if (action.kind === "split") {
    splitBatch(state, run, action.front, action.back)
    return "next"
  }
  if (action.kind === "drop") {
    dropOne(state, run, action)
    return "next"
  }
  return "legacy"
}

function splitFacts(batch: Batch, pull: BatchPull, failed: readonly CheckView[], baseChecks: readonly CheckView[]): SplitFacts {
  const prs = pull.prs.filter((pr) => stays(memberOf(batch, pr)))
  return {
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
  }
}

// 실패한 체크만 준다. 체크를 읽지 못하면 null 이다. 실패한 체크가 없으면 빈 목록이고 호출하는 쪽이 나누지 않는다
function failedViews(state: StepState, pull: BatchPull): CheckView[] | null {
  const read = { cwd: state.repoDir, cache: false as const }
  let got: ReturnType<ReturnType<typeof github>["checks"]["rollup"]>
  try {
    got = github().checks.rollup(String(pull.pr), pull.head, { ...read, refresh: true })
  } catch (error) {
    if (error instanceof GhRateLimit) return null
    throw error
  }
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

// 기준 커밋의 체크. 한 쪽을 다 읽지 못한 성공은 증거로 쓰지 않고, 보인 실패는 멈출 근거로 남긴다
function readBase(state: StepState, ref: RepoRef, sha: string): CheckView[] {
  const read = { cwd: state.repoDir, cache: false as const }
  const checks: CheckView[] = []
  let got: ReturnType<ReturnType<typeof github>["repos"]["rest"]>
  let statuses: ReturnType<ReturnType<typeof github>["checks"]["commitStatuses"]>
  try {
    got = github().repos.rest(ref.host, `repos/${ref.slug}/commits/${sha}/check-runs?per_page=100`, read, false)
    statuses = github().checks.commitStatuses(ref, sha, read)
  } catch (error) {
    if (error instanceof GhRateLimit) return checks
    throw error
  }
  if (got.ok) {
    const body = got.value as { total_count?: unknown; check_runs?: unknown } | null
    const runs = Array.isArray(body?.check_runs) ? body.check_runs : null
    const complete = !!runs && body?.total_count === runs.length
    for (const row of runs ?? []) addView(checks, row, "name", "conclusion", complete)
  }
  if (statuses.ok) {
    const list = (statuses.value as { statuses?: unknown } | null)?.statuses
    for (const row of Array.isArray(list) ? list : []) addView(checks, row, "context", "state", true)
  }
  return checks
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

// 하나라도 다시 돌렸으면 새 결과를 읽는다. 모두 실패하면 다시 돌린 것으로 보고 바로 다음으로 간다
function rerun(state: StepState, ref: RepoRef, runs: readonly number[]): boolean {
  let posted = false
  for (const id of runs) {
    const done = github().checks.rerunFailed(ref, id, { cwd: state.repoDir })
    if (done.ok) posted = true
    else log(`실패한 실행 ${id} 를 다시 돌리지 못했다: ${why(done.failure)}`)
  }
  if (posted) log(`실패한 잡 ${runs.join(", ")} 을 한 번 다시 돌린다`)
  return posted
}

function splitBatch(state: StepState, run: BatchRun, front: readonly number[], back: readonly number[]): void {
  editBatch(run.repo, run.id, (batch) => {
    const { current } = batch
    if (!current) return batch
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
