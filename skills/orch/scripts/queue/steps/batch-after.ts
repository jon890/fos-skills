// 묶음 PR 을 머지한 뒤의 일. 구성 PR 이 GitHub 에서 머지됨이 된 것을 확인하고 PR 마다 원격 브랜치 정리와 after-merge 를 한 뒤 임시 브랜치를 지운다.
//   - 머지됨이 되기 전에는 구성 PR 의 원격 브랜치를 지우지 않는다. 먼저 지우면 GitHub 가 그 PR 을 머지하지 않고 닫는다
//   - 일 하나를 마칠 때마다 기록에 적는다. 큐가 꺼져도 다음에 도는 머지 큐가 남은 일만 한다
//   - 10분이 지나도 열려 있는 PR 은 BATCH-OPEN 으로 알리고 브랜치를 남긴다. 다시 묶지 않는다. 다음 큐는 한 번씩만 확인한다
//
// 이어받기: 머지를 요청한 뒤 꺼진 묶음은 어떤 머지 큐든 시작할 때 마저 한다. `--batch` 를 쓰지 않은 큐도 같다. 묶음 기록이 없으면 아무것도 읽지 않는다.
//   confirmBatches  머지를 요청한 묶음 PR 이 머지됐는지 본다. after-queue 를 이어받기(steps/pending.ts) 전에 부른다.
//                   그쪽은 구성 PR 이 아직 열려 있으면 머지되지 않은 것으로 보고 기록을 지운다
//   settleBatches   남은 뒤처리와 치우지 못한 묶음 PR 을 마저 하고, 끝난 기록을 지운다

import { WriteHeld } from "../../lib/queue/protection.ts"
import { protectedRuntime, settled } from "../../lib/pr/guarded-write.ts"
import type { Batch, BatchPull } from "../../core/batches.schema.ts"
import type { RepoRef } from "../../lib/github/types.ts"
import { ConfigError } from "../../lib/config.ts"
import { sendNotice } from "../../lib/coordinator/run-notice.ts"
import { stopping } from "../../lib/proc.ts"
import { finished, pullCleaned, resumable, unsettled } from "../../lib/queue/batch-state.ts"
import { readBatch, readBatches, withBatchLock } from "../../lib/queue/batch-store.ts"
import { keepFinish } from "../../lib/queue/finish-launch.ts"
import { withVerificationLock } from "../../lib/verification/store.ts"
import { cleanPulls, retired } from "./batch-clean.ts"
import { editBatch, inPhase, memberOf, nowIso, ownedElsewhere, readRecord, stays, withMember, withPull } from "./batch-record.ts"
import { loadPr } from "./gate.ts"
import { LimitWaits } from "./limit.ts"
import { cleanMerged, clearHolds, mergeEvent, recordNotes, type PostMarks } from "./merge.ts"
import { Stop, type StepContext, type StepState } from "./model.ts"
import { runArg } from "./options.ts"
import { confirmPending, dropPending } from "./pending.ts"
import { gatePr, turn, type GatePr } from "./pr.ts"
import { log, nap, out, refuseWhenStopping, stop } from "./runtime.ts"
import { TURN_PHASES } from "../../lib/queue/queue-turn.ts"

// 구성 PR 이 머지됨이 되기를 기다리는 한도와 다시 보는 간격(초)
const OPEN_SEC = 10 * 60
const LOOK_SEC = 15
const COMMIT = /^[0-9a-f]{40}$/

// 이 큐가 머지한 PR 에 남길 것. 이어받은 큐는 알 수 없어 주지 않는다
export type LiveMember = { declined: string[]; localAck: string | null }

export const refOf = (batch: Batch): RepoRef => {
  const [host, ...slug] = batch.repository.split("/")
  return { host, slug: slug.join("/") }
}

// 상태를 읽지 못하면 null 이다. 신호를 받아 멈춘 것이면 그대로 던진다
async function look(stepContext: StepContext, state: StepState, n: string): Promise<GatePr | null> {
  try {
    return await new LimitWaits(stepContext, state, n, true).through("PR 상태를 확인", () => gatePr(stepContext, state, n))
  } catch (error) {
    refuseWhenStopping(n)
    if (!(error instanceof Stop)) throw error
    return null
  }
}

