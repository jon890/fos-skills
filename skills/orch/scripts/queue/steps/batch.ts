// `orch queue merge --batch <PR>...`. 겹치지 않는 PR 을 임시 브랜치에 합쳐 묶음 PR 하나의 CI 로 함께 머지한다(docs/features/merge/batch-merge/design.md).
//
// 한 번 맡긴 PR 을 기록 하나(lib/queue/batch-store.ts)에 적고, 검사 순서의 첫 칸(최대 BATCH_MAX 개)부터 아래를 되풀이한다.
//   1. 남은 PR 을 다시 보고(batch-pick.ts) 합쳐 묶음 PR 을 연다(batch-make.ts)
//   2. 묶음 PR 의 CI 를 지금 큐의 규칙으로 기다린다. 묶음 PR 에는 CI, 충돌, 합친 사본 검사만 묻는다
//   3. 머지 직전에 PR 마다 before-merge 를 내고 PR 의 값과 머지 조건을 캐시 없이 다시 읽는다. 묶음 기록과 PR 마다의 독립 검증 기록을 잠근 채 검사한 커밋을 지정해 머지한다
//   4. PR 마다 뒤처리를 하고 임시 브랜치를 지운다(batch-after.ts)
//
// 구성 PR 이 바뀌었거나 조건에 걸리면 그 PR 을 빼고, 기준 브랜치와 충돌하면 충돌한 PR 을 빼고 다시 묶는다(Regroup). 앞 CI 결과는 쓰지 않는다.
// CI 나 합친 사본 검사가 실패하면 실패한 잡을 한 번 다시 돌리고, 그래도 실패하면 반으로 나눠 원인 PR 만 뺀다(batch-failure.ts).
// 묶음 PR 을 만들거나 머지하지 못하면 나누지 않고 PR 을 모두 원래 상태로 남긴다.
// 신호를 받으면 치우지 않고 기록을 그대로 둔 채 끝낸다. 머지를 요청한 뒤면 다음에 도는 머지 큐가 마저 하고(batch-after.ts), 그 전이면 `--batch-resume` 으로 이어 간다(batch-resume.ts).

import { onSend } from "../../lib/pr/guarded-port.ts"
import { candidateHold, localPreflight, queueWrite, settled } from "../../lib/pr/guarded-write.ts"
import { WriteHeld } from "../../lib/queue/protection.ts"
import { randomBytes } from "node:crypto"
import { BATCH_MAX, pickBatch } from "../../core/batch.ts"
import { BATCH_VERSION, type Batch, type BatchMember } from "../../core/batches.schema.ts"
import { judgeChecks } from "../../core/checks.ts"
import { BATCH_PR_ASK } from "../../core/merge-readiness.ts"
import { batchOf } from "../../core/queue-settings.ts"
import { lastMerge, sameEvents } from "../../core/verification.ts"
import { ConfigError, loadConfig } from "../../lib/config.ts"
import { withGhRateLimitErrors } from "../../lib/github/gh.ts"
import { stopping } from "../../lib/proc.ts"
import { BATCH_DISABLED } from "../../lib/queue/batch-entry.ts"
import { createBatch, readBatch, withBatchLock } from "../../lib/queue/batch-store.ts"
import { ownsQueueLock } from "../../lib/queue/queue-lock.ts"
import { TURN_PHASES } from "../../lib/queue/queue-turn.ts"
import { withVerificationLock } from "../../lib/verification/store.ts"
import { closeRecord, reopenMembers, retireMerged, settleMembers, type LiveMember } from "./batch-after.ts"
import { cleanPulls, retired } from "./batch-clean.ts"
import { awaitRerun, batchFailed, handleCiFailure, recordNewPasses, type BatchTrouble } from "./batch-failure.ts"
import { combine, openPull, pushBatch, type Made } from "./batch-make.ts"
import { batchRules, busyMember, emptyView, judgeMember, offLine, pickLine, repositoryKey, type BatchRules, type MemberView } from "./batch-pick.ts"
import { editBatch, inPhase, memberOf, nowIso, readRecord, Regroup, removal, stays, thisOwner, withMember, withPull, type BatchRun } from "./batch-record.ts"
import { keepFinishes, openedPull, resumeBatch } from "./batch-resume.ts"
import { leave, reasonFor, removeConflict, removeMembers, tellRemoved } from "./batch-tell.ts"
import { askReadiness, loadPr } from "./gate.ts"
import { LimitWaits } from "./limit.ts"
import { AskAgain, beforeMerge, callMerge, confirmMerged, mergeEvent, noteMerged, type MergeOutput } from "./merge.ts"
import { CheckStop, Conflict, HeadChanged, REJUDGE_LIMIT, Stop, WorkerFix } from "./model.ts"
import type { Pr, SelectionResult, StepContext, StepState } from "./model.ts"
import { runArg } from "./options.ts"
import { docsOnly, overlapFiles } from "./overlap.ts"
import { dropPending, notePending } from "./pending.ts"
import { field, gatePr, prInput, turn, type GatePr } from "./pr.ts"
import { git, log, nap, out, refuseWhenStopping, stop } from "./runtime.ts"
import { dropCopy } from "./setup.ts"
import { bringUpToDate, remoteBase } from "./update.ts"
import { verifyMerged } from "./verify.ts"

const ending = (state: StepState): boolean => (state.stopped ?? stopping()) !== null

export async function runBatch(stepContext: StepContext, state: StepState): Promise<SelectionResult> {
  state.mode = "normal"
  // 구성 PR 에도 묶음 PR 에도 앞 독립 검증을 이어 쓰지 않는다
  state.carryOver = false
  try {
    const rules = await readRules(stepContext, state)
    const { batchResume } = state.o
    const opened = rules && (batchResume === undefined ? await openBatch(stepContext, state, rules) : await resumeBatch(stepContext, state, batchResume, rules))
    if (opened) await processBatch(stepContext, state, opened.run, opened.views)
    return { kind: "done", changes: {} }
  } catch (error) {
    if (error instanceof ConfigError) return { kind: "config", error, changes: {} }
    // 묶음 기록을 읽거나 쓰지 못했다. 맡긴 PR 이 말없이 남지 않게 모두 보류로 알린다
    process.stderr.write(`${(error as Error)?.stack ?? String(error)}\n`)
    const known = new Set([...state.held, ...state.merged.map(([n]) => n)])
    for (const n of state.o.items.filter((one) => !known.has(one))) leave(stepContext, state, n, `묶음을 처리하지 못했다: ${(error as Error)?.message ?? String(error)}`)
    return { kind: "done", changes: {} }
  } finally {
    state.batching = null
    state.pr = null
    state.remaining = []
  }
}

const newId = (): string => `${nowIso().slice(0, 19).replaceAll(/[-:]/g, "").replace("T", "-")}-${randomBytes(2).toString("hex")}`

const chunks = (prs: readonly number[]): number[][] => Array.from({ length: Math.ceil(prs.length / BATCH_MAX) }, (_, i) => prs.slice(i * BATCH_MAX, (i + 1) * BATCH_MAX))

