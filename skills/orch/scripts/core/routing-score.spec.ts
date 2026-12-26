import assert from "node:assert/strict"
import { test } from "node:test"
import { rankRoutingCohorts } from "./routing-score.ts"
import type { Cohort, CohortCandidate, Metric, RoutingCohorts } from "./routing-candidates.ts"

const metric = (value: number | null, observed = 5): Metric => ({ value, observed, missing: 0, reasons: {} })

function cell(cost: number, time: number, more: Partial<Cohort> = {}): Cohort {
  return {
    prs: 10,
    merged: 5,
    cost_merged: 5,
    cost_per_pr: metric(cost),
    merge_minutes_median: metric(time),
    ci_failures_per_pr: metric(0.5),
    redispatch_ratio: metric(0.3),
    follow_up_ratio: metric(0.2),
    human_questions_per_pr: metric(2),
    severe_per_pr: metric(10),
    review_observations: { counts: { P0: 10 }, by_relation: { same: 10 } },
    ...more,
  }
}

function model(name: string, small: Cohort, medium = small, large = small): CohortCandidate {
  return { agent: "codex", model: name, effort: null, eligible: true, ...small, by_size: { small, medium, large }, by_repo: {}, by_result_size: {} }
}

function rank(candidates: CohortCandidate[], row = "impl-planned", weights: RoutingCohorts["size_weights"] = { small: 1, medium: 0, large: 0 }) {
  return rankRoutingCohorts({ row, period: { from: 1, until: 2 }, size_weights: weights, candidates })
}

test("지표별 5건과 품질 상한은 통과하고 4건과 기준 초과를 함께 기록한다", () => {
  const over = cell(1, 10, {
    ci_failures_per_pr: metric(0.51, 4),
    redispatch_ratio: metric(0.31),
    follow_up_ratio: metric(0.21),
    human_questions_per_pr: metric(2.01),
    cost_per_pr: metric(1, 4),
  })
  const got = rank([model("qualified", cell(2, 20)), model("over", over)])
  assert.equal(got.recommendations[0].model, "qualified")
  assert.deepEqual(
    got.candidates[1].issues.map(({ metric, reason }) => [metric, reason]),
    [
      ["ci_failures_per_pr", "측정 부족"],
      ["ci_failures_per_pr", "기준 초과"],
      ["redispatch_ratio", "기준 초과"],
      ["follow_up_ratio", "기준 초과"],
      ["human_questions_per_pr", "기준 초과"],
      ["cost_per_pr", "측정 부족"],
    ],
  )
  assert.equal(got.candidates[1].rank, null)
})

test("질문 4회는 설계 계열에서 허용하고 구현이나 4회 초과 설계에서는 보류한다", () => {
  const four = model("four", cell(1, 20, { human_questions_per_pr: metric(4) }))
  const over = model("over", cell(1, 20, { human_questions_per_pr: metric(4.01) }))
  for (const row of ["design", "hard-design", "ui-design"]) {
    assert.deepEqual(
      rank([four, over], row).recommendations.map((c) => c.model),
      ["four"],
    )
  }
  assert.deepEqual(rank([four]).recommendations, [])
})

test("양의 비중인 칸은 비용을 아는 머지가 필요하고 비중이 0인 칸은 순위에서 제외한다", () => {
  const c = model("sample", cell(2, 20), cell(0, 0, { cost_merged: 0, cost_per_pr: metric(null) }))
  assert.equal(rank([c]).candidates[0].rank, 1)
  const absent = rank([c], "design", { small: 0.9, medium: 0.1, large: 0 })
  assert.equal(absent.candidates[0].issues[0].reason, "비용을 아는 머지 없음")
  assert.deepEqual(absent.recommendations, [])
  assert.deepEqual(rank([c], "design", null).recommendations, [])
  assert.deepEqual(rank([{ ...c, eligible: false }]).recommendations, [])
})

test("최저가의 105%까지 시간으로 비교하고 시간 유효 관측이 부족하면 전체 묶음을 비용으로 비교한다", () => {
  const cheap = model("cheap", cell(10, 40))
  const faster = model("faster", cell(10.5, 10))
  const outside = model("outside", cell(10.51, 1))
  assert.deepEqual(
    rank([outside, cheap, faster]).candidates.map((c) => [c.model, c.rank, c.weighted_minutes]),
    [
      ["faster", 1, 10],
      ["cheap", 2, 40],
      ["outside", 3, null],
    ],
  )
  const fourTimes = model("faster", cell(10.5, 10, { merge_minutes_median: metric(10, 4) }))
  assert.deepEqual(
    rank([outside, cheap, fourTimes]).candidates.map((c) => [c.model, c.rank, c.weighted_minutes]),
    [
      ["cheap", 1, null],
      ["faster", 2, null],
      ["outside", 3, null],
    ],
  )
})

test("최저 비용이 0이면 0인 후보끼리 가중 시간으로 비교하고 동률은 후보 키 순의 공동 1위다", () => {
  const make = (name: string) => model(name, cell(0, 10), cell(0, 30), cell(0, 50))
  const got = rank([make("z"), model("paid", cell(0.01, 0)), make("a")], "design", { small: 0.6, medium: 0.3, large: 0.1 })
  assert.deepEqual(
    got.candidates.map((c) => [c.model, c.rank, c.weighted_minutes]),
    [
      ["a", 1, 20],
      ["z", 1, 20],
      ["paid", 3, null],
    ],
  )
  assert.deepEqual(
    got.recommendations.map((c) => c.model),
    ["a", "z"],
  )
})
