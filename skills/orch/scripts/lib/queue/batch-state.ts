// 묶음 기록(core/batches.schema.ts) 하나만 보고 정하는 판정. 묶음을 처리하는 큐(queue/steps/batch*.ts)와 꺼진 큐의 기록을 보는 상주 루프(loop/steps/batch-notices.ts)가 같은 기준을 쓴다.
import type { Batch, BatchMember, BatchOwner, BatchPull, BatchRemoval } from "../../core/batches.schema.ts"
import { identity, sameIdentity } from "../process.ts"

export function memberOf(batch: Batch, pr: number): BatchMember {
  const found = batch.members.find((one) => one.pr === pr)
  if (!found) throw new Error(`묶음 ${batch.id} 에 없는 PR 이다: ${pr}`)
  return found
}

// 아직 묶음에서 다룰 PR 인가. 빠졌거나 머지됐거나 닫힌 PR 은 아니다
export const stays = (member: BatchMember): boolean => !member.removed && !member.merged && !member.closedAt

// 다른 프로세스가 아직 처리하고 있는가. 확인하지 못하면 처리하는 것으로 본다
export function ownedElsewhere(owner: BatchOwner | null): boolean {
  if (!owner || owner.pid === process.pid) return false
  try {
    return sameIdentity(owner.identity, identity(owner.pid))
  } catch {
    return true
  }
}

// `--batch-resume` 으로 이어 갈 일이 남았는가. 지금 묶음이 있거나 검사하지 않은 PR 이 있을 때다.
// 그 밖에 남은 정리는 이 명령 없이도 다음에 도는 머지 큐가 한다(queue/steps/batch-after.ts)
export const resumable = (batch: Batch): boolean => batch.phase !== "waiting" || batch.pending.length > 0

// 지금 묶음과 남은 검사 순서에서 아직 다룰 PR. 검사할 순서다
export const leftPrs = (batch: Batch): number[] => [...(batch.current?.prs ?? []), ...batch.pending.flat()].filter((pr) => stays(memberOf(batch, pr)))

export const pullCleaned = ({ merged, cleanup }: BatchPull): boolean => cleanup.branchDeletedAt !== null && (merged !== null || (cleanup.closedAt !== null && cleanup.ciCancelledAt !== null))

const mergedPulls = (batch: Batch): BatchPull[] => [batch.current, ...batch.past].filter((pull): pull is BatchPull => pull?.merged != null)

function settled(batch: Batch, pr: number): boolean {
  const member = memberOf(batch, pr)
  return member.closedAt !== null || (member.merged !== null && member.branchCleanedAt !== null && member.afterMerge?.endedAt != null)
}

// 묶음 PR 은 머지됐는데 뒤처리가 남은 구성 PR
export const unsettled = (batch: Batch): { pr: number; pull: BatchPull }[] => mergedPulls(batch).flatMap((pull) => pull.prs.filter((pr) => !settled(batch, pr)).map((pr) => ({ pr, pull })))

// 뒤처리, 알림, 옛 묶음 PR 정리가 모두 끝났는가. 빠진 PR 이 모두 닫히거나 HEAD 가 바뀐 것까지 확인하면 기록을 지운다
export const finished = (batch: Batch): boolean =>
  !resumable(batch) && batch.past.every(pullCleaned) && unsettled(batch).length === 0 && batch.members.every(({ removed }) => removed?.notifiedAt !== null) && batch.stopped?.notifiedAt !== null

// 빠진 이유를 알리는 글. 큐와 상주 루프가 같은 글을 보내야 두 번 알리지 않는다(loop/steps/queue-turns.ts 의 이유 열쇠)
export const removedText = (id: string, removed: BatchRemoval): string => `묶음 ${id} 에서 뺐다: ${removed.reason}`
