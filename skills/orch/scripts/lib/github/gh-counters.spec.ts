// 자동 조회가 다른 서비스의 GitHub 몫을 남기고 쉬는지, 한도 카운터를 응답 헤더로 구분하는지 본다. gh 와 git 은 gh-rest-world.ts 의 가짜가 답한다.
import assert from "node:assert/strict"
import { existsSync, readFileSync, writeFileSync } from "node:fs"
import { join } from "node:path"
import { test, type TestContext } from "node:test"
import { tempDir } from "../../../../../modules/testkit/temp.ts"
import { fail, ghRestWorld, LIMITED } from "../../../tests/helpers/gh-rest-world.ts"
import { gh, GhRateLimit, reservedError, withGhRateLimitErrors, withGhReserveErrors } from "./gh.ts"
import { withGhCaller } from "./gh-caller.ts"
import type { GhCounterShare } from "./gh-counters.schema.ts"
import { apart, counterOf, noteResponse, recordResponse, reserveHold } from "./gh-counters.ts"

const NOW = Date.parse("2026-12-28T02:00:00Z")
const MIN = 60_000
const SEC = NOW / 1000
const empty: GhCounterShare = { account: "a", host: "github.com", counters: [], kinds: {} }
const seen = (used: number, reset: number, limit = 5000) => ({ resource: "core", limit, used, remaining: limit - used, reset })

test("초기화 시각이 다른 응답은 다른 카운터고, 1초 다른 것은 같은 카운터다", () => {
  let share = noteResponse(empty, "pulls", seen(3058, SEC + 1200), NOW)
  share = noteResponse(share, "files", seen(913, SEC + 3000), NOW + 1000)
  share = noteResponse(share, "pull", seen(3060, SEC + 1201), NOW + 2000)
  assert.equal(share.counters.length, 2)
  assert.ok(apart(share, "pulls", "files"))
  assert.equal(share.kinds.pull.id, share.kinds.pulls.id)
  assert.equal(counterOf(share, "pulls")?.used, 3060)
})

test("늦게 도착한 앞 응답이 사용 수를 되돌리지 않는다", () => {
  let share = noteResponse(empty, "pulls", seen(3058, SEC + 1200), NOW)
  share = noteResponse(share, "pulls", seen(3050, SEC + 1200), NOW + 1000)
  assert.equal(share.counters.length, 1)
  assert.equal(counterOf(share, "pulls")?.remaining, 1942)
})

test("두 카운터의 창이 같은 때 시작했으면 사용 수가 갈리는 때 나누고, 하나로 보던 동안 적은 것은 잊는다", () => {
  let share = noteResponse(empty, "pulls", seen(1, SEC + 3600), NOW)
  share = noteResponse(share, "files", seen(1, SEC + 3600), NOW + 1000)
  assert.equal(share.counters.length, 1)
  share = noteResponse(share, "pulls", seen(2000, SEC + 3600), NOW + 10 * MIN)
  share = noteResponse(share, "files", seen(40, SEC + 3600), NOW + 10 * MIN + 1000)
  assert.equal(share.counters.length, 2)
  // 나뉜 순간의 pulls 는 어느 쪽인지 다시 확인한다
  assert.equal(counterOf(share, "pulls"), undefined)
  share = noteResponse(share, "pulls", seen(2001, SEC + 3600), NOW + 10 * MIN + 2000)
  assert.ok(apart(share, "pulls", "files"))
  assert.equal(counterOf(share, "pulls")?.used, 2001)
})

test("같은 조회의 사용 수가 얼마나 빨리 늘었든 같은 카운터고, REST 가 아닌 자원은 초기화 시각이 같으면 늘 한 카운터다", () => {
  let share = noteResponse(empty, "pulls", seen(500, SEC + 3600), NOW)
  share = noteResponse(share, "files", seen(1000, SEC + 1200), NOW)
  share = noteResponse(share, "pulls", seen(4500, SEC + 3600), NOW + MIN)
  assert.deepEqual(share.counters.map((counter) => counter.remaining).toSorted(), [4000, 500])
  assert.ok(apart(share, "pulls", "files"))
  const graphql = (used: number) => ({ ...seen(used, SEC + 1200), resource: "graphql" })
  share = noteResponse(empty, "api graphql a", graphql(3900), NOW)
  share = noteResponse(share, "api graphql b", graphql(4900), NOW + MIN)
  assert.deepEqual(
    share.counters.map((counter) => counter.remaining),
    [100],
  )
})

