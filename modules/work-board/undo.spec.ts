// 되돌리기(ops.ts 의 undo)가 그 머지가 바꾼 것만 되돌리는지 임시 보드 파일로 본다. 머지 반영 뒤 줄의 PR 을 옮기거나 떼어 항목이 끝난 순서를 포함한다.
import assert from "node:assert/strict"
import { mkdtempSync, rmSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { afterEach, beforeEach, test } from "node:test"
import type { BoardOp } from "./ops.ts"
import { readBoard, transact } from "./store.ts"

let dir: string
let file: string
beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), "undo-"))
  file = join(dir, "board.json")
})
afterEach(() => rmSync(dir, { recursive: true, force: true }))

const auto = { kind: "merge", pr: "10", extend: false } as const
const ok = (...ops: BoardOp[]) => {
  const done = transact(file, () => ops)
  assert.equal(done.ok, true, JSON.stringify(done))
}

test("머지 반영과 다른 PR 잇기를 함께 적은 기록을 되돌리면 이은 PR 은 pr 칸에 남고 머지한 PR 만 빠진다", () => {
  writeFileSync(file, JSON.stringify({ items: [{ id: "a", title: "항목", status: "doing", pr: 10, details: [{ text: "1. 머지", done: false }] }] }))
  ok({ kind: "set", id: "a", fields: { pr: "10, 20" }, auto }, { kind: "set", id: "a", fields: { pr: "20", "merged-pr": "10" }, auto }, { kind: "step", id: "a", number: 1, auto })
  ok({ kind: "undo", id: "a" })
  const [item] = readBoard(file).items
  assert.equal(String(item.pr), "20")
  assert.equal(item["merged-pr"], undefined)
  assert.deepEqual(item["auto-undone"], ["10"])
  assert.deepEqual(item.details, [{ text: "1. 머지", done: false }])
})

const row = (number: number, ...prs: { number: number; merged?: boolean }[]) => ({
  id: `r${number}`,
  number,
  name: `줄 ${number}`,
  requirements: [],
  after: [],
  prs: prs.map((pr) => ({ repo: "", ...pr })),
  status: "계획 전",
})
const merged = (number: number) => ({ number, merged: true })
const open = (number: number) => ({ number })
const seed = (item: Record<string, unknown>, stepDone = true) =>
  writeFileSync(
    file,
    JSON.stringify({ items: [{ id: "a", title: "항목", status: "doing", worktree: "w", feature: "docs/features/a", details: [{ text: "1. 기능 technical-design", done: stepDone }], ...item }] }),
  )
const move = (number: number, pr: string, explicit = true): BoardOp => ({ kind: "pr-row", id: "a", number, move: pr, ...(explicit ? { merged: true } : {}) })
const detach = (number: number, pr: string): BoardOp => ({ kind: "pr-row", id: "a", number, detach: pr })
const merge70 = { kind: "merge", pr: "70", extend: false } as const
const rowMerge: BoardOp = { kind: "pr-row-merge", id: "a", pr: "70", auto: merge70 }
const fieldMerge: BoardOp = { kind: "set", id: "a", fields: { pr: "", "merged-pr": "70" }, auto: merge70 }
const undo: BoardOp = { kind: "undo", id: "a" }
// 이름이 차례대로 주어진 줄인 설계 표. 순번은 앞에서부터 1 이다
const table = (...names: number[]) => names.map((name, at) => ({ number: at + 1, name: `줄 ${name}`, requirements: [], predecessors: [] }))
// 상태, 마지막 PR, 워크트리, 줄마다 걸린 PR(머지는 m)
const state = () => {
  const [item] = readBoard(file).items
  const rows = item["pr-rows"] as ReturnType<typeof row>[]
  return [item.status, item["feature-final-pr"], item.worktree, rows.map((one) => one.prs.map((pr) => `${pr.number}${pr.merged ? "m" : ""}`).join(" "))]
}

test("머지 반영 뒤 다른 PR 을 옮겨 끝난 항목은 그 머지를 되돌리면 다시 열리고 옮긴 PR 은 그 줄에 남는다", () => {
  for (const explicit of [true, false]) {
    seed({ pr: 70, "merged-pr": 77, "pr-rows": [row(1, open(70)), row(2)] })
    ok(rowMerge)
    ok(move(2, "77", explicit))
    assert.deepEqual(state(), ["done", 77, undefined, ["70m", "77m"]])
    ok(undo)
    assert.deepEqual(state(), ["doing", undefined, "w", ["70", "77m"]])
  }
})

