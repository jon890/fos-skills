// gh pr 조회를 REST 로 먼저 읽는 것(gh-rest.ts, rest-pr.ts)을 가짜 gh 로 본다. 기대하는 값은 gh pr view --json 이 내는 꼴이다
import assert from "node:assert/strict"
import { test } from "node:test"
import { fail, ghRestWorld, HEAD, LIMITED, MERGE, restPull } from "../../../tests/helpers/gh-rest-world.ts"
import { gh, GhRateLimit, withGhRateLimitErrors } from "./gh.ts"
import type { GhOptions } from "./gh.ts"
import { ghPort } from "./gh-port.ts"
import { ghNetworkObservations, withGhTick } from "./gh-tick.ts"

type Json = Record<string, any>
const ONE = "repos/o/r/pulls/7"
const LIST = "repos/o/r/pulls?state=open&per_page=100"
const ok = (value: unknown) => ({ code: 0, stdout: `${JSON.stringify(value)}\n`, stderr: "", timedOut: false })
const view = (fields: string, ...rest: string[]) => ["pr", "view", "7", "--json", fields, ...rest]
const list = (...rest: string[]) => ["pr", "list", ...rest]

const COMMON = {
  number: 7,
  title: "제목 7",
  body: "본문 7",
  url: "https://github.com/o/r/pull/7",
  headRefName: "feat/7",
  headRefOid: HEAD,
  baseRefName: "main",
  isCrossRepository: false,
  isDraft: false,
  state: "OPEN",
  createdAt: "2026-12-01T00:00:00Z",
  updatedAt: "2026-12-02T00:00:00Z",
  closedAt: null,
  mergedAt: null,
  mergeCommit: null,
  additions: 3,
  deletions: 1,
  changedFiles: 1,
  author: { login: "octo", is_bot: false },
  labels: [{ id: "LA_1", name: "bug", description: "", color: "ff0000" }],
  mergeable: "MERGEABLE",
  mergeStateStatus: "CLEAN",
}
const AT = "2026-12-03T00:00:00Z"
const { mergeable: _m, mergeStateStatus: _s, ...NO_MERGEABLE } = COMMON

for (const [name, raw, expected] of [
  ["열린 PR", {}, COMMON],
  ["머지 없이 닫힌 PR", { state: "closed", closed_at: AT }, { ...NO_MERGEABLE, state: "CLOSED", closedAt: AT }],
  [
    "머지된 PR",
    { state: "closed", merged: true, merged_at: AT, closed_at: AT, merge_commit_sha: MERGE, mergeable: null, mergeable_state: "unknown" },
    { ...COMMON, state: "MERGED", closedAt: AT, mergedAt: AT, mergeCommit: { oid: MERGE }, mergeable: "UNKNOWN", mergeStateStatus: "UNKNOWN" },
  ],
  ["Draft PR", { draft: true, mergeable_state: "blocked" }, { ...COMMON, isDraft: true, mergeStateStatus: "BLOCKED" }],
  ["fork 에서 온 PR", { head: { repo: { full_name: "someone/r" } } }, { ...COMMON, isCrossRepository: true }],
  ["fork 가 지워진 PR", { head: { repo: null } }, { ...COMMON, isCrossRepository: true }],
  ["GitHub App 이 연 PR", { user: { login: "dependabot[bot]", type: "Bot" } }, { ...COMMON, author: { login: "app/dependabot", is_bot: true } }],
  [
    "충돌한 PR 에 본문과 라벨이 없을 때",
    { mergeable: false, mergeable_state: "dirty", body: null, labels: [] },
    { ...COMMON, mergeable: "CONFLICTING", mergeStateStatus: "DIRTY", body: "", labels: [] },
  ],
] as [string, Json, Json][]) {
  test(`${name}: REST 로 읽은 칸이 gh pr view 의 값과 같고 GraphQL 을 부르지 않는다`, (t) => {
    const world = ghRestWorld(t)
    world.rest.set(ONE, restPull(7, raw))
    const done = world.run(() => gh(view(Object.keys(expected).join(",")), { cwd: world.repo }))
    assert.deepEqual(JSON.parse(done.stdout), expected)
    assert.equal(world.count("graphql"), 0)
    for (const field of Object.keys(expected)) {
      const one = world.run(() => gh(view(field), { cwd: world.repo }))
      assert.deepEqual(JSON.parse(one.stdout), { [field]: expected[field] })
    }
    assert.equal(world.count("rest"), 1, "칸이 달라도 같은 PR 은 한 번만 읽는다")
  })
}

