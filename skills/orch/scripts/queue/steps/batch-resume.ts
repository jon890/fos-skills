// `orch queue merge --batch-resume <묶음 id>`. 기다리거나 검사하다 꺼진 묶음을 이어 간다. 단계마다 이어 가는 자리는 docs/features/merge/batch-merge/design.md 의 「묶음 기록」 이 정한다.
//   1. resumeTarget  시작하기 전에 기록만 읽어 거절할지 정하고, 이 큐가 맡을 PR 과 맡긴 HEAD 를 준다. 그 뒤 PR 실행권과 잠금은 PR 을 받은 큐와 같은 길로 간다
//   2. takeBatch     기록을 잠근 채 다시 보고 주인을 이 큐로 바꾼다. 큐 잠금을 기다리는 동안에도 다른 큐와 상주 루프가 이 묶음을 꺼진 것으로 보지 않는다
//   3. resumeBatch   꺼진 마무리를 다시 띄우고 남은 검사 순서를 steps/batch.ts 에 넘긴다. 검사 중이던 묶음 PR 은 openedPull 이 찾는다
// 머지를 요청한 뒤 꺼진 묶음은 이 명령 없이도 다음에 도는 머지 큐가 뒤처리를 마저 한다(steps/batch-after.ts). 이 큐도 이어 가기 전에 같은 일을 먼저 한다.

import { protectedRuntime } from "../../lib/pr/guarded-write.ts"
import type { Batch, BatchPull } from "../../core/batches.schema.ts"
import { leftPrs, memberOf, ownedElsewhere, resumable, stays } from "../../lib/queue/batch-state.ts"
import { readBatch, withBatchLock } from "../../lib/queue/batch-store.ts"
import { keepFinish } from "../../lib/queue/finish-launch.ts"
import { TURN_PHASES } from "../../lib/queue/queue-turn.ts"
import { closeRecord } from "./batch-after.ts"
import { openNumber } from "./batch-make.ts"
import type { BatchRules, MemberView } from "./batch-pick.ts"
import { editBatch, nowIso, readRecord, Regroup, thisOwner, withMember, withPull, type BatchRun } from "./batch-record.ts"
import { leave } from "./batch-tell.ts"
import { LimitWaits } from "./limit.ts"
import type { Options, StepContext, StepState } from "./model.ts"
import { runArg } from "./options.ts"
import { gatePr, turn } from "./pr.ts"
import { out } from "./runtime.ts"

// 이어 갈 수 없는 까닭. 이어 갈 수 있으면 null 이다
function refusal(batch: Batch | null, id: string): string | null {
  if (!batch) return `묶음 기록이 없다: ${id}`
  if (ownedElsewhere(batch.owner)) return `묶음 ${id} 은 다른 머지 큐(pid ${batch.owner?.pid})가 처리하고 있다`
  return resumable(batch) ? null : `이미 끝난 묶음이다: ${id}`
}

type Target = { ok: true; items: Options["items"]; readHeads: Options["readHeads"] } | { ok: false; why: string }

// 맡긴 HEAD 를 이 큐가 확인한 HEAD 로 넘긴다. 꺼진 사이 올라온 커밋을 확인한 것으로 치지 않는다
export function resumeTarget(repo: string, id: string): Target {
  const read = readBatch(repo, id)
  if (!read.ok) return { ok: false, why: read.error }
  const { batch } = read
  const why = refusal(batch, id)
  if (!batch || why !== null) return { ok: false, why: why ?? "" }
  // 검사할 PR 이 없고 묶음 PR 의 뒤처리나 정리만 남았으면 그 묶음 PR 에 든 PR 로 시작한다
  const left = leftPrs(batch)
  const prs = left.length > 0 ? left : (batch.current?.prs ?? [])
  return { ok: true, items: prs.map(String), readHeads: prs.map((pr) => ({ pr: String(pr), head: memberOf(batch, pr).head })) }
}

// 이 큐를 주인으로 적는다. 그사이 다른 큐가 이어 갔거나 끝났으면 그 까닭을 준다
export function takeBatch(repo: string, id: string, sweepArgs: string[]): string | null {
  return withBatchLock(repo, id, (record) => {
    const { batch } = record
    const why = refusal(batch, id)
    if (!batch || why !== null) return why
    record.save({ ...batch, owner: thisOwner(), resumeNotifiedAt: null, run: runArg(sweepArgs) ?? batch.run })
    return null
  })
}

