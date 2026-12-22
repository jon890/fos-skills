// 모델 등급 표(references/agent-selection.md 「모델 등급」)의 판독과, 모델 표와 한도 표에 있는 모델이 등급 표에도 있는지 본다.
import assert from "node:assert/strict"
import { test } from "node:test"
import { modelPolicies } from "../spec/selection.ts"
import { limitRows, readSelectionTable } from "./limit-table.ts"
import { gradeOf, gradeReviewers, gradeRows } from "./model-grade.ts"

const TABLE = readSelectionTable()
const grade = (model: string | null, effort: string | null = null) => gradeOf(TABLE, { model, effort })

test("모델 표와 한도 표에 적힌 모델은 모두 등급이 있다", () => {
  const workers = [...modelPolicies(TABLE).values()].flatMap((policy) => policy.workers)
  const limits = limitRows(TABLE).flatMap((row) => [row.from, ...row.same])
  assert.ok(workers.length > 0 && limits.length > 0)
  for (const worker of [...workers, ...limits]) assert.notEqual(gradeOf(TABLE, worker), null, `${worker.model} ${worker.effort}`)
})

test("등급마다 적힌 리뷰 후보는 자기 등급보다 낮지 않다", () => {
  const rows = gradeRows(TABLE)
  assert.ok(rows.length > 0)
  for (const row of rows) for (const worker of row.reviewers) assert.equal(gradeOf(TABLE, worker), row.grade, worker.model)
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
  assert.equal(gradeOf("표가 없다", { model: "opus", effort: null }), null)
})