test("--jq 꼴은 포트가 gh pr view 의 출력처럼 읽는다", (t) => {
  const world = ghRestWorld(t)
  world.rest.set(ONE, restPull(7))
  const read = (fields: string, shape: string) =>
    world.run(() => {
      const got = ghPort.pulls.viewJson(7, fields, { cwd: world.repo, shape })
      return got.ok ? got.value : got
    })
  assert.deepEqual(read("state", ".state"), { state: "OPEN" })
  assert.deepEqual(read("isDraft", ".isDraft"), { isDraft: false })
  assert.deepEqual(read("mergeCommit", '.mergeCommit.oid // ""'), { mergeCommit: null })
  assert.deepEqual(read("mergeCommit", ".mergeCommit.oid"), { mergeCommit: null })
  assert.deepEqual(read("title,author,isDraft", "{title, author: .author.login, isDraft} | tojson"), { title: "제목 7", author: { login: "octo" }, isDraft: false })
  assert.equal(world.count("graphql"), 0)
})

test("REST 로 답할 수 없는 칸이나 옵션이 하나라도 있으면 원래 인자로만 부른다", (t) => {
  const world = ghRestWorld(t)
  world.rest.set(ONE, restPull(7))
  world.graphql = () => ok({ from: "gh" })
  const cases: [string[], GhOptions?][] = [
    [view("state,statusCheckRollup")],
    [view("commits,headRefOid")],
    [view("state", "--jq", ".state | ascii_downcase")],
    [view("state"), { cacheKey: "k", ttlSeconds: () => 60 }],
    [["pr", "view", "--json", "state"]],
    [["pr", "view", "feat/7", "--json", "state"]],
    [list("--state", "open", "--search", "x", "--json", "number")],
    [list("--state", "open", "--author", "octo", "--json", "number")],
    [list("--state", "all", "--head", "feat/7", "--json", "number")],
    [list("--state", "merged", "--limit", "100", "--json", "number")],
  ]
  for (const [args, opts] of cases) {
    world.calls.length = 0
    assert.equal(world.run(() => gh(args, { cwd: world.repo, ...opts })).stdout, '{"from":"gh"}\n', args.join(" "))
    assert.deepEqual(world.calls, [["graphql", ...args]])
  }
})

test("gh 의 값과 다를 수 있는 응답이거나 REST 가 실패하면 gh pr view 로 읽는다", (t) => {
  const world = ghRestWorld(t)
  world.graphql = () => ok({ from: "gh" })
  const falls = (fields: string, raw: unknown) => {
    world.rest.set(ONE, raw)
    const done = world.run(() => gh(view(fields), { cwd: world.repo, cache: false }))
    assert.equal(done.stdout, '{"from":"gh"}\n', JSON.stringify(raw)?.slice(0, 80))
  }
  falls("state", undefined)
  falls("state", { message: "이상한 응답" })
  falls("state", restPull(8))
  falls("author", restPull(7, { user: null }))
  falls("author", restPull(7, { user: { login: "ghost", type: "User" } }))
  falls("author", restPull(7, { user: { login: "Copilot", type: "Bot" } }))
  falls("mergeable", restPull(7, { mergeable: true, mergeable_state: "unknown" }))
  falls("mergeStateStatus", restPull(7, { mergeable_state: "draft" }))
  falls("mergeable", restPull(7, { state: "closed", closed_at: AT }))
  falls("mergeCommit", restPull(7, { state: "closed", merged: true, merged_at: AT, closed_at: AT, merge_commit_sha: null }))
  world.restFailure = fail("gh: Server Error (HTTP 502)\n")
  falls("state", restPull(7))
  world.restFailure = null
  world.graphql = () => fail("GraphQL: 찾지 못했다\n")
  world.rest.clear()
  assert.equal(world.run(() => gh(view("state"), { cwd: world.repo })).code, 1, "둘 다 실패하면 실패다")
})