// 머지되지 않은 것을 확인한 구성 PR 의 기록을 되돌린다. done 으로 두면 다음 독립 검증 등록이 이미 머지된 PR 로 보고 거절한다
export function reopenMembers(state: StepState, batch: Batch, prs: readonly number[]): void {
  dropPending(state, prs.map(String))
  for (const { pr, branch, head } of prs.map((n) => memberOf(batch, n))) {
    try {
      withVerificationLock(state.repoDir, branch, (record) => record.append(mergeEvent({ n: String(pr), ph: head }, "failed")))
    } catch (error) {
      out(`경고: ${pr} 머지 실패를 독립 검증 기록에 적지 못했다: ${(error as Error).message}`)
    }
  }
}

// 머지된 구성 PR 하나의 뒤처리. 단계마다 기록에 적어 두 번 하지 않는다
async function settleMember(stepContext: StepContext, state: StepState, id: string, pr: number, now: GatePr, live: LiveMember | null): Promise<void> {
  const repo = state.repoDir
  const n = String(pr)
  const edit = (change: Parameters<typeof withMember>[2]) => editBatch(repo, id, (batch) => withMember(batch, pr, change))
  const member = memberOf(readRecord(repo, id), pr)
  // 이벤트 입력과 브랜치 정리에 쓸 값을 읽는다. 머지된 PR 은 열린 PR 처럼 읽어야 칸이 채워진다
  await loadPr(stepContext, state, n, { ...now, state: "OPEN" })
  const p = state.p
  p.ph = member.head
  const commit = now.mergeCommit?.oid ?? ""
  if (!member.merged) {
    edit({ merged: { commit: COMMIT.test(commit) ? commit : null, at: nowIso() } })
    log(`${n} MERGED`)
  }
  state.sweepBases.add(p.base)
  if (live) {
    p.localAck = live.localAck
    recordNotes(state, live.declined)
  } else {
    clearHolds(state)
    if (!protectedRuntime() && member.finishSince !== null && member.finishArgs.length > 0) {
      const failed = await keepFinish(repo, n, member.finishArgs)
      if (failed) out(`경고: ${n} 머지 뒤 마무리를 다시 띄우지 못했다: ${failed}. 직접 \`orch queue finish ${n}\` 를 부른다`)
    }
  }
  if (member.afterMerge && member.afterMerge.endedAt === null) {
    out(`경고: ${n} after-merge 가 도는 중에 앞 큐가 꺼졌다. 두 번 돌 수 있어 다시 돌리지 않는다. 어디까지 돌았는지 보고 남은 일을 직접 한다`)
    state.notifyFailed = true
    edit({ afterMerge: { startedAt: member.afterMerge.startedAt, endedAt: nowIso() } })
  }
  // 신호를 받으면 하던 일이 도중에 끊겼을 수 있다. 마쳤다고 적지 않고 다음 큐에 맡긴다
  const unlessStopping = (change: () => Parameters<typeof withMember>[2]) => () => {
    if (state.stopped || stopping()) stop(`${n} 끝내는 중이라 머지 뒤 처리를 다음 머지 큐에 맡긴다`)
    edit(change())
  }
  let startedAt = nowIso()
  const marks: PostMarks = {
    branchCleaned: member.branchCleanedAt !== null,
    notified: member.afterMerge !== null,
    mergeCommit: commit,
    onBranchCleaned: unlessStopping(() => ({ branchCleanedAt: nowIso() })),
    onNotifying: unlessStopping(() => ({ afterMerge: { startedAt: (startedAt = nowIso()), endedAt: null } })),
    onNotified: unlessStopping(() => ({ afterMerge: { startedAt, endedAt: nowIso() } })),
  }
  try {
    await cleanMerged(stepContext, state, marks)
  } catch (error) {
    // 설정 오류는 핸들러를 띄우기 전에 난다. 설정을 고친 뒤 다음 큐가 내게 되돌린다
    if (error instanceof ConfigError && !member.afterMerge) edit({ afterMerge: null })
    throw error
  }
}

function tellOpen(state: StepState, batch: Batch, pr: number, pull: BatchPull): void {
  const text = `#${pr} 은 묶음 PR #${pull.pr ?? "?"} 으로 ${batch.base} 에 들어갔는데(${pull.merged?.commit.slice(0, 8) ?? "?"}) ${OPEN_SEC / 60}분이 지나도 머지됨이 되지 않았다. 원격 브랜치는 남겼다`
  out(`BATCH-OPEN ${pr} ${text}`)
  const run = batch.run ?? runArg(state.o.sweepArgs)
  try {
    if (run) sendNotice("BATCH-OPEN", pr, text, run)
  } catch (error) {
    // 알렸다고 적지 않아 다음 큐가 다시 보낸다
    out(`경고: ${pr} BATCH-OPEN 알림을 보내지 못했다: ${(error as Error).message}`)
    return
  }
  editBatch(state.repoDir, batch.id, (next) => withMember(next, pr, { openNotifiedAt: nowIso() }))
}