// 저장소가 묶기를 막으면 PR 을 모두 보류로 알리고 null 이다
async function readRules(stepContext: StepContext, state: StepState): Promise<BatchRules | null> {
  const prs = state.o.items
  state.remaining = prs.map(Number)
  const settings = batchOf(loadConfig(state.repoDir))
  if (!settings) throw new ConfigError(BATCH_DISABLED)
  const read = await new LimitWaits(stepContext, state, "묶음 준비").through("저장소의 머지 규칙을 조회", () => batchRules(state, settings.riskyPaths))
  if (!read.ok) {
    out(offLine(read.off))
    for (const n of prs) leave(stepContext, state, n, `저장소가 묶어서 머지하기를 막는다: ${read.off.join("; ")}`)
    return null
  }
  return read.rules
}

// 맡긴 PR 을 고르고 기록을 만든다. 묶을 PR 이 없으면 null 이다
async function openBatch(stepContext: StepContext, state: StepState, rules: BatchRules): Promise<{ run: BatchRun; views: Map<number, MemberView> } | null> {
  const prs = state.o.items
  const repository = repositoryKey(rules.ref)
  const busy = busyMember(state, repository)
  const views = new Map<number, MemberView>()
  for (const n of prs) {
    state.batching = { pull: null, pr: Number(n) }
    turn(stepContext, state, TURN_PHASES.batch, Number(n))
    const view = await judged(stepContext, state, n, rules, { expected: state.readHeads.get(n) })
    // 큐를 걸 때 HEAD 를 읽지 못했으면 그 뒤 올라온 커밋을 가려낼 수 없다
    const unread = state.unreadableHeads.get(n)
    const more = view.merged ? [] : [busy(view.pr), unread === undefined ? null : `큐를 걸 때 HEAD 를 읽지 못했다(${unread})`].filter((why): why is string => why !== null)
    views.set(view.pr, { ...view, blocks: [...more, ...view.blocks] })
  }
  for (const view of [...views.values()].filter((one) => one.merged)) {
    log(`${view.pr} 이미 MERGED`)
    if (view.base) state.sweepBases.add(view.base)
    views.delete(view.pr)
  }
  const picks = pickBatch([...views.values()], rules.overlap)
  for (const pick of picks) out(pickLine(pick))
  for (const pick of picks.filter(({ state: picked }) => picked === "reject" || picked === "alone")) {
    const view = views.get(pick.pr) as MemberView
    const reason = pick.state === "alone" ? pick.reasons.join("; ") : await reasonFor(stepContext, state, { ...view, blocks: pick.reasons })
    leave(stepContext, state, String(pick.pr), `묶지 않았다: ${reason}`)
  }
  const chosen = picks.filter(({ state: picked }) => picked === "first" || picked === "next").map(({ pr }) => pr)
  if (chosen.length === 0) return null
  const id = newId()
  const at = nowIso()
  const members = chosen.map((pr): BatchMember => {
    const pull = views.get(pr)?.pull as Pr
    const finishArgs = state.finishArgs.get(pr) ?? []
    return {
      pr,
      branch: pull.branch,
      head: pull.ph,
      draft: pull.draft,
      finishArgs,
      finishSince: finishArgs.length > 0 ? at : null,
      removed: null,
      failedAlone: null,
      beforeMerge: null,
      merged: null,
      openNotifiedAt: null,
      closedAt: null,
      afterMerge: null,
      branchCleanedAt: null,
    }
  })
  createBatch(state.repoDir, {
    version: BATCH_VERSION,
    id,
    repository,
    base: rules.policy.defaultBranch,
    createdAt: at,
    run: runArg(state.o.sweepArgs) ?? null,
    owner: thisOwner(),
    resumeNotifiedAt: null,
    phase: "waiting",
    phaseSince: at,
    members,
    pending: chunks(chosen),
    current: null,
    past: [],
    evidence: [],
    stopped: null,
  })
  out(`BATCH-START ${id} ${chunks(chosen).join(" / ").replaceAll(",", " ")}`)
  return { run: { repo: state.repoDir, id, rules }, views }
}

// 한도에 걸리면 기다렸다가 PR 을 처음부터 다시 읽는다. 끝내 읽지 못한 PR 은 그 이유로 막힌 것이다
async function judged(stepContext: StepContext, state: StepState, n: string, rules: BatchRun["rules"], ask: Parameters<typeof judgeMember>[4]): Promise<MemberView> {
  try {
    const view = await new LimitWaits(stepContext, state, n).through("머지 조건을 조회", () => judgeMember(stepContext, state, n, rules.policy, ask))
    if (!view.merged && lastMerge(view.events ?? [], view.pr)?.step === "attempt") return { ...view, blocks: ["앞 머지 요청의 접수를 확인 중이다"], worker: null }
    const hold = view.pull && !view.merged ? candidateHold(view.pr, view.pull.ph, rules.ref) : null
    return hold ? { ...view, blocks: [hold], worker: null } : view
  } catch (error) {
    refuseWhenStopping(n)
    if (!(error instanceof Stop)) throw error
    return { ...emptyView(Number(n)), blocks: [error.message] }
  }
}

const removedCount = (batch: Batch): number => batch.members.filter((one) => one.removed).length

// 다시 묶기를 세는 값. quiet 는 빠진 PR 없이 이어서 다시 묶은 횟수이고, removed 는 이번에 묶기 전에 이미 빠져 있던 PR 의 수다
type Regroups = { quiet: number; removed: number }

// 검사 순서가 빌 때까지 묶음을 하나씩 처리한다. known 은 고를 때 읽은 값이고 첫 묶음을 만들 때만 쓴다. 검사하다 꺼진 묶음을 이어 갈 때만 첫 바퀴에 지금 묶음(current)이 있다
async function processBatch(stepContext: StepContext, state: StepState, run: BatchRun, known: Map<number, MemberView>): Promise<void> {
  let views: Map<number, MemberView> | null = known
  // 빠진 PR 없이 이어서 다시 묶은 횟수. 기준 브랜치가 계속 움직여도 끝나게 한다
  let quiet = 0
  try {
    for (;;) {
      tellRemoved(stepContext, state, run.id, false)
      recordNewPasses(state, run)
      const batch = readRecord(run.repo, run.id)
      const regroups: Regroups = { quiet, removed: removedCount(batch) }
      const prs = batch.current?.prs ?? batch.pending[0]
      if (!prs) break
      state.remaining = [...(batch.current?.prs ?? []), ...batch.pending.flat()]
      state.pr = null
      const sent: Sent = { live: new Map(), kinds: new Map() }
      state.batching = { pull: null, pr: prs[0] }
      turn(stepContext, state, TURN_PHASES.batch, prs[0])
      try {
        if (ending(state)) stop(`묶음 ${run.id} 을 처리하다 끝내는 신호를 받았다`)
        await processGroup(stepContext, state, run, prs, views, sent)
        quiet = 0
      } catch (error) {
        const next = settleTrouble(state, run, error, regroups)
        if (next === "leave") return
        if (typeof next !== "string" && next.cause === "ci" && readRecord(run.repo, run.id).current) {
          const action = await onCiFailure(stepContext, state, run, error, regroups, sent)
          if (action === "return") return
          if (action === "regroup") {
            quiet = removedCount(readRecord(run.repo, run.id)) > regroups.removed ? 0 : quiet + 1
            views = null
            continue
          }
          views = null
          quiet = 0
          continue
        }
        if (next !== "regroup") {
          batchFailed(stepContext, state, run, next)
          if (error instanceof ConfigError) throw error
          return
        }
        quiet = removedCount(readRecord(run.repo, run.id)) > regroups.removed ? 0 : quiet + 1
      }
      views = null
    }
    tellRemoved(stepContext, state, run.id, true)
  } finally {
    // 신호를 받았으면 주인이 죽은 기록으로 남겨 이어 갈 묶음인 것을 알 수 있게 한다
    if (!ending(state)) await closeRecord(stepContext, state, run.id)
  }
}