test("머지를 반영한 PR 을 빈 줄에 옮겨 끝난 항목은 그 머지를 되돌리면 다시 열리고 줄의 머지 표시도 빠진다", () => {
  const stepMerge: BoardOp = { kind: "feature-advance", id: "a", pr: "70", done: "1", status: "doing", guard: {}, auto: merge70 }
  for (const [reflect, stepDone] of [
    [fieldMerge, true],
    [stepMerge, false],
  ] as const) {
    for (const explicit of [true, false]) {
      seed({ pr: 70, "pr-rows": [row(1)] }, stepDone)
      ok(reflect)
      ok(move(1, "70", explicit))
      assert.deepEqual(state(), ["done", 70, undefined, ["70m"]])
      ok(undo)
      assert.deepEqual(state(), ["doing", undefined, "w", ["70"]])
    }
  }
})

test("머지 반영 뒤 열린 PR 을 줄에서 떼어 끝난 항목도 그 머지를 되돌리면 다시 열린다", () => {
  seed({ pr: "70, 88", "merged-pr": 77, "pr-rows": [row(1, open(70)), row(2, merged(77), open(88))] })
  ok(rowMerge)
  ok(detach(2, "88"))
  assert.equal(state()[0], "done")
  ok(undo)
  assert.deepEqual(state(), ["doing", undefined, "w", ["70", "77m"]])
})

test("다른 PR 이 먼저 적은 마지막 PR 은 머지 반영 뒤 줄을 고쳐 끝난 항목을 되돌려도 남는다", () => {
  seed({ pr: 70, "merged-pr": "77, 88", "feature-final-pr": 77, "pr-rows": [row(1, merged(77)), row(2, open(70)), row(3)] })
  ok(rowMerge)
  ok(move(3, "88"))
  assert.deepEqual(state(), ["done", 77, undefined, ["77m", "70m", "88m"]])
  ok(undo)
  assert.deepEqual(state(), ["doing", 77, "w", ["77m", "70", "88m"]])
})

test("되돌리는 머지가 없어도 끝났을 항목은 끝난 채로 두고 마지막 PR 도 남긴다", () => {
  seed({ pr: 70, "merged-pr": 77, "pr-rows": [row(1)] })
  ok({ kind: "set", id: "a", fields: { pr: "", "merged-pr": "77, 70" }, auto: merge70 })
  ok(move(1, "77"))
  ok(undo)
  assert.deepEqual(state(), ["done", 77, undefined, ["77m"]])
})

test("옮긴 뒤에 반영한 머지나 옮겼다가 다시 뗀 항목을 되돌려도 그 머지가 바꾼 것만 돌아간다", () => {
  const two = { pr: "70, 77", "pr-rows": [row(1, open(70)), row(2)] }
  seed(two)
  ok(move(2, "77"))
  ok(rowMerge)
  assert.deepEqual(state(), ["done", 70, undefined, ["70m", "77m"]])
  ok(undo)
  assert.deepEqual(state(), ["doing", undefined, "w", ["70", "77m"]])

  seed({ ...two, pr: 70, "merged-pr": 77 })
  ok(rowMerge)
  ok(move(2, "77"))
  ok(detach(2, "77"))
  ok(undo)
  assert.deepEqual(state(), ["doing", undefined, "w", ["70", ""]])

  // 이미 끝난 항목에서 머지와 상관없는 줄을 비워 다시 열었으면 되돌려도 done 으로 돌아가지 않는다
  seed({ status: "done", pr: 70, "merged-pr": 77, "feature-final-pr": 77, "pr-rows": [row(1, merged(77))] })
  ok({ kind: "set", id: "a", fields: { pr: "", "merged-pr": "77, 70" }, auto: merge70 })
  ok(detach(1, "77"))
  ok(undo)
  assert.equal(state()[0], "doing")
})

