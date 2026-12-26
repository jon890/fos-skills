// cleanup-sweep.ts 가 lib/worker/worker-state.ts 의 판정으로 일하는 중인 워크트리를 먼저 건너뛰고, 끝난 워크트리를 치우는 것을 본다.
// 코디네이터 후보(2026-10-30) 4, 8, 9 번 사례를 재현한다. 가짜 실행 파일과 도우미는 fixtures/cleanup-sweep.ts 가 소유한다.

import assert from "node:assert/strict"
import { utimesSync, writeFileSync } from "node:fs"
import { join } from "node:path"
import { describe, test } from "node:test"
import type { VerificationEvent } from "../core/verifications.schema.ts"
import { type Row, branches, calls, exists, fx, gone, has, lacks, runSweep, squashMerge, sweepCalls, worktree } from "../../tests/fixtures/cleanup-sweep.ts"
import { assign, cancel, merge, pass, putRecord, request, stopped } from "../../tests/fixtures/verification-events.ts"

const WORKING = ["⏺ 테스트를 고친다.", "✳ Thinking… (12s · esc to interrupt)"]
const IDLE = ["⏺ 끝났다.", "───────────", "❯ ", "───────────"]

function liveRow(path: string, dispatch: string, handle: string, resource: Row = {}): Row {
  return {
    dispatchId: dispatch,
    dispatchStatus: "dispatched",
    workerState: "ready",
    agentTerminalHandle: handle,
    resource: { worktreeId: `x::${path}`, terminalHandle: handle, ...resource },
  }
}

describe("일하는 중인 워크트리는 비싼 조회 앞에서 건너뛴다 (사례 4)", () => {
  test("살아 있는 dispatch 의 워크트리 7개는 PR 을 조회하지 않고, 끝난 워크트리만 치운다", async () => {
    const rows: Row[] = []
    for (let i = 0; i < 7; i++) {
      const path = worktree(`busy-${i}`)
      rows.push(liveRow(path, `ctx_b${i}`, `term_b${i}`))
      fx.terminals.push({ handle: `term_b${i}`, worktreePath: path })
    }
    const merged = worktree("done-1")
    squashMerge("done-1", merged)
    rows.push({ dispatchId: "ctx_d", dispatchStatus: "completed", workerState: "succeeded", resource: { worktreeId: `x::${merged}` } })
    fx.workers = rows
    fx.allWorkers = rows
    const out = await runSweep(["--run", "run_x", "--apply"])
    for (let i = 0; i < 7; i++) {
      has(out, `건너뜀 ${fx.wts}/busy-${i}: 살아 있는 worker ctx_b${i}. 근거: 살아 있는 dispatch ctx_b${i}`)
      assert.deepEqual(sweepCalls(`--head busy-${i}`), [])
    }
    assert.deepEqual(sweepCalls("--base busy-"), [])
    gone(merged, out)
  })
})