// 처리하다 난 오류를 어떻게 다룰지 정한다. leave 는 기록을 그대로 두고 끝내는 것, regroup 은 남은 PR 로 다시 묶는 것이다. 그 밖에는 묶음을 그만둘 이유다
function settleTrouble(state: StepState, run: BatchRun, error: unknown, regroups: Regroups): "leave" | "regroup" | BatchTrouble {
  const batch = readRecord(run.repo, run.id)
  const pull = `${batch.current?.pr ?? "?"}`
  const raw = error instanceof Error ? error.message : String(error)
  // 큐의 오류는 처리하던 PR 번호로 시작한다. 구성 PR 의 이유에 묶음 PR 번호만 남지 않게 풀어 쓴다
  const message = raw.startsWith(`${pull} `) ? `묶음 PR #${raw}` : raw
  const expected = error instanceof WriteHeld || error instanceof Stop || error instanceof Regroup || error instanceof ConfigError
  if (!expected) process.stderr.write(`${(error as Error)?.stack ?? message}\n`)
  const here = batch.current?.prs ?? []
  const later = batch.pending.flat()
  const leaveAll = (why: string, prs = [...here, ...later]): "leave" => {
    for (const pr of prs.filter((one) => stays(memberOf(batch, one)))) {
      out(`STOP ${pr} ${why}`)
      state.held.push(String(pr))
      state.heldReasons.push({ pr, reason: why })
    }
    return "leave"
  }
  if (batch.phase === "merged") {
    state.notifyFailed = true
    out(`경고: 묶음 PR #${pull} 은 머지됐지만 뒤처리를 마치지 못했다. 다음 머지 큐가 이어 한다: ${message}`)
    // 지금 묶음의 PR 은 이미 머지됐다. 아직 검사하지 않은 뒤 묶음의 PR 만 알린다
    return leaveAll(`앞 묶음의 뒤처리를 마치지 못해 검사하지 않았다(묶음 ${run.id})`, later)
  }
  if (batch.phase === "merging") {
    leaveAll(`묶음 PR #${pull} 의 머지를 요청했지만 결과를 확인하지 못했다. 다음 머지 큐가 확인해 뒤처리를 한다`, here)
    return leaveAll(`앞 묶음의 머지 결과를 확인하지 못해 검사하지 않았다(묶음 ${run.id})`, later)
  }
  if (error instanceof WriteHeld) {
    const blocked = here.filter((n) => candidateHold(n, memberOf(batch, n).head, run.rules.ref))
    if (!blocked.length) return leaveAll(message)
    removeMembers(state, run.id, blocked, message)
    editBatch(run.repo, run.id, retired)
    cleanPulls(state, run.id, run.rules.ref)
    return "regroup"
  }
  if (ending(state)) return leaveAll(`머지 큐가 신호를 받아 끝났다. 묶음 ${run.id} 의 기록을 남긴다`)
  // 대기 중에 읽은 오류로 끝났어도 빠진 PR 이 있으면 그 까닭이 먼저다
  const left = here.some((pr) => memberOf(batch, pr).removed)
  if (left || error instanceof Regroup || error instanceof Conflict || error instanceof HeadChanged) {
    // PR 이 빠진 때는 세지 않는다. 빠질 PR 의 수가 정해져 있어 그것만으로는 끝없이 되풀이되지 않는다
    if (!left && removedCount(batch) <= regroups.removed && regroups.quiet >= REJUDGE_LIMIT)
      return { cause: "other", reason: `다시 묶기를 ${REJUDGE_LIMIT}번 했는데도 기준 브랜치나 묶음 PR 이 계속 바뀐다: ${message}` }
    log(`묶음 ${run.id} 을 다시 묶는다: ${left ? "구성 PR 이 빠졌다" : message}`)
    editBatch(run.repo, run.id, retired)
    cleanPulls(state, run.id, run.rules.ref)
    return "regroup"
  }
  if (error instanceof CheckStop || error instanceof WorkerFix) return { cause: "ci", reason: error instanceof CheckStop ? error.reason : error.why }
  return { cause: "other", reason: expected ? message : "예상 못 한 오류" }
}

// 묶음 하나를 만들고 검사해 머지한다. 묶을 PR 이 남지 않았으면 그대로 돌아온다
async function processGroup(stepContext: StepContext, state: StepState, run: BatchRun, prs: number[], known: Map<number, MemberView> | null, sent: Sent): Promise<void> {
  await settleAfter(stepContext, state, run, sent, () => checkGroup(stepContext, state, run, prs, known, sent))
}

async function checkGroup(stepContext: StepContext, state: StepState, run: BatchRun, prs: number[], known: Map<number, MemberView> | null, sent: Sent): Promise<Checked> {
  const resumed = await reopenGroup(stepContext, state, run)
  const group = resumed ?? (await makeGroup(stepContext, state, run, prs, known))
  if (!group) return "empty"
  const { views, made } = group
  const members = views.map((view) => view.pr)
  let n = resumed?.n
  if (n === undefined) {
    const branch = pushBatch(state, run, members, made)
    n = String(await new LimitWaits(stepContext, state, String(members[0])).through("묶음 PR 을 열", (again) => openPull(state, run, views, branch, again)))
    out(`BATCH-PR ${run.id} #${n} 로 PR ${members.join(" ")} 를 함께 검사한다`)
    await extendFinishes(run)
  }
  state.batching = { pull: Number(n), pr: members[0], prs: members }
  state.readHeads.set(n, made.head)
  // 꺼진 사이에 다시 돌린 잡이 있으면 그 새 시도가 끝나기 전에는 옛 실패로 보지 않는다. 다시 돌리지 않았으면 바로 돌아온다
  if (allKept(views)) await awaitRerun(stepContext, state, run)
  return judgeAndMerge(stepContext, state, run, n, views, sent)
}

