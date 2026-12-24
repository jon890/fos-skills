// 모델 등급 표(core/model-table.ts 의 MODEL_GRADES)로 등급을 찾는 규칙과, 모델 표와 한도 표에 있는 모델이 등급 표에도 있는지 본다.
import assert from "node:assert/strict"
import { test } from "node:test"
import { MODEL_TABLE as TABLE } from "../../core/model-table.ts"
import { gradeOf, gradeReviewers, reviewsAt } from "./model-grade.ts"

const grade = (model: string | null, effort: string | null = null) => gradeOf(TABLE, { model, effort })

test("모델 표와 한도 표에 적힌 모델은 모두 등급이 있다", () => {
  const workers = TABLE.rows.flatMap((row) => row.candidates)
  const limits = TABLE.limits.flatMap((row) => [row.from, ...row.same, ...(row.lower ? [row.lower] : [])])
  assert.ok(workers.length > 0 && limits.length > 0)
  for (const worker of [...workers, ...limits]) assert.notEqual(gradeOf(TABLE, worker), null, `${worker.model} ${worker.effort}`)
})

test("등급마다 적힌 리뷰 후보는 자기 등급이거나 그 줄의 리뷰 예외다", () => {
  const rows = TABLE.grades
  assert.ok(rows.length > 0)
  for (const row of rows) for (const worker of row.reviewers) assert.ok(gradeOf(TABLE, worker) === row.grade || reviewsAt(TABLE, row.grade, worker), `${row.grade} ${worker.model}`)
  const grades = gradeReviewers(TABLE).map((worker) => gradeOf(TABLE, worker)!)
  assert.deepEqual(
    grades,
    [...grades].sort((a, b) => a - b),
  )
})

test("Sol 은 effort 가 high 이상이면 Opus 와, 그보다 낮거나 없으면 Sonnet 과 같은 등급이다", () => {
  for (const effort of ["high", "xhigh", "max", "ultra"]) assert.equal(grade("gpt-6.2-sol", effort), grade("claude-opus-5-5", "medium"), effort)
  for (const effort of ["medium", "low", "기본", null]) assert.equal(grade("gpt-6.2-sol", effort), grade("claude-sonnet-5-5", "high"), String(effort))
  assert.ok(grade("claude-opus-5-5")! > grade("claude-sonnet-5-5")!)
  assert.ok(grade("gpt-6.3-astra", "medium")! > grade("claude-opus-5-5")!)
})

test("계열 이름, 새 세대, Grok 세션 이름은 같은 계열의 등급이고 표에 없는 모델은 등급이 없다", () => {
  assert.equal(grade("opus"), grade("claude-opus-5-5"))
  assert.equal(grade("gpt-7-sol", "high"), grade("gpt-6.2-sol", "high"))
  assert.equal(grade("grok-4.7-build", "medium"), grade("grok-4.7", "high"))
  assert.equal(grade("gpt-6.2-nova", "high"), null)
  assert.equal(grade(null), null)
})

test("4등급 리뷰는 Opus 5.6 high 를 받고 더 낮은 effort, 옛 세대, Sonnet 은 받지 않으며 Opus 의 등급은 3 그대로다", () => {
  assert.equal(grade("claude-opus-5-6", "high"), 3)
  assert.equal(reviewsAt(TABLE, 4, { model: "claude-opus-5-6", effort: "high" }), true)
  assert.equal(reviewsAt(TABLE, 4, { model: "claude-opus-5-6", effort: "medium" }), false)
  assert.equal(reviewsAt(TABLE, 4, { model: "claude-opus-5-5", effort: "high" }), false)
  assert.equal(reviewsAt(TABLE, 4, { model: "claude-sonnet-5-6", effort: "high" }), false)
})

test("띄우기 준비가 계열 이름으로 바꾼 Opus 도 세대를 최신으로 보고 4등급 리뷰를 맡긴다", () => {
  assert.equal(reviewsAt(TABLE, 4, { model: "opus", effort: "high" }), true)
  assert.equal(reviewsAt(TABLE, 4, { model: "opus", effort: "medium" }), false)
  assert.equal(reviewsAt(TABLE, 4, { model: "sonnet", effort: "high" }), false)
})
