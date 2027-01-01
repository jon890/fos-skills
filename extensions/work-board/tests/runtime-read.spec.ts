import assert from "node:assert/strict"
import { test } from "node:test"
import { readFileSync, globSync } from "node:fs"
import { fileURLToPath } from "node:url"
import { importedFiles } from "../../../scripts/test-runner/test-select.ts"
import { blockedWork, directActions, userDecision } from "../../../modules/work-board/attention.ts"
import { STUCK_MS } from "../../../skills/orch/scripts/core/stuck-prs.ts"
import { readBoardQuestions } from "../../../skills/orch/scripts/lib/board-queries/board-questions.ts"
import { statusLine } from "../hooks/register.js"
import { byKey, liveRun, openItem, paneHarness, textOf, workerRow } from "./pane-harness.ts"

test("웹 조회가 간접 경로로도 창 훅을 불러오지 않는다", () => {
  const root = new URL("../../../", import.meta.url)
  const files = new Set(globSync("{modules,skills/orch,extensions/work-board}/**/*.{ts,js}", { cwd: fileURLToPath(root) }))
  const source = "skills/orch/scripts/dashboard/board-data/source.ts"
  const graph = importedFiles([source], files, (file) => readFileSync(new URL(file, root), "utf8"))
  assert.ok(graph.has("modules/work-board/pulls.ts"))
  assert.deepEqual(
    [...graph].filter((file) => file.startsWith("extensions/work-board/hooks/")),
    [],
  )
})

test("창과 공통 조회가 같은 재전송을 묶고 내부 질문은 답 대기 판정에만 쓴다", async () => {
  const workers = [workerRow("one", "first"), workerRow("two", "second")]
  const rows = [
    ["one", "결정: 이전"],
    ["one", "결정:\r\n  배송 기한\n첫 줄\n둘째 줄"],
    ["two", "내부 확인"],
  ].map(([id, body], index) => ({ body, id: String(index + 1), type: "question", from_handle: "dispatch:" + id, run_id: "run_1", to_handle: "run:run_1" }))
  const run = async (argv: string[]) => JSON.stringify({ messages: argv.includes("check") ? rows : [] })
  const shared = await readBoardQuestions(
    run,
    "run_1",
    workers.map((w) => ({ id: w.dispatchId, terminal: w.agentTerminalHandle })),
  )
  assert.equal(shared.questions[0].repeats, 1)
  assert.deepEqual(shared.askingDispatches, ["one", "two"])
  const item = { id: "job", title: "테스트 작업", status: "doing", details: ["1. 준비"], workers: [{ worktree: "second", role: "impl", dispatch: "two", status: "working", "feature-steps": "1" }] }
  const live = liveRun({ workers })
  const pane = await paneHarness({
    visible: true,
    files: { "/repo/board.json": JSON.stringify({ items: [item] }), "/repo/approvals.json": JSON.stringify({ entries: [] }) },
    run: async (args) => (args.includes("check") || args.includes("inbox") ? { stdout: await run(args) } : live(args)),
  })
  await pane.start()
  byKey(await pane.render(), "decide-open")!.props.onPress()
  const tree = await openItem(pane, "job")
  assert.match(textOf(tree), /답 기다림/)
  assert.doesNotMatch(textOf(tree), /내부 확인|첫 줄|둘째 줄|이전/)
  assert.equal(byKey(tree, "q-3"), undefined)
  assert.match(textOf(byKey(tree, "live-decide")), /결정 필요  1/)
  assert.match(textOf(byKey(tree, "q-2")), /배송 기한/)
  assert.equal(userDecision("결정: 기한\n만료: 2026-01-01T00:00:00Z", Date.UTC(2026, 0, 1)), null)
})

test("직접 할 일은 같은 단계의 승인만 빼고 막힘은 기준 시각부터 PR과 클라우드를 한 번만 센다", () => {
  const items = ["a", "b", "c"].map((id) => ({ id, status: "doing", details: ["1. [ask] 확인", "2. [ask] 다음"] }))
  assert.deepEqual(
    directActions(items, [
      { item: "a", step: 1 },
      { item: "b", step: 2 },
    ]).map((row) => row.item.id),
    ["b", "c"],
  )
  const at = Date.UTC(2026, 0, 1)
  const prs = [{ number: 3, movedAt: at }, { number: 4 }]
  const clouds = { sessions: [{ pr: 3, state: "overdue", lateSince: new Date(at).toISOString() }] }
  const read = (now) => blockedWork(prs, clouds, () => "fail", now)
  assert.deepEqual(read(at + STUCK_MS - 1).lines, ["", ""])
  assert.deepEqual(read(at + STUCK_MS).lines, ["막힌 PR 1개, 가장 오래된 것 1시간", ""])
})

