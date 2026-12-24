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

test("머지가 만들거나 직접 끝낸 줄을 고친 뒤에는 되돌리기를 거절하고 줄을 지킨다", () => {
  const refuse = () => {
    const saved = state()
    const result = transact(file, () => [undo])
    assert.match(result.ok ? "되돌렸다" : result.refusal.message, /pr-row:r1 칸/)
    assert.deepEqual(state(), saved)
  }
  const prRows = [1, 2].map((number) => ({ number, name: `줄 ${number}`, requirements: ["REQ1"], predecessors: [] }))
  seed({ pr: 70 }, false)
  ok({ kind: "feature-advance", id: "a", pr: "70", done: "1", status: "doing", prRows, design: "c1", guard: {}, auto: merge70 })
  ok(move(1, "70"))
  refuse()

  seed({ pr: 70, "merged-pr": 77, "pr-rows": [row(1, merged(77), open(70))] })
  ok(rowMerge)
  ok(detach(1, "70"))
  refuse()
})