// 실패가 사라져 같은 커밋을 다시 보는 횟수. 재실행이 아니라서 재실행 한 번으로 세지 않는다. 이보다 많으면 묶음을 치우고 모두 남긴다
const BLANK_AGAIN_CAP = 2

// CI 실패를 나누거나 같은 묶음 PR 을 한 번 다시 검사한다. return 은 이 묶음을 끝내는 것이고 regroup 은 남은 PR 로 다시 묶는 것이다.
// 기준 브랜치를 합쳐 커밋이 바뀌면 그 커밋의 실패는 새로 한 번 다시 돌린다. 같은 커밋을 두 번 돌리려 하면 멈춘다.
// 커밋마다 새로 세므로, 실패한 뒤 커밋이 바뀐 횟수도 REJUDGE_LIMIT 까지로 막는다. 재실행을 거친 묶음도 다시 묶은 횟수(regroups)를 이어 센다
async function onCiFailure(stepContext: StepContext, state: StepState, run: BatchRun, first: unknown, regroups: Regroups, sent: Sent): Promise<"return" | "regroup" | "continue"> {
  const heads = new Set<string>()
  const reran = new Set<string>()
  const blanks = new Map<string, number>()
  let error = first
  // 구성 PR 이 빠졌으면 남은 PR 을 다시 묶고, 아니면 묶음을 치우고 이유를 알린다. trouble 은 이미 settleTrouble 로 정한 값이다
  const giveUp = (caught: unknown, trouble = settleTrouble(state, run, caught, regroups)): "return" | "regroup" => {
    if (trouble === "regroup") return "regroup"
    if (trouble === "leave") return "return"
    batchFailed(stepContext, state, run, trouble)
    if (caught instanceof ConfigError) throw caught
    return "return"
  }
  for (;;) {
    noteLiveHead(state, run)
    const failedPull = readRecord(run.repo, run.id).current
    heads.add(failedPull?.head ?? "")
    if (heads.size > REJUDGE_LIMIT + 1) {
      const why = error instanceof CheckStop ? error.reason : (error as Error).message
      return giveUp(new CheckStop(`${failedPull?.pr ?? "?"}`, `CI 가 실패한 뒤 기준 브랜치를 합쳐 묶음 PR 의 커밋이 ${REJUDGE_LIMIT}번보다 더 바뀌었다: ${why}`))
    }
    // 다시 돌리기 전에 구성 PR 이 빠지거나 끝내는 신호를 받으면, 실패를 나누지 않고 묶음을 다시 묶거나 기록을 남긴다
    let action: Awaited<ReturnType<typeof handleCiFailure>>
    try {
      action = await handleCiFailure(stepContext, state, run, error, () => landedThroughLimits(stepContext, state, run))
    } catch (caught) {
      if (caught instanceof Regroup || caught instanceof WriteHeld) return giveUp(caught)
      if (caught instanceof Stop && ending(state)) return "return"
      throw caught
    }
    if (action === "stop") return "return"
    if (action === "legacy") return giveUp(error)
    if (action === "next") return "continue"
    const pull = readRecord(run.repo, run.id).current
    const head = pull?.head ?? ""
    // 실패가 사라져 다시 보는 것은 재실행이 아니다. 이미 다시 돌린 커밋에서도 따로 센다
    if (action === "again") {
      if (reran.has(head)) stop(`묶음 ${run.id} 의 실패한 잡을 한 번보다 더 다시 돌리려 했다`)
      reran.add(head)
    } else if (action === "recheck") {
      const seen = (blanks.get(head) ?? 0) + 1
      blanks.set(head, seen)
      if (seen > BLANK_AGAIN_CAP) {
        batchFailed(stepContext, state, run, { cause: "ci", reason: "실패한 체크가 없어졌다 나타나기를 한도보다 더 반복했다" })
        return "return"
      }
    }
    try {
      await settleAfter(stepContext, state, run, sent, async () => (action === "landed" ? "landed" : resumeCurrent(stepContext, state, run, sent)))
      return "continue"
    } catch (again) {
      const settled = settleTrouble(state, run, again, regroups)
      if (typeof settled === "string" || settled.cause !== "ci" || !readRecord(run.repo, run.id).current) return giveUp(again, settled)
      error = again
    }
  }
}

// 실패한 잡을 다시 돌린 같은 묶음 PR 을 새 PR 을 만들지 않고 다시 검사해 머지한다
async function resumeCurrent(stepContext: StepContext, state: StepState, run: BatchRun, sent: Sent): Promise<Checked> {
  const pull = batchPull(state, run)
  if (pull.pr === null) stop(`묶음 ${run.id} 을 다시 검사할 묶음 PR 이 없다`)
  const n = String(pull.pr)
  const views: MemberView[] = []
  for (const pr of pull.prs) {
    const member = memberOf(readRecord(run.repo, run.id), pr)
    if (!stays(member)) continue
    const view = await judged(stepContext, state, String(pr), run.rules, { expected: member.head, again: true })
    if ((await keeps(stepContext, state, run, view)) === "dropped") throw new Regroup("다시 검사하기 전에 구성 PR 이 빠졌다")
    views.push(view)
  }
  if (views.length === 0) throw new Regroup("다시 검사할 구성 PR 이 없다")
  state.batching = { pull: pull.pr, pr: views[0].pr, prs: pull.prs }
  state.readHeads.set(n, pull.head)
  if (allKept(views)) await awaitRerun(stepContext, state, run)
  return judgeAndMerge(stepContext, state, run, n, views, sent)
}

// 마무리가 머지를 기다리는 기한은 묶음을 바꿀 때마다 다시 잰다. 뒤 묶음에서 기다리는 PR 의 마무리도 함께 늘린다. 처음 띄운 마무리는 방금 시작했으므로 건드리지 않는다
async function extendFinishes(run: BatchRun): Promise<void> {
  if (readRecord(run.repo, run.id).past.length > 0) await keepFinishes(run.repo, run.id)
}

// 검사하다 꺼진 묶음 PR 을 그대로 이어 쓴다. 구성 PR 이나 묶음 PR 이 바뀌었으면 다시 묶게 한다. 이어 갈 묶음이 없으면 null 이다
async function reopenGroup(stepContext: StepContext, state: StepState, run: BatchRun): Promise<(Group & { n: string }) | null> {
  const batch = readRecord(run.repo, run.id)
  const { current } = batch
  if (!current) return null
  if (!settled({ kind: current.pr === null ? "create" : "rerun", repo: run.rules.ref, branch: current.branch, number: current.pr ?? undefined, oid: current.head }))
    throw new WriteHeld("묶음 요청의 결과를 확인 중이다")
  const views: MemberView[] = []
  for (const pr of current.prs) {
    const member = memberOf(batch, pr)
    if (member.removed) continue
    const view = await judged(stepContext, state, String(pr), run.rules, { expected: member.head, again: true })
    if ((await keeps(stepContext, state, run, view)) !== "dropped") views.push(view)
  }
  if (views.length < current.prs.length) throw new Regroup("꺼진 사이 구성 PR 이 빠졌다")
  const n = await openedPull(stepContext, state, run, current)
  const hold = candidateHold(Number(n), current.head, run.rules.ref)
  if (hold) throw new WriteHeld(hold)
  out(`BATCH-PR ${run.id} #${n} 로 PR ${current.prs.join(" ")} 를 이어서 검사한다`)
  const { head, tree, baseCommit } = current
  return { views, made: { ok: true, head, tree, baseCommit }, n }
}

