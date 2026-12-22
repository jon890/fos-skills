import assert from "node:assert/strict"
import { test } from "node:test"
import {
  endCountsAsReport,
  awaitsWorkerReport,
  boardWorkerRows,
  exitedAfterMerge,
  hasOpenPr,
  hasWorkRows,
  lostDispatches,
  newerDispatches,
  rowsReviewPr,
  supersededLost,
  supersededOnWorktree,
  workingDispatches,
  workerEnds,
  workerRevivals,
  type WorkerRow,
} from "./board-workers.ts"
import { foldLostOps, opArgs } from "../lib/board/board-ops.ts"

test("worker 줄의 구조, 작업 역할과 최근 리뷰 PR 을 읽는다", () => {
  assert.deepEqual(boardWorkerRows({ workers: [null, 1, {}, { worktree: "w" }] }), [{ worktree: "w" }])
  assert.equal(hasWorkRows({}), null)
  assert.equal(hasWorkRows({ workers: [] }), false)
  assert.equal(hasWorkRows({ workers: [{ worktree: "w", role: "follow", status: "done" }] }), true)
  const workers = [
    { worktree: "r", role: "review", pr: 7, at: "2026-01-01", dispatch: "d", status: "working" },
    { worktree: "v", role: "verify", pr: 8, at: "2026-01-02", status: "done" },
  ]
  assert.equal(hasWorkRows({ workers }), false)
  assert.equal(rowsReviewPr({ workers }), 8)
  assert.deepEqual([...workingDispatches([{ workers }])], ["d"])
})

test("보고와 succeeded 는 done, 끝난 상태와 터미널 소실은 lost 다", () => {
  const rows = [
    { dispatchId: "ok", projection: { outcome: "succeeded" } },
    { dispatchId: "report", projection: { outcome: "failed" } },
    { dispatchId: "stopped", workerState: "stopped" },
    { dispatchId: "failed", dispatchStatus: "failed" },
    { dispatchId: "cancelled", projection: { outcome: "cancelled" } },
    { dispatchId: "missing", projection: { stage: { detail: "terminal_missing" } } },
    { dispatchId: "live", dispatchStatus: "running" },
    { dispatchId: "outside", dispatchStatus: "failed" },
  ]
  const watched = new Set(["ok", "report", "stopped", "failed", "cancelled", "missing", "live", "only-report"])
  assert.deepEqual(workerEnds(rows, new Set(["report", "only-report", "outside"]), watched), {
    ok: "done",
    report: "done",
    stopped: "lost",
    failed: "lost",
    cancelled: "lost",
    missing: "lost",
    "only-report": "done",
  })
})

test("끊김 줄은 dispatch 가 다시 열려 있으면 working, 성공했으면 done 으로 되살리고 진짜 끊긴 것은 그대로 둔다", () => {
  const live = { verdict: "live" }
  const rows = [
    // 띄운 직후 liveness 가 잠깐 exited 였다가 지금은 live 다
    { dispatchId: "back", dispatchStatus: "dispatched", workerState: "ready", projection: { outcome: "in_progress", liveness: live } },
    // 끝난 worker 가 succeeded 로 닫혔다
    { dispatchId: "ok", dispatchStatus: "completed", workerState: "succeeded", projection: { outcome: "succeeded", liveness: { verdict: "exited" } } },
    // 터미널이 닫혀 dispatch 가 failed 로 닫혔다(진짜 끊김)
    { dispatchId: "dead", dispatchStatus: "failed", workerState: "failed", projection: { outcome: "failed", liveness: { verdict: "exited" } } },
    // 열린 dispatch 인데 지금도 프로세스가 끝나 있다(진짜 끊김)
    { dispatchId: "exited", dispatchStatus: "dispatched", workerState: "ready", projection: { outcome: "in_progress", liveness: { verdict: "exited" } } },
    { dispatchId: "other", dispatchStatus: "dispatched", projection: { liveness: live } },
  ]
  const lost = new Set(["back", "ok", "dead", "exited", "reported", "absent"])
  assert.deepEqual(workerRevivals(rows, new Set(["reported"]), lost), { back: "working", ok: "done", reported: "done" })
})

