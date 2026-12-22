// 4등급 구현의 리뷰에 Opus 5.6 high 를 받는 예외(이슈 #1372)
import assert from "node:assert/strict"
import { test } from "node:test"
import { readSelectionTable } from "../accounts/limit-table.ts"
import { belowReviewFloor, reviewerFor, reviewFloorOf } from "./review-spec.ts"

const table = readSelectionTable()
const floorOf = (agent: string, model: string, effort: string) => reviewFloorOf([{ agent, model, effort, dispatch: "d" }], table)!

test("Astra 가 만든 PR 은 Claude Opus 5.6 high 로 리뷰하고 띄우기의 등급 검사에서 거절되지 않는다", () => {
  const floor = floorOf("codex", "gpt-6.3-astra", "medium")
  const reviewer = reviewerFor("codex", table, floor)
  assert.deepEqual([reviewer?.model, reviewer?.effort], ["claude-opus-5-6", "high"])
  assert.equal(belowReviewFloor(reviewer!, floor, table), null)
  assert.match(belowReviewFloor({ agent: "claude", model: "claude-opus-5-6", effort: "medium" }, floor, table) ?? "", /보다 낮다/)
  assert.match(belowReviewFloor({ agent: "claude", model: "claude-sonnet-5-6", effort: "high" }, floor, table) ?? "", /보다 낮다/)
})

test("Opus 가 만든 PR 의 리뷰 후보는 전과 같이 Sol high 다", () => {
  const reviewer = reviewerFor("claude", table, floorOf("claude", "claude-opus-5-6", "high"))
  assert.deepEqual([reviewer?.agent, reviewer?.model, reviewer?.effort], ["codex", "gpt-6.2-sol", "high"])
})
