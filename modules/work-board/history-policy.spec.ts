import assert from "node:assert/strict"
import { test } from "node:test"
import { classifyHistory, historyDeadline, stampCompletion } from "./history-policy.ts"
import type { Item } from "./board.schema.ts"
import { mkdtempSync, writeFileSync, readFileSync, rmSync } from "node:fs"
import { join } from "node:path"
import { tmpdir } from "node:os"
import { transact } from "./store.ts"

const at = "2027-01-01T12:00:00+09:00"
const end = Date.parse("2027-01-02T03:00:00Z")
const done = { id: "a", status: "done", completedAt: at }
const clear = { approvals: false, replies: false, recovery: false, deduplication: false, statistics: false, active: false }

test("완료 후 24시간 직전까지와 정확한 만료 경계를 구별한다", () => {
  assert.equal(classifyHistory(done, end - 1, clear), "recent")
  assert.equal(classifyHistory(done, end, clear), "expired")
  assert.equal(classifyHistory(done, end + 1, clear), "expired")
  for (const status of ["doing", "wait", "decide", undefined]) assert.equal(classifyHistory({ ...done, status }, end, clear), "active")
})
test("승인·답변·복구·중복 방지·통계·활동이 의존하거나 조회가 실패하면 보드 원본을 보존한다", () => {
  for (const key of Object.keys(clear)) assert.equal(classifyHistory(done, end, { ...clear, [key]: true }), "protected")
  for (const state of [{ handoff: "h" }, { "auto-undo": {} }, { "approval-decline-handled": [1] }, { "auto-undone": [2] }, { workers: [{ status: "working" }] }])
    assert.equal(classifyHistory({ ...done, ...state }, end, clear), "protected")
  assert.equal(classifyHistory(done, end, null), "protected")
})
test("완료 시각이 없는 옛 자료는 마지막 단계 시각을 고정하고 불명확한 시각은 별도로 확인한다", () => {
  const item: Item = { id: "a", status: "done", stepAt: at }
  stampCompletion(item, true, new Date(end).toISOString())
  item.stepAt = new Date(end).toISOString()
  assert.equal(historyDeadline(item), end)
  for (const completedAt of [undefined, "오류", "2027-01-01", "2099-01-01T00:00:00Z"]) assert.equal(classifyHistory({ ...done, completedAt }, end, clear), "unverified")
})
test("격리한 보드에 완료를 저장하고 이후 제목 변경·재개·재완료를 구별한다", () => {
  const root = mkdtempSync(join(tmpdir(), "board-history-"))
  const file = join(root, "board.json")
  try {
    writeFileSync(file, JSON.stringify({ items: [{ id: "a", status: "doing", title: "테스트" }] }))
    const read = () => JSON.parse(readFileSync(file, "utf8")).items[0]
    for (const [i, status] of ["done", "done", "doing", "done"].entries()) {
      const now = () => new Date(Date.parse(at) + i * 10000)
      const result = transact(file, () => [{ kind: "set", id: "a", status, fields: { title: "검사" + i, progress: status === "doing" ? "0/1" : "1/1" } }], { now })
      assert.ok(result.ok && result.saved, JSON.stringify(result))
      if (i === 2) assert.equal(read().completedAt, undefined)
      else assert.equal(Date.parse(read().completedAt), i === 3 ? now().getTime() : Date.parse(at))
    }
  } finally {
    rmSync(root, { recursive: true, force: true })
  }
})
