// 작업 도중 모델이 바뀐 실행의 판독, 비용, 비교 제외(이슈 #1372)
import assert from "node:assert/strict"
import { mkdirSync, writeFileSync } from "node:fs"
import { join } from "node:path"
import { after, test } from "node:test"
import { tempDir } from "../../../../../modules/testkit/temp.ts"
import { collectCandidateObservations, collectRoutingCohorts, type CandidateRecord } from "../../core/routing-candidates.ts"
import { recordCost } from "../../core/task-cost.ts"
import { loadModelPrices } from "./model-prices.ts"
import { mixedCount, reportRows } from "./routing-report.ts"
import type { RoutingRecord } from "./routing-log.ts"
import { claudeProjectName, claudeUsage } from "./tokens-claude.ts"
import { codexUsage } from "./tokens-codex.ts"

const loaded = loadModelPrices()
assert.ok(loaded.ok)
const prices = loaded.ok ? loaded.prices : new Map()
const AT = Date.parse("2026-12-22T01:00:00Z")
const saved = { claude: process.env.CLAUDE_CONFIG_DIR, codex: process.env.CODEX_HOME }
after(() => {
  for (const [name, value] of [
    ["CLAUDE_CONFIG_DIR", saved.claude],
    ["CODEX_HOME", saved.codex],
  ] as const) {
    if (value === undefined) delete process.env[name]
    else process.env[name] = value
  }
})
const window = (worktree: string) => ({ worktree, from: AT - 1000, until: AT + 100_000 })
const answer = (id: string, model: string, input: number) => JSON.stringify({ type: "assistant", timestamp: new Date(AT).toISOString(), message: { id, model, usage: { input_tokens: input } } })

test("Claude 세션의 모델이 바뀌면 모델별 토큰을 나누고 하위 에이전트 모델은 바뀐 것으로 세지 않는다", () => {
  const home = tempDir("mixed-claude-")
  const worktree = join(home, "wt")
  process.env.CLAUDE_CONFIG_DIR = home
  const dir = join(home, "projects", claudeProjectName(worktree))
  mkdirSync(join(dir, "s1", "subagents"), { recursive: true })
  writeFileSync(join(dir, "s1.jsonl"), [answer("a", "claude-opus-5-5", 1_000_000), answer("b", "claude-opus-5-6", 2_000_000), answer("c", "<synthetic>", 0)].join("\n") + "\n")
  writeFileSync(join(dir, "s1", "subagents", "agent-x.jsonl"), answer("d", "claude-sonnet-5-6", 1_000_000) + "\n")
  const usage = claudeUsage(window(worktree))
  assert.deepEqual(usage?.models, ["claude-opus-5-5", "claude-opus-5-6"])
  assert.equal(usage?.tokens.input, 4_000_000)
  assert.deepEqual(Object.keys(usage?.model_tokens ?? {}).sort(), ["claude-opus-5-5", "claude-opus-5-6", "claude-sonnet-5-6"])
})

test("Codex 세션은 turn_context 의 모델마다 누적 토큰의 늘어난 몫을 나눈다", () => {
  const home = tempDir("mixed-codex-")
  const worktree = join(home, "wt")
  process.env.CODEX_HOME = home
  const day = join(home, "sessions", "2026", "12", "22")
  mkdirSync(day, { recursive: true })
  const at = new Date(AT).toISOString()
  const total = (input: number) => JSON.stringify({ timestamp: at, type: "event_msg", payload: { type: "token_count", info: { total_token_usage: { input_tokens: input } } } })
  const context = (model: string) => JSON.stringify({ timestamp: at, type: "turn_context", payload: { model } })
  writeFileSync(
    join(day, "rollout-mixed.jsonl"),
    [JSON.stringify({ type: "session_meta", payload: { cwd: worktree, timestamp: at, source: "cli" } }), context("gpt-6.2-sol"), total(100), context("gpt-6.3-astra"), total(350)].join("\n") + "\n",
  )
  const usage = codexUsage(window(worktree))
  assert.equal(usage?.tokens.input, 350)
  assert.equal(usage?.model_tokens?.["gpt-6.2-sol"].input, 100)
  assert.equal(usage?.model_tokens?.["gpt-6.3-astra"].input, 250)
  assert.deepEqual(usage?.models, ["gpt-6.2-sol", "gpt-6.3-astra"])
})

const million = (input: number) => ({ input, output: null, cache_read: null, cache_write: null })
function record(pr: number, models: string[], launched = "claude-opus-5-5"): CandidateRecord & RoutingRecord {
  const model_tokens = Object.fromEntries(models.map((model) => [model, million(1_000_000)]))
  return {
    version: 1,
    repo: "repo",
    pr,
    outcome: "merged",
    merged_at: "2026-12-22T00:00:00.000Z",
    closed_at: null,
    task_row: "impl-explore",
    dispatches: [
      {
        dispatch: `d${pr}`,
        at: "2026-12-21T23:00:00.000Z",
        effective: { agent: "claude", model: launched, effort: "medium" },
        opened_pr: true,
        tokens: million(models.length * 1_000_000),
        models,
        model_tokens,
      },
    ],
  } as unknown as CandidateRecord & RoutingRecord
}

test("모델이 섞인 실행의 비용은 모델별 단가로 더하고 모델 비교 집계에서 빼며 뺀 건수를 낸다", () => {
  const mixed = record(1, ["claude-opus-5-5", "claude-sonnet-5-6"])
  const plain = record(2, ["claude-opus-5-6"], "claude-opus-5-5")
  // opus 5.5 입력 4달러와 sonnet 5.6 입력 2달러
  assert.equal(recordCost(mixed, null, prices).value, 6)
  assert.equal(recordCost(plain, null, prices).value, 4)
  const eligible = [{ agent: "claude", model: "claude-opus-5-6", effort: "medium" }]
  const got = collectCandidateObservations([mixed, plain], eligible, { prices, factor: null })
  assert.equal(got.length, 1)
  // 실제로 쓴 모델이 하나면 띄우기 기록의 5.5 가 아니라 5.6 의 실적이다
  assert.equal(got[0].model, "claude-opus-5-6")
  assert.equal(got[0].prs, 1)
  const cohorts = collectRoutingCohorts([mixed, plain], [], eligible, "impl-explore", { now: Date.parse("2026-12-23T00:00:00Z"), prices, factor: null })
  assert.equal(cohorts.excluded_mixed, 1)
  assert.equal(mixedCount([mixed, plain]), 1)
  const rows = reportRows([mixed, plain], prices)
  assert.deepEqual(
    rows.map((row) => [row.model, row.samples]),
    [["claude-opus-5-6", 1]],
  )
})

test("모델 칸이 없는 옛 기록은 띄우기 기록의 모델로 계속 센다", () => {
  const old = record(3, ["claude-opus-5-5"])
  delete old.dispatches[0].models
  delete old.dispatches[0].model_tokens
  assert.equal(recordCost(old, null, prices).value, 4)
  assert.equal(collectCandidateObservations([old], [], { prices, factor: null })[0].model, "claude-opus-5-5")
  assert.equal(mixedCount([old]), 0)
})