// 조회 종류마다 사용 수를 차례로 받은 뒤, 그 종류의 자동 조회가 쉬는지
function holdAfter(t: TestContext, steps: readonly (readonly [kind: string, sec: number, used: number])[], kind: string, showsHead: boolean): boolean {
  const root = tempDir("gh-counters-", t)
  const before = process.env.ORCH_MACHINE_CONFIG
  t.after(() => void (before === undefined ? delete process.env.ORCH_MACHINE_CONFIG : (process.env.ORCH_MACHINE_CONFIG = before)))
  process.env.ORCH_MACHINE_CONFIG = join(root, "machine.json")
  writeFileSync(process.env.ORCH_MACHINE_CONFIG, JSON.stringify({ limits: { github_rest_reserve: 1000 } }))
  const head = (used: number) =>
    `HTTP/2.0 200 OK\r\nX-Ratelimit-Limit: 5000\r\nX-Ratelimit-Used: ${used}\r\nX-Ratelimit-Remaining: ${5000 - used}\r\nX-Ratelimit-Reset: ${SEC + 3600}\r\nX-Ratelimit-Resource: core\r\n\r\n[]`
  for (const [name, sec, used] of steps) recordResponse(root, "a", "github.com", name, head(used), NOW + sec * 1000)
  const now = NOW + (steps.at(-1)![1] + 1) * 1000
  return withGhCaller("loop checkCi", () => reserveHold(root, { account: "a", host: "github.com", resource: "core", kind, showsHead }, now)) !== null
}

test("하나로 묶인 두 카운터 가운데 한쪽이 모자라도, 다른 쪽 조회는 제 응답으로 모자란 것을 볼 때까지 나간다", (t) => {
  const grown = Array.from({ length: 25 }, (_, i) => ["pulls", (i + 1) * 60, 1 + (i + 1) * 170] as const)
  for (const later of [[["pulls", 1500, 4500]], [["pulls", 60, 4500]], grown] as const) {
    const steps = [["pulls", 0, 1], ["files", 0, 1], ...later] as const
    assert.equal(holdAfter(t, steps, "pulls", true), true)
    assert.equal(holdAfter(t, steps, "files", true), false)
    // 넉넉하다는 답을 받으면 갈라지고, 모자란다는 답을 받으면 쉰다
    const at = steps.at(-1)![1]
    assert.equal(holdAfter(t, [...steps, ["files", at, 20]], "files", true), false)
    assert.equal(holdAfter(t, [...steps, ["files", at, 4501]], "files", true), true)
  }
})

test("두 조회가 번갈아 물으며 사용 수가 빠르게 늘어도, 헤더를 볼 수 없는 조회도 쉰다", (t) => {
  const steps = Array.from({ length: 11 }, (_, i) => [i % 2 ? "files" : "pulls", i * 30, 1 + i * 450] as const)
  assert.equal(holdAfter(t, steps, "issues comments", false), true)
  // 이 창에서 처음 묻는 종류가 크게 는 값을 받은 때
  const first = [
    ["pulls", 0, 1],
    ["files", 60, 4100],
    ["pulls", 61, 4101],
  ] as const
  assert.equal(holdAfter(t, first, "issues comments", false), true)
  // 두 카운터가 갈라져 앞 종류를 잊은 바로 뒤에 둘 다 크게 는 때
  const split = [
    ["pulls", 0, 1000],
    ["files", 0, 1000],
    ["runs", 60, 20],
    ["pulls", 120, 3500],
    ["files", 125, 4400],
    ["runs", 180, 4100],
  ] as const
  assert.equal(holdAfter(t, split, "issues comments", false), true)
  // 잠시 셋으로 적혔다가 아무도 가리키지 않는 옛 값이 남은 때
  const left = [
    ["files", 0, 500],
    ["runs", 0, 500],
    ["pulls", 0, 1300],
    ["files", 225, 3100],
    ["pulls", 226, 1350],
    ["runs", 300, 4500],
    ["pulls", 301, 1400],
    ["files", 310, 4600],
    ["pulls", 900, 4700],
  ] as const
  assert.equal(holdAfter(t, left, "issues comments", false), true)
})

test("초기화 시각이 지난 카운터는 버리고 새 응답으로 다시 안다", () => {
  const share = noteResponse(noteResponse(empty, "pulls", seen(4900, SEC + 60), NOW), "pulls", seen(3, SEC + 3660), NOW + 61_000)
  assert.deepEqual(
    share.counters.map((counter) => counter.used),
    [3],
  )
})

