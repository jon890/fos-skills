// 묶음 기록(lib/queue/batch-store.ts)에 든 PR 을 묶음을 처리하는 큐 밖에서 건드리지 않게 한다(설계 docs/features/merge/batch-merge/design.md 의 「묶음을 기다리는 Draft」).
//   - 상주 루프는 batchHold 로 기록에 적힌 HEAD 인지 묻고, 그 PR 을 최신화하거나 머지 큐에 걸지 않는다. 큐가 꺼졌거나 묶음에서 빠진 PR 도 HEAD 가 같으면 든 것으로 본다
//   - 수정 요청은 leaveBatches 로 PR 을 묶음에서 뺀다
// 기록을 하나라도 읽지 못하면 어느 PR 이 묶였는지 모른다. 없는 것으로 보지 않고 이유를 낸다.

import type { Batch, BatchMember } from "../../core/batches.schema.ts"
import { apiTarget } from "../github/gh.ts"
import { readBatches, withBatchLock } from "./batch-store.ts"

const UNREAD = "묶음 기록을 읽지 못해 어느 PR 이 묶였는지 모른다"

function repositoryOf(url: string): string | null {
  const target = apiTarget(url)
  return target ? `${target.host}/${target.slug}`.toLowerCase() : null
}

// unread 면 기록을 읽지 못한 것이다. 부르는 쪽은 건드리지 않고 오류로 알린다
export type BatchHold = { reason: string; unread: boolean }

// 이 PR 의 HEAD 를 루프가 건드리면 안 되는 까닭. 없으면 null 이다. 부르는 쪽은 판정할 때와 실제로 건드리기 직전에 새로 묻는다
export function batchHold(repo: string, { url, number, head }: { url: string; number: number; head: string }): BatchHold | null {
  const { batches, errors } = readBatches(repo)
  if (errors.length > 0) return { reason: `${UNREAD}: ${errors.join("; ")}`, unread: true }
  if (batches.length === 0) return null
  const repository = repositoryOf(url)
  const found = batches.find((batch) => batch.repository === repository && batch.members.some((one) => one.pr === number && one.head === head.toLowerCase()))
  return found ? { reason: `묶음 ${found.id} 에 적힌 HEAD 다`, unread: false } : null
}

// 아직 묶음에 있는 구성 PR. 빠졌거나 머지됐거나 닫힌 것으로 적힌 PR 은 아니다
function stays(batch: Batch, repository: string | null, pr: number): BatchMember | undefined {
  if (batch.repository !== repository) return undefined
  return batch.members.find((one) => one.pr === pr && !one.removed && !one.merged && !one.closedAt)
}

// PR 을 묶음에서 빼고 이 저장소의 묶음 기록 수를 준다. 지금 묶음(current.prs)은 그 묶음 PR 에 실제로 합친 순서라 고치지 않는다. 큐가 removed 를 보고 남은 PR 을 다시 묶는다.
// 묶음 PR 의 머지를 이미 요청했으면 그 커밋이 들어갔거나 들어갈 수 있어 던진다
export function leaveBatches(repo: string, { url, number }: { url: string; number: number }, reason: string): number {
  const { batches, errors } = readBatches(repo)
  if (errors.length > 0) throw new Error(`${UNREAD}: ${errors.join("; ")}`)
  const repository = repositoryOf(url)
  for (const { id } of batches.filter((batch) => stays(batch, repository, number))) {
    withBatchLock(repo, id, (record) => {
      const { batch } = record
      if (!batch || !stays(batch, repository, number)) return
      if ([batch.current, ...batch.past].some((pull) => pull?.merged && pull.prs.includes(number))) {
        throw new Error(`PR #${number} 의 커밋은 묶음 ${id} 으로 이미 머지됐다. 고칠 것은 새 PR 로 연다`)
      }
      if (batch.phase === "merging" && batch.current?.prs.includes(number)) {
        throw new Error(`PR #${number} 이 든 묶음 ${id} 은 머지 요청 단계라 수정 요청을 받지 않는다. 머지가 끝난 뒤 새 PR 로 고치거나, 머지되지 않았으면 다시 요청한다`)
      }
      const removed = { reason, at: new Date().toISOString(), notifiedAt: null, cause: "other" as const, after: [] }
      record.save({
        ...batch,
        members: batch.members.map((one) => (one.pr === number ? { ...one, removed } : one)),
        pending: batch.pending.map((prs) => prs.filter((pr) => pr !== number)).filter((prs) => prs.length > 0),
      })
    })
  }
  return batches.length
}
