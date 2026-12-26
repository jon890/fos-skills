// lib/worker/worker-state.ts 의 판정 갈래를 본다. 조회 없이 행, PR, 앞선 커밋 수, 화면 상태만 넘긴다.

import assert from "node:assert/strict"
import { describe, test } from "node:test"
import { withRun } from "../proc.ts"
import { heldDispatch, heldDispatches, heldSince, isFinished, isLive, judge, readScreens, screenHandles, unsuccessfulEnd } from "./worker-state.ts"
import type { ScreenState } from "../../core/screen.ts"

type Row = Record<string, unknown>

function row(over: Row = {}, resource: Row = {}): Row {
  return {
    dispatchId: "ctx_a",
    dispatchStatus: "completed",
    workerState: "succeeded",
    agentTerminalHandle: "term_a",
    ...over,
    resource: { terminalHandle: "term_a", ownershipState: "owned", ...resource },
  }
}

const takeover = { ownershipState: "user_owned", retainedReason: "user_takeover" }
const screens = (state: ScreenState) => new Map<unknown, ScreenState>([["term_a", state]])

describe("행의 분류", () => {
  test("살아 있는 dispatch 와 끝난 dispatch 를 구분한다", () => {
    assert.ok(isLive(row({ dispatchStatus: "dispatched", workerState: "ready" })))
    assert.ok(isLive(row({ workerState: "working" })))
    assert.ok(!isLive(row({ dispatchStatus: "dispatched", workerState: "abandoned" })))
    for (const status of ["completed", "failed", "canceled"]) assert.ok(isFinished(row({ dispatchStatus: status, workerState: "fenced" })))
    assert.ok(isFinished(row({ dispatchStatus: "dispatched", workerState: "stopped", terminalState: "released" })))
    assert.ok(!isFinished(row({ dispatchStatus: "dispatched", workerState: "stopped" })))
  })

  test("worker 상태가 아직 비어 있어도 배정이 진행 중이면 살아 있는 것으로 본다", () => {
    for (const status of ["pending", "dispatched", "running"]) {
      assert.ok(isLive(row({ dispatchStatus: status, workerState: null })), status)
      assert.ok(!isFinished(row({ dispatchStatus: status, workerState: null })), status)
    }
  })

  test("배정이 끝났다고 적혔어도 worker 가 일하는 중이면 끝난 것으로 보지 않는다", () => {
    for (const status of ["completed", "failed", "canceled"]) {
      for (const worker of ["working", "ready"]) assert.ok(!isFinished(row({ dispatchStatus: status, workerState: worker })), `${status}/${worker}`)
    }
    assert.ok(!isFinished(row({ dispatchStatus: "dispatched", workerState: "ready", terminalState: "released" })))
  })

  test("배정 상태와 worker 상태 가운데 하나만 끝났다고 적혀도 끝난 것으로 본다", () => {
    for (const status of ["completed", "failed", "canceled"]) assert.ok(isFinished(row({ dispatchStatus: status, workerState: null })), status)
    for (const worker of ["succeeded", "fenced"]) assert.ok(isFinished(row({ dispatchStatus: null, workerState: worker })), worker)
  })

  test("worker 가 실패로 사라진 진행 중 배정은 살아 있지도 끝나지도 않은 것으로 본다", () => {
    const gone = row({ dispatchStatus: "dispatched", workerState: "failed" })
    assert.deepEqual([isLive(gone), isFinished(gone)], [false, false])
  })

  test("터미널을 반납한 배정은 어느 칸에 적혔든 살아 있지 않고 끝난 것으로 본다", () => {
    for (const released of [
      row({ dispatchStatus: "dispatched", workerState: null, terminalState: "released" }),
      row({ dispatchStatus: "dispatched", workerState: null }, { releaseState: "released" }),
    ])
      assert.deepEqual([isLive(released), isFinished(released)], [false, true])
  })
})