test("머지 반영 뒤 줄을 고쳐 끝난 항목의 상태를 사람이 바꿨으면 그 상태를 남기고 되돌린다", () => {
  seed({ pr: 70, "merged-pr": 77, "pr-rows": [row(1, open(70)), row(2)] })
  ok(rowMerge)
  ok(move(2, "77"))
  ok({ kind: "set", id: "a", status: "wait" })
  ok(undo)
  assert.deepEqual(state(), ["wait", undefined, "w", ["70", "77m"]])
})

test("머지가 닫은 항목을 다시 열고 새 워크트리를 적은 뒤 줄을 옮겨 또 끝내도, 되돌리면 다시 열린다", () => {
  seed({ pr: 70, "merged-pr": 77, "pr-rows": [row(1, open(70)), row(2, merged(77))] })
  ok(rowMerge)
  ok(detach(2, "77"))
  ok({ kind: "set", id: "a", fields: { worktree: "w2" } })
  ok(move(2, "77"))
  assert.equal(state()[0], "done")
  ok(undo)
  assert.deepEqual(state(), ["doing", undefined, "w", ["70", "77m"]])
})

test("머지를 반영한 PR 을 줄에 걸었다가 떼거나 다른 줄로 옮겨도 되돌린다", () => {
  for (const [fix, rows] of [
    [detach(1, "70"), ["", ""]],
    [move(2, "70"), ["", "70"]],
  ] as const) {
    seed({ pr: 70, "pr-rows": [row(1), row(2)] })
    ok(fieldMerge)
    ok(move(1, "70"))
    ok(fix)
    ok(undo)
    assert.deepEqual(state(), ["doing", undefined, "w", rows])
  }
})

test("머지가 줄을 만들었거나 직접 닫은 항목을 다시 연 뒤에는 되돌리기를 거절하고 줄을 지킨다", () => {
  const refuse = (key: RegExp) => {
    const saved = state()
    const result = transact(file, () => [undo])
    assert.match(result.ok ? "되돌렸다" : result.refusal.message, key)
    assert.deepEqual(state(), saved)
  }
  seed({ pr: 70 }, false)
  ok({ kind: "feature-advance", id: "a", pr: "70", done: "1", status: "doing", prRows: table(1, 2), design: "c1", guard: {}, auto: merge70 })
  ok(move(1, "70"))
  refuse(/pr-row:r1 칸/)

  seed({ pr: 70, "pr-rows": [row(1, open(70))] })
  ok(rowMerge)
  ok(detach(1, "70"))
  refuse(/status 칸/)
})

test("머지로 닫힌 뒤 그 PR 을 떼어도 다른 PR 로 끝난 항목은 되돌려도 끝난 채로 둔다", () => {
  seed({ pr: 70, "merged-pr": 77, "pr-rows": [row(1, merged(77), open(70))] })
  ok(rowMerge)
  ok(detach(1, "70"))
  ok(undo)
  assert.deepEqual(state(), ["done", undefined, undefined, ["77m"]])
})

test("머지가 상태를 바꿨거나 표가 순번을 바꾼 뒤에도 줄에 건 PR 을 떼고 되돌린다", () => {
  const reflect: BoardOp = { kind: "feature-advance", id: "a", pr: "70", done: "1", status: "doing", guard: {}, auto: merge70 }
  seed({ status: "wait", pr: 70, "pr-rows": [row(1), row(2)] }, false)
  ok(reflect)
  ok(move(1, "70"))
  ok(detach(1, "70"))
  ok(undo)
  assert.deepEqual(state(), ["wait", undefined, "w", ["", ""]])

  seed({ pr: 70, "pr-rows": [row(1), row(2)] }, false)
  ok(reflect)
  ok(move(1, "70"))
  ok({ kind: "pr-rows-apply", id: "a", prRows: table(2, 1), design: "c2" })
  ok({ kind: "pr-row", id: "a", rowId: "r1", detach: "70" })
  ok(undo)
  const rows = readBoard(file).items[0]["pr-rows"] as { id: string; number: number; prs: unknown[] }[]
  assert.deepEqual(
    rows.map((one) => [one.id, one.number, one.prs]),
    [
      ["r2", 1, []],
      ["r1", 2, []],
    ],
  )
})

