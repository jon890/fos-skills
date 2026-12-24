// core/task-cost.ts 의 실행과 작업 비용을 값만으로 본다. 단가표와 항목별 계산은 lib/usage/model-prices.spec.ts 가 본다.
import assert from "node:assert/strict"
import { test } from "node:test"
import { dispatchCost, NO_TOKENS, recordCost, type Prices, type Tokens } from "./task-cost.ts"

const NONE: Tokens = { input: null, output: null, cache_read: null, cache_write: null }
const ONE: Tokens = { ...NONE, input: 1_000_000 }
const prices: Prices = new Map([["claude-opus-5-5", { input: 4, output: 20, cache_read: 0.2, cache_write: 5 }]])
const run = (tokens: Tokens) => ({ agent: "claude", model: "claude-opus-5-5", tokens })

test("토큰을 하나도 알 수 없으면 0 달러가 아니라 토큰 기록 없음이다", () => {
  const missing = { value: null, reason: NO_TOKENS }
  assert.deepEqual(dispatchCost({ model_tokens: { "claude-opus-5-5": NONE } }, "claude-opus-5-5", prices), missing)
  assert.deepEqual(recordCost({ dispatches: [run(NONE), run(NONE)] }, null, prices), missing)
  assert.deepEqual(recordCost({ dispatches: [run(NONE), run(ONE)] }, null, prices), { value: 4 }, "아는 실행이 있으면 지금처럼 그것만 더한다")
  assert.deepEqual(recordCost({ dispatches: [run({ ...NONE, input: 0 })] }, null, prices), { value: 0 }, "0 으로 기록한 토큰은 0 이다")
})

test("날짜가 붙은 모델 id 도 같은 단가로 계산한다", () => {
  assert.deepEqual(dispatchCost({ tokens: ONE }, "claude-opus-5-5-20260901", prices), { value: 4 })
})
