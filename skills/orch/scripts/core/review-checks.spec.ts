// core/review-checks.ts 의 리뷰 체크 판정을 본다.
import assert from "node:assert/strict"
import { test } from "node:test"
import { reviewCheckPassed, reviewRunning, reviewSkipAccepted } from "./review-checks.ts"

const run = (over: Record<string, unknown>) => ({ __typename: "CheckRun", name: "claude-review", ...over })

test("가장 늦게 시작한 실행으로 정한다", () => {
  const rollup = [run({ status: "COMPLETED", conclusion: "FAILURE", startedAt: "2026-11-24T00:00:00Z" }), run({ status: "COMPLETED", conclusion: "SUCCESS", startedAt: "2026-11-24T01:00:00Z" })]
  assert.equal(reviewCheckPassed(rollup, "claude-review"), true)
  assert.equal(reviewRunning(rollup, "claude-review"), false)
  assert.equal(reviewCheckPassed(rollup.slice(0, 1), "claude-review"), false)
})

// PR 619 리뷰: 대기 중인 재실행은 startedAt 이 없다. 옛 success 가 가리면 통과로 보이고 최신화가 HEAD 를 옮긴다
test("시작 시각이 없는 대기 중 재실행은 옛 success 보다 늦은 것으로 본다", () => {
  const rollup = [run({ status: "COMPLETED", conclusion: "SUCCESS", startedAt: "2026-11-24T01:00:00Z" }), run({ status: "QUEUED", conclusion: null })]
  assert.equal(reviewCheckPassed(rollup, "claude-review"), false)
  assert.equal(reviewRunning(rollup, "claude-review"), true)
  assert.equal(reviewCheckPassed([rollup[1], rollup[0]], "claude-review"), false)
})

test("StatusContext 는 context 와 state 로 읽고, 체크가 없으면 통과도 진행 중도 아니다", () => {
  assert.equal(reviewCheckPassed([{ context: "claude-review", state: "SUCCESS" }], "claude-review"), true)
  assert.equal(reviewRunning([{ context: "claude-review", state: "PENDING" }], "claude-review"), true)
  assert.equal(reviewCheckPassed([], "claude-review"), false)
  assert.equal(reviewRunning(null, "claude-review"), false)
})

test("건너뜀 인정은 건너뛴 실행을 빼고 남은 가장 늦은 실행이 success 이거나 남은 것이 없을 때다", () => {
  const at = (conclusion: string | null, hour: number) => run({ status: conclusion === null ? "IN_PROGRESS" : "COMPLETED", conclusion, startedAt: `2026-12-23T0${hour}:00:00Z` })
  const cases: [string, unknown[], boolean][] = [
    ["모두 건너뜀", [at("SKIPPED", 0), at("SKIPPED", 1)], true],
    ["실패 뒤 건너뜀", [at("FAILURE", 0), at("SKIPPED", 1)], false],
    ["도는 중 뒤 건너뜀", [at(null, 0), at("SKIPPED", 1)], false],
    ["성공 뒤 건너뜀", [at("SUCCESS", 0), at("SKIPPED", 1)], true],
    ["실패 뒤 성공 뒤 건너뜀", [at("FAILURE", 0), at("SUCCESS", 1), at("SKIPPED", 2)], true],
    ["성공 뒤 실패 뒤 건너뜀", [at("SUCCESS", 0), at("FAILURE", 1), at("SKIPPED", 2)], false],
    ["건너뜀 뒤 실패", [at("SKIPPED", 0), at("FAILURE", 1)], false],
    ["건너뜀 뒤 재실행 대기", [at("SKIPPED", 0), run({ status: "QUEUED", conclusion: null })], false],
    ["체크 없음", [], false],
  ]
  for (const [name, rollup, expected] of cases) {
    assert.equal(reviewSkipAccepted(rollup, "claude-review"), expected, name)
    assert.equal(reviewSkipAccepted(rollup.toReversed(), "claude-review"), expected, `${name}(목록 순서 반대)`)
  }
})

// gh 는 시작하지 않은 실행의 startedAt 을 빈 값 대신 Go 의 영 시각으로 낸다
test("영 시각으로 온 대기 중 재실행도 옛 success 보다 늦은 것으로 본다", () => {
  const rollup = [run({ status: "COMPLETED", conclusion: "SUCCESS", startedAt: "2026-11-24T01:00:00Z" }), run({ status: "QUEUED", conclusion: "", startedAt: "0001-01-01T00:00:00Z" })]
  assert.equal(reviewCheckPassed(rollup, "claude-review"), false)
  assert.equal(reviewRunning(rollup, "claude-review"), true)
  assert.equal(reviewCheckPassed([rollup[1], rollup[0]], "claude-review"), false)
  // 끝난 실행의 영 시각은 뒤에 실패한 실행을 가리지 않는다
  const failed = run({ status: "COMPLETED", conclusion: "FAILURE", startedAt: "2026-11-24T02:00:00Z" })
  assert.equal(reviewCheckPassed([failed, { ...rollup[0], startedAt: "0001-01-01T00:00:00Z" }], "claude-review"), false)
})