test("머지가 지운 진행 문구는 그 PR 을 줄에서 뺀 뒤 되돌려도 돌아온다", () => {
  for (const [fix, rows] of [
    [detach(1, "70"), ["", ""]],
    [move(2, "70"), ["", "70"]],
  ] as const) {
    const progress = { text: "구현 중", status: "작업 중" }
    seed({ pr: 70, "pr-rows": [{ ...row(1, open(70)), progress, "wait-note": "검수" }, row(2)] })
    ok(rowMerge)
    ok(fix)
    ok(undo)
    assert.deepEqual(state(), ["doing", undefined, "w", rows])
    const [first] = readBoard(file).items[0]["pr-rows"] as Record<string, unknown>[]
    assert.deepEqual([first.progress, first["wait-note"]], [progress, "검수"])
  }
})

test("머지한 PR 을 뗐다가 제자리에 놓아도 반영 전 상태와 워크트리로 돌아간다", () => {
  for (const status of ["doing", "wait"]) {
    seed({ status, pr: 70, "merged-pr": 77, "pr-rows": [row(1, merged(77), open(70))] })
    ok(rowMerge)
    ok(detach(1, "70"))
    ok(move(1, "70"))
    ok(undo)
    assert.deepEqual(state(), [status, undefined, "w", ["77m 70"]])
  }
})

test("줄을 고쳐 끝났다가 그 PR 을 뗀 항목은 되돌려도 워크트리가 살아나거나 거절되지 않는다", () => {
  const reflect: BoardOp = { kind: "set", id: "a", fields: { pr: "", "merged-pr": "60, 77, 70" }, auto: merge70 }
  const base = { pr: 70, "merged-pr": "60, 77", "feature-final-pr": 77 }
  seed({ ...base, "pr-rows": [row(1, merged(60)), row(2, merged(77))] })
  ok(reflect)
  ok(move(2, "70"))
  ok(detach(2, "70"))
  ok(undo)
  assert.deepEqual(state(), ["done", 77, undefined, ["60m", "77m"]])

  seed({ ...base, "pr-rows": [row(1), row(2, merged(77))] })
  ok(reflect)
  ok(move(1, "70"))
  ok(detach(1, "70"))
  ok({ kind: "set", id: "a", fields: { worktree: "w2" } })
  ok(undo)
  assert.deepEqual(state(), ["doing", 77, "w2", ["", "77m"]])
})

test("줄에 잘못 건 PR 을 뗀 뒤 그 줄에 새 문구를 적거나 다른 PR 을 걸어도 되돌리고 새 값을 지킨다", () => {
  for (const [next, rows, text] of [
    [{ kind: "pr-row", id: "a", number: 1, progress: "새 문구" }, ["", ""], "새 문구"],
    [move(1, "77"), ["77m", ""], undefined],
  ] as [BoardOp, string[], string | undefined][]) {
    seed({ pr: 70, "merged-pr": 77, "pr-rows": [{ ...row(1), progress: { text: "옛 문구", status: "계획 전" } }, row(2)] })
    ok({ kind: "set", id: "a", fields: { pr: "", "merged-pr": "77, 70" }, auto: merge70 })
    ok(move(1, "70"))
    ok(detach(1, "70"))
    ok(next)
    ok(undo)
    assert.deepEqual(state(), ["doing", undefined, "w", rows])
    const [first] = readBoard(file).items[0]["pr-rows"] as { progress?: { text: string } }[]
    assert.equal(first.progress?.text, text)
  }
})

test("반영한 PR 을 걸 때 지워진 문구는 되돌리면 돌아오고, 머지가 문구를 지운 줄을 뒤에 또 고치면 새 값을 지킨다", () => {
  const progress = { text: "옛 문구", status: "계획 전" }
  const texts = () => (readBoard(file).items[0]["pr-rows"] as { progress?: { text: string } }[]).map((one) => one.progress?.text)
  seed({ pr: 70, "pr-rows": [{ ...row(1), progress }, row(2)] })
  ok(fieldMerge)
  ok(move(1, "70"))
  ok(undo)
  assert.deepEqual(
    [state()[3], texts()],
    [
      ["70", ""],
      ["옛 문구", undefined],
    ],
  )

  for (const [next, rows, text] of [
    [[{ kind: "pr-row", id: "a", number: 1, progress: "새 문구" }], ["", "70"], "새 문구"],
    [[move(1, "77")], ["77m", "70"], undefined],
    // 다시 고친 줄에 머지한 PR 을 도로 걸어도 머지 표시가 남지 않는다
    [[{ kind: "pr-row", id: "a", number: 1, progress: "새 문구" }, move(1, "70")], ["70", ""], "새 문구"],
  ] as [BoardOp[], string[], string | undefined][]) {
    seed({ pr: 70, "merged-pr": 77, "pr-rows": [{ ...row(1, open(70)), progress }, row(2)] })
    ok(rowMerge)
    ok(move(2, "70"))
    ok(...next)
    ok(undo)
    assert.deepEqual([state()[3], texts()[0]], [rows, text])
  }
})

