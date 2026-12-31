// 실패한 gh 호출을 한도로 읽는 판정을 가짜 gh 로 본다. 머지 전 검사는 이 판정으로 기다릴지 정한다
import assert from "node:assert/strict"
import { test } from "node:test"
import { fail, ghRestWorld } from "../../../tests/helpers/gh-rest-world.ts"
import { gh, GhRateLimit, throwOnGhRateLimit, withGhRateLimitErrors, withGhRetryableErrors } from "./gh.ts"

const COMMENTS = JSON.stringify([{ id: 1, body: "GitHub 이 API rate limit exceeded, secondary rate limit, HTTP 429, RATE_LIMITED 를 냈다" }])
const errorBody = (message: string) => JSON.stringify({ message, documentation_url: "https://docs.github.com/rest", status: "403" })
const headers = (body: string) => `HTTP/2.0 403 Forbidden\r\nX-Ratelimit-Resource: core\r\n\r\n${body}`
const PRIMARY = "gh: API rate limit exceeded for user ID 1. (HTTP 403)\n"
const SECONDARY = "gh: You have exceeded a secondary rate limit. (HTTP 403)\n"

const LIMITS = [
  ["1차 한도", fail(PRIMARY, COMMENTS), false],
  ["2차 한도", fail(SECONDARY, COMMENTS), true],
  ["오류 응답에만 적힌 1차 한도", fail("", headers(errorBody("API rate limit exceeded for user ID 1."))), false],
  ["오류 응답에만 적힌 2차 한도", fail("", errorBody("You have exceeded a secondary rate limit.")), true],
  ["GraphQL 의 RATE_LIMITED", fail("", JSON.stringify({ data: null, errors: [{ type: "RATE_LIMITED", message: "limit" }] })), false],
  ["GraphQL 의 stderr 한도", fail("GraphQL: API rate limit already exceeded for user ID 1.\n"), false],
] as const

for (const [mode, within] of [
  ["머지 전 검사", withGhRetryableErrors],
  ["한도만 던지는 조회", withGhRateLimitErrors],
] as const) {
  test(`${mode}: 502 로 끝난 조회의 댓글 글은 한도로 읽지 않고 실패를 그대로 돌려준다`, () => {
    within(() => {
      for (const stdout of [COMMENTS, headers(COMMENTS)]) assert.doesNotThrow(() => throwOnGhRateLimit(fail("gh: Bad Gateway (HTTP 502)\n", stdout), "github.com", "core"))
    })
  })
  for (const [name, result, secondary] of LIMITS) {
    test(`${mode}: ${name}는 한도로 던진다`, () => {
      assert.throws(
        () => within(() => throwOnGhRateLimit(result, "github.com", "core")),
        (error: unknown) => error instanceof GhRateLimit && error.secondary === secondary && error.resource === "core",
      )
    })
  }
}

// 캐시를 끄면 공유 표시를 거치지 않고, 켜면 표시가 먼저 판정한다
for (const cache of ["0", "1"]) {
  const read = (world: ReturnType<typeof ghRestWorld>) => world.run(() => withGhRateLimitErrors(() => gh(["api", "repos/o/r/issues/7/comments", "--paginate"], { cwd: world.repo, cache: false })))

  test(`gh 호출(ORCH_GH_CACHE=${cache})이 502 로 끝나면 댓글에 한도 문구가 있어도 결과를 돌려주고 다음 호출을 막지 않는다`, (t) => {
    const world = ghRestWorld(t, { ORCH_GH_CACHE: cache })
    world.restFailure = fail("gh: Bad Gateway (HTTP 502)\n", COMMENTS)
    for (let i = 0; i < 2; i++) assert.equal(read(world).stdout, COMMENTS)
    assert.equal(world.count("rest"), 2)
  })

  test(`gh 호출(ORCH_GH_CACHE=${cache})이 1차 한도로 끝나면 댓글의 2차 한도 문구와 상관없이 1차로 던진다`, (t) => {
    const world = ghRestWorld(t, { ORCH_GH_CACHE: cache })
    world.restFailure = fail(PRIMARY, COMMENTS)
    assert.throws(
      () => read(world),
      (error: unknown) => error instanceof GhRateLimit && !error.secondary && error.rejected,
    )
  })

  test(`gh 호출(ORCH_GH_CACHE=${cache})이 2차 한도로 끝나면 2차로 던진다`, (t) => {
    const world = ghRestWorld(t, { ORCH_GH_CACHE: cache })
    world.restFailure = fail(SECONDARY, COMMENTS)
    assert.throws(
      () => read(world),
      (error: unknown) => error instanceof GhRateLimit && error.secondary && error.rejected,
    )
  })
}

