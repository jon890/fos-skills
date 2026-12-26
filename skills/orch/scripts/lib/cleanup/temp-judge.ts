// 임시 워크트리의 생성 기록에 적은 끝나는 조건을 조회한다. 설계: docs/features/orch/orphan-cleanup/design.md 의 「판정」.
// 끝나지 않았으면 주인이 있는 것이고, 조회하지 못했으면 모름이다. cleanup/steps/orphan-collect.ts 와 cleanup/steps/worktrees.ts 가 부른다.

import { followDispatch } from "../board/dispatch-links.ts"
import { failureText, github } from "../github/port.ts"
import { oneLine } from "../output.ts"
import { heldDispatch, isLive } from "../worker/worker-state.ts"
import { block, PASS, unknown, type Check } from "./orphan-judge.ts"
import type { WorkerRow } from "./ownership.ts"
import type { TempRecord } from "./temp-worktrees.schema.ts"

// 모든 Run 의 worker 행. 읽지 못했으면 그 이유다
export type Workers = { ok: true; value: WorkerRow[] } | { ok: false; reason: string }

// 끝나는 조건의 확인. finished 는 PR 이 MERGED 나 CLOSED 이거나 dispatch 가 completed 로 끝나 하루를 기다릴 까닭이 없다는 뜻이다
export type Ending = { check: Check; finished: boolean }

const waiting = (check: Check): Ending => ({ check, finished: false })

function pullEnding(repo: string, n: number): Ending {
  const view = github().pulls.viewJson(n, "state", { cwd: repo, cache: false })
  if (!view.ok) return waiting(unknown(`생성 기록의 PR #${n} 조회 실패 (${oneLine(failureText(view.failure), 200)})`))
  const state = view.value?.state
  if (state === "OPEN") return waiting(block(`생성 기록의 PR #${n} 이 열려 있다`))
  if (state === "MERGED" || state === "CLOSED") return { check: PASS, finished: true }
  return waiting(unknown(`생성 기록의 PR #${n} 의 상태를 알 수 없다 (${String(state)})`))
}

// 이어 띄워 dispatch 가 바뀌었으면 끝까지 따라간다. 하나라도 살아 있거나 끊긴 것인지 모르면 주인이다.
// 실패나 포기로 닫혔거나 끊김을 확인했거나 목록에 없으면 곧 이어 띄울 수 있어 하루를 기다린다
function dispatchEnding(repo: string, start: string, workers: Workers): Ending {
  if (!workers.ok) return waiting(unknown(workers.reason))
  let chain: string[]
  try {
    chain = followDispatch(repo, start)
  } catch (error) {
    return waiting(unknown(`이어 띄운 기록을 읽지 못했다 (${oneLine((error as Error).message, 200)})`))
  }
  const rows = chain.map((id) => workers.value.find((row) => row.dispatchId === id))
  for (const [i, row] of rows.entries()) {
    if (!row) continue
    if (isLive(row)) return waiting(block(`생성 기록의 dispatch ${chain[i]} 가 살아 있다`))
    const held = heldDispatch([row])
    if (held?.kind === "unknown") return waiting(block(`생성 기록의 dispatch ${chain[i]} 가 끊긴 것인지 확인하지 못했다 (${held.detail})`))
  }
  return { check: PASS, finished: rows.at(-1)?.dispatchStatus === "completed" }
}

// 그 워크트리에서 일하던 dispatch(ids) 가운데 끊겼거나, 실패나 포기로 닫혔거나, Orca 목록에 없는 것.
// 이어받은 새 dispatch 가 completed 로 끝났으면 뺀다. 이어 띄운 기록을 읽지 못하면 이어받은 것을 몰라 빼지 않는다
export function cutDispatches(repo: string, ids: Iterable<string>, rows: readonly WorkerRow[]): string[] {
  const completed = (id: string | undefined) => rows.find((row) => row.dispatchId === id)?.dispatchStatus === "completed"
  const takenUp = (id: string) => {
    try {
      return completed(followDispatch(repo, id).at(-1))
    } catch {
      return false
    }
  }
  return [...new Set(ids)].filter((id) => !completed(id) && !takenUp(id)).sort()
}

export function endingOf(repo: string, record: TempRecord, workers: Workers): Ending {
  return "pr" in record.until ? pullEnding(repo, record.until.pr) : dispatchEnding(repo, record.until.dispatch, workers)
}
