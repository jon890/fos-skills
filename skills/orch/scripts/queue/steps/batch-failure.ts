// 묶음 PR 이 통과하지 못했을 때의 처리(docs/features/merge/batch-merge/design.md 의 「CI 가 실패한 묶음」).
// 아직 묶음을 나누지 않는다. 묶음 PR 을 치우고 남은 PR 을 모두 원래 상태로 남긴 뒤 이유를 알린다. 구성 PR 은 묶는 동안 고치지 않으므로 되돌릴 것이 없다.
// 어느 PR 때문인지 모르고 기본 브랜치가 깨졌을 수도 있어, 아직 검사하지 않은 다음 묶음도 이어서 검사하지 않는다.

import type { BatchRemoval } from "../../core/batches.schema.ts"
import { cleanPulls, retired } from "./batch-clean.ts"
import { editBatch, memberOf, readRecord, stays, type BatchRun } from "./batch-record.ts"
import { removeMembers, tellRemoved } from "./batch-tell.ts"
import type { StepContext, StepState } from "./model.ts"

// cause 가 ci 면 묶음 PR 의 CI 나 합친 사본 검사 때문이고, other 면 묶음 PR 을 만들거나 머지하지 못한 것이다
export type BatchTrouble = { cause: BatchRemoval["cause"]; reason: string }

export function batchFailed(stepContext: StepContext, state: StepState, run: BatchRun, { cause, reason }: BatchTrouble): void {
  const repo = state.repoDir
  const batch = readRecord(repo, run.id)
  const here = (batch.current?.prs ?? batch.pending[0] ?? []).filter((pr) => stays(memberOf(batch, pr)))
  const later = batch.pending.flat().filter((pr) => !here.includes(pr))
  const together = here.map((pr) => `#${pr}`).join(", ")
  const next = "하나씩 머지하면 어느 PR 때문인지 알 수 있다"
  removeMembers(state, run.id, here, cause === "ci" ? `${together} 를 함께 검사한 묶음이 통과하지 못했다. ${next}: ${reason}` : reason, cause)
  removeMembers(state, run.id, later, "앞 묶음이 끝나지 못해 검사하지 않았다")
  editBatch(repo, run.id, retired)
  cleanPulls(state, run.id, run.rules.ref)
  tellRemoved(stepContext, state, run.id, true)
}
