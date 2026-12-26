// 묶음 기록(lib/queue/batch-store.ts)을 고치는 도우미. 묶음을 처리하는 단계(steps/batch*.ts)가 함께 쓴다.
// 수정 요청(lib/queue/batch-guard.ts)이 언제든 같은 기록을 고치므로 읽은 값을 들고 있다가 쓰지 않는다. 고칠 때마다 잠그고 다시 읽은 기록을 바꾼다.

import type { Batch, BatchMember, BatchOwner, BatchPhase, BatchPull, BatchRemoval } from "../../core/batches.schema.ts"
import { identity, sameIdentity } from "../../lib/process.ts"
import { readBatch, withBatchLock } from "../../lib/queue/batch-store.ts"
import type { BatchRules } from "./batch-pick.ts"

// 묶음 하나를 처리하는 동안 바뀌지 않는 값. 바뀌는 것은 모두 기록에 있다
export type BatchRun = { repo: string; id: string; rules: BatchRules }

export const nowIso = (): string => new Date().toISOString()

export function readRecord(repo: string, id: string): Batch {
  const read = readBatch(repo, id)
  if (!read.ok) throw new Error(read.error)
  if (!read.batch) throw new Error(`묶음 기록이 없다: ${id}`)
  return read.batch
}

// 잠근 채 다시 읽은 기록을 바꿔 쓰고, 쓴 값을 준다
export function editBatch(repo: string, id: string, edit: (batch: Batch) => Batch): Batch {
  return withBatchLock(repo, id, (record) => {
    if (!record.batch) throw new Error(`묶음 기록이 없다: ${id}`)
    const next = edit(record.batch)
    record.save(next)
    return next
  })
}

export const inPhase = (batch: Batch, phase: BatchPhase): Batch => ({ ...batch, phase, phaseSince: nowIso() })

export const withMember = (batch: Batch, pr: number, change: Partial<BatchMember>): Batch => ({
  ...batch,
  members: batch.members.map((one) => (one.pr === pr ? { ...one, ...change } : one)),
})

// 임시 브랜치 이름으로 지금 묶음이나 지난 묶음을 찾아 바꾼다
export function withPull(batch: Batch, branch: string, change: (pull: BatchPull) => Partial<BatchPull>): Batch {
  const edit = (pull: BatchPull): BatchPull => (pull.branch === branch ? { ...pull, ...change(pull) } : pull)
  return { ...batch, current: batch.current && edit(batch.current), past: batch.past.map(edit) }
}

export function memberOf(batch: Batch, pr: number): BatchMember {
  const found = batch.members.find((one) => one.pr === pr)
  if (!found) throw new Error(`묶음 ${batch.id} 에 없는 PR 이다: ${pr}`)
  return found
}

// 아직 묶음에서 다룰 PR 인가. 빠졌거나 머지됐거나 닫힌 PR 은 아니다
export const stays = (member: BatchMember): boolean => !member.removed && !member.merged && !member.closedAt

export const removal = (reason: string, cause: BatchRemoval["cause"] = "other"): BatchRemoval => ({ reason, at: nowIso(), notifiedAt: null, cause, after: [] })

// 이 프로세스를 주인으로 적는 값. 시작 시각을 읽지 못하면 던진다. 죽었는지 가릴 수 없는 주인을 적으면 이어받을 큐가 정하지 못한다
export function thisOwner(): BatchOwner {
  const known = identity(process.pid)
  if (!known) throw new Error("이 큐의 시작 시각과 명령줄을 읽지 못했다")
  return { pid: process.pid, identity: known }
}

// 다른 프로세스가 아직 처리하고 있는가. 확인하지 못하면 처리하는 것으로 본다
export function ownedElsewhere(owner: BatchOwner | null): boolean {
  if (!owner || owner.pid === process.pid) return false
  try {
    return sameIdentity(owner.identity, identity(owner.pid))
  } catch {
    return true
  }
}

// 구성 PR 이나 기준 브랜치가 바뀌어 지금 묶음 PR 의 CI 결과를 쓰지 않는다. 남은 PR 로 다시 묶는다. message 는 까닭이다
export class Regroup extends Error {}