test("끊김 dispatch 는 보드의 lost 줄에서만 모은다", () => {
  const rows = (status: string, dispatch: unknown) => ({ workers: [{ worktree: "w", role: "impl", status, dispatch }] })
  assert.deepEqual([...lostDispatches([rows("lost", "a"), rows("working", "b"), rows("done", "c"), rows("lost", null), rows("lost", " ")])], ["a"])
})

test("resume 이 같은 Task 와 워크트리에 연 더 새 dispatch 의 상태를 옛 dispatch 의 줄이 따른다", () => {
  const at = (worktree: string) => ({ worktreeId: `ws::${worktree}` })
  // worker-list 는 최신 dispatch 를 먼저 낸다
  const rows = [
    { dispatchId: "new_ok", taskId: "t1", resource: at("/w1"), dispatchStatus: "completed", projection: { outcome: "succeeded" } },
    { dispatchId: "old_ok", taskId: "t1", resource: at("/w1"), dispatchStatus: "failed", projection: { outcome: "failed", stage: { detail: "process_exited" } } },
    { dispatchId: "new_live", taskId: "t2", resource: at("/w2"), dispatchStatus: "running", projection: { liveness: { verdict: "live" } } },
    { dispatchId: "old_live", taskId: "t2", resource: at("/w2"), dispatchStatus: "failed", projection: { outcome: "failed" } },
    { dispatchId: "new_dead", taskId: "t3", resource: at("/w3"), dispatchStatus: "failed", projection: { outcome: "failed" } },
    { dispatchId: "old_dead", taskId: "t3", resource: at("/w3"), dispatchStatus: "failed", projection: { outcome: "failed" } },
    // 같은 Task 라도 다른 워크트리의 새 dispatch 의 상태는 따르지 않는다. Task 를 새 worker 가 맡았으므로 옛 줄은 대체(superseded)다
    { dispatchId: "elsewhere", taskId: "t4", resource: at("/other"), dispatchStatus: "completed", projection: { outcome: "succeeded" } },
    { dispatchId: "old_alone", taskId: "t4", resource: at("/w4"), dispatchStatus: "failed", projection: { outcome: "failed" } },
    { dispatchId: "new_reported", taskId: "t5", resource: at("/w5"), dispatchStatus: "running" },
    { dispatchId: "old_reported", taskId: "t5", resource: at("/w5"), dispatchStatus: "failed" },
  ]
  const ids = new Set(["old_ok", "old_live", "old_dead", "old_alone", "old_reported", "new_ok"])
  assert.deepEqual(Object.fromEntries(newerDispatches(rows, ids)), { old_ok: "new_ok", old_live: "new_live", old_dead: "new_dead", old_reported: "new_reported" })
  assert.deepEqual(workerRevivals(rows, new Set(["new_reported"]), ids), { old_ok: "done", old_live: "working", old_reported: "done", new_ok: "done", old_alone: "superseded" })
  // 되살린 줄이 다음 틱에 옛 dispatch 의 failed 로 다시 끊김이 되지 않는다
  assert.deepEqual(workerEnds(rows, new Set(["new_reported"]), ids), { old_ok: "done", old_dead: "lost", old_alone: "lost", old_reported: "done", new_ok: "done" })
})

test("줄의 PR 이 머지된 뒤 process_exited 로 끝난 dispatch 만 완료로 본다", () => {
  const exited = (id: string) => ({ dispatchId: id, dispatchStatus: "failed", projection: { outcome: "failed", stage: { detail: "process_exited" } } })
  const rows = [
    exited("merged"),
    exited("done-item"),
    exited("open"),
    exited("no-pr"),
    exited("ended"),
    { dispatchId: "missing", dispatchStatus: "failed", projection: { stage: { detail: "terminal_missing" } } },
  ]
  const row = (dispatch: string, pr: number | null, status = "lost") => ({ role: "impl", dispatch, worktree: dispatch, pr, status })
  const items = [
    { id: "a", status: "doing", "merged-pr": "10, 11", workers: [row("merged", 11), row("missing", 10), row("ended", 10, "done"), row("no-pr", null)] },
    { id: "b", status: "done", pr: "20", workers: [row("done-item", 20, "working")] },
    { id: "c", status: "doing", pr: "30", workers: [row("open", 30)] },
  ]
  assert.deepEqual([...exitedAfterMerge(items, rows)].sort(), ["done-item", "merged"])
})

