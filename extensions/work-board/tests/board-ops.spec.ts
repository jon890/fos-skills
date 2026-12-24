// 보드 동작 적용(modules/work-board/ops.ts)을 메모리 보드로 본다. 파일과 프로세스를 쓰지 않는다
import assert from "node:assert/strict"
import { test } from "node:test"
import { applyOp, itemFingerprint, normalizeItem, stepsOf, type Board, type BoardOp, type Item } from "../../../modules/work-board/ops.ts"
import { linesRev } from "../../../modules/work-board/item.ts"

const board = (...items: Record<string, unknown>[]): Board => {
  const made = { items: items.map((one) => ({ ...one })) as Item[] }
  for (const item of made.items) normalizeItem(item)
  return made
}
const snap = (value: Board) => JSON.stringify(value)

test("게시 거절을 반영할 때 만료 표지만 정리하고 같은 신호로 다시 쓰지 않는다", () => {
  const now = new Date("2026-12-16T00:00:00Z")
  const closedAt = now.toISOString()
  const old = { id: "old", version: 1, closedAt: "2026-12-08T00:00:00Z" }
  const retained = { id: "retained", version: 2, closedAt: "2026-12-09T00:00:00Z" }
  const b = board({ id: "a", status: "decide", next: ["1. 댓글 등록"], "approval-decline-handled": [old, retained] })
  const item = b.items[0]
  const op: BoardOp = {
    kind: "approval-decline",
    id: "a",
    approvalId: "post",
    version: 3,
    closedAt,
    itemFingerprint: itemFingerprint(item),
    step: 1,
    stepText: "1. 댓글 등록",
    closeItem: false,
    retainMs: 7 * 86_400_000,
  }
  assert.deepEqual(applyOp(op, b, now), { ok: true, changed: true, warnings: [] })
  assert.equal(item.status, "done")
  assert.deepEqual(item["approval-decline-handled"], [retained, { id: "post", version: 3, closedAt }])
  const finished = snap(b)
  assert.deepEqual(applyOp(op, b, now), { ok: true, changed: false, warnings: [] })
  assert.equal(snap(b), finished)
  const expired = applyOp(op, b, new Date(now.getTime() + op.retainMs + 1))
  assert.match(expired.ok ? "" : expired.refusal.message, /보관 기간이 지났어요/)
})

test("set 이 새 항목을 만들면 바뀜으로 알리고 보드에 항목이 생긴다", () => {
  const b = board()
  const result = applyOp({ kind: "set", id: "a", status: "doing", next: ["1. 구현"] }, b)
  assert.equal(result.ok, true)
  assert.equal(result.ok && result.changed, true)
  assert.equal(b.items[0].id, "a")
  assert.equal(b.items[0].status, "doing")
})

test("맞는 워크트리 줄이 없는 worker-set 은 바뀐 것 없음이다", () => {
  const b = board({ id: "a", status: "doing", next: ["1. 구현"], workers: [{ worktree: "w1", role: "impl", pr: null }] })
  const result = applyOp({ kind: "worker-set", id: "a", worktree: "other", pr: "5" }, b)
  assert.deepEqual(result, { ok: true, changed: false, warnings: [] })
})

test("이미 끝낸 단계의 step 도 지금처럼 바뀜으로 알려 저장과 updatedAt 이 같다", () => {
  const b = board({ id: "a", status: "doing", next: [{ text: "1. 구현", done: true }, "2. 머지"] })
  const result = applyOp({ kind: "step", id: "a", number: 1 }, b)
  assert.equal(result.ok && result.changed, true)
})

test("번호 없이 단계 글을 고치면 선택한 단계 번호를 붙이고 완료 상태를 유지한다", () => {
  const b = board({ id: "a", status: "doing", next: ["1. 구현", { text: "2. 머지", done: true }] })
  const result = applyOp({ kind: "step-edit", id: "a", number: 2, text: "변경 내용 확인" }, b)
  assert.equal(result.ok && result.changed, true)
  assert.deepEqual(b.items[0].next, [
    { text: "1. 구현", done: false },
    { text: "2. 변경 내용 확인", done: true },
  ])
})

test("단계 번호를 생략해도 쉼표가 든 기다림 조건을 거절한다", () => {
  for (const prefix of ["", "2. "]) {
    const b = board({ id: "a", status: "doing", next: ["2. 구현"] })
    const before = snap(b)
    const result = applyOp({ kind: "step-edit", id: "a", number: 2, text: prefix + "[wait: 기획 답변, 다음 작업] 구현" }, b)
    assert.equal(!result.ok && result.refusal.kind, "line-rule")
    assert.equal(snap(b), before)
  }
})

test("단계 번호를 생략해도 자동 진행 표시는 본문 길이에서 뺀다", () => {
  const b = board({ id: "a", status: "doing", next: ["2. 구현"] })
  const body = "가".repeat(80)
  const result = applyOp({ kind: "step-edit", id: "a", number: 2, text: `[auto] ${body}` }, b)
  assert.equal(result.ok && result.changed, true)
  assert.deepEqual(b.items[0].next, [{ text: `2. [auto] ${body}`, done: false }])
})