type Group = { views: MemberView[]; made: Extract<Made, { ok: true }> }

// 합치기 전에 PR 을 다시 보고, 걸린 PR 과 충돌하는 PR 을 뺀 나머지를 합친다. 남은 것이 없으면 null 이다
async function makeGroup(stepContext: StepContext, state: StepState, run: BatchRun, prs: number[], known: Map<number, MemberView> | null): Promise<Group | null> {
  let views: MemberView[] = []
  for (const pr of prs) {
    const view = known?.get(pr) ?? (await judged(stepContext, state, String(pr), run.rules, { expected: memberOf(readRecord(run.repo, run.id), pr).head, again: true }))
    if ((await keeps(stepContext, state, run, view)) === "kept") views.push(view)
  }
  for (;;) {
    if (views.length === 0) return null
    // 앞에서 함께 묶었던 PR 은 하나만 남아도 그 PR 만 든 묶음 PR 로 다시 검사한다
    const batch = readRecord(run.repo, run.id)
    const [{ pr }] = views
    if (views.length === 1 && !batch.past.some((pull) => pull.prs.includes(pr))) {
      removeMembers(state, run.id, [pr], "묶을 수 있는 PR 이 이것 하나라 묶지 않는다")
      return null
    }
    const made = combine(state, run.rules.policy.defaultBranch, views)
    if (made.ok) return { views, made }
    removeConflict(stepContext, state, run.id, made.pr, `기준 브랜치나 함께 묶은 PR 과 충돌한다. 충돌 파일: ${made.files.join(", ")}`)
    views = views.filter((view) => view.pr !== made.pr)
  }
}

// 지금 묶음 PR 이 그사이 머지됐는가. 한도로 거절된 머지 요청이 늦게 반영됐거나 사람이 직접 머지한 것이다.
// 머지를 요청하고 확인하는 단계는 confirmed 와 다음 큐가 맡으므로 보지 않는다. 읽지 못하면 머지되지 않은 것으로 본다
async function landed(stepContext: StepContext, state: StepState, run: BatchRun, read: (n: string) => Promise<GatePr>): Promise<boolean> {
  const record = readBatch(run.repo, run.id)
  const batch = record.ok ? record.batch : null
  if (batch?.phase !== "checking" || !batch.current?.pr) return false
  const n = String(batch.current.pr)
  try {
    return (await read(n)).state === "MERGED"
  } catch (error) {
    refuseWhenStopping(n)
    if (!(error instanceof Stop)) throw error
    return false
  }
}

const landedThroughLimits = (stepContext: StepContext, state: StepState, run: BatchRun): Promise<boolean> =>
  landed(stepContext, state, run, (n) => new LimitWaits(stepContext, state, n).through("묶음 PR 의 상태를 확인", () => gatePr(stepContext, state, n)))

// 뺄 까닭이 있는 PR 이 남아 있으면 묶음 PR 이 이미 머지된 것이다(아래 keeps 의 landed). 그때는 CI 의 새 시도를 기다리지 않는다
const allKept = (views: readonly MemberView[]): boolean => views.every((view) => !view.merged && view.blocks.length === 0)

// 묶음에 그대로 둘 PR 인가. 아니면 이유를 적고 뺀다.
// landed 는 뺄 까닭이 있지만 묶음 PR 이 이미 머지돼 빼지 않은 것이다. 부르는 쪽은 다시 묶지 않고 뒤처리로 보낸다
async function keeps(stepContext: StepContext, state: StepState, run: BatchRun, view: MemberView): Promise<"kept" | "dropped" | "landed"> {
  if ((view.merged || view.blocks.length > 0) && (await landedThroughLimits(stepContext, state, run))) return "landed"
  if (view.merged) {
    // 묶음 밖에서 머지됐다. 고칠 것이 없으므로 보류로 알리지 않는다
    log(`${view.pr} 이미 MERGED`)
    if (view.base) state.sweepBases.add(view.base)
    editBatch(run.repo, run.id, (batch) => ({
      ...withMember(batch, view.pr, { removed: { ...removal("묶음 밖에서 이미 머지됐다"), notifiedAt: nowIso() } }),
      pending: batch.pending.map((group) => group.filter((pr) => pr !== view.pr)).filter((group) => group.length > 0),
    }))
    return "dropped"
  }
  const member = memberOf(readRecord(run.repo, run.id), view.pr)
  if (member.removed) return "dropped"
  const blocks = !member.draft && view.pull?.draft ? ["Ready 로 맡긴 PR 이 Draft 로 바뀌었다", ...view.blocks] : view.blocks
  if (blocks.length === 0) return "kept"
  removeMembers(state, run.id, [view.pr], await reasonFor(stepContext, state, { ...view, blocks }))
  return "dropped"
}

// 기록을 다시 읽어 지금 묶음에서 빠진 PR 이 있으면 다시 묶게 한다. 큐가 기준 브랜치를 합친 묶음 PR 의 새 HEAD 도 적는다
function follow(state: StepState, run: BatchRun): void {
  const read = readBatch(run.repo, run.id)
  const current = read.ok ? read.batch?.current : null
  if (!read.ok || !read.batch || !current) stop(`묶음 기록을 읽지 못했다: ${read.ok ? run.id : read.error}`)
  if (current.prs.some((pr) => memberOf(read.batch as Batch, pr).removed)) throw new Regroup("구성 PR 이 빠졌다")
  const p = state.pr
  if (p?.n === String(current.pr) && p.ph && p.ph !== current.head) saveHead(state, run, p)
}

// 체크 대기가 기록을 고치기 전에 실패로 끝나면, 합쳐진 새 커밋을 여기서 맞춘다. 그 커밋의 실패는 한 번도 다시 돌리지 않은 것으로 본다
function noteLiveHead(state: StepState, run: BatchRun): void {
  const current = readRecord(run.repo, run.id).current
  const p = state.pr
  if (!current?.pr || !p || p.n !== String(current.pr) || !p.ph || p.ph === current.head) return
  if (!/^[0-9a-f]{40}$/u.test(p.ph)) return
  saveHead(state, run, p)
}

function saveHead(state: StepState, run: BatchRun, p: Pr): void {
  // -q --verify 는 테스트 git 이 `^{tree}` 를 풀지 못한다. 둘 다 트리를 내는 `rev-parse <커밋>^{tree}` 를 쓴다
  const parsed = git("rev-parse", `${p.ph}^{tree}`)
  const tree = parsed.stdout.trim()
  if (parsed.code !== 0 || !/^[0-9a-f]{40}$/u.test(tree)) stop(`묶음 PR #${p.n} 의 새 커밋 트리를 읽지 못했다`)
  editBatch(run.repo, run.id, (batch) => (batch.current ? withPull(batch, batch.current.branch, (pull) => ({ head: p.ph, tree, ...(pull.head === p.ph ? {} : { rerun: null }) })) : batch))
}

