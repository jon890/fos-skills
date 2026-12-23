// 단가표(references/model-prices.md) 판독과 비용 계산(core/task-cost.ts). 계약은 docs/features/routing/model-measurement/design.md 의 「단가표」 다.
import assert from "node:assert/strict"
import { writeFileSync } from "node:fs"
import { join } from "node:path"
import { test } from "node:test"
import { tempDir } from "../../../../../modules/testkit/temp.ts"
import { canonicalModel } from "../../core/model-names.ts"
import { NO_PRICE, NO_TOKENS, recordCost, recordTokens, tokenCost } from "../../core/task-cost.ts"
import { loadModelPrices, parseModelPrices, readModelPrices } from "./model-prices.ts"

const TABLE =
  "# x\n\n## 단가\n\n| 모델 id | 입력 | 출력 | 캐시 읽기 | 캐시 쓰기 | 확인한 날 | 출처 |\n| --- | --- | --- | --- | --- | --- | --- |\n" +
  "| `claude-opus-5-5` | 4 | 20 | 0.2 | 5 | 2026-11-06 | a |\n| `gpt-6.2-sol` | 2 | 10 | 0.1 | - | 2026-11-27 | b |\n| `half` | 1 |  | 0.1 | - | 2026-12-12 | c |\n"

test("플러그인 단가표의 모든 줄에 네 단가가 있고 grok-4.7 은 20만 토큰 미만 구간의 입력 2, 출력 6, 캐시 읽기 0.5 다", () => {
  const prices = readModelPrices()
  assert.ok(prices.size >= 10)
  for (const [id, price] of prices)
    for (const key of ["input", "output", "cache_read", "cache_write"] as const) {
      assert.notEqual(price[key], undefined, `${id} 의 ${key} 단가가 비었다`)
    }
  assert.deepEqual(prices.get("grok-4.7"), { input: 2, output: 6, cache_read: 0.5, cache_write: null })
})

test("항목마다 토큰과 단가를 곱해 더하고 - 항목과 null 토큰은 더하지 않는다", () => {
  const prices = parseModelPrices(TABLE)
  assert.deepEqual(tokenCost({ input: 1_000_000, output: 100_000, cache_read: 1_000_000, cache_write: 1_000_000 }, "opus", prices), { value: 11.2 })
  assert.deepEqual(tokenCost({ input: 1_000_000, output: 0, cache_read: 1_000_000, cache_write: 5_000_000 }, "gpt-6.2-sol", prices), { value: 2.1 })
  assert.deepEqual(tokenCost({ input: 1_000_000, output: null, cache_read: null, cache_write: null }, "claude-opus-5-5", prices), { value: 4 })
})

test("표에 없는 모델이나 토큰이 있는 항목의 단가가 비면 0 이 아니라 단가 없음이다", () => {
  const prices = parseModelPrices(TABLE)
  assert.deepEqual(tokenCost({ input: 1, output: 1, cache_read: 0, cache_write: 0 }, "grok-4.7-build", prices), { value: null, reason: NO_PRICE })
  assert.deepEqual(tokenCost({ input: 1, output: 1, cache_read: 0, cache_write: 0 }, "half", prices), { value: null, reason: NO_PRICE })
  assert.deepEqual(tokenCost({ input: 1, output: 0, cache_read: 0, cache_write: 0 }, "half", prices), { value: 1e-6 })
  assert.deepEqual(tokenCost(null, "claude-opus-5-5", prices), { value: null, reason: NO_TOKENS })
  assert.deepEqual(tokenCost({ input: null, output: null, cache_read: null, cache_write: null }, "claude-opus-5-5", prices), { value: null, reason: NO_TOKENS })
})

test("단가 파일이 없으면 읽기 실패이고 같은 경로를 비용 계산이 읽으면 빈 표다", () => {
  const missing = join(tempDir("model-prices-"), "missing.md")
  const loaded = loadModelPrices(missing)
  assert.equal(loaded.ok, false)
  if (loaded.ok) return
  assert.match(loaded.failure, /ENOENT/)
  assert.equal(readModelPrices(missing).size, 0)
  const empty = join(tempDir("model-prices-"), "empty.md")
  writeFileSync(empty, "# 제목\n")
  const parsed = loadModelPrices(empty)
  assert.equal(parsed.ok, true)
  if (!parsed.ok) return
  assert.equal(parsed.prices.size, 0)
})