test("선택한 단계와 다른 번호로 시작하는 글은 거절하고 보드를 유지한다", () => {
  const b = board({ id: "a", status: "doing", next: ["1. 구현", "2. 머지"] })
  const before = snap(b)
  const result = applyOp({ kind: "step-edit", id: "a", number: 2, text: "1. 변경 내용 확인" }, b)
  assert.match(!result.ok ? result.refusal.message : "", /새 글은 2 번으로 시작해야 한다/)
  assert.equal(snap(b), before)
})

test("없는 항목의 step 은 no-item 으로 거절하고 보드가 그대로다", () => {
  const b = board({ id: "a", status: "doing", next: ["1. 구현"] })
  const before = snap(b)
  const result = applyOp({ kind: "step", id: "missing", number: 1 }, b)
  assert.equal(result.ok, false)
  assert.equal(!result.ok && result.refusal.kind, "no-item")
  assert.equal(snap(b), before)
})

test("진행률 없는 doing 은 needs-progress, 줄 규칙 위반 step-add 는 line-rule, 다른 지문의 set 은 stale 이다", () => {
  const kind = (b: Board, op: Parameters<typeof applyOp>[0]) => {
    const r = applyOp(op, b)
    return r.ok ? "ok" : r.refusal.kind
  }
  assert.equal(kind(board({ id: "a", status: "wait" }), { kind: "set", id: "a", status: "doing" }), "needs-progress")
  assert.equal(kind(board({ id: "a", status: "doing", next: ["1. 구현"] }), { kind: "step-add", id: "a", text: "가".repeat(81) }), "line-rule")
  assert.equal(kind(board({ id: "a", status: "doing", next: ["1. 구현"] }), { kind: "set", id: "a", detail: ["1. 새 줄"], guard: { rev: "other" } }), "stale")
  assert.equal(kind(board(), { kind: "set", id: "a" }), "needs-status")
  assert.equal(kind(board({ id: "a", status: "doing", next: ["1. 구현"] }), { kind: "set", id: "a", status: "doing", createOnly: true }), "exists")
  assert.equal(kind(board({ id: "a", status: "doing", next: ["1. 구현"], handoff: "3" }), { kind: "del", id: "a", ifHandoff: "4" }), "condition")
})

test("지문이 맞으면 set 이 줄을 통째로 바꾼다", () => {
  const b = board({ id: "a", status: "doing", next: ["1. 구현"] })
  const result = applyOp({ kind: "set", id: "a", next: ["1. 구현", "2. 머지"], guard: { rev: linesRev(b.items[0]) } }, b)
  assert.equal(result.ok && result.changed, true)
  assert.equal((b.items[0].next as unknown[]).length, 2)
})

test("사건 단계 글이 바뀐 경고 뒤 진행률 없음으로 거절되면 거절 결과에 그 경고가 남는다", () => {
  const b = board({ id: "a", status: "wait", stages: "merge=2", details: ["1. 구현", "2. 머지"] })
  const result = applyOp({ kind: "set", id: "a", status: "doing", detail: ["참고 줄"] }, b)
  assert.equal(result.ok, false)
  assert.equal(!result.ok && result.refusal.kind, "needs-progress")
  assert.deepEqual(
    result.warnings.map((one) => one.kind),
    ["stage-text"],
  )
})

test("pr-row-sync 의 facts 가 JSON 이 아니면 invalid 와 지금 글로 거절하고, 해석한 값도 받는다", () => {
  const b = board({ id: "a", status: "doing", next: ["1. 구현"] })
  const bad = applyOp({ kind: "pr-row-sync", id: "a", facts: "{" }, b)
  assert.deepEqual(!bad.ok && bad.refusal, { kind: "invalid", message: "--facts 는 JSON 객체다" })
  const list = applyOp({ kind: "pr-row-sync", id: "a", facts: [] }, b)
  assert.equal(!list.ok && list.refusal.message, "--facts 는 JSON 객체다")
  assert.deepEqual(applyOp({ kind: "pr-row-sync", id: "a", facts: {} }, b), { ok: true, changed: false, warnings: [] })
})

test("지울 것이 없는 clear-done --all 은 바뀐 것 없이 결과 값만 준다", () => {
  const b = board({ id: "a", status: "doing", next: ["1. 구현"] })
  assert.deepEqual(applyOp({ kind: "clear-done", all: true }, b), { ok: true, changed: false, value: { cleared: [], skipped: [] }, warnings: [] })
})

test("stepsOf 는 단계 줄과 단계 밖 줄의 mark 번호를 나눠 준다", () => {
  const b = board({ id: "a", status: "doing", details: ["참고", "1. 구현", { text: "2. 머지", done: true }], next: ["다음 할 일"] })
  const { steps, outside } = stepsOf(b.items[0])
  assert.deepEqual(steps, [
    { number: 1, done: false, text: "1. 구현" },
    { number: 2, done: true, text: "2. 머지" },
  ])
  assert.deepEqual(
    outside.map((one) => [one.mark, one.line.text]),
    [
      [1, "참고"],
      [4, "다음 할 일"],
    ],
  )
})