// PR 단건은 한 카운터, 실행 목록은 다른 카운터에 든다. 실제 GitHub 처럼 응답 헤더로만 알려 준다
function world(t: TestContext, limits: unknown = { github_rest_reserve: 1000 }) {
  t.mock.timers.enable({ apis: ["Date"], now: NOW })
  const rest = ghRestWorld(t)
  process.env.ORCH_MACHINE_CONFIG = join(rest.repo, "..", "machine.json")
  if (limits !== null) writeFileSync(process.env.ORCH_MACHINE_CONFIG, JSON.stringify({ limits }))
  const left = { pulls: 900, runs: 4000, reset: SEC + 20 * 60 }
  rest.limitHead = (path) => {
    const pulls = /\/pulls/.test(path)
    const remaining = pulls ? left.pulls : left.runs
    return `X-Ratelimit-Limit: 5000\r\nX-Ratelimit-Used: ${5000 - remaining}\r\nX-Ratelimit-Remaining: ${remaining}\r\nX-Ratelimit-Reset: ${pulls ? left.reset : left.reset + 1800}\r\nX-Ratelimit-Resource: core\r\n`
  }
  const read = (path: string, caller = "loop checkCi") => {
    if (!rest.rest.has(path)) rest.rest.set(path, { path })
    return rest.run(() => withGhCaller(caller, () => gh(["api", path], { cwd: rest.repo })))
  }
  return { rest, left, read, pull: (n: number, caller?: string) => read(`repos/o/r/pulls/${n}`, caller), runs: (n: number, caller?: string) => read(`repos/o/r/actions/runs/${n}`, caller) }
}

test("남은 수가 몫보다 적으면 루프의 조회가 나가지 않고, 초기화 시각이 지나면 다시 나간다", (t) => {
  const w = world(t)
  // 카운터를 모르면 멈추지 않는다. 이 응답으로 남은 수를 안다
  assert.equal(w.pull(1).code, 0)
  assert.equal(w.rest.calls.length, 1)
  const held = w.pull(2)
  assert.equal(w.rest.calls.length, 1)
  assert.equal(held.code, 1)
  assert.equal(held.stdout, "")
  assert.equal(held.rateLimitedUntil, NOW + 20 * MIN)
  assert.match(
    held.stderr,
    /^GH-RESERVED 2026-12-28T02:20:00\.000Z core: 다른 서비스 몫\(1000\)을 남기려고 \d\d:20 까지 쉰다\. 한도 초과가 아니다\. 이 조회의 결과는 없는 것이 아니라 읽지 않은 것이다\n$/,
  )
  t.mock.timers.tick(20 * MIN + 1000)
  w.left.pulls = 4999
  w.left.reset += 3600
  assert.equal(w.pull(2).code, 0)
  assert.equal(w.pull(3).code, 0)
  assert.equal(w.rest.calls.length, 3)
})

test("쉬는 동안에도 다른 카운터의 조회는 나간다", (t) => {
  const w = world(t)
  w.pull(1)
  assert.equal(w.runs(1).code, 0)
  assert.equal(w.runs(2).code, 0)
  assert.equal(w.pull(2).code, 1)
  assert.equal(w.rest.calls.length, 3)
})

test("쉬는 동안에도 사람이 부른 명령, 이미 시작한 머지의 확인, 쓰기는 나간다", (t) => {
  const w = world(t)
  w.pull(1)
  for (const [i, caller] of ["pr status", "queue merge", "queue run", "queue finish", "queue gate"].entries()) assert.equal(w.pull(10 + i, caller).code, 0, caller)
  assert.equal(w.pull(20, "queue wait").code, 1)
  const before = w.rest.calls.length
  w.rest.run(() => withGhCaller("loop refreshPrs", () => gh(["api", "-X", "PUT", "repos/o/r/pulls/7/update-branch"], { cwd: w.rest.repo })))
  assert.equal(w.rest.calls.length, before + 1)
})

test("머지 큐와 머지 판정 범위 안에서는 쉰 조회를 까닭이 있는 예외로 알리고, 그 밖에서는 실패 값이다", (t) => {
  const w = world(t)
  w.pull(1)
  for (const scope of [withGhRateLimitErrors, withGhReserveErrors])
    assert.throws(
      () => scope(() => w.pull(2)),
      (error: unknown) => reservedError(error) && error.resetAt === NOW + 20 * MIN && error.message.startsWith("GH-RESERVED "),
    )
  assert.equal(w.pull(2).code, 1)
})

