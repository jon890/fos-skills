import assert from "node:assert/strict"
import { test } from "node:test"
import { sortBoardItems } from "./priority.ts"

const ids = (items: { id: string }[]) => items.map((item) => item.id)

test("진행 중 항목이 대기보다 먼저 나온다", () => {
  const sorted = sortBoardItems([
    { id: "w1", status: "wait" },
    { id: "d1", status: "doing" },
    { id: "w2", status: "wait" },
    { id: "d2", status: "doing" },
  ])
  assert.deepEqual(ids(sorted), ["d1", "d2", "w1", "w2"])
})

test("같은 상태 안에서는 우선순위 숫자순이고 우선순위가 없으면 뒤로 간다", () => {
  const sorted = sortBoardItems([
    { id: "none", status: "doing" },
    { id: "p3", status: "doing", priority: 3 },
    { id: "p1", status: "doing", priority: 1 },
  ])
  assert.deepEqual(ids(sorted), ["p1", "p3", "none"])
})

test("상태와 우선순위가 같으면 파일 순서를 지키고 원본 배열은 바꾸지 않는다", () => {
  const input = [
    { id: "a", status: "wait" },
    { id: "b", status: "wait" },
    { id: "c", status: "doing" },
  ]
  assert.deepEqual(ids(sortBoardItems(input)), ["c", "a", "b"])
  assert.deepEqual(ids(input), ["a", "b", "c"])
})
