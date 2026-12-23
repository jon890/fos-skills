import assert from "node:assert/strict"
import { mkdtempSync, rmSync, utimesSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { test } from "node:test"
import {
  headerBudget,
  accountKey,
  activeMark,
  BUDGET_SHARE_MS,
  budgetSlowdown,
  exemptFromMark,
  headerResetAt,
  headerResource,
  machineAccountKey,
  markUntil,
  MAX_MARK_MS,
  mergeMarks,
  rateLimitApiReset,
  rateLimitedAt,
  rateLimitedResult,
  rateLimitOutput,
  readBudget,
  readMarks,
  recordBudget,
  recordMark,
  resourcesSlowdown,
  slowdownLine,
  UNKNOWN_RESET_MS,
} from "./gh-rate-limit.ts"

const NOW = Date.parse("2026-12-14T02:03:00Z")

test("GraphQL 과 REST 의 한도 초과 문구를 알아보고 권한 오류는 한도로 보지 않는다", () => {
  assert.deepEqual(rateLimitOutput("GraphQL: API rate limit already exceeded for user ID 1."), { secondary: false })
  assert.deepEqual(rateLimitOutput("gh: You have exceeded a secondary rate limit (HTTP 403)"), { secondary: true })
  assert.equal(rateLimitOutput("gh: Resource not accessible (HTTP 403)"), null)
})

test("오류 헤더의 retry-after 와 남은 한도 0 의 reset 중 늦은 시각을 쓰고 자원 이름을 읽는다", () => {
  const reset = Math.floor(NOW / 1000) + 600
  const text = `HTTP 403\nretry-after: 30\nx-ratelimit-remaining: 0\nx-ratelimit-reset: ${reset}\nx-ratelimit-resource: graphql\n`
  assert.equal(headerResetAt(text, NOW), reset * 1000)
  assert.equal(headerResource(text), "graphql")
  assert.equal(headerResetAt("x-ratelimit-remaining: 3\nx-ratelimit-reset: 99999999999", NOW), undefined)
})

test("gh api rate_limit 응답은 그 자원의 남은 한도가 0 일 때만 초기화 시각을 준다", () => {
  const reset = Math.floor(NOW / 1000) + 1500
  const body = JSON.stringify({ resources: { graphql: { remaining: 0, reset }, core: { remaining: 4000, reset } } })
  assert.equal(rateLimitApiReset(body, "graphql", NOW), reset * 1000)
  assert.equal(rateLimitApiReset(body, "core", NOW), undefined)
  assert.equal(rateLimitApiReset("not json", "graphql", NOW), undefined)
})

test("초기화 시각을 모르면 짧게, 너무 멀면 한 시간까지만 표시한다", () => {
  assert.equal(markUntil(undefined, NOW), NOW + UNKNOWN_RESET_MS)
  assert.equal(markUntil(NOW - 1, NOW), NOW + UNKNOWN_RESET_MS)
  assert.equal(markUntil(NOW + 5 * MAX_MARK_MS, NOW), NOW + MAX_MARK_MS)
  assert.equal(markUntil(NOW + 1000, NOW), NOW + 1000)
})

test("표시는 같은 인증 주체, 호스트, 자원에만 걸리고 지난 표시는 합칠 때 빠진다", () => {
  const graphql = { account: "a", host: "github.com", resource: "graphql", until: NOW + 1000, at: NOW }
  const old = { account: "a", host: "github.com", resource: "core", until: NOW - 1, at: NOW - 5000 }
  const marks = mergeMarks([old], { ...graphql, host: "GitHub.com" }, NOW)
  assert.deepEqual(marks, [graphql])
  assert.deepEqual(activeMark(marks, "a", "GITHUB.COM", "graphql", NOW), graphql)
  assert.equal(activeMark(marks, "a", "github.com", "core", NOW), null)
  assert.equal(activeMark(marks, "a", "github.com", "graphql", NOW + 1000), null)
  assert.equal(activeMark(marks, "b", "github.com", "graphql", NOW), null, "다른 계정은 표시에 걸리지 않는다")
})

test("건너뛴 호출의 결과는 RATE-LIMITED 시각을 첫 낱말로 내고 기존 한도 판정도 한도 초과로 읽는다", () => {
  const result = rateLimitedResult({ account: "a", host: "github.com", resource: "graphql", until: NOW + 1000, at: NOW })
  assert.equal(result.code, 1)
  assert.equal(result.rateLimitedUntil, NOW + 1000)
  assert.match(result.stderr, /^RATE-LIMITED 2026-12-14T02:03:01\.000Z graphql: /)
  assert.equal(rateLimitedAt(`gh pr list 가 종료 코드 1 로 끝났다: ${result.stderr}`), NOW + 1000)
  assert.deepEqual(rateLimitOutput(result.stderr), { secondary: false })
  assert.equal(rateLimitedAt("LOOKUP-FAIL HTTP 502"), undefined)
})

test("한도 조회 자체는 표시가 있어도 부른다", () => {
  assert.equal(exemptFromMark(["api", "--hostname", "github.com", "rate_limit"]), true)
  assert.equal(exemptFromMark(["pr", "list", "--json", "number"]), false)
})

test("표시 파일은 프로세스 사이에 나눠 읽고 깨진 파일은 빈 목록이다", (t) => {
  const root = mkdtempSync(join(tmpdir(), "gh-rate-limit-"))
  t.after(() => rmSync(root, { recursive: true, force: true }))
  assert.deepEqual(readMarks(root), [])
  const mark = { account: "a", host: "github.com", resource: "graphql", until: NOW + 1000, at: NOW }
  recordMark(root, mark, NOW)
  recordMark(root, { ...mark, resource: "core" }, NOW)
  assert.deepEqual(readMarks(root), [mark, { ...mark, resource: "core" }])
})

test("인증 주체 식별자는 토큰이 다르면 다르고 토큰 원문을 담지 않는다", () => {
  const one = accountKey({ GH_TOKEN: "secret-one" })
  assert.notEqual(one, accountKey({ GH_TOKEN: "secret-two" }))
  assert.notEqual(one, accountKey({ GH_CONFIG_DIR: "/other" }))
  assert.equal(one, accountKey({ GH_TOKEN: "secret-one", PATH: "/bin" }))
  assert.doesNotMatch(one, /secret/)
})

test("머신 공유 식별자는 환경 변수가 같아도 gh 기본 로그인을 바꾸면 달라진다", (t) => {
  const dir = mkdtempSync(join(tmpdir(), "gh-login-"))
  t.after(() => rmSync(dir, { recursive: true, force: true }))
  const env = { GH_CONFIG_DIR: dir }
  const hosts = join(dir, "hosts.yml")
  writeFileSync(hosts, "github.com:\n  user: one\n")
  utimesSync(hosts, 1000, 1000)
  const one = machineAccountKey(env)
  assert.equal(machineAccountKey({ ...env, PATH: "/bin" }), one)
  utimesSync(hosts, 2000, 2000)
  assert.notEqual(machineAccountKey(env), one, "gh auth switch 뒤에도 앞 계정의 표시를 쓴다")
  assert.notEqual(machineAccountKey({}), machineAccountKey({ XDG_CONFIG_HOME: "/other" }), "로그인 정보를 다른 곳에서 읽으면 다른 주체다")
})

test("남은 한도가 50% 이상이면 지금 간격, 50% 미만이면 2배, 20% 미만이면 4배로 늘린다", () => {
  const reset = NOW + 600_000
  assert.equal(budgetSlowdown(5000, 5000, reset, NOW), 1)
  assert.equal(budgetSlowdown(2500, 5000, reset, NOW), 1, "정확히 50% 는 늦추지 않는다")
  assert.equal(budgetSlowdown(2499, 5000, reset, NOW), 2)
  assert.equal(budgetSlowdown(1000, 5000, reset, NOW), 2, "정확히 20% 는 2배다")
  assert.equal(budgetSlowdown(999, 5000, reset, NOW), 4)
  assert.equal(budgetSlowdown(0, 5000, reset, NOW), 4)
})

test("초기화 시각이 지났거나 한도 값을 읽지 못하면 지금 간격을 쓴다", () => {
  assert.equal(budgetSlowdown(10, 5000, NOW, NOW), 1, "초기화 시각이 지난 값은 이미 풀린 한도다")
  assert.equal(budgetSlowdown(NaN, 5000, NOW + 1000, NOW), 1)
  assert.equal(budgetSlowdown(10, 0, NOW + 1000, NOW), 1)
  assert.equal(budgetSlowdown(10, NaN, NOW + 1000, NOW), 1)
})

test("GraphQL 과 REST 가운데 더 낮은 쪽으로 배수를 정하고 그 자원과 비율을 알린다", () => {
  const reset = Math.floor(NOW / 1000) + 600
  const resources = { graphql: { remaining: 900, limit: 5000, reset }, core: { remaining: 2000, limit: 5000, reset }, search: { remaining: 0, limit: 30, reset } }
  const slowdown = resourcesSlowdown(resources, NOW)
  assert.deepEqual(slowdown, { factor: 4, resource: "graphql", percent: 18 }, "search 한도는 자동 대기가 쓰지 않아 보지 않는다")
  assert.equal(slowdownLine(slowdown, "조회"), "GH-SLOWDOWN GitHub 남은 한도가 graphql 18% 라 조회 간격을 4배로 늘린다")
  assert.deepEqual(resourcesSlowdown({ graphql: { remaining: 4000, limit: 5000, reset } }, NOW), { factor: 1 })
  assert.deepEqual(resourcesSlowdown(null, NOW), { factor: 1 })
  assert.match(slowdownLine({ factor: 1 }, "조회"), /^GH-SLOWDOWN .*간격을 되돌린다$/)
})

test("읽은 남은 한도는 같은 인증 주체와 호스트에만 1분 동안 나눠 쓴다", (t) => {
  const root = mkdtempSync(join(tmpdir(), "gh-budget-share-"))
  t.after(() => rmSync(root, { recursive: true, force: true }))
  const resources = { graphql: { remaining: 900, limit: 5000, reset: 1 } }
  assert.equal(readBudget(root, "a", "github.com", NOW), null)
  recordBudget(root, "a", "GitHub.com", resources, NOW)
  assert.deepEqual(readBudget(root, "a", "github.com", NOW + BUDGET_SHARE_MS - 1), resources)
  assert.equal(readBudget(root, "a", "github.com", NOW + BUDGET_SHARE_MS), null, "1분이 지나면 다시 읽는다")
  assert.equal(readBudget(root, "b", "github.com", NOW), null, "다른 인증 주체는 따로 읽는다")
  assert.equal(readBudget(root, "a", "ghe.example.com", NOW), null, "다른 호스트는 따로 읽는다")
  recordBudget(root, "b", "github.com", resources, NOW + 1)
  assert.deepEqual(readBudget(root, "a", "github.com", NOW + 1), resources, "다른 주체를 적어도 앞 기록을 지우지 않는다")
})

test("gh api -i 출력에서 남은 한도를 읽고, 헤더가 모자라면 읽지 않는다", () => {
  const text = "HTTP/2.0 403 Forbidden\r\nX-Ratelimit-Limit: 5000\r\nX-Ratelimit-Remaining: 0\r\nX-Ratelimit-Reset: 1797992650\r\n\r\n{}"
  assert.deepEqual(headerBudget(text), { remaining: 0, limit: 5000, reset: 1797992650 })
  assert.equal(headerBudget("HTTP/2.0 200 OK\r\nX-Ratelimit-Limit: 5000\r\n"), null)
})
