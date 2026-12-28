// 기준 브랜치의 커밋을 정한 봇의 PR 이 넣었는지 GitHub 의 답으로 정하는 규칙을 본다. GitHub 는 메모리 모델이 답한다.
import assert from "node:assert/strict"
import { existsSync, mkdirSync, realpathSync } from "node:fs"
import { join } from "node:path"
import { test } from "node:test"
import type { TestContext } from "node:test"
import { MemoryGit } from "../../../../../modules/testkit/git-memory.ts"
import { tempDir } from "../../../../../modules/testkit/temp.ts"
import { MemoryGitHub } from "../../../tests/fixtures/github-memory-model.ts"
import { ghRestWorld } from "../../../tests/helpers/gh-rest-world.ts"
import { gh } from "../github/gh.ts"
import { withGitHub } from "../github/port.ts"
import { withRun } from "../proc.ts"
import type { Runner } from "../proc.ts"
import { landedCommit, notByBot } from "./landed.ts"

const SHA = "a".repeat(40)
const HEAD = "b".repeat(40)
const BOT = { login: "release-bot[bot]", type: "Bot" }
const HUMAN = { login: "worker", type: "User" }
const FLOW = { login: "web-flow", type: "User" }
const BOTS = ["app/release-bot"]
const PULLS = `repos/o/r/commits/${SHA}/pulls?per_page=100`
const COMMITS = "repos/o/r/pulls/9/commits?per_page=100"

const pull = (over: object = {}) => ({
  number: 9,
  merged_at: "2026-12-28T00:00:00Z",
  merge_commit_sha: SHA,
  user: BOT,
  head: { sha: HEAD },
  base: { ref: "main", repo: { full_name: "o/r" } },
  ...over,
})

// 커밋에 적힌 git 이름은 늘 봇이다. 판정은 author, committer 의 계정만 본다
const row = (author: object | null = BOT, committer: object | null = author, sha = HEAD) => ({
  sha,
  author,
  committer,
  commit: { author: { name: "release-bot[bot]" }, committer: { name: "release-bot[bot]" } },
})

function world(t: TestContext) {
  const repo = realpathSync(tempDir("landed-", t))
  mkdirSync(join(repo, ".orch"))
  const git = new MemoryGit()
  git.run(["init", "-q", "-b", "main", repo], { cwd: repo })
  const runner: Runner = (argv, opts = {}) => {
    assert.equal(argv[0], "git", "git 밖의 명령을 부르지 않는다")
    return git.run(argv.slice(1), { cwd: opts.cwd, env: opts.env })
  }
  const hub = new MemoryGitHub()
  const w = {
    set(pulls: unknown, commits: unknown): void {
      if (pulls === undefined) delete hub.state.rest[PULLS]
      else hub.state.rest[PULLS] = pulls
      if (commits === undefined) delete hub.state.rest[COMMITS]
      else hub.state.rest[COMMITS] = commits
    },
    calls: () => hub.calls.length,
    ask: () => withRun(runner, () => withGitHub(hub, () => landedCommit({ repo, host: "github.com", slug: "o/r", base: "main" }, SHA))),
    // 정한 봇의 커밋이면 null, 아니면 이유
    verdict(): string | null {
      const got = w.ask()
      return got.ok ? notByBot(got.value, BOTS) : `읽지 못함: ${got.error}`
    },
    stored: () => existsSync(join(repo, ".orch", "state", "landed-commits.json")),
  }
  return w
}

test("정한 봇이 열고 그 봇의 커밋 하나만 든 PR 이면 봇의 변경으로 본다", (t) => {
  for (const committer of [BOT, FLOW]) {
    const w = world(t)
    w.set([[pull()]], [[row(BOT, committer)]])
    assert.equal(w.verdict(), null)
  }
})

test("git 이름만 봇으로 적은 커밋, 사람이 연 PR, 다른 봇, 같은 이름의 사람 계정, 커밋이 여럿인 PR 은 봇의 변경이 아니다", (t) => {
  for (const [name, pulls, commits, why] of [
    ["이름만 흉내 낸 커밋", pull(), [row(HUMAN)], /다른 계정\(worker\)이 만들었다/],
    ["사람이 고쳐 쓴 봇 커밋", pull(), [row(BOT, HUMAN)], /다른 계정\(worker\)이 고쳐 썼다/],
    ["사람이 연 PR", pull({ user: HUMAN }), [row()], /연 계정\(worker\)이 정한 봇이 아니다/],
    ["정하지 않은 봇", pull({ user: { login: "other[bot]", type: "Bot" } }), [row()], /정한 봇이 아니다/],
    ["봇과 이름이 같은 사람", pull({ user: { login: "release-bot", type: "User" } }), [row()], /정한 봇이 아니다/],
    ["사람 커밋이 섞인 PR", pull(), [row(BOT, BOT, "c".repeat(40)), row(HUMAN)], /커밋이 여럿이다/],
    ["HEAD 와 다른 커밋을 낸 PR", pull(), [row(BOT, BOT, "c".repeat(40))], /커밋과 HEAD 가 다르다/],
    ["봇 커밋이 여럿인 PR", pull(), [row(BOT, BOT, "c".repeat(40)), row()], /커밋이 여럿이다/],
  ] as const) {
    const w = world(t)
    w.set([[pulls]], [commits])
    assert.match(w.verdict() ?? "통과", why, name)
  }
})