test("PR 번호나 명령 없이 넘긴 step-check 동작은 예외 대신 invalid 로 거절한다", () => {
  const b = board({ id: "a", status: "doing", next: ["1. 배포 뒤 확인"] })
  for (const op of [
    { run: "curl x", expect: "ok" },
    { run: " ", expect: "ok", pr: "3" },
    { run: "curl x", expect: "", pr: "3" },
    { run: "curl x", expect: "ok", pr: "1, 2" },
  ]) {
    const result = applyOp({ kind: "step-check", id: "a", number: 1, ...op }, b)
    assert.equal(!result.ok && result.refusal.kind, "invalid", JSON.stringify(op))
  }
})

// PR 줄 둘이 모두 머지되면 닫히는 항목. 줄 하나는 이미 머지됐다
const rowsItem = (rest: Record<string, unknown> = {}) => ({
  id: "a",
  status: "doing",
  worktree: "w",
  feature: "docs/features/a",
  pr: 5,
  details: [{ text: "1. 기능 technical-design", done: true }],
  "pr-rows": [
    { id: "r1", number: 1, name: "저장", requirements: "REQ1", after: "", prs: [{ repo: "/r", number: 4, merged: true }], status: "머지됨" },
    { id: "r2", number: 2, name: "화면", requirements: "REQ2", after: "", prs: [{ repo: "/r", number: 5 }], status: "열림" },
  ],
  ...rest,
})
const lastRow = { kind: "pr-row-merge", id: "a", pr: "5", repo: "/r" } as const

test("마지막 PR 줄이 머지돼도 합친 항목에 남은 일이 있으면 닫지 않고 워크트리 칸을 지킨다", () => {
  for (const [name, left] of [
    ["번호 없는 할 일", { next: ["비용 확인"] }],
    ["남은 일 줄", { details: [{ text: "1. 기능 technical-design", done: true }, "남은 일: PR #9"] }],
    ["다른 PR", { pr: "5, 6" }],
    ["작업 중 worker", { workers: [{ worktree: "x", role: "follow", status: "working", pr: null }] }],
  ] as const) {
    const b = board(rowsItem({ absorbed: ["b"], ...left }))
    assert.equal(applyOp(lastRow, b).ok, true, name)
    assert.deepEqual([b.items[0].status, b.items[0].worktree, b.items[0]["merged-pr"], b.items[0]["feature-final-pr"]], ["doing", "w", 5, undefined], name)
  }
})

test("마지막 PR 줄이 머지되면 남은 일이 없는 합친 항목과, 남은 일이 있어도 합치지 않은 항목은 닫는다", () => {
  for (const item of [rowsItem({ absorbed: ["b"] }), rowsItem(), rowsItem({ next: ["비용 확인"], pr: "5, 6" })]) {
    const b = board(item)
    assert.equal(applyOp(lastRow, b).ok, true)
    assert.deepEqual([b.items[0].status, b.items[0].worktree, b.items[0]["feature-final-pr"]], ["done", undefined, 5])
  }
})

test("마지막 PR 을 손으로 머지로 옮겨도 남은 일이 있는 합친 항목은 닫지 않는다", () => {
  const rows = rowsItem()["pr-rows"].map((row) => (row.id === "r2" ? { ...row, prs: [] } : row))
  for (const [next, status] of [
    [["비용 확인"], "doing"],
    [[], "done"],
  ] as const) {
    const b = board(rowsItem({ absorbed: ["b"], next, "pr-rows": structuredClone(rows) }))
    const result = applyOp({ kind: "pr-row", id: "a", number: 2, move: "5", merged: true, repo: "/r" }, b)
    assert.equal(result.ok, true, JSON.stringify(result))
    assert.equal(b.items[0].status, status)
  }
})

test("닫을지를 부른 쪽이 정했으면 그대로 따르되, 머지되지 않은 줄이 있으면 닫지 않는다", () => {
  const held = board(rowsItem())
  applyOp({ ...lastRow, settle: "doing" }, held)
  assert.equal(held.items[0].status, "doing")
  // 다른 PR 이 머지 없이 닫힌 것을 부른 쪽이 조회했다
  const closed = board(rowsItem({ absorbed: ["b"], pr: "5, 6" }))
  applyOp({ ...lastRow, settle: "done" }, closed)
  assert.equal(closed.items[0].status, "done")
  const item = rowsItem()
  item["pr-rows"][0].prs = []
  const early = board(item)
  applyOp({ ...lastRow, settle: "done" }, early)
  assert.equal(early.items[0].status, "doing")
})

test("고를 안을 적어 둔 decide 항목은 PR 줄이 머지돼도 그 글을 지키고, 다른 항목은 낡은 진행률을 지운다", () => {
  const b = board(rowsItem({ status: "decide", progress: "A안과 B안" }))
  applyOp(lastRow, b)
  assert.deepEqual([b.items[0].status, b.items[0].progress], ["decide", "A안과 B안"])
  const doing = board(rowsItem({ progress: "1/2" }))
  applyOp(lastRow, doing)
  assert.equal(doing.items[0].progress, undefined)
})
