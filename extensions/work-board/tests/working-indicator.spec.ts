import assert from "node:assert/strict"
import { test } from "node:test"
import { answeringDispatches, boardActivity } from "../../../modules/work-board/activity.ts"
import { readBoardTerminals } from "../../../skills/orch/scripts/lib/board-queries/board-terminal-list.ts"
import { readBoardWorkers } from "../../../skills/orch/scripts/lib/board-queries/board-worker-list.ts"

const now = Date.parse("2026-12-08T01:30:00Z")
const steps = [
  { number: 1, state: "done", counted: true },
  { number: 2, state: "now", counted: true },
  { number: 3, state: "todo", counted: true },
  { number: 4, state: "todo", counted: false },
]
const worker = (id: string) => ({ id, worktree: "tree-" + id, host: "local", terminal: "term_" + id, activity: "working" })

const row = (id: string, properties = {}) => ({
  status: "working",
  worktree: "tree-" + id,
  dispatch: id,
  at: "2026-12-08T01:00:00Z",
  ...properties,
})

const terminal = (id: string) => ({ host: "local", handle: "term_" + id, lastOutputAt: now - 180_000 })
const workers = [worker("a"), worker("b")]
const terminals = [terminal("a"), terminal("b")]
const input = { workers, terminals, answering: new Set<string>(), gateWaits: new Set<string>(), now }

test("살아 있는 최신 관측에서만 Orca의 작업 중과 사람 입력 상태를 읽는다", async () => {
  const live = { evidence: { liveStatus: "fresh" }, liveness: { verdict: "live" } }
  const stale = { ...live, evidence: { liveStatus: "stale" } }
  const ended = { ...live, liveness: { verdict: "exited" } }
  const rows = [
    ["working", live],
    ["done", live],
    ["working", stale],
    ["working", ended],
    ["permission", live],
  ].map(([activity, projection], dispatchId) => ({
    dispatchId: String(dispatchId),
    workerState: "ready",
    dispatchStatus: "dispatched",
    projection: { ...(projection as object), stage: { activity }, host: { id: "local" } },
  }))
  const values = await readBoardWorkers("r", async () => JSON.stringify({ ok: true, result: { workers: rows } }))
  assert.deepEqual(
    values.map((value) => value.activity),
    ["working", "done", undefined, undefined, "permission"],
  )
})

test("같은 핸들을 호스트별로 대조하고 목록 하나가 실패해도 다른 터미널과 시각을 읽는다", async () => {
  const calls: string[] = []
  const found = await readBoardTerminals([...workers, { ...workers[0], host: "remote" }, { ...workers[0], host: undefined }], async (argv) => {
    const host = argv[argv.indexOf("--environment") + 1]
    calls.push(host)
    if (host === "remote") throw new Error("연결이 닫혔다")
    return JSON.stringify({
      ok: true,
      result: {
        terminals: [
          { handle: "term_a", executionHostId: "remote", connected: true, orphaned: false, lastOutputAt: now },
          { handle: "term_a", executionHostId: "local", connected: true, orphaned: false, lastOutputAt: terminal("a").lastOutputAt },
          { handle: "term_b", executionHostId: "local", connected: true, orphaned: true, lastOutputAt: now },
        ],
      },
    })
  })
  assert.deepEqual(calls, ["local", "remote"])
  assert.deepEqual(found, [terminal("a")])
})

test("저장된 실제 단계 번호로 두 줄을 동시에 표시하고 완료된 단계는 건너뛴다", () => {
  const rows = [row("a", { "feature-steps": "1,2" }), row("b", { "todo-steps": "1=3,2=4" })]
  const view = boardActivity(rows, steps, input)
  assert.equal(view.active, true)
  assert.deepEqual(
    [...view.steps].map(([index, one]) => [index, one.terminal]),
    [
      [1, terminal("a")],
      [2, terminal("b")],
    ],
  )
  assert.equal(view.workers.get(rows[0])?.relativeTime, "3분 전")
})

test("실제 단계가 둘로 갈리면 제목에만 표시하고 두 워커가 같은 단계에서 일하면 단추를 숨긴다", () => {
  const ambiguous = row("a", { "feature-steps": "2,3" })
  const one = boardActivity([ambiguous], steps, input)
  assert.equal(one.active, true)
  assert.equal(one.steps.size, 0)
  const both = boardActivity([row("a", { "feature-steps": "2" }), row("b", { "feature-steps": "2" })], steps, input)
  assert.deepEqual(both.steps.get(1), { working: true, answering: false, terminal: undefined })
})

test("새 배정과 같은 워크트리를 써도 옛 dispatch에는 활동과 전환 단추가 생기지 않는다", () => {
  const rows = [row("old", { worktree: workers[0].worktree }), row("a", { status: "done" }), row("a", { status: "lost" })]
  assert.equal(boardActivity(rows, steps, input).workers.size, 0)
  const legacy = row("a", { dispatch: null, at: "2026-12-08T01:29:00Z" })
  const view = boardActivity([legacy], steps, input)
  assert.equal(view.workers.get(legacy)?.terminal?.handle, "term_a")
  assert.equal(view.workers.get(legacy)?.relativeTime, "")
  assert.equal(boardActivity([legacy], steps, { ...input, workers: [workers[0], { ...workers[0], id: "new" }] }).workers.size, 0)
})