// 머지를 요청할 때 정한 값. 한도로 거절된 요청이 나중에 머지로 드러나면 이 값으로 뒤처리한다. 요청한 적이 없으면 비어 있다
type Sent = { live: Map<number, LiveMember>; kinds: Map<number, "code" | "docs"> }

// 묶음 PR 을 검사한 결과. Map 은 이 큐가 머지한 것이고 PR 마다 머지 기록에 남길 값이 있다. landed 는 이미 머지돼 있던 것이고 empty 는 묶을 PR 이 남지 않은 것이다
type Checked = Map<number, LiveMember> | "landed" | "empty"

// 묶음 PR 을 검사하고(check) 머지됐으면 구성 PR 의 뒤처리를 마친다.
// 검사하는 사이 묶음 PR 이 이미 머지됐으면 멈춘 까닭과 관계없이 뒤처리로 보낸다. 다시 묶거나 그만두면 머지된 PR 의 뒤처리가 빠진다
async function settleAfter(stepContext: StepContext, state: StepState, run: BatchRun, sent: Sent, check: () => Promise<Checked>): Promise<void> {
  let checked: Checked
  try {
    checked = await check()
  } catch (error) {
    // 한도를 이미 다 기다린 오류일 수 있어 여기서는 기다리지 않는다. 구성 PR 이 빠져 멈춘 것이면 기다리던 도중일 수 있어 풀리기를 기다려 읽는다
    const look = (): Promise<boolean> => (error instanceof Regroup ? landedThroughLimits(stepContext, state, run) : landed(stepContext, state, run, (pull) => gatePr(stepContext, state, pull)))
    if (ending(state) || !(await look())) throw error
    log(`묶음 ${run.id} 의 검사를 멈췄다: ${error instanceof Stop || error instanceof Regroup ? error.message : ((error as Error)?.stack ?? String(error))}`)
    checked = "landed"
  }
  if (checked === "empty") return
  const live = checked === "landed" ? await takeLanded(stepContext, state, run, sent) : checked
  await settleMembers(stepContext, state, run.id, live)
  retireMerged(state, run.id, run.rules.ref)
}

// 이 큐가 머지를 확인하기 전에 이미 머지된 묶음 PR 을 머지됨으로 적는다. PR 마다 머지 기록에 남길 값을 준다
async function takeLanded(stepContext: StepContext, state: StepState, run: BatchRun, sent: Sent): Promise<Map<number, LiveMember>> {
  const { pr: pull, prs } = batchPull(state, run)
  const n = String(pull)
  log(`${n} 묶음 PR 이 이미 머지됐다. 뒤처리를 이어 한다`)
  const base = run.rules.policy.defaultBranch
  const kindOf = (pr: number) => sent.kinds.get(pr) ?? "code"
  // 요청이 거절됐을 때 지운 기록이다. 머지 커밋을 읽다 큐가 꺼져도 다음 큐가 after-queue 를 하게 먼저 적는다
  for (const pr of prs) notePending(state, String(pr), base, kindOf(pr), "merged")
  // 머지되기 직전에 뺀 PR 도 함께 머지됐다. 뺀 이유를 지워, 뒤처리한 PR 을 보류로 알리지 않는다
  editBatch(run.repo, run.id, (batch) => prs.reduce((next, pr) => withMember(next, pr, { removed: null }), inPhase(batch, "merging")))
  await saveMerged(stepContext, state, run, n)
  for (const pr of prs) noteMerged(state, String(pr), base, kindOf(pr))
  return new Map(prs.map((pr) => [pr, sent.live.get(pr) ?? { declined: [], localAck: null }]))
}

// 묶음 PR 을 검사하고 머지한다. 머지를 요청할 때 정한 값은 sent 에 적는다
async function judgeAndMerge(stepContext: StepContext, state: StepState, run: BatchRun, n: string, views: MemberView[], sent: Sent): Promise<Checked> {
  let waited = false
  // 기다리는 동안에도 기록을 다시 읽는다. 수정 요청으로 빠진 PR 이 있으면 남은 CI 를 기다리지 않고 바로 다시 묶는다
  const watching: StepContext = {
    ...stepContext,
    slept: (seconds) => {
      stepContext.slept?.(seconds)
      follow(state, run)
    },
    limited: () => {
      waited = true
    },
  }
  const limits = new LimitWaits(watching, state, n)
  let asked = views
  for (let round = 1; ; round++) {
    follow(state, run)
    const pull = await limits.through("묶음 PR 을 검사", () => inspect(watching, state, run, n, asked))
    if (!pull) return "landed"
    waited = false
    const latest = await lastLook(watching, state, run, pull, asked)
    if (!latest) return "landed"
    asked = latest
    const live = new Map<number, LiveMember>()
    const kinds = new Map<number, "code" | "docs">()
    for (const view of asked) {
      state.pr = view.pull
      // 머지 뒤에는 merge-base 가 바뀌어 문서 PR 인지 다시 판정할 수 없다. 머지 전에 정한다
      kinds.set(view.pr, state.o.docsGlob && docsOnly(stepContext, state) ? "docs" : "code")
      const noted = (mark: string) => view.notes.filter((note) => note.startsWith(mark))
      live.set(view.pr, { declined: noted("BOT-FINDING-DECLINED "), localAck: noted("LOCAL-WORK-ACK ")[0] ?? null })
    }
    state.pr = pull
    // PR 을 다시 읽는 사이 체크가 다시 돌기 시작했거나 기준 브랜치가 움직였을 수 있다
    await limits.through("묶음 PR 의 체크를 확인", () => refuseBlocked(watching, state, true))
    refuseWhenStopping(n)
    if (state.queueLock && !ownsQueueLock(state.queueLock, state.queueLockToken)) stop(`${n} 머지 큐 잠금을 잃었다`)
    const again = (why: string): void => {
      if (round >= REJUDGE_LIMIT) stop(`${n} 다시 판정을 ${REJUDGE_LIMIT}번 했는데도 ${why}`)
      log(`${n} ${why}. 다시 판정한다`)
    }
    // 앞에서 읽은 구성 PR 에 그사이 새 커밋이나 리뷰 지적이 올라왔을 수 있다
    if (waited) {
      again("API 한도를 기다려 구성 PR 을 다시 읽어야 한다")
      continue
    }
    if (pull.judgedBase && remoteBase(stepContext, state) !== pull.judgedBase) {
      again(`기준 브랜치(${pull.base}) 가 움직였다`)
      continue
    }
    turn(stepContext, state, TURN_PHASES.merge)
    const looked = asked
    const output = withGhRateLimitErrors(() => mergeTogether(state, run, pull, looked, kinds))
    if (!output) {
      again("구성 PR 의 기록이 바뀌었다")
      continue
    }
    Object.assign(sent, { live, kinds })
    const result = await confirmed(stepContext, state, run, pull, output)
    if (result === "merged") {
      for (const view of asked) noteMerged(state, String(view.pr), pull.base, kinds.get(view.pr) ?? "code")
      return live
    }
    if (result === "limited") {
      // 확인하면서 이미 기다렸다. PR 하나를 머지할 때처럼 횟수만 세고 필수 체크까지 모두 다시 읽어 판정한다
      limits.spend("머지를 요청")
      state.ruleChecks = null
    }
    again(result === "limited" ? "머지 요청이 GitHub API 한도로 거절됐다" : "묶음 PR 을 머지하지 못했다")
  }
}