describe("끝난 worker 의 남은 프로세스와 PR 없는 워크트리 (사례 8)", () => {
  test("failed dispatch 이고 PR 이 MERGED 면 --kill-holders 가 남은 실험 서버를 끈다", async () => {
    const path = worktree("bfcache-online")
    squashMerge("bfcache-online", path)
    fx.workers = [{ dispatchId: "ctx_f", dispatchStatus: "failed", workerState: "failed", resource: { worktreeId: `x::${path}` } }]
    fx.processes = [{ pid: 900_000_801, ppid: 1, cwd: path, command: "node lab-server.js" }]
    const out = await runSweep(["--run", "run_x", "--kill-holders", "--apply"])
    has(out, "TERM 를 보낸다: 900000801 node")
    gone(path, out)
  })

  test("PR 이 없고 main 에 없는 커밋이 0 이면 빈 셸 터미널 둘을 닫고 치운다", async () => {
    const path = worktree("server-economy-followups", { commits: 0 })
    fx.workers = [{ dispatchId: "ctx_e", dispatchStatus: "completed", workerState: "succeeded", agentTerminalHandle: "term_gone", resource: { worktreeId: `x::${path}` } }]
    fx.terminals = [
      { handle: "term_sh1", worktreePath: path },
      { handle: "term_sh2", worktreePath: path },
    ]
    fx.processes = [
      { pid: 811, ppid: 1, cwd: path, command: "-/bin/zsh -l", terminal: "term_sh1" },
      { pid: 812, ppid: 1, cwd: path, command: "-/bin/zsh -l", terminal: "term_sh2" },
    ]
    const out = await runSweep(["--run", "run_x", "--apply"])
    has(out, "PR 없음, 끝난 dispatch")
    has(calls(), "orca terminal close --terminal term_sh1")
    has(calls(), "orca terminal close --terminal term_sh2")
    gone(path, out)
    assert.ok(!branches().has("server-economy-followups"))
  })

  test("PR 이 없어도 끝난 worker 의 터미널 화면이 작업 중이면 남긴다", async () => {
    const path = worktree("meas-busy", { commits: 0, push: false })
    fx.workers = [{ dispatchId: "ctx_m", dispatchStatus: "completed", workerState: "succeeded", agentTerminalHandle: "term_m", resource: { worktreeId: `x::${path}`, terminalHandle: "term_m" } }]
    fx.terminals = [{ handle: "term_m", worktreePath: path }]
    fx.screens = { term_m: WORKING }
    const out = await runSweep(["--run", "run_x", "--apply"])
    exists(path, out)
    has(out, "치우지 않는 이유: dispatch ctx_m 가 completed 지만 화면이 작업 중이다")
    lacks(calls(), "terminal close")
  })

  // 화면을 그리지 못한 답을 버리면 작업 중이던 마지막 줄도 사라져 아직 일하는 worker 의 워크트리를 지운다
  for (const source of ["stream", "screen-unavailable"])
    test(`PR 이 없어도 화면 대신 온 지나간 출력(${source})이 작업 중이면 남긴다`, async () => {
      const path = worktree(`meas-${source}`, { commits: 0, push: false })
      fx.workers = [{ dispatchId: "ctx_m", dispatchStatus: "completed", workerState: "succeeded", agentTerminalHandle: "term_m", resource: { worktreeId: `x::${path}`, terminalHandle: "term_m" } }]
      fx.terminals = [{ handle: "term_m", worktreePath: path }]
      fx.screens = { term_m: WORKING }
      fx.screenSources = { term_m: source }
      const out = await runSweep(["--run", "run_x", "--apply"])
      exists(path, out)
      has(out, "치우지 않는 이유: dispatch ctx_m 가 completed 지만 화면이 작업 중이다")
      lacks(calls(), "terminal close")
    })
})

describe("user_takeover 로 표시된 살아 있는 worker (사례 9)", () => {
  test("화면이 작업 중이면 일하는 중으로 건너뛰고 근거를 남긴다", async () => {
    const path = worktree("takeover-busy")
    const row = liveRow(path, "ctx_t", "term_t", { ownershipState: "user_owned", retainedReason: "user_takeover" })
    fx.workers = [row]
    fx.allWorkers = [row]
    fx.terminals = [{ handle: "term_t", worktreePath: path }]
    fx.screens = { term_t: WORKING }
    const out = await runSweep(["--run", "run_x", "--apply"])
    exists(path, out)
    has(out, "살아 있는 worker ctx_t. 근거: user_takeover 표시지만 화면이 작업 중이다(ctx_t, term_t)")
    has(calls(), "orca terminal read --terminal term_t --screen")
    lacks(calls(), '"head":"takeover-busy"')
    lacks(calls(), 'headRefName: "takeover-busy"')
  })

  // 사용자 보유로 알리면 사람이 일하는 worker 의 터미널을 닫을 수 있다
  test("화면 대신 온 지나간 출력이 작업 중이어도 사용자 보유 터미널이라 하지 않고 일하는 중으로 건너뛴다", async () => {
    const path = worktree("takeover-stream")
    const row = liveRow(path, "ctx_s", "term_s", { ownershipState: "user_owned", retainedReason: "user_takeover" })
    fx.workers = [row]
    fx.allWorkers = [row]
    fx.terminals = [{ handle: "term_s", worktreePath: path }]
    fx.screens = { term_s: WORKING }
    fx.screenSources = { term_s: "stream" }
    const out = await runSweep(["--run", "run_x", "--apply"])
    exists(path, out)
    has(out, "살아 있는 worker ctx_s. 근거: user_takeover 표시지만 화면이 작업 중이다(ctx_s, term_s)")
    lacks(out, "사용자 보유 터미널")
  })

  test("화면이 작업 중이 아니면 사용자 보유 터미널로 남긴다", async () => {
    const path = worktree("takeover-idle")
    const row = liveRow(path, "ctx_u", "term_u", { ownershipState: "user_owned", retainedReason: "user_takeover" })
    fx.workers = [row]
    fx.allWorkers = [row]
    fx.terminals = [{ handle: "term_u", worktreePath: path }]
    fx.screens = { term_u: IDLE }
    const out = await runSweep(["--run", "run_x", "--apply"])
    exists(path, out)
    has(out, `남김: 사용자 보유 터미널 (${path}). 근거: 사용자가 넘겨받은 터미널(ctx_u user_takeover, 화면 term_u idle)`)
  })
})