test("같은 Run의 열린 결정과 Gate 대기가 해제되면 현재 활동을 다시 계산한다", () => {
  const rows = [row("a", { "feature-steps": "2" }), row("b", { "feature-steps": "3" })]
  const questions = new Map([
    ["q1", "a"],
    ["q2", "b"],
  ])
  const answering = answeringDispatches(
    "r",
    questions,
    [],
    [
      { id: "decision-q1", run: "r" },
      { id: "decision-q2", run: "other" },
    ],
  )
  const waiting = boardActivity(rows, steps, { ...input, answering, gateWaits: new Set(["term_b"]) })
  assert.equal(waiting.active, false)
  assert.deepEqual(waiting.steps.get(1), { working: false, answering: true, terminal: undefined })
  assert.equal(waiting.workers.get(rows[0])?.terminal?.handle, "term_a")
  assert.equal(waiting.workers.get(rows[0])?.relativeTime, "3분 전")
  assert.equal(boardActivity(rows, steps, input).active, true)
  const noQuestions = boardActivity(rows, steps, { ...input, answering: null })
  assert.equal(noQuestions.active, false)
  assert.equal(noQuestions.workers.get(rows[0])?.terminal?.handle, "term_a")
  const noTerminals = boardActivity(rows, steps, { ...input, terminals: [] })
  assert.equal(noTerminals.active, true)
  assert.equal(noTerminals.steps.get(1)?.terminal, undefined)
})

test("워커가 없어도 차례 PR의 항목 제목과 지정한 머지 단계가 작업 중으로 보인다", () => {
  const item = { pr: "#41", stages: "pr=1,merge=3" }
  const queue = { item, activePrs: [41] }
  const noWorkerData = { ...input, workers: [], answering: null }
  const view = boardActivity([], steps, noWorkerData, queue)
  assert.equal(view.active, true)
  assert.deepEqual([...view.steps], [[2, { working: true, answering: false, terminal: undefined }]])
  assert.equal(boardActivity([], steps, noWorkerData, { ...queue, activePrs: [] }).active, false)
  assert.equal(boardActivity([], steps, noWorkerData, { ...queue, activePrs: [42] }).active, false)
})

test("끝난 후속 워커의 PR도 자기 머지 단계에 붙고 앞 PR은 항목의 머지 단계에 붙는다", () => {
  const item = { pr: "#41, #42", stages: "merge=2" }
  const follow = row("a", { status: "done", pr: 42, stages: "merge=3" })
  for (const [pr, index] of [
    [41, 1],
    [42, 2],
  ]) {
    const view = boardActivity([follow], steps, input, { item, activePrs: [pr] })
    assert.equal(view.active, true)
    assert.deepEqual([...view.steps.keys()], [index])
  }
  const view = boardActivity([follow], steps, input, { item: {}, activePrs: [42] })
  assert.deepEqual([...view.steps.keys()], [2])
})

test("머지 단계가 완료됐거나 현재 PR의 단계를 특정할 수 없으면 제목만 표시한다", () => {
  const follow = row("a", { status: "done", pr: 42, stages: "merge=3" })
  const other = row("b", { status: "done", pr: 42, stages: "merge=2" })
  const cases = [
    { item: { pr: 42, stages: "merge=1" }, rows: [] },
    { item: { pr: 42, stages: "pr=2" }, rows: [] },
    { item: { pr: 42, stages: "merge=4" }, rows: [] },
    { item: { pr: "41, #42", stages: "merge=2" }, rows: [] },
    { item: {}, rows: [follow, other] },
  ]
  for (const { item, rows } of cases) {
    const view = boardActivity(rows, steps, input, { item, activePrs: [42] })
    assert.equal(view.active, true)
    assert.equal(view.steps.size, 0)
  }
})

test("큐와 워커가 같은 단계에 있으면 단계 단추만 숨기고 다른 단계의 답 기다림은 유지한다", () => {
  const rows = [row("a", { "feature-steps": "2" }), row("b", { "feature-steps": "3" })]
  const view = boardActivity(
    rows,
    steps,
    { ...input, answering: new Set(["b"]) },
    {
      item: { pr: 41, stages: "merge=2" },
      activePrs: [41],
    },
  )
  assert.deepEqual(view.steps.get(1), { working: true, answering: false, terminal: undefined })
  assert.deepEqual(view.steps.get(2), { working: false, answering: true, terminal: undefined })
  assert.equal(view.workers.get(rows[0])?.terminal?.handle, "term_a")
  assert.equal(view.workers.get(rows[1])?.terminal?.handle, "term_b")
})