test("단가표 제목이나 칸이 없으면 빈 표다", () => {
  assert.equal(parseModelPrices("| 모델 id | 입력 |\n| --- | --- |\n| `a` | 1 |\n").size, 0)
  assert.equal(parseModelPrices("## 단가\n| 모델 id | 입력 | 출력 |\n| --- | --- | --- |\n| `a` | 1 | 2 |\n").size, 0)
})

test("Grok 세션의 모델 id 꼬리를 떼어 단가표 열쇠와 맞춘다", () => {
  assert.equal(canonicalModel("grok-4.7-build"), "grok-4.7")
  assert.equal(canonicalModel("grok-4.7"), "grok-4.7")
  assert.equal(canonicalModel("fable"), "claude-fable-5-2")
  assert.equal(canonicalModel("gpt-6.2-sol"), "gpt-6.2-sol")
})

const codex = { dispatches: [{ agent: "codex", effective: { agent: "codex" } }] }
const tokens = { input: 400, output: 40, cache_read: 800, cache_write: 0 }

test("옛 Codex 세션 판독 기록만 홈 중복 수로 나누고 새 판독과 Orca 사용량 기록은 그대로 읽는다", () => {
  assert.deepEqual(recordTokens({ ...codex, tokens, tokens_source: "session" }, 4), { input: 100, output: 10, cache_read: 200, cache_write: 0 })
  assert.deepEqual(recordTokens({ ...codex, tokens, tokens_source: "session", tokens_reader: 2 }, 4), tokens)
  assert.deepEqual(recordTokens({ ...codex, tokens, tokens_source: "orca-usage" }, 4), tokens)
  assert.deepEqual(recordTokens({ dispatches: [{ agent: "claude" }], tokens, tokens_source: "session" }, 4), tokens)
})

test("Claude 와 Codex 가 섞인 옛 기록은 Codex 몫만 나눌 수 없어 토큰 기록 없음이다", () => {
  const mixed = { dispatches: [{ agent: "claude" }, { agent: "codex" }], tokens, tokens_source: "session" }
  assert.equal(recordTokens(mixed, 4), null)
  assert.equal(recordTokens({ ...mixed, tokens_reader: 2 }, 4), tokens)
})

test("모델을 바꿔 다시 띄운 PR 의 비용은 dispatch 마다 그 모델 단가로 더하고 옛 기록만 PR 을 연 모델 단가를 쓴다", () => {
  const prices = new Map([
    ["claude-opus-5-5", { input: 4, output: 20, cache_read: 0.4, cache_write: 5 }],
    ["claude-sonnet-5-5", { input: 2, output: 10, cache_read: 0.2, cache_write: 2.5 }],
  ])
  const million = { input: 1_000_000, output: 0, cache_read: 0, cache_write: 0 }
  const opus = { effective: { agent: "claude", model: "claude-opus-5-5" }, opened_pr: false, tokens: million }
  const sonnet = { effective: { agent: "claude", model: "claude-sonnet-5-5" }, opened_pr: true, tokens: million }
  const total = { input: 2_000_000, output: 0, cache_read: 0, cache_write: 0 }
  assert.deepEqual(recordCost({ tokens_reader: 2, tokens_source: "session", tokens: total, dispatches: [opus, sonnet] }, 4, prices), { value: 6 })
  const legacy = [
    { ...opus, tokens: undefined },
    { ...sonnet, tokens: undefined },
  ]
  assert.deepEqual(recordCost({ tokens_source: "session", tokens: total, dispatches: legacy }, 4, prices), { value: 4 })
  const unknown = { ...opus, effective: { agent: "claude", model: "claude-unknown" } }
  assert.deepEqual(recordCost({ tokens_reader: 2, tokens_source: "session", tokens: total, dispatches: [unknown, sonnet] }, 4, prices), { value: null, reason: NO_PRICE })
})