test("같은 Task 의 최신 dispatch 가 다른 워크트리에 뜬 끊김 줄만 대체된 것으로 본다", () => {
  const at = (worktree: string) => ({ worktreeId: `ws::${worktree}` })
  // worker-list 는 최신 dispatch 를 먼저 낸다
  const rows = [
    { dispatchId: "moved_new", taskId: "t1", resource: at("/w-new"), dispatchStatus: "failed" },
    { dispatchId: "moved_old", taskId: "t1", resource: at("/w-old"), dispatchStatus: "failed" },
    // 같은 워크트리의 새 dispatch 는 newerDispatches 가 맡아 그 상태를 따른다
    { dispatchId: "slot_new", taskId: "t2", resource: at("/w2"), dispatchStatus: "failed" },
    { dispatchId: "slot_old", taskId: "t2", resource: at("/w2"), dispatchStatus: "failed" },
    // Task 의 최신 dispatch 자신은 대체되지 않았다
    { dispatchId: "latest", taskId: "t3", resource: at("/w3"), dispatchStatus: "failed" },
    { dispatchId: "older", taskId: "t3", resource: at("/w3b"), dispatchStatus: "failed" },
    // Task 가 없는 행은 보지 않는다
    { dispatchId: "no_task", resource: at("/w4"), dispatchStatus: "failed" },
  ]
  const lost = new Set(["moved_old", "slot_old", "latest", "no_task"])
  assert.deepEqual([...supersededLost(rows, lost)], ["moved_old"])
  // 같은 워크트리의 새 dispatch 도 끊겼으면 옛 줄은 끊김으로 남는다
  assert.deepEqual(workerRevivals(rows, new Set(), lost), { moved_old: "superseded" })
})

test("같은 워크트리에 더 늦게 적힌 다른 dispatch 의 줄이 있는 끊김 줄만 대체된 것으로 본다", () => {
  const row = (dispatch: string | null, worktree: string, at: string, status = "lost") => ({ role: "impl", dispatch, worktree, branch: null, pr: null, status, at, endedAt: null })
  const old = row("d-old", "w1", "2026-11-23T10:00:00+09:00")
  const newer = row("d-new", "w1", "2026-12-01T10:00:00+09:00", "working")
  const alone = row("d-alone", "w2", "2026-11-23T10:00:00+09:00")
  const earlierElse = row("d-before", "w2", "2026-11-01T10:00:00+09:00", "done")
  const noTime = row("d-notime", "w3", "unknown")
  const laterOnW3 = row("d-w3", "w3", "2026-12-01T10:00:00+09:00")
  // 같은 dispatch 의 줄은 다른 항목에 있어도 대체로 보지 않는다
  const sameDispatch = row("d-same", "w4", "2026-11-23T10:00:00+09:00")
  const sameDispatchLater = row("d-same", "w4", "2026-12-01T10:00:00+09:00", "done")
  const items = [
    { id: "a", workers: [old, alone, noTime, sameDispatch] },
    // 다른 항목의 줄도 본다. 시각 형식이 달라도 시각으로 비교한다
    { id: "b", workers: [{ ...newer, at: "2026-12-01T01:00:00Z" }, earlierElse, laterOnW3, sameDispatchLater] },
  ]
  const found = supersededOnWorktree(items)
  assert.deepEqual(
    [...found].map((r) => r.dispatch),
    ["d-old"],
  )
})