describe("독립 검증 기록의 보존 기한", () => {
  function record(branch: string, events: VerificationEvent[], days = 31): string {
    const file = putRecord(join(fx.repo, ".orch"), branch, events)
    const at = new Date(Date.now() - days * 86_400_000)
    utimesSync(file, at, at)
    return file
  }
  const trash = () => join(fx.tmp, "trash")
  const sweep = () => runSweep(["--apply", "--trash", trash()])

  test("머지를 확인한 PR 의 기록만 30일 뒤 휴지통으로 옮긴다", async () => {
    fx.prViews = { "41": { state: "MERGED" }, "42": { state: "CLOSED" }, "43": { state: "OPEN" } }
    const ended = record("feat/ended", [request(41), merge(41, "done")])
    const stay = [
      record("feat/recent", [request(41)], 29),
      record("feat/closed", [request(42)]),
      record("feat/open", [request(41), request(43, "r2")]),
      // PR 에 연결하지 못한 사건은 다음 PR 의 검증일 수 있다
      record("feat/unlinked", [request(41), request(null, "r2")]),
    ]
    const out = await sweep()
    gone(ended, out)
    exists(join(trash(), "state/verifications", ended.split("/").at(-1)!), out)
    for (const file of stay) exists(file, out)
  })

  test("머지 기록만 있으면 state_days 를, 검증 사건이 하나라도 있으면 30일을 따른다", async () => {
    fx.prViews = { "41": { state: "MERGED" }, "42": { state: "CLOSED" } }
    const merged = [merge(41, "attempt"), merge(41, "done")]
    const ended = record("feat/merge-only", merged, 4)
    const verified: VerificationEvent[][] = [[request(41)], [assign(41)], [pass(41, "a".repeat(40))], [stopped(41)], [cancel(41)]]
    const stay = [
      record("feat/merge-recent", merged, 2),
      record("feat/merge-closed", [merge(42, "failed")], 4),
      ...verified.map((events, i) => record(`feat/verified-${i}`, [...events, ...merged], 29)),
    ]
    const out = await sweep()
    gone(ended, out)
    for (const file of stay) exists(file, out)
  })

  test("state_days 를 늘리면 머지 기록도 그만큼 남긴다", async () => {
    fx.prViews = { "41": { state: "MERGED" } }
    const kept = record("feat/merge-only", [merge(41, "done")], 4)
    writeFileSync(join(fx.repo, ".orch/config.json"), JSON.stringify({ cleanup: { state_days: 5 } }))
    exists(kept, await sweep())
  })

  test("PR 상태는 40개마다 한 번에 묻고, 묶음 조회가 실패해도 PR 마다 다시 묻지 않는다", async () => {
    const numbers = Array.from({ length: 90 }, (_, i) => 101 + i)
    fx.prViews = Object.fromEntries(numbers.map((n) => [String(n), { state: "MERGED" }]))
    const files = numbers.map((n) => record(`feat/n${n}`, [merge(n, "done")], 4))
    fx.ghFailOn = ["pullRequest(number:"]
    const failed = await sweep()
    for (const file of files) exists(file, failed)
    assert.deepEqual([sweepCalls("pulls.byNumbers").length, sweepCalls("pulls.viewJson").length], [3, 0])
    fx.ghFailOn = []
    const out = await sweep()
    for (const file of files) gone(file, out)
    assert.equal(sweepCalls("pulls.byNumbers").length, 6)
  })

  test("기록이 깨졌거나 PR 조회가 실패하면 남긴다", async () => {
    fx.prViews = { "41": { state: "MERGED" } }
    const broken = record("feat/broken", [])
    writeFileSync(broken, "{")
    const old = new Date(Date.now() - 31 * 86_400_000)
    utimesSync(broken, old, old)
    exists(broken, await sweep())
    const unknown = record("feat/unknown", [request(49)])
    exists(unknown, await sweep())
  })

  test("적용하지 않으면 옮길 기록만 보여 준다", async () => {
    fx.prViews = { "41": { state: "MERGED" } }
    const ended = record("feat/ended", [request(41)])
    const out = await runSweep(["--trash", trash()])
    has(out, `보존 기한이 지난 파일을 휴지통으로 옮길 것 ${ended}`)
    exists(ended, out)
  })
})