test("PR 없이 push 한 커밋, 열려 있거나 다른 기준 브랜치의 PR, 머지 커밋이 다른 PR 은 확인하지 못한 것이다", (t) => {
  for (const pulls of [
    [],
    [pull({ merged_at: null })],
    [pull({ base: { ref: "dev", repo: { full_name: "o/r" } } })],
    [pull({ base: { ref: "main", repo: { full_name: "fork/r" } } })],
    [pull({ merge_commit_sha: HEAD })],
  ]) {
    const w = world(t)
    w.set([pulls], [[row()]])
    assert.match(w.verdict() ?? "통과", /머지된 PR 이 없다/)
    assert.equal(w.stored(), false)
  }
})

test("계정을 읽지 못했거나 조회가 실패하면 통과로 보지 않고, 적어 두지도 않아 다음에 다시 묻는다", (t) => {
  for (const [pulls, commits] of [
    [undefined, [[row()]]],
    [[[pull()]], undefined],
    [[[pull({ user: null })]], [[row()]]],
    [[[pull()]], [[row(null)]]],
    [[[pull()]], [[row(BOT, null)]]],
    [[[pull()]], [[]]],
  ]) {
    const w = world(t)
    w.set(pulls, commits)
    assert.match(w.verdict() ?? "통과", /^읽지 못함: /)
    assert.equal(w.stored(), false)
    w.set([[pull()]], [[row()]])
    assert.equal(w.verdict(), null)
  }
})

test("한 번 읽은 커밋은 GitHub 에 다시 묻지 않고, 봇 목록이 바뀌면 적어 둔 사실로 다시 정한다", (t) => {
  const w = world(t)
  w.set([[pull()]], [[row()]])
  const first = w.ask()
  const calls = w.calls()
  assert.equal(calls, 2)
  w.set(undefined, undefined)
  assert.deepEqual(w.ask(), first)
  assert.equal(w.calls(), calls)
  assert.ok(first.ok)
  assert.match(notByBot(first.value, ["app/other"]) ?? "", /정한 봇이 아니다/)
})

// 아래는 실제 gh() 의 응답 캐시까지 지난다
function cached(t: TestContext, host = "github.com") {
  const world = ghRestWorld(t)
  const pulls = `repos/o/r/commits/${SHA}/pulls?per_page=100`
  world.rest.set(pulls, [])
  world.rest.set(COMMITS, [row()])
  world.graphql = () => ({ code: 0, stdout: "", stderr: "", timedOut: false })
  const read = (fresh = false) => world.run(() => landedCommit({ repo: world.repo, host, slug: "o/r", base: "main" }, SHA, fresh))
  const asked = () => world.calls.length
  return { world, read, asked, land: () => void world.rest.set(pulls, [pull()]) }
}

test("머지된 PR 이 없다는 답은 기억해 다시 묻지 않고, 이 컴퓨터가 PR 을 머지하면 바로 풀린다", (t) => {
  const c = cached(t)
  for (let i = 0; i < 3; i++) assert.deepEqual(c.read(), { ok: false, error: "머지된 PR 이 없다" })
  assert.equal(c.asked(), 1)
  c.land()
  assert.equal(c.read().ok, false, "머지하기 전에는 기억한 답을 쓴다")
  c.world.run(() => gh(["pr", "merge", "9", "--merge"], { cwd: c.world.repo }))
  assert.equal(c.read().ok, true)
})

test("다른 컴퓨터가 머지한 PR 은 10분 뒤에 안다", (t) => {
  t.mock.timers.enable({ apis: ["Date"], now: Date.parse("2026-12-28T00:00:00Z") })
  const c = cached(t)
  assert.equal(c.read().ok, false)
  c.land()
  t.mock.timers.tick(10 * 60_000 - 1)
  assert.equal(c.read().ok, false)
  t.mock.timers.tick(2)
  assert.equal(c.read().ok, true)
})

test("새로 읽으라고 하면 기억한 답을 쓰지 않는다", (t) => {
  const c = cached(t)
  assert.equal(c.read().ok, false)
  c.land()
  assert.equal(c.read(true).ok, true)
})

test("조회가 실패한 답은 기억하지 않는다", (t) => {
  const c = cached(t)
  c.world.restFailure = { code: 1, stdout: "", stderr: "gh: HTTP 502\n", timedOut: false }
  assert.equal(c.read().ok, false)
  c.world.restFailure = null
  c.land()
  assert.equal(c.read().ok, true)
})

test("회사용 서버에서는 머지된 PR 이 없다는 답을 기억하지 않고 매번 묻는다", (t) => {
  const c = cached(t, "git.example.com")
  for (let i = 0; i < 3; i++) assert.equal(c.read().ok, false)
  assert.equal(c.asked(), 3)
})