test("워크트리가 없어진 끊김 줄은 브랜치나 PR 번호로 열린 PR 이 있을 때만 다시 띄울 일이 남은 것으로 본다", () => {
  const row = (branch: string | null, pr: number | null) => ({ role: "impl", dispatch: "d", worktree: "w", branch, pr, status: "lost", at: "", endedAt: null }) as WorkerRow
  const open = [{ number: 7, headRefName: "feat/open" }]
  assert.equal(hasOpenPr(row("feat/open", null), open), true)
  assert.equal(hasOpenPr(row(null, 7), open), true)
  assert.equal(hasOpenPr(row("feat/closed", 8), open), false)
  assert.equal(hasOpenPr(row(null, null), open), false)
  assert.equal(hasOpenPr(row("", null), [{ number: 1, headRefName: "" }]), false)
})

test("보고 받기 단계가 끝나지 않은 열린 항목만 보고를 기다리는 것으로 본다", () => {
  const report = "1. 보고 받기(worker_done)"
  assert.equal(awaitsWorkerReport({ status: "doing", details: [{ text: report, done: false }] }), true)
  assert.equal(awaitsWorkerReport({ status: "doing", details: [report] }), true)
  assert.equal(awaitsWorkerReport({ status: "doing", details: [{ text: report, done: true }] }), false)
  assert.equal(awaitsWorkerReport({ status: "done", details: [{ text: report, done: false }] }), false)
  assert.equal(awaitsWorkerReport({ status: "doing", details: [{ text: "1. 구현", done: false }, null] }), false)
  assert.equal(awaitsWorkerReport({ status: "doing" }), false)
})

test("보고 받기 단계 대기 항목, 기능 단계 보고 대기 줄, 리뷰와 검증 줄은 접으면 보고로 세어지는 줄로 본다", () => {
  const row = (extra = {}) => ({ role: "impl", dispatch: "d", worktree: "w", branch: null, pr: null, status: "lost", at: "", endedAt: null, ...extra }) as WorkerRow
  assert.equal(endCountsAsReport({ status: "doing", details: ["1. 보고 받기(worker_done)"] }, row()), true)
  assert.equal(endCountsAsReport({ status: "doing", details: ["1. 기능 spec"] }, row({ "feature-report": "pending" })), true)
  assert.equal(endCountsAsReport({ status: "doing", details: ["1. 기능 spec"] }, row({ "feature-report": "done" })), false)
  assert.equal(endCountsAsReport({ status: "doing", details: ["1. 구현"] }, row()), false)
  // 리뷰와 검증 줄의 끝남은 리뷰 완료로 세어진다
  assert.equal(endCountsAsReport({ status: "doing", details: ["1. 리뷰"] }, row({ role: "review" })), true)
  assert.equal(endCountsAsReport({ status: "doing", details: ["1. 검증"] }, row({ role: "verify" })), true)
  assert.equal(endCountsAsReport({ status: "doing", details: ["1. 후속"] }, row({ role: "follow" })), false)
})

test("끊김 줄을 접는 동작은 대표 칸이 다른 워크트리면 원래 대표 칸으로 되돌리고, 비었거나 이 줄이면 비운다", () => {
  const row = { role: "impl", dispatch: "d-old", worktree: "old", branch: "feat/old", pr: null, status: "lost", at: "", endedAt: null } as WorkerRow & { dispatch: string }
  const foldLostCommands = (id: string, item: Record<string, unknown>, one: typeof row) => foldLostOps(id, item, one).map(opArgs)
  assert.deepEqual(foldLostCommands("x", { worktree: "current", branch: "feat/current" }, row), [
    ["worker-add", "x", "impl", "--worktree", "old", "--dispatch", "d-old"],
    ["worker-end", "x", "done", "--dispatch", "d-old"],
    ["set", "x", "--worktree", "current", "--branch", "feat/current"],
  ])
  // 대표 브랜치가 없었으면 빈 값으로 지운다
  assert.deepEqual(foldLostCommands("x", { worktree: "current" }, row).at(-1), ["set", "x", "--worktree", "current", "--branch", ""])
  for (const item of [{}, { worktree: "old", branch: "feat/old" }]) {
    assert.deepEqual(foldLostCommands("x", item, row), [
      ["worker-add", "x", "impl", "--worktree", "old", "--dispatch", "d-old"],
      ["worker-end", "x", "done", "--dispatch", "d-old", "--clear"],
    ])
  }
})
