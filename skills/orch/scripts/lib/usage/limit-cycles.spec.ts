// 한도 판독을 초기화 주기로 묶는 규칙(model-measurement 설계 「계정 기록」).
import assert from "node:assert/strict"
import { test } from "node:test"
import { mergeReadings, resetCuts } from "./limit-cycles.ts"

const reading = (at: string, resetsAt: string, used: number) => ({
  provider: "claude",
  account: "acct",
  at: Date.parse(at),
  windows: [{ label: "주간", used, resetsAt: Date.parse(resetsAt) }],
})

test("초기화 시각이 반올림 경계를 1초씩 넘나들어도 한 주기로 쌓는다", () => {
  for (const [first, second] of [
    ["2026-12-14T09:29:59Z", "2026-12-14T09:30:01Z"],
    ["2026-12-14T09:30:01Z", "2026-12-14T09:29:59Z"],
  ]) {
    const got = Object.values(mergeReadings(mergeReadings({}, [reading("2026-12-10T00:00:00Z", first, 40)]), [reading("2026-12-10T01:00:00Z", second, 55)]))
    assert.deepEqual(
      got.map((cycle) => [cycle.max_used, cycle.last_at]),
      [[55, "2026-12-10T01:00:00.000Z"]],
    )
    assert.equal(resetCuts(got, "claude", Date.parse("2026-12-13T00:00:00Z"), Date.parse("2026-12-15T00:00:00Z")).length, 1)
  }
})

test("초기화 시각이 한 시간 떨어진 주기는 따로 쌓는다", () => {
  const got = mergeReadings({}, [reading("2026-12-10T00:00:00Z", "2026-12-14T09:00:00Z", 40), reading("2026-12-10T01:00:00Z", "2026-12-14T10:00:00Z", 55)])
  assert.equal(Object.keys(got).length, 2)
})