// 머지된 묶음 PR 에 든 구성 PR 의 뒤처리를 마친다. live 는 이 큐가 방금 머지했을 때만 준다
export async function settleMembers(stepContext: StepContext, state: StepState, id: string, live: ReadonlyMap<number, LiveMember> | null): Promise<void> {
  const repo = state.repoDir
  const started = Date.now()
  const troubled = new Set<number>()
  for (let waited = 0; ; waited += LOOK_SEC) {
    const batch = readRecord(repo, id)
    const waiting: number[] = []
    const late: { pr: number; pull: BatchPull }[] = []
    for (const { pr, pull } of unsettled(batch).filter((one) => !troubled.has(one.pr))) {
      const n = String(pr)
      state.batching = { pull: pull.pr, pr, prs: pull.prs }
      refuseWhenStopping(n)
      const now = await look(stepContext, state, n)
      const passed = waited + Math.max(0, started - Date.parse(pull.merged?.at ?? "")) / 1000
      if (now?.state === "MERGED") {
        turn(stepContext, state, TURN_PHASES.batch, pr)
        try {
          await settleMember(stepContext, state, id, pr, now, live?.get(pr) ?? null)
        } catch (error) {
          refuseWhenStopping(n)
          if (!(error instanceof Stop || error instanceof WriteHeld) || state.stopped) throw error
          // 한 PR 의 뒤처리가 막혀도 다른 PR 의 뒤처리는 한다
          troubled.add(pr)
          state.notifyFailed = true
          out(`경고: ${n} 머지는 됐지만 뒤처리를 마치지 못했다. 다음 머지 큐가 이어 한다: ${error.message}`)
        }
      } else if (now && now.state !== "OPEN") {
        editBatch(repo, id, (next) => withMember(next, pr, { closedAt: nowIso() }))
        out(`경고: ${n} 묶음 PR #${pull.pr ?? "?"} 으로 ${batch.base} 에 들어갔지만 이 PR 은 머지됨이 되지 않고 닫혔다. 원격 브랜치는 남긴다`)
      } else if (memberOf(batch, pr).openNotifiedAt === null) {
        if (passed < OPEN_SEC) waiting.push(pr)
        else if (now) late.push({ pr, pull })
        else out(`경고: ${n} 묶음 PR 을 머지한 뒤 PR 상태를 읽지 못했다. 다음 머지 큐가 다시 확인한다`)
      }
    }
    for (const { pr, pull } of late) tellOpen(state, batch, pr, pull)
    if (waiting.length === 0) return
    turn(stepContext, state, TURN_PHASES.batch, waiting[0])
    await nap(stepContext, LOOK_SEC)
  }
}

// 묶음 PR 을 머지한 뒤 지금 묶음을 지난 묶음으로 옮기고 임시 브랜치를 지운다
export function retireMerged(state: StepState, id: string, ref: RepoRef): void {
  editBatch(state.repoDir, id, (batch) => (batch.current?.merged ? retired(batch) : batch))
  cleanPulls(state, id, ref)
}

// 뒤처리를 마친 기록의 주인. 이 큐가 이어 갈 묶음이면 그대로 둔다. 비우면 상주 루프가 그사이 꺼진 묶음으로 알린다
const ownerAfter = (state: StepState, batch: Batch): Batch["owner"] => (state.o.batchResume === batch.id && resumable(batch) ? batch.owner : null)

// 이 큐가 할 일을 마친 기록의 주인을 비우고, 더 남길 까닭이 없으면 지운다.
// 상주 루프는 기록에 적힌 HEAD 를 건드리지 않으므로(lib/queue/batch-guard.ts), 빠진 PR 이 열린 채 같은 HEAD 면 기록을 남긴다
export async function closeRecord(stepContext: StepContext, state: StepState, id: string): Promise<void> {
  const repo = state.repoDir
  const batch = editBatch(repo, id, (next) => (ownedElsewhere(next.owner) ? next : { ...next, owner: ownerAfter(state, next) }))
  if (!finished(batch)) return
  for (const member of batch.members.filter((one) => one.removed)) {
    const now = await look(stepContext, state, String(member.pr))
    if (!now || (now.state === "OPEN" && now.headRefOid === member.head)) return
  }
  // 확인하는 사이 다른 프로세스가 고친 기록은 지우지 않는다
  withBatchLock(repo, id, (record) => {
    if (record.batch && JSON.stringify(record.batch) === JSON.stringify(batch)) record.remove()
  })
}