const batchPull = (state: StepState, run: BatchRun) => {
  const { current } = readRecord(run.repo, run.id)
  if (!current) stop(`묶음 ${run.id} 에 지금 묶음이 없다`)
  return current
}

// 묶음 PR 을 읽고 지금 큐의 규칙으로 최신화와 CI 대기를 마친 뒤 충돌과 합친 사본을 본다. 이미 머지됐으면 null 이다
async function inspect(stepContext: StepContext, state: StepState, run: BatchRun, n: string, views: readonly MemberView[]): Promise<Pr | null> {
  if ((await loadPr(stepContext, state, n)) === "merged") return null
  const p = state.p
  const { head } = batchPull(state, run)
  if (p.ph !== head) throw new Regroup(`묶음 PR #${n} 의 HEAD(${p.ph.slice(0, 8)}) 가 합친 커밋(${head.slice(0, 8)}) 이 아니다`)
  // 방금 만들었거나 기준 브랜치를 합친 HEAD 라 체크가 아직 붙지 않았을 수 있다. 없다고 멈추지 않고 붙기를 기다린다
  p.followedHead = p.ph
  await bringUpToDate(stepContext, state)
  follow(state, run)
  await refuseBlocked(stepContext, state, false)
  await checkCopy(stepContext, state, views)
  return p
}

// 묶음 PR 에는 CI 와 충돌만 묻는다. 나머지 조건은 구성 PR 에서 본다
async function refuseBlocked(stepContext: StepContext, state: StepState, fresh: boolean): Promise<void> {
  const { reasons, snapshot } = await askReadiness(stepContext, state, { only: BATCH_PR_ASK.only, requireQuotaConfirmation: true, ...(fresh ? { fresh: true } : {}) })
  if (reasons.length === 0) return
  const text = reasons.map((reason) => reason.text).join("; ")
  if (reasons.some((reason) => reason.kind === "conflict")) throw new Conflict(`${state.p.n} ${text}`)
  if (reasons.some((reason) => reason.kind === "ci")) {
    // 건너뛴 필수 체크도 ci-failed 다. 실패로 끝난 체크가 있는지는 그 규칙 없이 다시 센다
    const { checks } = snapshot.facts
    const failed = checks?.ok ? judgeChecks(checks.value, { required: [], allowFail: state.o.allowFail, allowNoChecks: true }).failed : []
    throw new CheckStop(state.p.n, text, failed.length > 0)
  }
  stop(`${state.p.n} ${text}`)
}

// 묶음을 만든 뒤 기준 브랜치에 들어온 변경과 겹치면 합친 사본을 검사한다. 언제 검사할지는 PR 하나를 머지할 때(steps/merge.ts 의 readyOnce)와 같다
async function checkCopy(stepContext: StepContext, state: StepState, views: readonly MemberView[]): Promise<void> {
  const { o, p } = state
  p.ov = []
  if (!o.overlap) return
  p.judgedBase ??= remoteBase(stepContext, state)
  const shared = overlapFiles(stepContext, state)
  if (shared === null) stop(`${p.n} 겹침 판정 실패(묶음 PR 의 HEAD 나 base 를 받지 못했다)`)
  p.ov = shared
  if (shared.length > 0) log(`${p.n} 겹침: ${shared.join(" ")}`)
  if (!state.verify) {
    // 검사할 방법이 없는 저장소는 겹친 채 머지하지 않는다. 지금 기준 브랜치에서 다시 묶으면 겹치지 않고 CI 도 새로 돈다
    if (shared.length > 0) throw new Regroup(`묶은 뒤 기준 브랜치에 겹치는 변경이 들어왔다: ${shared.join(" ")}`)
    return
  }
  if (o.verifyWhen === "overlap" && shared.length === 0) return
  if (o.verifyWhen !== "always" && o.docsGlob && docsOnly(stepContext, state)) {
    log(`${p.n} 문서만 바꿨다(--docs-glob). 합친 사본 검사 없이 머지한다`)
    return
  }
  state.pr = views[0]?.pull ?? p
  const pr = prInput(stepContext, state)
  state.pr = p
  try {
    await verifyMerged(stepContext, state, { pr, prs: views.map((view) => view.pr) })
  } catch (error) {
    // 검사하는 동안 기준 브랜치가 움직였으면 실패가 아니다. 새 기준으로 다시 묶어 검사한다
    if (error instanceof Stop && !(error instanceof WorkerFix) && !(error instanceof Conflict) && !ending(state) && remoteBase(stepContext, state) !== p.judgedBase)
      throw new Regroup("합친 사본을 검사하는 동안 기준 브랜치가 움직였다")
    throw error
  } finally {
    dropCopy(stepContext, state)
  }
}

// 머지 직전에 PR 마다 before-merge 를 내고 값과 머지 조건을 캐시 없이 다시 읽는다. 하나라도 걸리면 그 PR 을 빼고 다시 묶는다.
// 빼기 전에 묶음 PR 을 다시 읽어 이미 머지됐으면 null 이다
async function lastLook(stepContext: StepContext, state: StepState, run: BatchRun, pull: Pr, views: readonly MemberView[]): Promise<MemberView[] | null> {
  let dropped = false
  for (const view of state.hooks.has("before-merge") ? views : []) {
    const { beforeMerge: done } = memberOf(readRecord(run.repo, run.id), view.pr)
    if (done?.head === view.pull?.ph && done?.batchHead === pull.ph) continue
    refuseWhenStopping(String(view.pr))
    state.pr = view.pull
    turn(stepContext, state, TURN_PHASES.batch, view.pr)
    let refused: string | null = null
    try {
      const { update } = await beforeMerge(stepContext, state, null, pull.ph)
      if (update !== null) refused = `before-merge 가 기준 브랜치 합치기를 요청했다: ${update}`
    } catch (error) {
      if (!(error instanceof Stop) || ending(state)) throw error
      refused = error.message.slice(String(view.pr).length + 1)
    }
    if (refused === null) {
      editBatch(run.repo, run.id, (batch) => withMember(batch, view.pr, { beforeMerge: { head: state.p.ph, batchHead: pull.ph, at: nowIso() } }))
      continue
    }
    if (await landedThroughLimits(stepContext, state, run)) return null
    removeMembers(state, run.id, [view.pr], refused)
    dropped = true
    // 이미 다시 묶기로 했다. 버릴 묶음 때문에 뒤 PR 의 핸들러를 내지 않는다
    break
  }
  const latest: MemberView[] = []
  for (const { pr } of views) {
    const member = memberOf(readRecord(run.repo, run.id), pr)
    if (member.removed) continue
    const view = await judged(stepContext, state, String(pr), run.rules, { expected: member.head, again: true, fresh: true })
    const kept = await keeps(stepContext, state, run, view)
    if (kept === "landed") return null
    if (kept === "kept") latest.push(view)
    else dropped = true
  }
  if (dropped) throw new Regroup("머지 직전에 구성 PR 이 빠졌다")
  return latest
}