test("반영이 직접 바꾼 줄이나 칸, 사람이 문구를 고친 줄이 뒤에 바뀌었으면 되돌리기를 거절한다", () => {
  const design: BoardOp = { kind: "pr-rows-apply", id: "a", prRows: table(2, 1), design: "c2", pr: "70", auto: merge70 }
  const text = (rowId: string): BoardOp => ({ kind: "pr-row", id: "a", rowId, progress: "새 문구" })
  for (const [rows, ops, key] of [
    // 표가 순번을 바꾼 줄에 문구를 적거나 PR 을 걸었다
    [[row(1), row(2)], [design, text("r1")], "pr-row:r1"],
    [[row(1), row(2)], [design, move(1, "70")], "pr-row:r2"],
    // 머지가 빈 줄에 PR 까지 걸었는데 그 PR 을 옮겼다
    [[row(1), row(2)], [{ ...rowMerge, row: 2 }, move(1, "70")], "pr-row:r2"],
    // 머지 표시가 붙은 줄의 순번을 표가 바꿨다
    [[row(1, open(70)), row(2)], [rowMerge, { ...design, pr: undefined, auto: undefined }], "pr-row:r1"],
    // 머지 표시가 붙은 줄에 사람이 문구를 적은 뒤 다른 줄을 고쳤다
    [[row(1, open(88)), row(2)], [fieldMerge, move(1, "70"), text("r1"), move(2, "77")], "pr-row:r1"],
    // 머지가 닫은 항목의 줄을 고쳤다가 제자리에 놓은 뒤 워크트리를 적었다
    [[row(1, merged(77), open(70))], [rowMerge, detach(1, "70"), move(1, "70"), { kind: "set", id: "a", fields: { worktree: "w2" } }], "worktree"],
    // 상태를 바꿔 닫은 반영 뒤에 워크트리를 적었다
    [
      [row(1, merged(77))],
      [
        { kind: "set", id: "a", status: "done", fields: { worktree: "" }, auto: merge70 },
        { kind: "set", id: "a", fields: { worktree: "w2" } },
      ],
      "worktree",
    ],
  ] as [ReturnType<typeof row>[], BoardOp[], string][]) {
    seed({ pr: 70, "pr-rows": rows })
    for (const op of ops) ok(op)
    const refused = transact(file, () => [undo])
    assert.match(refused.ok ? "되돌렸다" : refused.refusal.message, new RegExp(`${key} 칸`))
  }
})

test("합친 항목은 줄이 모두 머지돼 있어도 되돌리면 반영 전 상태와 워크트리로 돌아간다", () => {
  seed({ status: "wait", pr: 70, "merged-pr": 77, absorbed: ["old"], "pr-rows": [row(1, merged(77), open(70))] })
  ok(rowMerge)
  assert.equal(state()[0], "done")
  ok(detach(1, "70"))
  ok(undo)
  assert.deepEqual(state(), ["wait", undefined, "w", ["77m"]])
})