test("PR을 REST와 GraphQL로 읽다 한도에 걸린 뒤 공유 표시만 보고 건너뛴 조회는 실제 거절로 세지 않는다", (t) => {
  const world = ghRestWorld(t)
  world.restFailure = fail(PRIMARY)
  world.graphql = () => fail(PRIMARY)
  const view = () => world.run(() => withGhRateLimitErrors(() => gh(["pr", "view", "7", "--json", "state"], { cwd: world.repo, cache: false })))
  for (const rejected of [true, false]) {
    assert.throws(view, (error: unknown) => error instanceof GhRateLimit && error.rejected === rejected)
    assert.equal(world.count("rest"), 1)
    assert.equal(world.count("graphql"), 1)
  }
})

test("GraphQL을 공유 표시로 건너뛰어도 같은 PR 조회에서 REST가 받은 한도 거절은 유지한다", (t) => {
  const world = ghRestWorld(t)
  world.restFailure = fail(PRIMARY)
  world.graphql = () => fail(PRIMARY)
  const read = (args: string[]) => world.run(() => gh(args, { cwd: world.repo, cache: false }))
  assert.notEqual(read(["api", "graphql", "-f", "query=query{repository{id}}"]).rateLimitedUntil, undefined)
  assert.throws(
    () => withGhRateLimitErrors(() => read(["pr", "view", "7", "--json", "state"])),
    (error: unknown) => error instanceof GhRateLimit && error.rejected,
  )
  assert.equal(world.count("rest"), 1)
  assert.equal(world.count("graphql"), 1)
})

test("실행 출처를 알 수 없는 한도 예외와 시간 초과 결과는 실제 거절로 세지 않는다", (t) => {
  const world = ghRestWorld(t)
  assert.equal(new GhRateLimit("", "", undefined, false).rejected, false)
  world.restFailure = { ...fail(PRIMARY), timedOut: true }
  assert.throws(
    () => world.run(() => withGhRateLimitErrors(() => gh(["api", "repos/o/r/issues/7"], { cwd: world.repo, cache: false }))),
    (error: unknown) => error instanceof GhRateLimit && !error.rejected,
  )
})

for (const args of [
  ["run", "download", "5"],
  ["run", "view", "5", "--json", "jobs"],
  ["run", "list", "--limit", "10"],
]) {
  test(`gh ${args.slice(0, 2).join(" ")} 이 한도에 걸리면 REST 조회만 막고 GraphQL 조회는 그대로 실행한다`, (t) => {
    const world = ghRestWorld(t)
    world.graphql = (called) => (called[0] === "run" ? fail(PRIMARY) : { code: 0, stdout: "답", stderr: "", timedOut: false })
    const call = (args: string[]) => world.run(() => gh(args, { cwd: world.repo, cache: false }))
    assert.notEqual(call(args).rateLimitedUntil, undefined)
    assert.equal(call(["api", "graphql", "-f", "query=query{repository{id}}"]).stdout, "답")
    assert.notEqual(call(["api", "repos/o/r/issues/7"]).rateLimitedUntil, undefined)
    assert.equal(world.count("rest"), 0)
  })
}
