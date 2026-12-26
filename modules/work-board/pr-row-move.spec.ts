// 줄에 없던 머지 PR 을 옮길 때(pr-row --move --merged) 기능의 마지막 PR 을 적는지 임시 보드 파일로 본다.
import assert from "node:assert/strict"
import { mkdtempSync, rmSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { afterEach, beforeEach, test } from "node:test"
import { readBoard, transact } from "./store.ts"

let dir: string
let file: string
beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), "pr-row-move-"))
  file = join(dir, "board.json")
})
afterEach(() => rmSync(dir, { recursive: true, force: true }))

const row = (number: number, pr?: number) => ({
  id: `r${number}`,
  number,
  name: `줄 ${number}`,
  requirements: "REQ1",
  after: "",
  prs: pr === undefined ? [] : [{ repo: "", number: pr, merged: true }],
  status: pr === undefined ? "계획 전" : "머지됨",
})

const design = (done: boolean) => ({ text: "1. 기능 technical-design", done })

function move(item: Record<string, unknown>, number: number, pr: string, merged = true) {
  writeFileSync(file, JSON.stringify({ items: [{ id: "a", title: "항목", status: "doing", feature: "docs/features/a", details: [design(true)], ...item }] }))
  const done = transact(file, () => [{ kind: "pr-row", id: "a", number, move: pr, ...(merged ? { merged } : {}) }])
  assert.equal(done.ok, true, JSON.stringify(done))
  const [saved] = readBoard(file).items
  return [saved.status, saved["feature-final-pr"]]
}

test("머지한 PR 을 옮겨 모든 줄이 끝나면 그 PR 을 기능의 마지막 PR 로 적는다", () => {
  assert.deepEqual(move({ pr: 77, "pr-rows": [row(1)] }, 1, "77"), ["done", 77])
  assert.deepEqual(move({ pr: 77, "merged-pr": 70, "pr-rows": [row(1, 70), row(2)] }, 2, "77"), ["done", 77])
  assert.deepEqual(move({ "merged-pr": 77, "pr-rows": [row(1)] }, 1, "77", false), ["done", 77], "이미 머지를 반영한 PR 은 --merged 없이도 같다")
  assert.deepEqual(move({ pr: 77, "merged-pr": 70, "feature-final-pr": 70, "pr-rows": [row(1, 70), row(2)] }, 2, "77"), ["done", 77], "줄이 늘기 전의 마지막 PR 은 바꾼다")
})

test("다른 줄이나 단계가 남았거나 머지하지 않은 PR 이면 마지막 PR 을 적지 않는다", () => {
  assert.deepEqual(move({ pr: 77, "pr-rows": [row(1), row(2)] }, 1, "77"), ["doing", undefined])
  assert.deepEqual(move({ pr: 77, details: [design(false)], "pr-rows": [row(1)] }, 1, "77"), ["doing", undefined])
  assert.deepEqual(move({ pr: 77, "pr-rows": [row(1)] }, 1, "77", false), ["doing", undefined])
})

test("이미 끝난 항목에 놓친 PR 을 더하거나 반영한 PR 을 되돌려 놓으면 적혀 있던 마지막 PR 을 남긴다", () => {
  const ended = { status: "done", "merged-pr": "70, 77", "feature-final-pr": 77 }
  assert.deepEqual(move({ ...ended, pr: 60, "pr-rows": [row(1, 70), row(2, 77)] }, 1, "60"), ["done", 77])
  assert.deepEqual(move({ ...ended, status: "doing", "pr-rows": [row(1), row(2, 77)] }, 1, "70"), ["done", 77])
})
