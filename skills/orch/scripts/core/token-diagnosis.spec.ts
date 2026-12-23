// 토큰 절약 진단 네 패턴(model-measurement 스펙 REQ9, DECISION19).
import assert from "node:assert/strict"
import { test } from "node:test"
import { diagnose, type DiagTask } from "./token-diagnosis.ts"

const base: DiagTask = { key: "a#1", cache_read: 0, cache_read_rate: 0.5, cost: 10, local_test_sec: 0, review_rounds: 0 }
const find = (tasks: DiagTask[], id: string) => diagnose(tasks).find((p) => p.id === id)!

test("캐시 읽기는 6천만을 넘은 작업만 고르고 넘은 토큰의 캐시 읽기 단가로 더 든 비용을 추정한다", () => {
  const p = find(
    [
      { ...base, key: "over", cache_read: 80_000_000 },
      { ...base, key: "edge", cache_read: 60_000_000 },
    ],
    "cache-read",
  )
  assert.deepEqual(p.tasks, [{ key: "over", extra: 10 }])
  assert.equal(p.extra_total, 10)
  assert.match(p.method, /캐시 읽기 단가/)
})

test("로컬 테스트 30분과 리뷰 4회는 넘은 비율만큼의 작업 비용이고 기준과 같으면 고르지 않는다", () => {
  assert.deepEqual(
    find(
      [
        { ...base, local_test_sec: 3600 },
        { ...base, key: "edge", local_test_sec: 1800 },
      ],
      "local-tests",
    ).tasks,
    [{ key: "a#1", extra: 5 }],
  )
  assert.deepEqual(
    find(
      [
        { ...base, review_rounds: 5 },
        { ...base, key: "edge", review_rounds: 4 },
      ],
      "reviews",
    ).tasks,
    [{ key: "a#1", extra: 2 }],
  )
})

test("한도로 이어 받은 작업은 바뀌기 전 worker 비용이고 비용을 모르면 합계에서 빼고 수를 센다", () => {
  const p = find(
    [
      { ...base, handoff_cost: 3 },
      { ...base, key: "b", handoff_cost: null },
      { ...base, key: "c" },
    ],
    "limit-handoff",
  )
  assert.equal(p.tasks.length, 2)
  assert.equal(p.extra_total, 3)
  assert.equal(p.unknown, 1)
})

test("해당 작업의 비용을 모두 모르면 더 든 비용을 0 이 아니라 비워 둔다", () => {
  const task = { key: "a", cache_read: null, cache_read_rate: null, cost: null, local_test_sec: null, review_rounds: 8 }
  const reviews = diagnose([task]).find((p) => p.id === "reviews")!
  assert.equal(reviews.extra_total, null)
  assert.equal(reviews.unknown, 1)
  assert.equal(diagnose([]).find((p) => p.id === "reviews")!.extra_total, 0)
})
