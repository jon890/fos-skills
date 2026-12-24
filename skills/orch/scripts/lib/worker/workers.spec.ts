import assert from "node:assert/strict"
import { test } from "node:test"
import { workerFor } from "./workers.ts"

// worker-list 는 최신 dispatch 를 먼저 낸다(newest-dispatches.ts 머리 주석의 실측)
const row = (id: string, status: string, path = "/w/feat") => ({ dispatchId: id, dispatchStatus: status, resource: { worktreeId: `repo::${path}` } })

test("한 워크트리에 dispatch 가 여럿이면 살아 있는 것을 먼저, 같은 상태끼리는 가장 최근 것을 고른다", () => {
  assert.equal(workerFor([row("ctx_new", "completed"), row("ctx_old", "failed")], "/w/feat")?.dispatchId, "ctx_new")
  assert.equal(workerFor([row("ctx_new", "dispatched"), row("ctx_lost", "dispatched")], "/w/feat")?.dispatchId, "ctx_new")
  assert.equal(workerFor([row("ctx_done", "completed"), row("ctx_live", "running"), row("ctx_old", "failed")], "/w/feat")?.dispatchId, "ctx_live")
  assert.equal(workerFor([row("ctx_other", "running", "/w/other")], "/w/feat"), null)
})