test("몫 쉼만 던지는 범위에서는 한도 초과와 다른 실패를 지금처럼 실패 값으로 돌려준다", (t) => {
  const w = world(t)
  w.rest.restFailure = fail("gh: API rate limit exceeded for user ID 1. (HTTP 403)\n")
  const limited = withGhReserveErrors(() => w.pull(1))
  assert.equal(limited.code, 1)
  assert.match(limited.stderr, /^RATE-LIMITED /)
  assert.throws(() => withGhRateLimitErrors(() => w.pull(2)), GhRateLimit)
})

test("REST 조회를 쉰 뒤 GraphQL 이 다른 까닭으로 실패해도, 몫 쉼을 던지는 범위에는 쉰 것으로 알리고 답을 받으면 그 답을 쓴다", (t) => {
  const w = world(t)
  w.pull(1)
  const view = (n: number) => w.rest.run(() => withGhCaller("loop checkCi", () => gh(["pr", "view", String(n), "--json", "state"], { cwd: w.rest.repo })))
  let n = 30
  for (const answer of [LIMITED, fail("error connecting to api.github.com\n")]) {
    w.rest.graphql = () => answer
    assert.throws(() => withGhReserveErrors(() => view(++n)), reservedError, answer.stderr)
    assert.equal(view(++n).code, 1)
  }
  t.mock.timers.setTime(NOW + 15 * MIN)
  // 그런 PR 이 없다는 것은 GitHub 의 답이다. 쉰 것으로 바꾸지 않는다
  w.rest.graphql = () => fail("GraphQL: Could not resolve to a PullRequest with the number of 40. (repository.pullRequest)\n")
  assert.match(withGhReserveErrors(() => view(40)).stderr, /Could not resolve/)
  w.rest.graphql = () => ({ code: 0, stdout: '{"state":"OPEN"}', stderr: "", timedOut: false })
  w.rest.rateLimit = () => ({ resources: {} })
  const answered = withGhReserveErrors(() => view(50))
  assert.equal(answered.code, 0, answered.stderr)
})

test("REST 는 한도 초과이고 GraphQL 은 몫 때문에 쉬어도, 몫 쉼을 던지는 범위에는 쉰 것으로 알린다", (t) => {
  const w = world(t, { github_graphql_reserve: 500 })
  const run = <T>(action: () => T) => w.rest.run(() => withGhCaller("loop checkCi", action))
  const reset = SEC + 40 * 60
  w.rest.graphql = () => ({
    code: 0,
    stdout: `HTTP/2.0 200 OK\r\nX-Ratelimit-Limit: 5000\r\nX-Ratelimit-Used: 4900\r\nX-Ratelimit-Remaining: 100\r\nX-Ratelimit-Reset: ${reset}\r\nX-Ratelimit-Resource: graphql\r\n\r\n{}`,
    stderr: "",
    timedOut: false,
  })
  run(() => gh(["api", "graphql", "-f", "query=query{node{id}}"], { cwd: w.rest.repo }))
  w.rest.restFailure = fail(
    "gh: API rate limit exceeded for user ID 1. (HTTP 403)\n",
    `HTTP/2.0 403 Forbidden\r\nX-Ratelimit-Remaining: 0\r\nX-Ratelimit-Reset: ${SEC + 600}\r\nX-Ratelimit-Resource: core\r\n\r\n{}`,
  )
  assert.throws(() => withGhReserveErrors(() => run(() => gh(["pr", "view", "9", "--json", "state"], { cwd: w.rest.repo }))), reservedError)
})

test("한쪽 카운터가 한도 초과로 거절돼도 다른 카운터의 조회는 나간다", (t) => {
  const w = world(t, null)
  w.pull(1)
  w.runs(1)
  w.rest.restFailure = fail(
    "gh: API rate limit exceeded for user ID 1. (HTTP 403)\n",
    `HTTP/2.0 403 Forbidden\r\nX-Ratelimit-Limit: 5000\r\nX-Ratelimit-Used: 5000\r\nX-Ratelimit-Remaining: 0\r\nX-Ratelimit-Reset: ${w.left.reset}\r\nX-Ratelimit-Resource: core\r\n\r\n{}`,
  )
  assert.equal(w.pull(2).code, 1)
  w.rest.restFailure = null
  const before = w.rest.calls.length
  const held = w.pull(3)
  assert.match(held.stderr, /^RATE-LIMITED /)
  assert.equal(w.rest.calls.length, before)
  assert.equal(w.runs(2).code, 0)
  assert.equal(w.rest.calls.length, before + 1)
})