// 묶음 기록과 PR 마다의 독립 검증 기록을 잠근 채 검사한 커밋을 지정해 머지한다. 판정한 뒤 기록이 바뀌었으면 머지하지 않고 null 이다.
// 잠그는 순서를 정해 둔다. 묶음 기록이 먼저고 검증 기록은 브랜치 이름 순서다. 두 큐가 서로를 기다리지 않는다.
// 머지를 부르기 전에 머지 요청 단계로 적는다. 그 뒤의 수정 요청은 기록이 거절하고, 여기서 꺼져도 다음 큐가 머지됐는지 확인한다
function mergeTogether(state: StepState, run: BatchRun, pull: Pr, views: readonly MemberView[], kinds: ReadonlyMap<number, "code" | "docs">): MergeOutput | null {
  type Verification = Parameters<Parameters<typeof withVerificationLock>[2]>[0]
  const sorted = [...views].sort((a, b) => ((a.pull?.branch ?? "") < (b.pull?.branch ?? "") ? -1 : 1))
  const prs = views.map((view) => String(view.pr))
  let called = false
  try {
    return withBatchLock(run.repo, run.id, (record) => {
      const { batch } = record
      if (!batch?.current || batch.current.head !== pull.ph || batch.current.prs.some((pr) => memberOf(batch, pr).removed)) return null
      const merge = (locked: Verification[]): MergeOutput => {
        const note = (step: "attempt" | "done" | "failed") => {
          for (const [i, view] of sorted.entries()) locked[i].append(mergeEvent({ n: String(view.pr), ph: view.pull?.ph ?? "" }, step))
        }
        const prepare = () => {
          record.save(inPhase(batch, "merging"))
          try {
            note("attempt")
            for (const n of prs) notePending(state, n, pull.base, kinds.get(Number(n)) ?? "code", "asked")
          } catch (error) {
            record.save(batch)
            throw error
          }
          called = true
          // 저장소가 squash 나 rebase 를 써도 묶음은 머지 커밋으로 머지한다. 다른 방법은 구성 PR 의 커밋을 없애 머지됨이 되지 않는다
        }
        localPreflight({ ...queueWrite(state.repoDir, pull), kind: "merge", method: "merge" })
        const output = onSend(prepare, () => callMerge(pull.n, "merge", pull.ph))
        if (output.limited) return output
        try {
          note(output.ok ? "done" : "failed")
        } catch (error) {
          out(`경고: ${pull.n} 머지 결과를 독립 검증 기록에 적지 못했다: ${(error as Error).message}`)
        }
        return output
      }
      const lockNext = (locked: Verification[]): MergeOutput | null => {
        const view = sorted[locked.length]
        if (!view) return merge(locked)
        return withVerificationLock(run.repo, view.pull?.branch ?? "", (one) => {
          if (lastMerge(one.events ?? [], view.pr)?.step === "attempt") throw new WriteHeld(`#${view.pr} 앞 머지 요청의 접수를 확인 중이다`)
          return sameEvents(one.events, view.events) ? lockNext([...locked, one]) : null
        })
      }
      return lockNext([])
    })
  } catch (error) {
    if (called || error instanceof WriteHeld) throw error
    dropPending(state, prs)
    return stop(`묶음 기록이나 독립 검증 기록을 잠그거나 쓰지 못해 머지하지 않았다: ${(error as Error).message}`)
  }
}

// 묶음 PR 이 머지됐는지 확인하고 머지 커밋을 적는다. 머지되지 않았으면 검사 중으로 되돌린다.
// limited 는 요청이 API 한도로 거절된 것이고 moved 는 기준 브랜치가 움직여 거절됐을 수 있는 것이다. 둘 다 처음부터 다시 판정한다
async function confirmed(stepContext: StepContext, state: StepState, run: BatchRun, pull: Pr, output: MergeOutput): Promise<"merged" | "limited" | "moved"> {
  const reopen = (): void => {
    const batch = editBatch(run.repo, run.id, (next) => inPhase(next, "checking"))
    reopenMembers(state, batch, batch.current?.prs ?? [])
  }
  try {
    await withGhRateLimitErrors(() => confirmMerged(stepContext, state, output, reopen))
  } catch (error) {
    if (error instanceof AskAgain) return "limited"
    // 기준 브랜치가 움직여 거절됐을 수 있다. 새 기준으로 다시 본다
    if (error instanceof Stop && !ending(state) && readRecord(run.repo, run.id).phase === "checking" && remoteBase(stepContext, state) !== (pull.judgedBase ?? batchPull(state, run).baseCommit))
      return "moved"
    throw error
  }
  await saveMerged(stepContext, state, run, pull.n)
  return "merged"
}

// 머지된 묶음 PR 의 머지 커밋을 적고 머지됨 단계로 옮긴다
async function saveMerged(stepContext: StepContext, state: StepState, run: BatchRun, n: string): Promise<void> {
  // 읽는 동안 머지 요청에 머물게 한다. 한도나 신호로 읽지 못하고 끝나도 다음 큐가 머지 커밋을 다시 읽어 뒤처리를 한다
  editBatch(run.repo, run.id, (batch) => (batch.phase === "merging" ? batch : inPhase(batch, "merging")))
  const limits = new LimitWaits(stepContext, state, n, true)
  let commit = ""
  for (let i = 0; i < 12 && !/^[0-9a-f]{40}$/.test(commit); i++) {
    if (i > 0) await nap(stepContext, 5)
    commit = await limits.through("머지 커밋을 조회", () => field(stepContext, state, n, "mergeCommit", '.mergeCommit.oid // ""'))
  }
  if (!/^[0-9a-f]{40}$/.test(commit)) stop(`${n} 묶음 PR 은 머지됐지만 머지 커밋을 읽지 못했다`)
  const saved = editBatch(run.repo, run.id, (batch) =>
    inPhase(
      withPull(batch, batch.current?.branch ?? "", () => ({ merged: { commit, at: nowIso() } })),
      "merged",
    ),
  )
  out(`BATCH-MERGED ${run.id} #${n} 로 PR ${(saved.current?.prs ?? []).join(" ")} 를 머지했다(${commit.slice(0, 8)})`)
}
