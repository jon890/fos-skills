// 한도 초과의 초기화 시각을 찾는 것과, REST 와 GraphQL 가운데 남은 쪽으로 읽는 것을 가짜 gh 로 본다
import assert from "node:assert/strict"
import { test } from "node:test"
import { fail, ghRestWorld, LIMITED, restPull } from "../../../tests/helpers/gh-rest-world.ts"
import { gh, GhRateLimit, rateLimitReset, withGhRateLimitErrors } from "./gh.ts"
import { machineGhDir, mergeMarks, rateLimitedAt, readMarks, UNKNOWN_RESET_MS } from "./gh-rate-limit.ts"

const ONE = "repos/o/r/pulls/7"
const seconds = (minutes: number) => Math.floor(Date.now() / 1000) + minutes * 60

const headers = (remaining: number, reset: number, status = "403 Forbidden") =>
  `HTTP/2.0 ${status}\r\nX-Ratelimit-Limit: 5000\r\nX-Ratelimit-Remaining: ${remaining}\r\nX-Ratelimit-Reset: ${reset}\r\n\r\n{}`

const plenty = (reset: number) => () => ({ resources: { graphql: { remaining: 4657, limit: 5000, reset }, core: { remaining: 4657, limit: 5000, reset } } })
const rollup = ["pr", "view", "7", "--json", "statusCheckRollup"]
const state = ["pr", "view", "7", "--json", "state"]

test("한도 조회가 다른 구간의 남은 한도를 답해도 거절한 구간의 초기화 시각까지 기다리게 한다", (t) => {
  const world = ghRestWorld(t)
  const reset = seconds(20)
  world.graphql = () => LIMITED
  world.rateLimit = plenty(seconds(60))
  // 첫 조회는 남은 한도가 많은 구간이, 다음 조회는 바닥난 구간이 답한다
  const probes = [headers(4657, seconds(60), "200 OK"), headers(0, reset)]
  world.probe = () => fail("gh: API rate limit exceeded (HTTP 403)\n", probes.shift() ?? "")
  world.run(() =>
    withGhRateLimitErrors(() => {
      const refused = (error: unknown) => error instanceof GhRateLimit && error.resetAt === reset * 1000
      assert.throws(() => gh(rollup, { cwd: world.repo, cache: false }), refused)
      const calls = world.calls.length
      assert.throws(() => gh(rollup, { cwd: world.repo, cache: false }), refused, "초기화 전에는 다시 거절당하러 가지 않는다")
      assert.equal(world.calls.length, calls)
    }),
  )
})

test("거절에 시각이 없던 한도도 큐가 실제 조회의 헤더에서 초기화 시각을 읽는다", (t) => {
  const world = ghRestWorld(t)
  const reset = seconds(20)
  world.rateLimit = plenty(seconds(60))
  world.probe = () => fail("gh: API rate limit exceeded (HTTP 403)\n", headers(0, reset))
  const limit = new GhRateLimit("github.com", "graphql", undefined, false)
  assert.equal(
    world.run(() => withGhRateLimitErrors(() => rateLimitReset(limit, world.repo))),
    reset * 1000,
  )
})

test("시각을 모르는 거절이 이미 적힌 더 늦은 표시를 앞당기지 않는다", () => {
  const now = Date.now()
  const mark = { account: "a", host: "github.com", resource: "graphql", until: now + 1_200_000, at: now }
  assert.equal(mergeMarks([mark], { ...mark, until: now + UNKNOWN_RESET_MS }, now)[0].until, mark.until)
  assert.equal(mergeMarks([{ ...mark, until: now - 1 }], { ...mark, until: now + 5 }, now)[0].until, now + 5, "지난 표시는 지키지 않는다")
  assert.equal(mergeMarks([{ ...mark, resource: "core" }], { ...mark, until: now + 5 }, now).at(-1)!.until, now + 5, "다른 자원은 따로다")
})

test("REST 한도가 막히면 남은 GraphQL 로 읽고, 막힌 동안 REST 를 다시 부르지 않는다", (t) => {
  const world = ghRestWorld(t)
  const reset = seconds(10)
  world.restFailure = fail("gh: API rate limit exceeded for user ID 1. (HTTP 403)\n", headers(0, reset))
  world.graphql = () => ({ code: 0, stdout: '{"state":"OPEN"}\n', stderr: "", timedOut: false })
  for (let i = 0; i < 3; i++) assert.equal(world.run(() => gh(state, { cwd: world.repo, cache: false })).stdout, '{"state":"OPEN"}\n')
  assert.deepEqual([world.count("rest"), world.count("graphql"), world.count("other")], [1, 3, 0])
  assert.equal(readMarks(machineGhDir())[0].until, reset * 1000, "거절한 응답의 머리말에서 초기화 시각을 읽는다")
})

test("두 번째 한도로 거절되면 헤더를 읽으려고 GraphQL 을 더 부르지 않는다", (t) => {
  const world = ghRestWorld(t)
  world.graphql = () => fail("GraphQL: You have exceeded a secondary rate limit.\n")
  world.run(() => gh(rollup, { cwd: world.repo, cache: false }))
  assert.equal(world.count("graphql"), 1)
  assert.deepEqual(
    world.calls.filter((call) => call[0] === "other").map((call) => call.at(-1)),
    ["rate_limit"],
  )
})

test("둘 다 막혔으면 더 빨리 풀리는 쪽의 시각을 알리고, 그 시각이 지나면 풀린 쪽으로 읽는다", (t) => {
  const world = ghRestWorld(t)
  const [soon, late] = [seconds(10), seconds(40)]
  world.restFailure = fail("gh: API rate limit exceeded (HTTP 403)\n", headers(0, soon))
  world.graphql = () => fail("GraphQL: API rate limit already exceeded\n", headers(0, late))
  const read = () => world.run(() => gh(state, { cwd: world.repo, cache: false }))
  const refused = read()
  assert.equal(refused.rateLimitedUntil, soon * 1000)
  assert.equal(rateLimitedAt(refused.stderr), soon * 1000)
  assert.throws(
    () => world.run(() => withGhRateLimitErrors(() => gh(state, { cwd: world.repo, cache: false }))),
    (error: unknown) => error instanceof GhRateLimit && error.resetAt === soon * 1000 && error.laterResetAt === late * 1000 && error.resource === "core",
  )
  const original = Date.now
  t.after(() => void (Date.now = original))
  Date.now = () => soon * 1000 + 1000
  world.restFailure = null
  world.rest.set(ONE, restPull(7))
  assert.equal(read().code, 0)
})
