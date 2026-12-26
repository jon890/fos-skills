// 묶음 알림: 묶어서 머지하기의 기록(lib/queue/batch-store.ts)마다 처리하던 큐가 죽었는지 보고, 큐가 하지 못한 알림과 정리를 한다. 기록이 없으면 아무 일도 하지 않는다.
//     주인 프로세스가 살아 있는 묶음은 그 큐가 모두 하므로 건드리지 않는다. 살아 있는지 확인하지 못하면 살아 있는 것으로 본다. 묶음을 이어 가지는 않는다.
// 꺼진 묶음: 이어 갈 일이 남았으면 `BATCH-LOST` 로 이어 가는 명령을 한 번 알리고 기록의 resumeNotifiedAt 에 적는다. 새 큐가 이어받으면 그 칸이 비므로 다시 꺼지면 다시 알린다.
// 빠진 이유: 알리지 않고 남은 이유를 `QUEUE-DROPPED` 로 보내고 기록의 notifiedAt 에 적는다. 큐가 차례 기록에 쓴 뒤 꺼졌으면 큐 기록 단계(queue-turns.ts)가 같은 글을 이미 보냈다.
//     두 단계가 queue-dropped.json 의 `reason:` 열쇠를 함께 써 한 번만 보낸다. 그 단계가 먼저 돌아야 한다
// 기록 정리: 할 일이 모두 끝나고 묶음에서 빠진 PR 이 모두 닫히거나 HEAD 가 바뀐 기록을 지운다. 이 틱이 이미 읽은 열린 PR 목록으로만 보고 GitHub 를 더 부르지 않는다.
//
// 받는 Run 은 묶음을 맡긴 Run 이고, 등록이 풀렸으면 주 Run 이다. Run 이 없으면 보내지도 적지도 않는다. 보내지 못하면 적지 않아 다음 틱이 다시 보낸다.
// 오류는 errors 의 batch-notices 에 둔다

import type { Batch } from "../../core/batches.schema.ts"
import { sendNotice } from "../../lib/coordinator/run-notice.ts"
import { jsonOf, saveText } from "../../lib/fs.ts"
import { finished, leftPrs, ownedElsewhere, removedText, resumable } from "../../lib/queue/batch-state.ts"
import { readBatches, withBatchLock } from "../../lib/queue/batch-store.ts"
import { stateFile } from "../../lib/state-layout.ts"
import type { StepContext, StepResult, StepState } from "./context.ts"
import { reporter } from "./errors.ts"
import { parseQueueDropped } from "./queue-dropped.schema.ts"
import { iso, log, oneLine } from "./shared.ts"
import type { Prs } from "./shared.ts"

// 열린 PR 목록은 캐시에서 올 수 있다. 묶음을 만든 뒤 이만큼 지나 읽은 목록만 믿는다. 그보다 이르면 묶기 전의 HEAD 를 바뀐 HEAD 로 볼 수 있다
const LIST_AGE_MS = 10 * 60_000
// 큐가 막 이어받아 기록을 쥐고 있으면 기다리지 않고 다음 틱에 본다
const LOCK_WAIT_MS = 2000

// 읽은 뒤 주인이 바뀌지 않은 기록만 고친다. 그사이 이어받은 큐가 있으면 그대로 둔다
function edit(repo: string, seen: Batch, change: (batch: Batch) => Batch): void {
  withBatchLock(
    repo,
    seen.id,
    (record) => {
      if (record.batch && JSON.stringify(record.batch.owner) === JSON.stringify(seen.owner)) record.save(change(record.batch))
    },
    LOCK_WAIT_MS,
  )
}

function lostText(batch: Batch): string {
  const prs = leftPrs(batch)
  const left = prs.length > 0 ? `남은 PR 은 ${prs.map((pr) => `#${pr}`).join(", ")} 다` : "머지한 PR 의 뒤처리가 남았다"
  return `${batch.id} 묶음을 처리하던 머지 큐가 꺼졌다. ${left}`
}

function tellLost(repo: string, batch: Batch, run: string): void {
  if (!resumable(batch) || batch.resumeNotifiedAt !== null) return
  const text = lostText(batch)
  log(`BATCH-LOST ${text}`)
  sendNotice("BATCH-LOST", null, text, run, repo)
  edit(repo, batch, (next) => ({ ...next, resumeNotifiedAt: iso() }))
}

function tellDropped(repo: string, batch: Batch, run: string): void {
  const file = stateFile(repo, "queue-dropped.json")
  for (const { pr, removed } of batch.members) {
    if (!removed || removed.notifiedAt !== null) continue
    const reason = removedText(batch.id, removed)
    const key = `reason:${pr}:${reason}`
    const sent = parseQueueDropped(jsonOf(file))
    if (!Object.hasOwn(sent, key)) {
      log(`QUEUE-DROPPED #${pr} ${reason}`)
      sendNotice("QUEUE-DROPPED", pr, `#${pr} ${reason}`, run, repo)
      // 묶음 기록보다 먼저 적는다. 기록을 고치지 못하거나 그사이 이어받은 큐가 같은 이유를 적어도 다시 보내지 않는다
      saveText(file, `${JSON.stringify({ ...sent, [key]: iso() }, null, 2)}\n`)
    }
    edit(repo, batch, (next) => ({
      ...next,
      members: next.members.map((one) => (one.pr === pr && one.removed?.notifiedAt === null ? { ...one, removed: { ...one.removed, notifiedAt: iso() } } : one)),
    }))
  }
}

// 빠진 PR 이 모두 닫혔거나 새 커밋이 올라왔는가. 알 수 없으면 false 다
function released(batch: Batch, prs: Prs | undefined): boolean {
  if (!prs?.ok || prs.full || prs.at === undefined || prs.at - Date.parse(batch.createdAt) < LIST_AGE_MS) return false
  const heads = new Map([...prs.mine, ...(prs.others ?? [])].map((pr) => [pr.number, pr.head]))
  return batch.members.every((one) => !one.removed || heads.get(one.pr) !== one.head)
}

function dropDone(repo: string, batch: Batch, prs: Prs | undefined): void {
  if (!finished(batch) || !released(batch, prs)) return
  withBatchLock(
    repo,
    batch.id,
    (record) => {
      if (!record.batch || JSON.stringify(record.batch) !== JSON.stringify(batch)) return
      record.remove()
      log(`끝난 묶음 ${batch.id} 의 기록을 지웠다`)
    },
    LOCK_WAIT_MS,
  )
}

export async function tellBatches(ctx: StepContext, state: StepState): Promise<StepResult> {
  const { report, errors } = reporter(ctx)
  const { batches, errors: problems } = readBatches(ctx.repo)
  for (const batch of batches) {
    try {
      if (ownedElsewhere(batch.owner)) continue
      const run = ctx.runs.find((one) => one.run !== null && one.run === batch.run)?.run ?? ctx.primary
      if (run) {
        tellDropped(ctx.repo, batch, run)
        tellLost(ctx.repo, batch, run)
      }
      dropDone(ctx.repo, batch, state.prs)
    } catch (error) {
      problems.push(`묶음 ${batch.id}: ${oneLine(error)}`)
    }
  }
  report("batch-notices", problems.length > 0 ? problems.join("; ") : null)
  return { errors }
}