const groups = (batch: Batch): string => [...(batch.current ? [batch.current.prs] : []), ...batch.pending].map((prs) => prs.join(" ")).join(" / ")

// 앞 절반(steps/batch-after.ts)까지 마친 뒤 부른다. 이어서 검사할 것이 없으면 null 이다. 구성 PR 은 꺼진 사이 바뀌었을 수 있어 모두 다시 읽게 빈 Map 을 준다
export async function resumeBatch(stepContext: StepContext, state: StepState, id: string, rules: BatchRules): Promise<{ run: BatchRun; views: Map<number, MemberView> } | null> {
  const repo = state.repoDir
  const read = readBatch(repo, id)
  if (!read.ok) throw new Error(read.error)
  // 뒤처리만 남았던 묶음이다. 마친 기록은 이미 지웠을 수 있다
  if (!read.batch || !resumable(read.batch)) return null
  const why = takeBatch(repo, id, state.o.sweepArgs)
  if (why !== null) throw new Error(why)
  const batch = readRecord(repo, id)
  if (batch.phase === "merging" || batch.phase === "merged") {
    // 마치지 못한 까닭은 앞 절반이 이미 알렸다. 기준 브랜치에 무엇이 들어갔는지 모른 채 다음 묶음을 만들지 않는다
    state.notifyFailed = true
    for (const pr of batch.pending.flat().map(String)) {
      const reason = `앞 묶음의 뒤처리를 마치지 못해 검사하지 않았다(묶음 ${id})`
      out(`STOP ${pr} ${reason}`)
      leave(stepContext, state, pr, reason)
    }
    await closeRecord(stepContext, state, id)
    return null
  }
  out(`BATCH-RESUME ${id} ${groups(batch)}`)
  const [first] = leftPrs(batch)
  if (first !== undefined) {
    state.batching = { pull: batch.current?.pr ?? null, pr: first }
    turn(stepContext, state, TURN_PHASES.batch, first)
  }
  await keepFinishes(repo, id)
  return { run: { repo, id, rules }, views: new Map() }
}

// 마무리가 머지를 기다리는 기한을 다시 재게 하고, 꺼진 마무리는 기록의 인자로 다시 띄운다. 처음부터 띄우지 않은 PR 은 그대로 둔다
export async function keepFinishes(repo: string, id: string): Promise<void> {
  if (protectedRuntime()) return
  for (const { pr, finishArgs } of readRecord(repo, id).members.filter((one) => stays(one) && one.finishSince !== null)) {
    const failed = await keepFinish(repo, String(pr), finishArgs)
    if (failed) out(`경고: ${pr} 마무리를 이어 가지 못했다: ${failed}. 머지된 뒤 직접 \`orch queue finish ${pr}\` 를 부른다`)
    else editBatch(repo, id, (next) => withMember(next, pr, { finishSince: nowIso() }))
  }
}

// 검사하다 꺼진 묶음 PR 의 번호. 적어 둔 커밋 그대로 열려 있거나 사람이 이미 머지했을 때만 준다. 아니면 다시 묶게 한다
export async function openedPull(stepContext: StepContext, state: StepState, run: BatchRun, current: BatchPull): Promise<string> {
  // PR 을 연 직후 번호를 적기 전에 꺼졌으면 브랜치로 찾는다
  const pr = current.pr ?? openNumber(current.branch)
  if (pr === null) throw new Regroup("묶음 PR 을 열기 전에 꺼졌다")
  if (current.pr === null) editBatch(run.repo, run.id, (batch) => withPull(batch, current.branch, () => ({ pr })))
  const n = String(pr)
  const now = await new LimitWaits(stepContext, state, n).through("묶음 PR 을 조회", () => gatePr(stepContext, state, n))
  if (now.state !== "OPEN" && now.state !== "MERGED") throw new Regroup(`묶음 PR #${n} 이 닫혔다`)
  if (now.state === "OPEN" && now.headRefOid !== current.head) {
    throw new Regroup(`묶음 PR #${n} 의 HEAD(${now.headRefOid.slice(0, 8)}) 가 적어 둔 커밋(${current.head.slice(0, 8)}) 이 아니다`)
  }
  return n
}
