// 되돌리기(ops.ts 의 undo)가 pr 칸에서 되돌리는 머지의 PR 만 빼는지 임시 보드 파일로 본다.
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
