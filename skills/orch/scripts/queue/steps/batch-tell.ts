// 묶음에서 PR 을 빼고 이유를 알린다. 알림은 머지 큐가 뺀 PR 과 같다. 차례 기록의 held 에 적으면 상주 루프가 QUEUE-DROPPED 로 코디네이터에게 보낸다.

import type { BatchRemoval } from "../../core/batches.schema.ts"
import { removalReason } from "../../core/batch-split.ts"
import { editBatch, nowIso, readRecord, removal, withMember } from "./batch-record.ts"
import type { MemberView } from "./batch-pick.ts"
import { notifyConflict, tellHeld } from "./finish.ts"
import type { StepContext, StepState } from "./model.ts"
import { turn } from "./pr.ts"
import { out } from "./runtime.ts"
import { dropClaim, hold } from "./select.ts"
import { removedText } from "../../lib/queue/batch-state.ts"
import { TURN_PHASES } from "../../lib/queue/queue-turn.ts"

// 이 큐가 더 보지 않을 PR 이다. 다른 호출이 바로 다시 걸 수 있게 실행권을 놓는다
export function leave(stepContext: StepContext, state: StepState, n: string, reason: string): void {
  hold(stepContext, state, n, reason)
  dropClaim(state, n)
}

// 구현 worker 가 고칠 이유면 worker 에게도 보낸다. 보내지 못했으면 코디네이터가 대신 전할 수 있게 이유에 덧붙인다
export async function reasonFor(stepContext: StepContext, state: StepState, view: MemberView): Promise<string> {
  const reason = view.blocks.join("; ")
  if (view.worker === null || !view.pull) return reason
  state.pr = view.pull
  return `${reason}${await tellHeld(stepContext, state, String(view.pr), view.worker)}`
}

// 기록에서만 뺀다. 알림은 tellRemoved 가 보낸다. 이미 빠진 PR 의 이유는 덮어쓰지 않는다
export function removeMembers(state: StepState, id: string, prs: readonly number[], reason: string, cause: BatchRemoval["cause"] = "other"): void {
  editBatch(state.repoDir, id, (batch) => ({
    ...batch,
    members: batch.members.map((one) => (prs.includes(one.pr) && !one.removed ? { ...one, removed: removal(reason, cause) } : one)),
    pending: batch.pending.map((group) => group.filter((pr) => !prs.includes(pr))).filter((group) => group.length > 0),
  }))
}

// 묶는 데 충돌한 PR 은 충돌로 뺀 PR 과 같은 줄과 알림을 낸다
export function removeConflict(stepContext: StepContext, state: StepState, id: string, pr: number, reason: string): void {
  const n = String(pr)
  removeMembers(state, id, [pr], reason)
  out(`CONFLICT ${n} ${reason}`)
  notifyConflict(stepContext, state, n, `${n} ${reason}`)
  state.conflicted.push(n)
}

// 아직 알리지 않은 이유를 알리고 알린 때를 적는다. 수정 요청(lib/queue/batch-guard.ts)이 뺀 PR 도 여기서 알린다.
// CI 때문에 빠진 이유는 어느 PR 때문인지 더 알 수 있어 묶음이 끝날 때(ended)만 알린다. 보낼 때 그때의 증거로 이유를 다시 계산한다
export function tellRemoved(stepContext: StepContext, state: StepState, id: string, ended: boolean): void {
  if (ended) refreshCiReasons(state, id)
  const fresh = readRecord(state.repoDir, id).members.filter(({ removed }) => removed && removed.notifiedAt === null && (ended || removed.cause === "other"))
  if (fresh.length === 0) return
  for (const { pr, removed } of fresh) {
    const n = String(pr)
    const reason = removedText(id, removed as BatchRemoval)
    if (!state.conflicted.includes(n)) out(`STOP ${n} ${reason}`)
    leave(stepContext, state, n, reason)
  }
  // 상주 루프가 읽는 차례 기록에 쓴 뒤에 알렸다고 적는다. 그 사이 꺼지면 알리지 않은 것으로 남는다
  turn(stepContext, state, TURN_PHASES.batch)
  const at = nowIso()
  editBatch(state.repoDir, id, (batch) =>
    fresh.reduce((next, { pr }) => withMember(next, pr, { removed: { ...(next.members.find((one) => one.pr === pr)?.removed as BatchRemoval), notifiedAt: at } }), batch),
  )
}

// 혼자 실패해 뺀 PR 의 이유에, 묶음이 끝난 뒤 생긴 통과 증거를 반영한다. 멈춘 이유와 CI 가 아닌 이유는 건드리지 않는다
function refreshCiReasons(state: StepState, id: string): void {
  editBatch(state.repoDir, id, (batch) => {
    let next = batch
    for (const member of batch.members) {
      const removed = member.removed
      if (!removed || removed.notifiedAt !== null || removed.cause !== "ci" || !member.failedAlone) continue
      const reason = removalReason(next, member.pr)
      if (!reason || reason === removed.reason) continue
      next = withMember(next, member.pr, { removed: { ...removed, reason } })
    }
    return next
  })
}
