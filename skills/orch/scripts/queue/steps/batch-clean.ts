// 쓰지 않을 묶음 PR 을 치운다. CI 를 취소하고 PR 을 닫은 뒤 임시 브랜치를 지운다. 머지한 묶음 PR 은 임시 브랜치만 지운다.
// 하나씩 마칠 때마다 기록의 cleanup 에 적는다. 마치지 못한 일은 남기고 다음에 도는 머지 큐가 다시 한다(steps/batch-after.ts).

import { localPreflight } from "../../lib/pr/guarded-write.ts"
import { WriteHeld } from "../../lib/queue/protection.ts"
import type { Batch, BatchPull } from "../../core/batches.schema.ts"
import { parseHeadRuns } from "../../core/checks.ts"
import type { RepoRef } from "../../lib/github/types.ts"
import { github } from "../../lib/github/port.ts"
import { stopping } from "../../lib/proc.ts"
import { pullCleaned } from "../../lib/queue/batch-state.ts"
import { editBatch, inPhase, memberOf, nowIso, readRecord, stays, withPull } from "./batch-record.ts"
import type { StepState } from "./model.ts"
import { git, log, out } from "./runtime.ts"
import { why } from "./batch-make.ts"

const nameOf = (pull: BatchPull): string => (pull.pr === null ? `임시 브랜치 ${pull.branch}` : `묶음 PR #${pull.pr}`)

// 지금 묶음을 지난 묶음으로 옮긴다. 아직 다룰 PR 은 다음 검사 순서의 맨 앞에 되돌린다. 치우기 전에 적어 도중에 꺼져도 치울 것이 남는다
export function retired(batch: Batch): Batch {
  const { current } = batch
  if (!current) return batch
  const left = current.merged ? [] : current.prs.filter((pr) => stays(memberOf(batch, pr)))
  return inPhase({ ...batch, current: null, past: [...batch.past, current], pending: left.length > 0 ? [left, ...batch.pending] : batch.pending }, "waiting")
}

// 이미 끝난 실행을 취소하면 GitHub 는 409 로 답한다. 실행 목록을 읽지 못했거나 하나라도 취소하지 못하면 이유를 준다
function cancelRuns(ref: RepoRef, cwd: string, pull: BatchPull): string | null {
  const read = github().checks.headRuns(ref, pull.head, { cwd, refresh: true })
  if (!read.ok) return why(read.failure)
  const runs = parseHeadRuns(read.value)
  if (!runs) return "실행 목록의 꼴을 읽지 못했다"
  for (const run of runs.filter((one) => one.status !== "completed")) {
    localPreflight({ cwd, repo: ref, kind: "cancel", branch: pull.branch, oid: pull.head, number: pull.pr ?? undefined, run: String(run.id) })
    const done = github().checks.cancelRun(ref, run.id, { cwd })
    if (!done.ok && !/\b409\b/.test(done.failure.stderr)) return why(done.failure)
  }
  return null
}

// PR 을 연 직후 번호를 적기 전에 꺼졌으면 번호가 비어 있다. 브랜치로 열린 PR 을 찾아 닫는다
function closePull(ref: RepoRef, cwd: string, pull: BatchPull): string | null {
  let numbers = pull.pr === null ? [] : [pull.pr]
  if (pull.pr === null) {
    const found = github().pulls.list({ state: "open", head: pull.branch, fields: "number" }, { cache: false })
    if (!found.ok) return why(found.failure)
    if (!Array.isArray(found.value)) return "열린 PR 목록을 읽지 못했다"
    numbers = (found.value as { number: number }[]).map((one) => one.number)
  }
  for (const n of numbers) {
    localPreflight({ cwd, repo: ref, kind: "close", branch: pull.branch, oid: pull.head, number: n })
    const done = github().pulls.close(ref, n, { cwd })
    if (!done.ok) return why(done.failure)
  }
  return null
}

function deleteBranch(ref: RepoRef, cwd: string, pull: BatchPull): string | null {
  const { branch } = pull
  localPreflight({ cwd, repo: ref, kind: "delete", branch, number: pull.pr ?? undefined, oid: pull.head })
  const done = github().repos.deleteBatchBranch(ref, branch, { cwd })
  if (done.ok) return null
  // 저장소가 머지하며 스스로 지웠거나 앞 큐가 지운 뒤 적지 못하고 꺼졌다
  const left = git("ls-remote", "--heads", "origin", `refs/heads/${branch}`)
  return left.code === 0 && left.stdout.trim() === "" ? null : why(done.failure)
}

// 지난 묶음 가운데 치우지 못한 것을 치운다. 실패해도 큐를 멈추지 않는다
export function cleanPulls(state: StepState, id: string, ref: RepoRef): void {
  const cwd = state.repoDir
  for (const pull of readRecord(cwd, id).past.filter((one) => !pullCleaned(one))) {
    const steps: [keyof BatchPull["cleanup"], string, () => string | null][] = [
      ["ciCancelledAt", "CI 를 취소하지", () => cancelRuns(ref, cwd, pull)],
      ["closedAt", "PR 을 닫지", () => closePull(ref, cwd, pull)],
      ["branchDeletedAt", "임시 브랜치를 지우지", () => deleteBranch(ref, cwd, pull)],
    ]
    let left = false
    for (const [key, what, act] of pull.merged ? steps.slice(2) : steps) {
      if (pull.cleanup[key] !== null) continue
      if (stopping() || state.stopped) return
      let failed: string | null
      try {
        failed = act()
      } catch (error) {
        if (!(error instanceof WriteHeld)) throw error
        out(`경고: ${nameOf(pull)} 정리 보류 · ${error.message}`)
        left = true
        break
      }
      if (failed !== null) {
        left = true
        out(`경고: ${nameOf(pull)} 의 ${what} 못했다. 다음 머지 큐가 다시 한다: ${failed}`)
        // 닫지 못한 PR 의 브랜치를 먼저 지우지 않는다. 취소하지 못한 CI 는 결과를 쓰지 않으므로 나머지를 마저 치운다
        if (key === "closedAt") break
        continue
      }
      editBatch(cwd, id, (batch) => withPull(batch, pull.branch, ({ cleanup }) => ({ cleanup: { ...cleanup, [key]: nowIso() } })))
    }
    if (!left) log(`${nameOf(pull)} 을 치웠다(${pull.branch})`)
  }
}