test("질문 조회가 불완전하면 활동을 추정하지 않고 확인한 입력 대기는 보존한다", async () => {
  const { observedWorkers } = await import("../../../modules/work-board/workers.ts")
  const active = { host: "local", terminal: "worker", activity: "working" }
  const waiting = { ...active, activity: "needs-input" }
  assert.deepEqual(
    observedWorkers([active, waiting], false).map((row) => row.activity),
    [undefined, "needs-input"],
  )
  assert.deepEqual(
    observedWorkers([active, { ...active, host: "" }], true).map((row) => row.activity),
    ["working", undefined],
  )
  assert.equal(active.activity, "working")
})

test("창이 수동 결정에서 참고와 끝낸 줄을 빼고 승인 카드가 다루는 줄을 다시 세지 않는다", async () => {
  const item = { id: "choice", status: "decide", title: "취소 정책", details: ["참고: 배경", "✓ 답한 결정", "취소 기한 선택", "대상 선택"] }
  const card = { id: "decision-choice", version: 1, kind: "command", item: item.id, run: "run_1", state: "open", title: "취소 기한 선택", createdAt: "2026-11-20T00:00:00Z" }
  const pane = await paneHarness({
    visible: true,
    files: { "/repo/board.json": JSON.stringify({ items: [item] }), "/repo/approvals.json": JSON.stringify({ entries: [card] }) },
    run: (args) => (args.includes("check") ? { stdout: JSON.stringify({ messages: [] }) } : liveRun({})(args)),
  })
  await pane.start()
  byKey(await pane.render(), "decide-open")!.props.onPress()
  const tree = await pane.render()
  const decisions = textOf(byKey(tree, "live-decide"))
  assert.match(statusLine([item], { openApprovals: [card] }), /결정 필요 1/)
  assert.match(decisions, /결정 필요  1/)
  assert.match(decisions, /대상 선택/)
  assert.doesNotMatch(decisions, /배경|답한 결정|취소 기한 선택/)
  assert.match(textOf(byKey(tree, "approvals")), /취소 기한 선택/)
})

for (const hasCard of [true, false]) {
  test(`승인 카드가 ${hasCard ? "있어도" : "없어도"} 결정과 진행 중 항목의 접기 전후 진행률은 원래 단계 기준이다`, async () => {
    const item = { id: "choice", status: "decide", title: "취소 정책", details: ["✓ 1. 조사", "2. 기한 선택", "3. 대상 선택"] }
    const job = { id: "job", status: "doing", title: "작업", details: ["✓ 1. 조사", "2. 구현", "3. 검사"] }
    const card = { id: "decision-choice", version: 1, kind: "command", item: item.id, step: 2, run: "run_1", state: "open", title: "2. 기한 선택", createdAt: "2026-11-20T00:00:00Z" }
    const pane = await paneHarness({
      visible: true,
      files: { "/repo/board.json": JSON.stringify({ items: [item, job] }), "/repo/approvals.json": JSON.stringify({ entries: hasCard ? [card] : [] }) },
      run: (args) => (args.includes("check") ? { stdout: JSON.stringify({ messages: [] }) } : liveRun({})(args)),
    })
    await pane.start()
    byKey(await pane.render(), "decide-open")!.props.onPress()
    for (const tree of [await pane.render(), await openItem(pane, "job"), await openItem(pane, "job")]) {
      const decisions = textOf(byKey(tree, "live-decide")).replaceAll("\u00a0", " ")
      assert.match(decisions, /1\/3/)
      assert.match(decisions, /끝낸 단계 1개/)
      assert.match(decisions, /남은 단계 1개/)
      assert.match(decisions, hasCard ? /결정 필요  1.*대상 선택/ : /결정 필요  2.*기한 선택/)
      assert.equal(textOf(tree).split("기한 선택").length - 1, 1)
      assert.match(textOf(byKey(tree, "item-job")), /1\/3/)
    }
  })
}