test("머지한 PR 을 뗀 줄을 다시 고쳐도 새로 적지 않은 문구는 되돌리면 돌아온다", () => {
  const progress = { text: "옛 문구", status: "작업 중" }
  const first = () => {
    const [one] = readBoard(file).items[0]["pr-rows"] as { number: number; prs: { number: number }[]; progress?: { text: string }; "wait-note"?: string }[]
    return [one.number, one.prs.map((pr) => pr.number), one.progress?.text, one["wait-note"]]
  }
  for (const [next, seen] of [
    [move(1, "88", false), [1, [88], "옛 문구", "검수"]],
    [{ kind: "pr-row", id: "a", number: 1, wait: "새 기다림" }, [1, [], "옛 문구", "새 기다림"]],
    [{ kind: "pr-row", id: "a", number: 1, progress: "새 문구" }, [1, [], "새 문구", "검수"]],
  ] as [BoardOp, unknown[]][]) {
    seed({ pr: 70, "pr-rows": [{ ...row(1, open(70)), progress, "wait-note": "검수" }, row(2)] })
    ok(rowMerge)
    ok(detach(1, "70"))
    ok(next)
    ok(undo)
    assert.deepEqual(first(), seen)
  }

  // 표가 그 줄의 순번을 바꿨어도 문구만 돌리고 새 순번을 지킨다
  seed({ pr: 70, "pr-rows": [{ ...row(1, open(70)), progress }, row(2)] })
  ok(rowMerge)
  ok(detach(1, "70"))
  ok({ kind: "pr-rows-apply", id: "a", prRows: table(2, 1), design: "c2" })
  ok(undo)
  const second = (readBoard(file).items[0]["pr-rows"] as { id: string; number: number; progress?: { text: string } }[])[1]
  assert.deepEqual([second.id, second.number, second.progress?.text], ["r1", 2, "옛 문구"])
})

test("머지한 PR 을 뗀 줄에서 사람이 지운 문구 자리는 되돌려도 빈 채로 남는다", () => {
  const text = (fields: { progress?: string; wait?: string }): BoardOp => ({ kind: "pr-row", id: "a", number: 1, ...fields })
  const progress = { text: "옛 문구", status: "계획 전" }
  for (const ops of [
    [text({ progress: "새 문구" }), text({ progress: "" })],
    [text({ wait: "새 기다림" }), text({ wait: "", progress: "" })],
    [text({ progress: "", wait: "" })],
    [text({ progress: "새 문구" }), move(2, "77"), text({ progress: "" })],
    [text({ progress: "새 문구" }), move(1, "88", false), text({ progress: "" })],
    [text({ wait: "새 기다림" }), move(2, "77"), text({ wait: "", progress: "" })],
    [text({ progress: "새 문구", wait: "새 기다림" }), move(1, "77"), detach(1, "77")],
  ]) {
    // 사람이 쓰지 않은 칸은 머지 전 값으로 돌아오므로, 기다림을 쓴 순서에만 옛 기다림을 둔다
    const wait = ops.some((op) => op.kind === "pr-row" && op.wait !== undefined) ? { "wait-note": "옛 기다림" } : {}
    seed({ pr: 70, "merged-pr": 77, "pr-rows": [{ ...row(1, open(70)), progress, ...wait }, row(2)] })
    for (const op of [rowMerge, detach(1, "70"), ...ops, undo]) ok(op)
    const [first] = readBoard(file).items[0]["pr-rows"] as { progress?: { text: string }; "wait-note"?: string }[]
    assert.deepEqual([first.progress, first["wait-note"]], [undefined, undefined], JSON.stringify(ops))
  }

  // 머지가 지우지 않은 문구는 고쳤다가 같은 글로 돌려놓으면 되돌려도 남는다
  const kept = { text: "옛 문구", status: "리뷰 중" }
  seed({ pr: 70, "pr-rows": [{ ...row(1, open(70), open(88)), progress: kept, "wait-note": "옛 기다림" }, row(2)] })
  ok(rowMerge)
  ok(text({ wait: "새 기다림" }))
  ok(text({ wait: "옛 기다림" }))
  ok(undo)
  const [first] = readBoard(file).items[0]["pr-rows"] as Record<string, unknown>[]
  assert.deepEqual([first.progress, first["wait-note"]], [kept, "옛 기다림"])
})

