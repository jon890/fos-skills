// 멈춘 단계 판정(core/movement.ts 의 stalledStages)이 항목에서 제외한 PR 을 다루는 규칙. 나머지 판정은 lib/advance/movement.spec.ts 가 본다.
import assert from "node:assert/strict"
import { test } from "node:test"
import { stalledStages } from "./movement.ts"
import type { StageOptions } from "./movement.ts"

const launches = [{ dispatch: "ctx_9", branch: "feat/a" }]
const item = (id: string) => ({ id, status: "doing", pr: 12, details: [{ text: "1. [auto] 다음", done: false }] })

// 두 항목에 같은 PR 이 걸려 있고 a 만 ignored 를 준다
function stalled(openPrs: StageOptions["openPrs"], ignored: string[] = [], dispatches = new Set<string>()): string[] {
  const fact = { mark: "auto" as const, step: "1. [auto] 다음", launches }
  const steps: StageOptions["steps"] = new Map([
    ["a", { ...fact, ignored: new Set(ignored) }],
    ["b", fact],
  ])
  return stalledStages([item("a"), item("b")], new Set(), new Map(), () => false, { autoAdvance: true, steps, openPrs, dispatches }).map((row) => row.id)
}

test("제외한 PR 이 열려 있어도 그 항목의 멈춘 단계는 알리고, 같은 PR 이 걸린 다른 항목은 전처럼 보류한다", () => {
  const byNumber = [{ number: "12", branch: "other" }]
  const byBranch = [{ number: "12", branch: "feat/a" }]
  for (const open of [byNumber, byBranch]) {
    assert.deepEqual(stalled(open), [], "제외하지 않은 PR 은 두 항목을 모두 붙잡는다")
    assert.deepEqual(stalled(open, ["12"]), ["a"])
  }
})

test("제외한 PR 말고 다른 PR 이나 살아 있는 worker 가 있거나 PR 목록을 모르면 전처럼 보류한다", () => {
  assert.deepEqual(stalled([{ number: "13", branch: "feat/a" }], ["12"]), [])
  assert.deepEqual(stalled([{ number: "12", branch: "feat/a" }], ["12"], new Set(["ctx_9"])), [])
  assert.deepEqual(stalled(null, ["12"]), [])
})
