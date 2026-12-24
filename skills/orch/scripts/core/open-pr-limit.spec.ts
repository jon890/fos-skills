// 열린 PR 상한의 판단(core/open-pr-limit.ts)을 값만 넣어 본다.
import assert from "node:assert/strict"
import { test } from "node:test"
import { limited, limitReason, openPrLimit, takesTurn, unopenedCount } from "./open-pr-limit.ts"

test("설정이 없으면 상한은 0 이고, 0 이면 열린 PR 이 아무리 많아도 기다리지 않는다", () => {
  assert.equal(openPrLimit({}), 0)
  assert.equal(limitReason(0, 100, 10, 10), null)
})

test("상한보다 하나 적으면 시작하고 상한에 이르면 열린 PR 수와 상한을 이유로 적는다", () => {
  assert.equal(limitReason(15, 14, 0, 0), null)
  assert.equal(limitReason(15, 15, 0, 0), "열린 PR 15개, 상한 15개")
  assert.equal(limitReason(15, 43, 2, 3), "열린 PR 43개, 상한 15개")
})

test("열린 PR 이 상한보다 적으면 자리를 채운 다른 작업의 수를 이유에 함께 적는다", () => {
  assert.equal(limitReason(3, 1, 2, 4), "열린 PR 1개, 시작했지만 PR 이 없는 작업 2개, 상한 3개")
  assert.equal(limitReason(3, 1, 1, 1), "열린 PR 1개, 시작했지만 PR 이 없는 작업 1개, 먼저 등록한 새 작업 1개, 상한 3개")
})

test("시작한 작업은 브랜치마다 한 번만 세고, 이미 PR 을 연 브랜치는 세지 않는다", () => {
  const open = { count: 1, branches: new Set(["feat/a"]) }
  assert.equal(unopenedCount(open, ["feat/a", "feat/b", "feat/b", "feat/c"]), 2)
})

test("이어 고치는 일과 이유를 적어 넘긴 일은 상한을 보지 않는다", () => {
  assert.equal(limited({ newWork: "pr" }), true)
  assert.equal(limited({ newWork: "no-pr" }), true)
  assert.equal(limited({}), false)
  assert.equal(limited({ newWork: "pr", openPrAck: "급한 수정" }), false)
})

test("PR 을 열지 않거나 지금 시작할 수 없는 앞 항목은 뒤 항목의 자리를 차지하지 않는다", () => {
  assert.equal(takesTurn({ newWork: "pr" }, 100), true)
  assert.equal(takesTurn({ newWork: "pr", retry: { at: 100 } }, 100), true, "다시 시도할 시각이 됐다")
  for (const row of [
    { newWork: "no-pr" as const },
    { newWork: "pr" as const, retry: { at: 101 } },
    { newWork: "pr" as const, outcome: {} },
    { newWork: "pr" as const, claimedAt: 1 },
    { newWork: "pr" as const, cloudOnly: true as const, cloudBlocked: "계정 없음" },
  ])
    assert.equal(takesTurn(row, 100), false, JSON.stringify(row))
})