test("바뀐 파일은 끝까지 읽고 같은 HEAD 의 것일 때만 REST 로 답한다", (t) => {
  const world = ghRestWorld(t)
  const file = (filename: string, status: string, sha = HEAD) => ({ filename, status, additions: 2, deletions: 0, contents_url: `https://api.github.com/repos/o/r/contents/${filename}?ref=${sha}` })
  world.graphql = () => ok({ from: "gh" })
  const read = (count: number, rows: unknown) => {
    world.rest.set(ONE, restPull(7, { changed_files: count }))
    world.rest.set(`${ONE}/files?per_page=100`, rows)
    return JSON.parse(world.run(() => gh(view("files,headRefOid"), { cwd: world.repo, cache: false })).stdout)
  }
  assert.deepEqual(read(2, [file("a.ts", "added"), file("b.ts", "removed", "e".repeat(40))]), {
    files: [
      { path: "a.ts", additions: 2, deletions: 0, changeType: "ADDED" },
      { path: "b.ts", additions: 2, deletions: 0, changeType: "DELETED" },
    ],
    headRefOid: HEAD,
  })
  assert.deepEqual(read(3, [file("a.ts", "added")]), { from: "gh" }, "수가 모자라다")
  assert.deepEqual(read(1, [file("a.ts", "added", "e".repeat(40))]), { from: "gh" }, "읽는 사이 HEAD 가 바뀌었다")
  assert.deepEqual(read(1, [file("a.ts", "removed", "e".repeat(40))]), { from: "gh" }, "지운 파일뿐이면 HEAD 를 확인할 수 없다")
  assert.deepEqual(read(1, [file("a.ts", "새 상태")]), { from: "gh" })
})

test("gh 가 고를 저장소와 다를 수 있으면 REST 로 읽지 않고, 주소나 --repo 가 정한 저장소는 그 저장소만 읽는다", (t) => {
  const world = ghRestWorld(t)
  world.graphql = () => ok({ from: "gh" })
  const kinds = (args: string[], opts: GhOptions = {}) => {
    world.calls.length = 0
    world.run(() => gh(args, { cwd: world.repo, cache: false, ...opts }))
    return world.calls.map((call) => (call[0] === "graphql" ? call[0] : call.find((arg) => arg.startsWith("repos/"))))
  }
  world.rest.set(ONE, restPull(7))
  assert.deepEqual(kinds(view("state")), [ONE])
  process.env.GH_REPO = "other/repo"
  assert.deepEqual(kinds(view("state")), ["graphql"])
  assert.deepEqual(kinds(view("state"), { repoFromCwd: true }), [ONE], "GH_REPO 를 지우고 부르는 조회다")
  delete process.env.GH_REPO
  process.env.GH_HOST = "ghe.example.com"
  assert.deepEqual(kinds(view("state")), ["graphql"])
  assert.deepEqual(kinds(view("state"), { host: "github.com" }), [ONE])
  delete process.env.GH_HOST
  world.remotes = "origin\nupstream\n"
  assert.deepEqual(kinds(view("state")), ["graphql"])
  world.resolved = "remote.origin.gh-resolved base"
  assert.deepEqual(kinds(view("state")), [ONE])
  world.resolved = "remote.upstream.gh-resolved base"
  assert.deepEqual(kinds(view("state")), ["graphql"])
  assert.deepEqual(kinds(list("--json", "number")), ["graphql"])
  // 주소와 --repo 는 원격과 상관없다
  world.rest.set("repos/a/b/pulls/7", restPull(7, { base: { repo: { full_name: "a/b" } } }))
  assert.deepEqual(kinds(["pr", "view", "https://ghe.example.com/a/b/pull/7", "--json", "state"]), ["repos/a/b/pulls/7"])
  assert.ok(world.calls[0].includes("ghe.example.com"))
  assert.deepEqual(kinds(view("state", "--repo", "ghe.example.com/a/b")), ["repos/a/b/pulls/7"])
  assert.ok(world.calls[0].includes("ghe.example.com"))
  assert.deepEqual(kinds(view("state", "--repo", "a/b")), ["graphql"], "호스트를 모르는 --repo 는 gh 가 정한다")
})

test("열린 PR 목록은 체크를 묻지 않으면 REST 첫 쪽으로 답하고, 정렬과 개수 제한과 고르기가 같다", (t) => {
  const world = ghRestWorld(t)
  world.rest.set(
    LIST,
    [restPull(9), restPull(8, { base: { ref: "feat/9" } }), restPull(7, { head: { ref: "feat/9", repo: { full_name: "someone/r" } } })].map((row) => ({
      ...row,
      merged: undefined,
      mergeable: undefined,
    })),
  )
  const read = (...args: string[]) => JSON.parse(world.run(() => gh(list(...args), { cwd: world.repo })).stdout)
  assert.deepEqual(read("--state", "open", "--limit", "2", "--json", "number,isCrossRepository"), [
    { number: 9, isCrossRepository: false },
    { number: 8, isCrossRepository: false },
  ])
  assert.deepEqual(read("--head", "feat/9", "--json", "number,state"), [
    { number: 9, state: "OPEN" },
    { number: 7, state: "OPEN" },
  ])
  assert.deepEqual(read("--state", "open", "--base", "feat/9", "--json", "number"), [{ number: 8 }])
  assert.equal(read("--state", "open", "--base", "main", "--json", "number", "--jq", "length"), 2)
  assert.deepEqual([world.count("rest"), world.count("graphql")], [1, 0], "열린 PR 조회 넷이 목록 하나를 나눠 쓴다")
})

