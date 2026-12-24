// core/model-names.ts 의 모델 이름 맞추기를 값만으로 본다.
import assert from "node:assert/strict"
import { test } from "node:test"
import { canonicalModel, mixedModels, parseModel, sameCandidate, sameFamily } from "./model-names.ts"

test("끝에 날짜가 붙은 Claude id 는 날짜를 뗀 id 와 같은 모델이다", () => {
  assert.equal(canonicalModel("claude-haiku-4-5-20251001"), "claude-haiku-4-5")
  assert.deepEqual(parseModel("claude-haiku-4-5-20251001"), { provider: "claude", family: "haiku", generation: [4, 5] })
  assert.equal(mixedModels({ models: ["claude-opus-5-5", "claude-opus-5-5-20260901"] }), false)
  const worker = (model: string) => ({ agent: "claude", model, effort: "high" })
  assert.equal(sameCandidate(worker("claude-opus-5-5"), worker("claude-opus-5-5-20260901")), true)
  // 날짜가 아닌 값은 그대로다
  assert.equal(canonicalModel("gpt-6.2-sol"), "gpt-6.2-sol")
  assert.equal(canonicalModel("claude-opus-5-6"), "claude-opus-5-6")
  assert.equal(sameFamily("claude-opus-5-5", "claude-opus-5-6-20260901"), true)
})