test("설정이 없으면 보내는 인자와 결과가 지금과 같고 멈추지 않는다", (t) => {
  const w = world(t, null)
  for (let n = 1; n <= 3; n++) assert.equal(w.pull(n).code, 0)
  assert.equal(w.rest.calls.length, 3)
  w.rest.graphql = () => ({ code: 0, stdout: "{}", stderr: "", timedOut: false })
  const args = ["api", "graphql", "-f", "query=query{repository{id}}"]
  const done = w.rest.run(() => withGhCaller("loop checkCi", () => gh(args, { cwd: w.rest.repo })))
  assert.equal(done.stdout, "{}")
  assert.deepEqual(w.rest.calls.at(-1), ["graphql", ...args])
})

test("설정 값이 틀렸거나 헤더가 없는 응답이면 멈추지 않는다", (t) => {
  const w = world(t, { github_rest_reserve: "많이" })
  for (let n = 1; n <= 2; n++) assert.equal(w.pull(n).code, 0)
  writeFileSync(process.env.ORCH_MACHINE_CONFIG!, JSON.stringify({ limits: { github_rest_reserve: 1000 } }))
  w.rest.limitHead = () => ""
  t.mock.timers.tick(21 * MIN)
  for (let n = 3; n <= 5; n++) assert.equal(w.pull(n).code, 0)
  assert.equal(w.rest.calls.length, 5)
})

test("GraphQL 도 제 몫으로 따로 쉰다. 몫을 정한 자원의 자동 조회만 머리말을 함께 받고 본문은 그대로 돌려준다", (t) => {
  const w = world(t, { github_graphql_reserve: 500 })
  const left = { graphql: 499 }
  w.rest.graphql = (args) => ({
    code: 0,
    stdout: `${args.includes("-i") ? `HTTP/2.0 200 OK\r\nX-Ratelimit-Limit: 5000\r\nX-Ratelimit-Used: ${5000 - left.graphql}\r\nX-Ratelimit-Remaining: ${left.graphql}\r\nX-Ratelimit-Reset: ${w.left.reset}\r\nX-Ratelimit-Resource: graphql\r\n\r\n` : ""}{"data":1}`,
    stderr: "",
    timedOut: false,
  })
  const ask = (n: number, caller = "loop checkCi") => w.rest.run(() => withGhCaller(caller, () => gh(["api", "graphql", "-f", `query=query{node(id:"${n}"){id}}`], { cwd: w.rest.repo })))
  assert.equal(ask(1).stdout, '{"data":1}')
  assert.match(ask(2).stderr, /^GH-RESERVED \S+ graphql: /)
  assert.equal(ask(3, "pr status").stdout, '{"data":1}')
  // REST 는 몫을 정하지 않았다
  for (let n = 1; n <= 3; n++) assert.equal(w.pull(n).code, 0)
  // 헤더를 볼 수 없는 gh 명령도 GraphQL 카운터가 모자라면 쉰다
  const listed = w.rest.run(() => withGhCaller("loop checkCi", () => gh(["pr", "list", "--json", "number", "--search", "x"], { cwd: w.rest.repo })))
  assert.match(listed.stderr, /^GH-RESERVED /)
})

test("쉰 호출은 호출 기록에 보내지 않은 것으로 남고, 캐시로 답할 수 있으면 쉬는 동안에도 답한다", (t) => {
  const w = world(t)
  w.pull(1)
  w.pull(2)
  assert.equal(w.pull(1).code, 0)
  const log = join(process.env.ORCH_DIR!, "state/gh/logs/2026-12-28.jsonl")
  assert.ok(existsSync(log))
  const rows = readFileSync(log, "utf8")
    .trim()
    .split("\n")
    .map((line) => JSON.parse(line))
  assert.deepEqual(
    rows.map((row) => [row.host, row.cacheHit, row.reserved]),
    [
      ["github.com", false, undefined],
      ["github.com", false, true],
      ["github.com", true, undefined],
    ],
  )
})

test("회사용 GitHub 서버의 조회는 쉬지 않는다", (t) => {
  const w = world(t)
  w.rest.origin = "https://git.example.com/o/r.git"
  const paths = [1, 2, 3].map((n) => `repos/o/r/pulls/${n}`)
  for (const path of paths) {
    w.rest.rest.set(path, {})
    assert.equal(w.rest.run(() => withGhCaller("loop checkCi", () => gh(["api", "--hostname", "git.example.com", path], { cwd: w.rest.repo }))).code, 0)
  }
})