const needsSettling = (batch: Batch): boolean =>
  batch.phase === "merged" || unsettled(batch).length > 0 || batch.past.some((pull) => !pullCleaned(pull)) || (batch.phase === "waiting" && batch.pending.length === 0)

// 이어받을 묶음의 id 를 준다. 머리 주석의 「이어받기」 앞 절반
export async function confirmBatches(stepContext: StepContext, state: StepState): Promise<string[]> {
  const { batches, errors } = readBatches(state.repoDir)
  for (const error of errors) out(`경고: ${error}. 이 묶음에 남은 뒤처리가 있는지 직접 확인한다`)
  const found: string[] = []
  for (const batch of batches.filter((one) => !ownedElsewhere(one.owner))) {
    const { id, current } = batch
    let now = batch
    if (batch.phase === "merging" && current?.pr) {
      const pull = await look(stepContext, state, String(current.pr))
      const commit = pull?.mergeCommit?.oid ?? ""
      const prs = current.prs.map(String)
      if (!pull || (pull.state === "MERGED" && !COMMIT.test(commit))) {
        out(`경고: 앞 큐가 머지를 요청한 묶음 PR #${current.pr} 의 결과를 읽지 못했다. 다음 머지 큐가 다시 확인한다(묶음 ${id})`)
        continue
      }
      if (pull.state === "MERGED") {
        log(`앞 큐가 머지를 요청한 묶음 PR #${current.pr} 이 머지됐다. 구성 PR ${prs.join(" ")} 의 뒤처리를 이어 한다`)
        now = editBatch(state.repoDir, id, (next) =>
          inPhase(
            withPull(next, current.branch, () => ({ merged: { commit, at: nowIso() } })),
            "merged",
          ),
        )
      } else {
        if (!settled({ kind: "merge", repo: refOf(batch), branch: current.branch, number: current.pr, oid: current.head, method: "merge" })) {
          out(`경고: 묶음 PR #${current.pr} 의 머지 접수 확인 중 · 분할과 재시도 보류`)
          continue
        }
        out(`경고: 앞 큐가 머지를 요청한 묶음 PR #${current.pr} 은 머지되지 않았다. 구성 PR ${prs.join(" ")} 은 그대로 열려 있다(묶음 ${id})`)
        now = editBatch(state.repoDir, id, (next) => ({ ...inPhase(next, "checking"), owner: ownerAfter(state, next) }))
        reopenMembers(state, now, current.prs)
      }
    }
    if (now.phase === "merged" && now.current) confirmPending(state, now.current.prs.map(String))
    if (needsSettling(now)) found.push(id)
  }
  return found
}

// 머리 주석의 「이어받기」 뒤 절반. 묶음 하나가 막혀도 다른 묶음과 이 큐의 PR 은 이어 간다
export async function settleBatches(stepContext: StepContext, state: StepState, ids: readonly string[]): Promise<void> {
  try {
    for (const id of ids) {
      try {
        const read = readBatch(state.repoDir, id)
        // 상주 루프가 그사이 끝난 기록을 지웠다
        if (read.ok && !read.batch) continue
        await settleMembers(stepContext, state, id, null)
        const batch = readRecord(state.repoDir, id)
        retireMerged(state, id, refOf(batch))
        const left = batch.pending.flat().filter((pr) => stays(memberOf(batch, pr)))
        // 이 큐가 이어 갈 묶음이면 곧 검사한다
        if (batch.phase === "merged" && left.length > 0 && state.o.batchResume !== id) out(`경고: 앞 큐가 꺼져 묶음 ${id} 의 남은 PR ${left.join(" ")} 은 검사하지 않았다`)
        await closeRecord(stepContext, state, id)
      } catch (error) {
        if (state.stopped || stopping()) return
        if (error instanceof ConfigError) throw error
        out(`경고: 묶음 ${id} 의 뒤처리를 마치지 못했다. 다음 머지 큐가 이어 한다: ${(error as Error).message}`)
        state.notifyFailed = true
      }
    }
  } finally {
    state.batching = null
    state.pr = null
  }
}