test("머지한 PR 을 떼고 다른 PR 로 다시 끝낸 항목은 되돌려도 그 PR 이 마지막 PR 로 남는다", () => {
  const progress = { text: "옛 문구", status: "계획 전" }
  // 문구가 있던 줄에 건 PR 이 끝냈다
  seed({ pr: 70, "merged-pr": "60, 77", "pr-rows": [{ ...row(1, open(70)), progress }, row(2)] })
  ok(rowMerge)
  ok(detach(1, "70"))
  ok(move(2, "77"))
  ok(move(1, "60"))
  ok(undo)
  assert.deepEqual(state(), ["done", 60, undefined, ["60m", "77m"]])

  // 되돌리는 PR 이 마지막 PR 로 적혀 있어 다시 끝낸 PR 이 적히지 않았다
  for (const [rows, ops] of [
    [[row(1, open(70)), row(2, merged(60))], [rowMerge]],
    [
      [row(1), row(2, merged(60))],
      [{ kind: "set", id: "a", fields: { pr: "", "merged-pr": "60, 77, 70" }, auto: merge70 }, move(1, "70")],
    ],
  ] as [ReturnType<typeof row>[], BoardOp[]][]) {
    seed({ pr: 70, "merged-pr": "60, 77", "pr-rows": rows })
    for (const op of ops) ok(op)
    assert.deepEqual(state().slice(0, 2), ["done", 70])
    ok(detach(1, "70"))
    ok(move(1, "77"))
    ok(undo)
    assert.deepEqual(state(), ["done", 77, undefined, ["77m", "60m"]])
  }

  // 머지로 함께 끝났을 때 적힌 마지막 PR 은 그 머지가 없었으면 적히지 않았으므로, 다시 끝낸 PR 로 돌아간다
  seed({ pr: 70, "merged-pr": "60, 77", "pr-rows": [row(1, open(70)), row(2)] })
  for (const op of [rowMerge, move(2, "77"), detach(1, "70"), move(1, "60"), undo]) ok(op)
  assert.deepEqual(state(), ["done", 60, undefined, ["60m", "77m"]])

  // 머지 전에 적혀 있던 마지막 PR 은 다시 끝낸 PR 로 바꾸지 않는다
  seed({ pr: 70, "merged-pr": "60, 77", "feature-final-pr": 77, "pr-rows": [row(1, open(70)), row(2, merged(77))] })
  for (const op of [rowMerge, detach(1, "70"), move(1, "60"), undo]) ok(op)
  assert.deepEqual(state(), ["done", 77, undefined, ["60m", "77m"]])
})

test("PR 줄이 없는 항목은 반영이 비운 워크트리를 다시 적었으면 되돌리기를 거절한다", () => {
  seed({ pr: 70 })
  ok({ kind: "set", id: "a", fields: { pr: "", "merged-pr": "70", worktree: "" }, auto: merge70 })
  ok({ kind: "set", id: "a", fields: { worktree: "w2" } })
  const refused = transact(file, () => [undo])
  assert.match(refused.ok ? "되돌렸다" : refused.refusal.message, /worktree 칸/)
})

test("줄을 고치지 않고 바로 되돌리면 줄이 모두 머지된 항목도 반영 전 상태와 워크트리로 돌아간다", () => {
  const rows = [row(1, merged(77)), row(2, merged(60))]
  seed({ pr: 70, "merged-pr": "60, 77", "pr-rows": rows })
  ok({ kind: "feature-advance", id: "a", pr: "70", done: "", final: true, status: "done", guard: {}, auto: merge70 })
  assert.deepEqual(state().slice(0, 3), ["done", 70, undefined])
  ok(undo)
  assert.deepEqual(state(), ["doing", undefined, "w", ["77m", "60m"]])

  seed({ status: "done", pr: 70, "merged-pr": "60, 77", "pr-rows": rows })
  ok({ kind: "set", id: "a", fields: { pr: "", "merged-pr": "60, 77, 70", worktree: "" }, auto: merge70 })
  ok(undo)
  assert.deepEqual(state(), ["done", undefined, "w", ["77m", "60m"]])

  // 반영이 직접 비운 워크트리를 다시 적었으면 거절한다
  ok({ kind: "set", id: "a", fields: { pr: "88", worktree: "" }, auto: { kind: "link", pr: "88", extend: false } })
  ok({ kind: "set", id: "a", fields: { worktree: "w2" } })
  const refused = transact(file, () => [undo])
  assert.match(refused.ok ? "되돌렸다" : refused.refusal.message, /worktree 칸/)
})