describe("judge", () => {
  test("행이 없으면 판정하지 못한다", () => {
    assert.deepEqual(judge({ rows: [] }), { state: "unknown", reason: "그 경로의 dispatch 를 모른다" })
  })

  test("살아 있는 dispatch 는 PR 을 보지 않아도 일하는 중이다", () => {
    const verdict = judge({ rows: [row({ dispatchStatus: "running", workerState: "working" })] })
    assert.equal(verdict.state, "working")
    assert.match(verdict.reason, /살아 있는 dispatch ctx_a/)
  })

  test("user_takeover 표시라도 화면이 작업 중이면 일하는 중이고 근거를 남긴다", () => {
    for (const state of ["working", "permission"] as const) {
      const verdict = judge({ rows: [row({ dispatchStatus: "dispatched", workerState: "ready" }, takeover)], screens: screens(state) })
      assert.equal(verdict.state, "working")
      assert.match(verdict.reason, /user_takeover 표시지만 화면이 작업 중이다\(ctx_a, term_a\)/)
    }
  })

  test("user_takeover 표시이고 화면이 작업 중이 아니면 사용자가 넘겨받았다", () => {
    const live = row({ dispatchStatus: "dispatched", workerState: "ready" }, takeover)
    assert.equal(judge({ rows: [live], screens: screens("idle") }).state, "taken_over")
    const unread = judge({ rows: [live] })
    assert.equal(unread.state, "taken_over")
    assert.match(unread.reason, /화면 못 읽음/)
  })

  test("코디네이터 것으로 확인한 터미널은 소유 표시를 보지 않는다", () => {
    const live = row({ dispatchStatus: "dispatched", workerState: "ready" }, takeover)
    assert.equal(judge({ rows: [live], own: new Set(["term_a"]) }).state, "working")
  })

  test("끝난 dispatch 의 터미널을 사용자가 넘겨받았으면 PR 이 MERGED 여도 넘겨받음이다", () => {
    const verdict = judge({ rows: [row({}, takeover)], pr: { state: "MERGED", number: 7 }, screens: screens("idle") })
    assert.equal(verdict.state, "taken_over")
  })

  test("터미널이 없으면(화면이 없으면) 옛 소유 표시로 붙잡지 않는다", () => {
    assert.equal(judge({ rows: [row({}, takeover)], pr: { state: "MERGED" } }).state, "done")
  })

  test("행의 두 터미널 가운데 하나만 확인됐어도 그 터미널로 판정한다", () => {
    // 터미널을 다시 만들면 두 칸의 handle 이 다르다
    for (const [agentTerminalHandle, terminalHandle] of [
      ["term_a", "term_b"],
      ["term_b", "term_a"],
    ]) {
      const label = `${agentTerminalHandle}/${terminalHandle}`
      const live = row({ dispatchStatus: "dispatched", workerState: "ready", agentTerminalHandle }, { ...takeover, terminalHandle })
      assert.equal(judge({ rows: [live], own: new Set(["term_a"]) }).state, "working", label)
      assert.equal(judge({ rows: [live], screens: screens("working") }).state, "working", label)
      const ended = row({ agentTerminalHandle }, { ...takeover, terminalHandle })
      assert.equal(judge({ rows: [ended], pr: { state: "MERGED" }, screens: screens("idle") }).state, "taken_over", label)
      assert.deepEqual(screenHandles([ended], new Set(), new Set(["term_a"])), ["term_a"], label)
    }
  })

  test("끝난 dispatch 라도 화면이 작업 중이면 일하는 중이다", () => {
    const verdict = judge({ rows: [row({ dispatchStatus: "failed", workerState: "failed" })], pr: "none", ahead: 0, screens: screens("working") })
    assert.equal(verdict.state, "working")
    assert.match(verdict.reason, /failed 지만 화면이 작업 중이다/)
  })

  test("끊긴 dispatch 는 판정하지 못한다", () => {
    const verdict = judge({ rows: [row({ dispatchStatus: "dispatched", workerState: "abandoned" })], pr: { state: "MERGED" } })
    assert.deepEqual(verdict, { state: "unknown", reason: "끝나지 않은 dispatch ctx_a" })
  })

  test("completed, failed, released dispatch 이고 PR 이 MERGED 면 끝났다", () => {
    const rows = [
      row({ dispatchStatus: "completed" }),
      row({ dispatchStatus: "failed", workerState: "failed" }),
      row({ dispatchStatus: "dispatched", workerState: "stopped", terminalState: "released" }),
    ]
    for (const r of rows) {
      const verdict = judge({ rows: [r], pr: { state: "MERGED", number: 3 } })
      assert.equal(verdict.state, "done", JSON.stringify(r))
      assert.match(verdict.reason, /PR #3 MERGED/)
    }
  })

  test("끝난 dispatch 이고 PR 이 없고 앞선 커밋이 0 이면 끝났다", () => {
    assert.equal(judge({ rows: [row({ dispatchStatus: "failed", workerState: "failed" })], pr: "none", ahead: 0 }).state, "done")
  })

  test("PR 과 앞선 커밋에 따라 끝남이 아니다", () => {
    const r = [row()]
    const cases: [Parameters<typeof judge>[0], string, RegExp][] = [
      [{ rows: r }, "unknown", /PR 을 보지 않았다/],
      [{ rows: r, pr: "error" }, "unknown", /PR 조회 실패/],
      [{ rows: r, pr: { state: "OPEN", number: 4 } }, "working", /PR #4 이 열려 있어/],
      [{ rows: r, pr: { state: "CLOSED", number: 5 } }, "unknown", /PR #5 이 머지 없이 CLOSED/],
      [{ rows: r, pr: "none" }, "unknown", /앞선 커밋을 세지 않았다/],
      [{ rows: r, pr: "none", ahead: null }, "unknown", /세지 못했다/],
      [{ rows: r, pr: "none", ahead: 2 }, "unknown", /base 보다 앞선 커밋 2 개/],
    ]
    for (const [facts, state, reason] of cases) {
      const verdict = judge(facts)
      assert.equal(verdict.state, state, JSON.stringify(facts))
      assert.match(verdict.reason, reason)
    }
  })
})

describe("screenHandles", () => {
  test("살아 있는 행은 넘겨받은 것만, 끝난 행은 살아 있는 터미널만 고른다", () => {
    const rows = [
      row({ dispatchId: "ctx_1", dispatchStatus: "dispatched", workerState: "ready", agentTerminalHandle: "term_1" }, { terminalHandle: "term_1", ...takeover }),
      row({ dispatchId: "ctx_2", dispatchStatus: "dispatched", workerState: "ready", agentTerminalHandle: "term_2" }, { terminalHandle: "term_2" }),
      row({ dispatchId: "ctx_3", agentTerminalHandle: "term_3" }, { terminalHandle: "term_3" }),
      row({ dispatchId: "ctx_4", agentTerminalHandle: "term_4" }, { terminalHandle: "term_4" }),
    ]
    assert.deepEqual(screenHandles(rows), ["term_1"])
    assert.deepEqual(screenHandles(rows, new Set(), new Set(["term_3"])), ["term_1", "term_3"])
    assert.deepEqual(screenHandles(rows, new Set(["term_1"])), [])
  })
})

describe("끊긴 dispatch 고르기", () => {
  const failed = (dispatchId: string, detail: string, over: Row = {}) => row({ dispatchId, dispatchStatus: "failed", workerState: "failed", projection: { stage: { detail } }, ...over })

  test("같은 Run 에서 다시 띄운 worker 가 살아 있거나 일을 마쳤으면 앞의 끊김으로 붙잡지 않는다", () => {
    const lost = failed("ctx_old", "terminal_missing", { runId: "run_a" })
    for (const latest of [row({ dispatchId: "ctx_new", dispatchStatus: "running", workerState: "working", runId: "run_a" }), row({ dispatchId: "ctx_new", runId: "run_a" })]) {
      assert.equal(heldDispatch([latest, lost]), null)
      assert.deepEqual(heldDispatches([latest, lost]), [])
    }
  })

  test("Run 여럿에서 끊긴 worker 를 Run 마다 가장 최근 것으로 모두 낸다", () => {
    const rows = [
      failed("ctx_a2", "terminal_missing", { runId: "run_a" }),
      failed("ctx_a1", "process_exited", { runId: "run_a" }),
      row({ dispatchId: "ctx_b", runId: "run_b" }),
      failed("ctx_c", "process_exited", { runId: "run_c" }),
    ]
    assert.deepEqual(
      heldDispatches(rows).map((held) => held.dispatch),
      ["ctx_a2", "ctx_c"],
    )
  })

  test("다시 띄워 성공한 Run 의 앞선 실패는 성공하지 못한 끝으로 보지 않고, 취소도 실패와 같이 찾는다", () => {
    const again = [row({ dispatchId: "ctx_new", runId: "run_a" }), failed("ctx_old", "process_stopped", { runId: "run_a" })]
    assert.equal(unsuccessfulEnd(again), null)
    const canceled = row({ dispatchId: "ctx_c", runId: "run_b", dispatchStatus: "canceled", workerState: "stopped" })
    assert.equal(unsuccessfulEnd([...again, canceled])?.dispatch, "ctx_c")
  })

  test("끊긴 시각은 컴퓨터의 시간대와 상관없이 UTC 로 읽는다", () => {
    const zone = process.env.TZ
    process.env.TZ = "Asia/Seoul"
    try {
      assert.equal(heldSince(row({}, { releaseCompletedAt: "2026-11-20 01:02:03" })), Date.UTC(2026, 10, 20, 1, 2, 3))
    } finally {
      if (zone === undefined) delete process.env.TZ
      else process.env.TZ = zone
    }
  })

  test("반납을 마친 시각이 없거나 읽히지 않으면 반납을 요청한 시각을 쓰고, 둘 다 없으면 모른다고 한다", () => {
    const releaseRequestedAt = "2026-11-20T01:02:03Z"
    for (const releaseCompletedAt of [null, "", "모름"]) assert.equal(heldSince(row({}, { releaseCompletedAt, releaseRequestedAt })), Date.UTC(2026, 10, 20, 1, 2, 3), String(releaseCompletedAt))
    assert.equal(heldSince(row({}, { releaseCompletedAt: "모름" })), null)
  })
})

describe("readScreens", () => {
  test("읽지 못한 터미널은 담지 않고, 하나가 실패해도 나머지 화면은 읽는다", () => {
    const got = withRun(
      (argv) => {
        const handle = argv[argv.indexOf("--terminal") + 1]
        const body =
          handle === "term_gone"
            ? { ok: false, error: { code: "terminal_not_found", message: "없다" } }
            : { ok: true, result: { terminal: { source: "screen", tail: ["• Working (3s • esc to interrupt)"] } } }
        return { code: body.ok ? 0 : 1, stdout: JSON.stringify(body), stderr: "", timedOut: false }
      },
      () => readScreens(["term_gone", "term_busy"]),
    )
    assert.deepEqual([...got], [["term_busy", "working"]])
  })
})
