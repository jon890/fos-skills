import assert from "node:assert/strict"
import { test } from "node:test"
import { allocateRouting } from "./routing-allocation.ts"
import type { PolicyCandidate, Snapshot, StoredCandidate, StoredRow } from "./routing-policy.schema.ts"

const sonnet = { agent: "claude", model: "claude-sonnet-5-5", effort: "high" }
const sol = { agent: "codex", model: "gpt-6.2-sol", effort: "medium" }
const grok = { agent: "grok", model: "grok-4.7", effort: "high" }
const astra = { ...sol, model: "gpt-6.3-astra" }
const oldSol = { ...sol, model: "gpt-6.1-sol" }

function candidate(worker: PolicyCandidate, ratio: number | null, rank: number | null) {
  return { ...worker, ratio, rank } as StoredCandidate
}

function setup(candidates: StoredCandidate[], current = sonnet, distribution: StoredRow["distribution"] = "ready") {
  const row = { id: "review", candidates, default_candidate: current, distribution, policy_version: "sample" } as StoredRow
  const snapshot: Snapshot = { catalog: [sonnet, sol, grok], rows: [row], account_id: null, recalculated_at: 1 }
  return { requested: sonnet, row, snapshot }
}

test("저장한 비율을 후보 키 순서로 추첨하고 탐색 몫과 순위 몫을 구분한다", () => {
  const input = setup([candidate(sol, 0.05, null), candidate(sonnet, 0.95, 1)])
  for (const [draw, selected, expected] of [
    [0, sonnet, "explore"],
    [0.05, sonnet, "ranked"],
    [0.95, sol, "explore"],
  ] as const) {
    let calls = 0
    const result = allocateRouting({
      ...input,
      random: () => {
        calls++
        return draw
      },
    })
    assert.equal(calls, 1)
    assert.equal(result.kind, "weighted")
    assert.equal(result.reason, expected)
    assert.deepEqual(result.selected, selected)
    assert.deepEqual(result.default, sonnet)
    assert.equal(result.policy_version, "sample")
  }
})

test("결제 제약으로 Grok을 빼면 남은 순위의 역수로 90%를 다시 나눈다", () => {
  const input = setup([candidate(sonnet, 0.2, 2), candidate(sol, 0.1, 3), candidate(grok, 0.7, 1)])
  const result = allocateRouting({ ...input, eligible: ({ agent }) => agent !== "grok", random: () => 0.5 })
  assert.equal(result.kind, "weighted")
  assert.equal(result.reason, "filtered")
  assert.equal(result.basis, "ranked")
  assert.equal(result.shares.length, 2)
  assert.ok(Math.abs(result.shares[0].ratio - 0.59) < 1e-10)
  assert.ok(Math.abs(result.shares[1].ratio - 0.41) < 1e-10)
  assert.deepEqual(result.selected, sonnet)
})

test("리뷰에서 구현 제공자를 제외하면 순위가 없는 새 기본 조합에 90%를 준다", () => {
  const input = setup([candidate(sonnet, 0.9, 1), candidate(sol, 0.05, null), candidate(astra, 0.05, null), candidate(oldSol, null, null)])
  const result = allocateRouting({ ...input, eligible: ({ agent }) => agent !== "claude", fallback: () => sol, random: () => 0.5 })
  assert.equal(result.kind, "weighted")
  assert.equal(result.reason, "filtered")
  assert.equal(result.basis, "unranked_default")
  assert.deepEqual(result.selected, sol)
  assert.deepEqual(result.default, sonnet)
  assert.deepEqual(result.shares, [
    { ...sol, ratio: 0.9500000000000001 },
    { ...astra, ratio: 0.05 },
  ])
})

test("남은 후보나 90%를 받을 조합이 없으면 추첨 없이 원래 조합을 선택한다", () => {
  const input = setup([candidate(sonnet, 0.95, null), candidate(sol, 0.05, null)])
  for (const eligible of [() => false, ({ agent }: PolicyCandidate) => agent === "codex"]) {
    const result = allocateRouting({ ...input, eligible, fallback: () => oldSol, random: () => assert.fail("추첨하면 안 된다") })
    assert.equal(result.kind, "default")
    assert.equal(result.reason, "default_not_allowed")
    assert.deepEqual(result.selected, sonnet)
  }
})

test("옛 스냅샷에 남은 Haiku 와 Grok 의 비율은 뽑지 않고 남은 후보로 다시 나눈다", () => {
  const haiku = { agent: "claude", model: "claude-haiku-5-5", effort: null }
  const input = setup([candidate(haiku, 0.6, 1), candidate(grok, 0.3, 2), candidate(sol, 0.1, 3)])
  const result = allocateRouting({ ...input, random: () => 0.99 })
  assert.equal(result.kind, "weighted")
  assert.deepEqual(result.shares, [{ ...sol, ratio: 1 }])
  assert.deepEqual(result.selected, sol)
})