test("첫 쪽이 찼는데 물은 수를 채우지 못하면 잘린 목록을 내지 않고 gh pr list 로 읽는다", (t) => {
  const world = ghRestWorld(t)
  world.rest.set(
    LIST,
    Array.from({ length: 100 }, (_, i) => restPull(200 - i)),
  )
  world.graphql = () => ok([{ number: 1, headRefName: "gh", baseRefName: "main" }])
  const read = (...args: string[]) => JSON.parse(world.run(() => gh(list(...args), { cwd: world.repo, cache: false })).stdout)
  assert.equal(read("--limit", "100", "--json", "number").length, 100)
  assert.equal(world.count("graphql"), 0)
  assert.deepEqual(read("--limit", "101", "--json", "number,headRefName,baseRefName"), [{ number: 1, headRefName: "gh", baseRefName: "main" }])
  assert.equal(world.count("graphql"), 1)
})

test("머지된 PR 목록은 머지하지 않고 닫힌 PR 을 빼고, 하루 동안 기억하며, 최근 머지를 찾는 조회는 다시 읽는다", (t) => {
  const world = ghRestWorld(t)
  const original = Date.now
  let now = Date.now()
  Date.now = () => now
  t.after(() => void (Date.now = original))
  const closed = { state: "closed", closed_at: AT }
  world.rest.set("repos/o/r/pulls?state=closed&base=main&per_page=100", [restPull(9, closed), restPull(8, { ...closed, merged_at: AT, merge_commit_sha: MERGE })])
  const args = list("--state", "merged", "--base", "main", "--limit", "50", "--json", "number,mergedAt,mergeCommit")
  const read = (opts: GhOptions = {}) => JSON.parse(world.run(() => gh(args, { cwd: world.repo, ...opts })).stdout)
  assert.deepEqual(read(), [{ number: 8, mergedAt: AT, mergeCommit: { oid: MERGE } }])
  now += 3600_000
  read()
  assert.equal(world.calls.length, 1, "한 시간 뒤에도 기억한 답을 쓴다")
  read({ prHistory: false })
  now += 61_000
  read({ prHistory: false })
  assert.equal(world.calls.length, 3)
  assert.equal(world.count("graphql"), 0)
})

test("GraphQL 한도가 바닥나도 PR 하나와 열린 PR 목록을 읽는다", (t) => {
  const world = ghRestWorld(t)
  world.graphql = () => LIMITED
  world.rest.set(ONE, restPull(7))
  world.rest.set(LIST, [restPull(7)])
  world.run(() =>
    withGhRateLimitErrors(() => {
      assert.throws(() => gh(view("statusCheckRollup"), { cwd: world.repo }), GhRateLimit)
      assert.equal(gh(view("state"), { cwd: world.repo, cache: false }).code, 0)
      assert.equal(gh(list("--limit", "1000", "--json", "number,url,headRefOid"), { cwd: world.repo, cache: false }).code, 0)
    }),
  )
})

test("틱 안에서 REST 가 연결에 실패하면 gh pr 을 부르지 않고 건너뜀이 아닌 첫 실패를 돌려준다", async (t) => {
  const world = ghRestWorld(t)
  world.restFailure = fail("error connecting to api.github.com\n")
  await withGhTick(async () => {
    const first = world.run(() => gh(view("state"), { cwd: world.repo }))
    assert.equal(first.skipped, undefined)
    assert.match(first.stderr, /error connecting/)
    assert.deepEqual(ghNetworkObservations(), [{ host: "github.com", failed: true }])
    assert.equal(world.run(() => gh(view("state"), { cwd: world.repo })).skipped, true)
  })
  assert.equal(world.calls.length, 1)
})

test("틱 안의 캐시를 끈 열린 PR 조회는 그 틱에 받은 가벼운 목록 하나를 나눠 쓴다", async (t) => {
  const world = ghRestWorld(t)
  world.rest.set(LIST, [restPull(7)])
  await withGhTick(async () => {
    for (const fields of ["number,headRefName", "baseRefName,headRefOid"]) assert.equal(world.run(() => gh(list("--limit", "1000", "--json", fields), { cwd: world.repo, cache: false })).code, 0)
  })
  assert.equal(world.calls.length, 1)
  world.run(() => gh(list("--json", "number"), { cwd: world.repo, cache: false, refresh: true }))
  assert.equal(world.calls.length, 2, "틱 밖에서 새로 읽기를 청한 조회는 다시 묻는다")
})