test("결정 필요 항목을 닫은 머지 반영은 뒤에 줄을 고쳤어도 되돌리면 다시 결정 필요로 돌아온다", () => {
  const close: BoardOp = { kind: "feature-advance", id: "a", pr: "70", done: "", status: "done", guard: {}, auto: merge70 }
  for (const [fix, rows] of [
    [detach(2, "88"), ["77m", "60m"]],
    [move(1, "88"), ["77m 88m", "60m"]],
  ] as const) {
    seed({ status: "decide", pr: 70, "merged-pr": "60, 77, 88", progress: "1안과 2안", "pr-rows": [row(1, merged(77)), row(2, merged(60), merged(88))] })
    ok(close)
    ok(fix)
    assert.equal(state()[0], "done")
    ok(undo)
    const [status, , worktree, prs] = state()
    assert.deepEqual([status, worktree, prs, readBoard(file).items[0].progress], ["decide", "w", rows, "1안과 2안"])
  }
})

test("줄을 고쳐 끝난 뒤 새로 적은 워크트리는 두고, 되돌린 결과에 그 칸을 적는다", () => {
  for (const [worktree, kept] of [
    ["w2", ["worktree"]],
    ["w", undefined],
  ] as const) {
    seed({ pr: 70, "merged-pr": 77, "pr-rows": [row(1, open(70)), row(2, merged(77), open(88))], details: [{ text: "1. 기능 technical-design", done: true }] })
    ok(rowMerge)
    ok(detach(2, "88"))
    assert.equal(state()[0], "done")
    ok({ kind: "set", id: "a", fields: { worktree } })
    // 같은 반영이 기록을 늘려도 줄을 고쳤다는 표시는 남는다
    ok({ kind: "set", id: "a", fields: { progress: "1/2" }, auto: merge70 })
    const done = transact(file, () => [undo])
    assert.ok(done.ok)
    assert.deepEqual((done.outcomes[0].value as { undone: { kept?: string[] } }).undone.kept, kept)
    assert.deepEqual(state(), ["doing", undefined, worktree, ["70", "77m"]])
  }

  // 줄을 고쳤어도 항목이 끝나지 않아 기록에 없는 칸은 적지 않는다
  seed({ pr: 70, "merged-pr": 77, "pr-rows": [row(1, open(70)), row(2), row(3)] })
  for (const op of [rowMerge, move(2, "77")]) ok(op)
  const done = transact(file, () => [undo])
  assert.deepEqual(done.ok && done.outcomes[0].value, { undone: { id: "a", kind: "merge", pr: "70" } })
})

test("머지가 지운 마지막 PR 을 다른 PR 이 새로 적었으면 되돌리기를 거절한다", () => {
  seed({ pr: 70, "merged-pr": "77, 88", "feature-final-pr": 77, "pr-rows": [row(1), row(2, merged(77), merged(88))] })
  ok({ kind: "feature-advance", id: "a", pr: "70", done: "1", status: "doing", guard: {}, auto: merge70 })
  ok(move(1, "88"))
  assert.deepEqual(state(), ["done", 88, undefined, ["88m", "77m"]])
  const refused = transact(file, () => [undo])
  assert.match(refused.ok ? "되돌렸다" : refused.refusal.message, /feature-final-pr 칸/)
})

test("줄이 모두 머지된 항목을 되돌릴 때 기록에 없는 워크트리와 상태만 바꾼 반영을 지킨다", () => {
  seed({ pr: 70, "merged-pr": "60, 77", "pr-rows": [row(1, merged(77)), row(2)] })
  ok({ kind: "set", id: "a", fields: { pr: "70, 88" }, auto: { kind: "link", pr: "88", extend: false } })
  ok(move(2, "60"))
  ok({ kind: "worker-add", id: "a", role: "follow", fields: { worktree: "w2" } })
  ok(undo)
  assert.deepEqual(state(), ["done", 60, "w2", ["77m", "60m"]])

  seed({ "merged-pr": "70, 77", "pr-rows": [row(1, merged(77)), row(2, merged(70))] })
  ok({ kind: "set", id: "a", status: "done", fields: { worktree: "" }, auto: merge70 })
  ok(undo)
  assert.deepEqual(state(), ["doing", undefined, "w", ["77m", "70m"]])
})
