import assert from "node:assert/strict"
import { mkdirSync, readFileSync, rmSync, writeFileSync } from "node:fs"
import { join } from "node:path"
import { type TestContext } from "node:test"
import { test } from "../../../tests/helpers/repo-path-test.ts"
import { tempDir } from "../../../../../modules/testkit/temp.ts"
import { autoMergeConfig } from "../../core/auto-merge.ts"
import type { Config } from "../../core/config.ts"
import { GhRateLimit, withGhRateLimitErrors, withGhRetryableErrors } from "../../lib/github/gh.ts"
import { orchDir } from "../../lib/paths.ts"
import { botReviewRequested, type BotReviewData } from "../../lib/review/review-bot.ts"
import { requestBotReview } from "../../lib/review/review-request.ts"
import { context, initialState, stepContext, type StepState } from "./context.ts"
import { nextRecheck, RECHECK_MAX_MS, recheckDue, requestMissingBotReviews } from "./review-request.ts"
import { setLogFile, type OwnPr } from "./shared.ts"
import { BOT, BOT_SETTING, receipt } from "../../../tests/fixtures/codex-review.ts"
import { fakeBin } from "../../../tests/fixtures/fake-bin.ts"
import { ReviewGitHub } from "../../../tests/fixtures/review-memory.ts"

const HEAD = "a".repeat(40)
const NEXT = "b".repeat(40)
const COMMAND = "@codex review"
const REVIEW = { pass: "PASS", block: "BLOCK", trusted_bots: [{ ...BOT_SETTING, request_comment: COMMAND }] }
const PR: OwnPr = {
  number: 12,
  head: HEAD,
  branch: "fix/example",
  author: "worker",
  draft: false,
  base: "main",
  title: "example",
  url: "https://github.test/o/r/pull/12",
  host: "github.test",
  slug: "o/r",
  rollup: [],
}

const LOOP_NONE_SPEC = [
  "---",
  "version: 1",
  "kind: work",
  'branch: "fix/example"',
  'common: "common.md"',
  'worker: { agent: "claude", model: "m", effort: "medium", row: "small-fix", reason: "작은 고침" }',
  "board: { new: true }",
  'loop: { none: "작은 고침이다" }',
  "permissions: []",
  "---",
  "# 작은 고침",
  "",
  "## 할 일",
  "",
  "1. 고친다",
  "",
].join("\n")

const requestMarker = { author: null, body: `${COMMAND}\n\n<!-- orch-bot-review-request:${HEAD} -->` }

function botState(status: string, { head = HEAD, updatedAt = "2026-01-01T00:03:00Z" } = {}) {
  return {
    id: "summary",
    author: BOT,
    createdAt: "2026-01-01T00:00:00Z",
    updatedAt,
    body: `<!-- codex-review-state:v1 ${JSON.stringify({ code_review: { commit_sha: head, status } })} -->`,
  }
}

function setup(t: TestContext, config: Config = { queue: { auto_review: REVIEW } }) {
  const repo = tempDir("review-request-", t)
  // 포트를 거치지 않은 gh 호출은 이 가짜가 실패로 답한다. GitHub 은 메모리 모델(github)이 답한다
  const fake = fakeBin(repo, "gh", [{ code: 1, stderr: "unexpected call" }])
  const github = new ReviewGitHub()
  const previous = { GH: process.env.GH, ORCH_DIR: process.env.ORCH_DIR }
  Object.assign(process.env, { GH: fake.path, ORCH_DIR: join(repo, ".orch") })
  t.after(() => {
    assert.deepEqual(fake.calls(), [], "포트를 거치지 않은 gh 호출이 있다")
    for (const [key, value] of Object.entries(previous)) {
      if (value === undefined) delete process.env[key]
      else process.env[key] = value
    }
  })
  const ctx = stepContext({ ...context(repo, undefined, undefined), autoMerge: autoMergeConfig(config) }, 1)
  const snapshot = (head = HEAD, comments: unknown[] = [], overrides = {}, postRule: { code: number; stderr?: string } = { code: 0 }) => {
    const page = (nodes: unknown[] = []) => ({ nodes, pageInfo: { hasNextPage: false } })
    const pullRequest = {
      headRefOid: head,
      state: "OPEN",
      isDraft: false,
      commits: { nodes: [HEAD, NEXT].map((oid) => ({ commit: { oid } })) },
      comments: page(comments),
      reviews: page(),
      reviewThreads: page(),
      timelineItems: { nodes: [], pageInfo: { hasPreviousPage: false } },
      ...overrides,
    }
    github.showReviews(12, pullRequest).failPosts(postRule.code === 0 ? null : { kind: "exit", code: postRule.code, stderr: postRule.stderr ?? "" })
  }
  const tick = (now: number, pr = PR, extra: Partial<Pick<StepState, "ci" | "ciStale">> = {}) =>
    github.run(() => requestMissingBotReviews(ctx, { ...initialState(), prs: { ok: true, mine: [pr] }, ...extra }, now))
  const posts = () => github.posts()
  const bots = ctx.autoMerge.review?.trustedBots ?? []
  const gateRequest = () => github.run(() => requestBotReview(repo, PR, HEAD, bots, "gate"))
  const clearRequests = () => rmSync(join(join(orchDir(repo), "state"), "bot-review-requests"), { recursive: true })
  return { fake, github, tick, snapshot, posts, gateRequest, clearRequests, bots, repo }
}

test("루프가 요청한 리뷰 실행이 실패하면 머지 전 검사와 루프가 같은 커밋에 한 번만 더 요청한다", (t) => {
  const { tick, snapshot, posts, gateRequest } = setup(t)
  snapshot()
  tick(0)
  tick(180_000)
  snapshot(HEAD, [botState("failed")])
  assert.equal(gateRequest().kind, "posted")
  assert.match(posts()[1].argv.at(-1) ?? "", /orch-bot-review-retry:/)
  assert.equal(tick(360_000).errors?.["review-request"], null)
  assert.equal(gateRequest().kind, "already")
  assert.equal(posts().length, 2)
})

test("요청 댓글이 GitHub API 한도로 거절되면 머지 전 검사는 지금처럼 실패로 적고, 머지 큐에는 한도를 그대로 알린다", (t) => {
  const { github, snapshot, gateRequest } = setup(t)
  snapshot()
  github.failPosts({ kind: "rateLimit" })
  assert.equal(withGhRetryableErrors(gateRequest).kind, "failed")
  assert.throws(() => withGhRateLimitErrors(gateRequest), GhRateLimit)
})

test("재요청 뒤 요약 댓글이 다시 실행 실패로 갱신되면 이유를 한 줄로 알린다", (t) => {
  const { tick, snapshot, posts, gateRequest } = setup(t)
  snapshot(HEAD, [requestMarker, botState("failed")])
  tick(0)
  tick(180_000)
  assert.equal(posts().length, 1)
  snapshot(HEAD, [requestMarker, botState("failed", { updatedAt: "2026-01-01T00:05:00Z" })])
  const reason = "#12 chatgpt-codex-connector 봇의 현재 커밋 리뷰가 재요청 뒤에도 실행에 실패했다"
  assert.equal(tick(360_000).errors?.["review-request"], reason)
  assert.deepEqual(gateRequest(), { kind: "exhausted", reason: reason.slice(4) })
  assert.equal(posts().length, 1)
})

test("로컬 기록이 없어도 재요청 댓글을 읽어 앞선 실패는 기다리고 새 실패만 알린다", (t) => {
  const { snapshot, posts, gateRequest, clearRequests, bots } = setup(t)
  const firstFailure = botState("failed")
  snapshot(HEAD, [requestMarker, firstFailure])
  assert.equal(gateRequest().kind, "posted")
  const retry = { ...requestMarker, createdAt: "2026-01-01T00:04:00Z", body: posts()[0].argv.at(-1)!.slice("body=".length) }
  clearRequests()
  const data: BotReviewData = { comments: [retry, firstFailure], reviews: [], reviewThreads: [] }
  assert.equal(botReviewRequested(HEAD, data, bots[0]), true)
  snapshot(HEAD, data.comments)
  assert.equal(gateRequest().kind, "already")
  snapshot(HEAD, [retry, botState("failed", { updatedAt: "2026-01-01T00:05:00Z" })])
  assert.equal(gateRequest().kind, "exhausted")
  assert.equal(posts().length, 1)
})

test("결과를 기다리거나 다른 커밋이 실패했거나 현재 커밋이 성공했으면 다시 요청하지 않는다", (t) => {
  const { tick, snapshot, posts, gateRequest } = setup(t)
  tick(0)
  for (const [index, summary] of [botState("in_progress"), botState("failed", { head: NEXT }), botState("completed"), { ...botState("failed"), author: { ...BOT, __typename: "User" } }].entries()) {
    snapshot(HEAD, [requestMarker, summary])
    tick(180_000 * (index + 1))
    assert.equal(gateRequest().kind, "already")
  }
  assert.equal(posts().length, 0)
})

test("기본 3분이 지나면 현재 HEAD 에 한 번 요청하고 push 뒤 새 HEAD 를 다시 기다린다", (t) => {
  const { github, tick, snapshot, posts } = setup(t)
  snapshot()
  tick(0)
  tick(179_999)
  assert.deepEqual(github.calls, [])
  tick(180_000)
  tick(360_000)
  assert.deepEqual(
    posts().map(({ argv }) => argv),
    [["api", "--hostname", "github.test", "-X", "POST", "repos/o/r/issues/12/comments", "-f", `body=${COMMAND}\n\n<!-- orch-bot-review-request:${HEAD} -->`]],
  )
  // P1·P2 를 고친 push 에만 다시 요청한다(스펙 DECISION15). 앞 리뷰에 P1 이 있었으니 새 HEAD 에 요청한다
  const next = { ...PR, head: NEXT }
  const p1 = { isResolved: true, comments: { nodes: [{ author: BOT, createdAt: "2026-01-01T00:02:00Z", body: "![P1 Badge] 제목", originalCommit: { oid: HEAD } }] } }
  snapshot(NEXT, [receipt(HEAD)], { reviewThreads: { nodes: [p1], pageInfo: { hasNextPage: false } } })
  tick(360_001, next)
  tick(540_000, next)
  assert.equal(posts().length, 1)
  tick(540_001, next)
  tick(720_000, PR)
  assert.equal(posts().length, 2)
})

test("앞 커밋의 봇 리뷰에 P1·P2 지적이 없으면 push 뒤에도 다시 요청하지 않는다", (t) => {
  const { tick, snapshot, posts } = setup(t)
  const next = { ...PR, head: NEXT }
  const p3 = { isResolved: true, comments: { nodes: [{ author: BOT, createdAt: "2026-01-01T00:02:00Z", body: "![P3 Badge] 제목", originalCommit: { oid: HEAD } }] } }
  snapshot(NEXT, [receipt(HEAD)], { reviewThreads: { nodes: [p3], pageInfo: { hasNextPage: false } } })
  tick(0, next)
  tick(180_000, next)
  assert.equal(posts().length, 0)
})

const thread = (level: number, isResolved = true) => ({
  isResolved,
  comments: { nodes: [{ author: BOT, createdAt: "2026-01-01T00:02:00Z", body: `![P${level} Badge] 제목`, originalCommit: { oid: HEAD } }] },
})

const threads = (...nodes: unknown[]) => ({ reviewThreads: { nodes, pageInfo: { hasNextPage: false } } })

test("P3 지적만 고친 push 는 스레드가 아직 열려 있어도 루프가 재리뷰를 요청하지 않는다", (t) => {
  const { tick, snapshot, posts } = setup(t)
  const next = { ...PR, head: NEXT }
  for (const open of [false, true]) {
    snapshot(NEXT, [receipt(HEAD)], threads(thread(3, !open)))
    tick(0, next)
    tick(180_000, next)
  }
  assert.equal(posts().length, 0)
})

test("P2 지적을 고친 push 는 루프가 재리뷰를 한 번 요청한다", (t) => {
  const { tick, snapshot, posts } = setup(t)
  const next = { ...PR, head: NEXT }
  snapshot(NEXT, [receipt(HEAD)], threads(thread(2)))
  tick(0, next)
  tick(180_000, next)
  assert.equal(posts().length, 1)
  assert.match(posts()[0].argv.at(-1) ?? "", new RegExp(`orch-bot-review-request:${NEXT}`))
})

test("상한이 3 일 때 앞 회차의 P1 을 이미 재리뷰로 확인했으면 그 뒤 P3 만 고친 push 는 스레드가 열려 있어도 재리뷰를 요청하지 않는다", (t) => {
  const { tick, snapshot, posts } = setup(t, { queue: { auto_review: { ...REVIEW, max_rounds: 3 } } })
  const third = "c".repeat(40)
  const last = { ...PR, head: third }
  const at = (level: number, commit: string, isResolved: boolean) => ({
    isResolved,
    comments: { nodes: [{ author: BOT, createdAt: "2026-01-01T00:02:00Z", body: `![P${level} Badge] 제목`, originalCommit: { oid: commit } }] },
  })
  const commits = { commits: { nodes: [HEAD, NEXT, third].map((oid) => ({ commit: { oid } })) } }
  snapshot(third, [receipt(HEAD), receipt(NEXT)], { ...commits, ...threads(at(1, HEAD, true), at(3, NEXT, false)) })
  tick(0, last)
  tick(180_000, last)
  assert.equal(posts().length, 0)
  // 마지막 영수증의 P2 를 고친 push 는 요청한다
  snapshot(third, [receipt(HEAD), receipt(NEXT)], { ...commits, ...threads(at(1, HEAD, true), at(2, NEXT, true)) })
  tick(360_000, last)
  tick(540_000, last)
  assert.equal(posts().length, 1)
})

test("문서만 바꾼 PR 도 P2 를 고친 push 에는 재리뷰를 요청하고 P3 에는 요청하지 않는다", (t) => {
  const { tick, snapshot, posts } = setup(t)
  const next = { ...PR, head: NEXT }
  const docs = { files: { totalCount: 2, nodes: [{ path: "README.md" }, { path: "docs/guide.md" }] } }
  snapshot(NEXT, [receipt(HEAD)], { ...docs, ...threads(thread(3)) })
  tick(0, next)
  tick(180_000, next)
  assert.equal(posts().length, 0)
  snapshot(NEXT, [receipt(HEAD)], { ...docs, ...threads(thread(2)) })
  tick(360_000, next)
  tick(540_000, next)
  assert.equal(posts().length, 1)
  assert.match(posts()[0].argv.at(-1) ?? "", new RegExp(`orch-bot-review-request:${NEXT}`))
})

test("기능 루프를 생략한 PR 도 P2 지적을 고친 push 에는 재리뷰를 요청한다", (t) => {
  const { snapshot, posts, repo, github, bots } = setup(t)
  mkdirSync(join(repo, ".orch", "specs"), { recursive: true })
  writeFileSync(join(repo, ".orch", "specs", "spec-small.md"), LOOP_NONE_SPEC)
  const next = { ...PR, head: NEXT }
  snapshot(NEXT, [receipt(HEAD)], { headRefName: PR.branch, ...threads(thread(3)) })
  const minor = github.run(() => requestBotReview(repo, next, NEXT, bots, "loop"))
  assert.equal(minor.kind, "skip", JSON.stringify(minor))
  snapshot(NEXT, [receipt(HEAD)], { headRefName: PR.branch, ...threads(thread(2)) })
  const major = github.run(() => requestBotReview(repo, next, NEXT, bots, "loop"))
  assert.equal(major.kind, "posted", JSON.stringify(major))
  assert.equal(posts().length, 1)
})

test("믿는 봇이 남긴 현재 HEAD 의 영수증이나 진행 중 표시가 있으면 요청하지 않는다", (t) => {
  const { tick, snapshot, posts } = setup(t)
  const running = (commit_sha: string) => ({
    author: BOT,
    createdAt: "2026-01-01T00:02:00Z",
    body: `<!-- codex-review-state:v1 ${JSON.stringify({ code_review: { commit_sha, status: "in_progress" } })} -->`,
  })
  tick(0)
  snapshot(HEAD, [running(HEAD)])
  tick(180_000)
  assert.equal(posts().length, 0)
  // 다른 커밋의 진행 중 표시는 지금 HEAD 의 요청을 막지 않는다
  snapshot(HEAD, [running(NEXT)])
  tick(360_000)
  assert.equal(posts().length, 1)
  const later = { ...PR, head: NEXT }
  tick(360_001, later)
  snapshot(NEXT, [receipt(NEXT)])
  tick(540_001, later)
  assert.equal(posts().length, 1)
})

test("지금 HEAD 의 봇 영수증을 한 번 보면 같은 HEAD 동안 GitHub 를 다시 읽지 않고, HEAD 가 바뀌면 바로 다시 기다려 읽는다", (t) => {
  const { tick, snapshot, github, posts } = setup(t)
  snapshot(HEAD, [receipt(HEAD)])
  tick(0)
  tick(180_000)
  const read = github.calls.length
  assert.ok(read > 0, "첫 확인에서 리뷰를 읽어야 한다")
  for (let at = 360_000; at <= 24 * 3_600_000; at += 1_800_000) tick(at)
  assert.equal(github.calls.length, read, "영수증을 본 같은 HEAD 를 다시 읽었다")
  // 봇이 P1 을 지적해 고친 커밋이 올라오면 새 HEAD 를 처음부터 기다려 재리뷰를 요청한다
  const next = { ...PR, head: NEXT }
  snapshot(NEXT, [receipt(HEAD)], threads(thread(1)))
  tick(24 * 3_600_000 + 1, next)
  assert.equal(github.calls.length, read, "HEAD 를 처음 본 주기에는 읽지 않는다")
  tick(24 * 3_600_000 + 180_001, next)
  assert.ok(github.calls.length > read, "바뀐 HEAD 를 다시 읽지 않았다")
  assert.equal(posts().length, 1)
  assert.match(posts()[0].argv.at(-1) ?? "", new RegExp(`orch-bot-review-request:${NEXT}`))
})

test("이미 요청한 HEAD 는 다시 읽는 간격을 주기의 2배씩 늘리고 30분에서 멈춘다", (t) => {
  const { tick, snapshot, github } = setup(t)
  snapshot(HEAD, [requestMarker])
  tick(0)
  const readAt: number[] = []
  for (let at = 180_000; at <= 7_200_000; at += 60_000) {
    const before = github.calls.length
    tick(at)
    if (github.calls.length > before) readAt.push(at)
  }
  // 3분 주기: 첫 확인 뒤 6분, 12분, 24분, 그 뒤로 30분마다 읽는다
  assert.deepEqual(
    readAt.map((at) => at / 60_000),
    [3, 9, 21, 45, 75, 105],
  )
})

test("다시 읽기 판정: 영수증은 멈추고, 이미 요청은 늘리고, 그 밖의 결과와 옛 기록은 주기를 그대로 쓴다", () => {
  const delay = 180_000
  const base = { head: HEAD, since: 0 }
  assert.equal(recheckDue(base, delay - 1, delay), false)
  assert.equal(recheckDue(base, delay, delay), true, "옛 기록(next, last 없음)은 since 에서 주기가 지나면 읽는다")
  const settled = nextRecheck(base, "receipt", delay, delay)
  assert.deepEqual(settled, { head: HEAD, since: delay, last: "receipt" })
  assert.equal(recheckDue(settled, Number.MAX_SAFE_INTEGER, delay), false)
  assert.deepEqual(nextRecheck(settled, "other", 1_000_000, delay), { head: HEAD, since: 1_000_000 })
  const first = nextRecheck(base, "requested", delay, delay)
  assert.equal(first.next, delay + 2 * delay)
  assert.equal(recheckDue(first, first.next! - 1, delay), false)
  const second = nextRecheck(first, "requested", first.next!, delay)
  assert.equal(second.next! - second.since, 4 * delay)
  let record = second
  for (let i = 0; i < 10; i++) record = nextRecheck(record, "requested", record.next!, delay)
  assert.equal(record.next! - record.since, RECHECK_MAX_MS)
  // 주기가 상한보다 길면 주기보다 짧게 읽지 않는다
  const slow = 3_600_000
  assert.equal(nextRecheck(base, "requested", slow, slow).next! - slow, slow)
})

test("대기 시간을 바꿀 수 있고 이미 GitHub 에 달린 요청은 다시 달지 않는다", (t) => {
  const { tick, snapshot, github, posts } = setup(t, { queue: { auto_review: { ...REVIEW, request_after_sec: 10 } } })
  snapshot(HEAD, [{ author: null, body: `${COMMAND}\n\n<!-- orch-bot-review-request:${HEAD} -->` }])
  tick(0)
  tick(9_999)
  assert.deepEqual(github.calls, [])
  tick(10_000)
  assert.equal(github.calls.length, 1)
  assert.equal(posts().length, 0)
})

test("믿는 봇을 설정하지 않으면 GitHub 를 조회하거나 요청하지 않는다", (t) => {
  const { tick, github } = setup(t, { queue: { auto_review: { pass: "PASS", block: "BLOCK" } } })
  tick(0)
  tick(180_000)
  assert.deepEqual(github.calls, [])
})

test("조회 중 HEAD 가 달라지거나 PR 이 닫히면 댓글을 달지 않는다", (t) => {
  const { tick, snapshot, posts } = setup(t)
  tick(0)
  snapshot(NEXT)
  assert.match(tick(180_000).errors?.["review-request"] ?? "", /HEAD 가 바뀌었다/)
  snapshot(HEAD, [], { state: "CLOSED" })
  tick(360_000)
  assert.equal(posts().length, 0)
})

test("댓글 등록이 실패하면 다시 조회하고 GitHub 에 도착해 있으면 재등록하지 않는다", (t) => {
  const { tick, snapshot, posts } = setup(t)
  tick(0)
  snapshot(HEAD, [], {}, { code: 1, stderr: "connection reset" })
  assert.match(tick(180_000).errors?.["review-request"] ?? "", /connection reset/)
  snapshot(HEAD, [{ author: null, body: `${COMMAND}\n\n<!-- orch-bot-review-request:${HEAD} -->` }])
  tick(360_000)
  tick(540_000)
  assert.equal(posts().length, 1)
})

// PR 651 리뷰: 믿는 봇이 여럿이면 머지 전 검사처럼 모든 봇을 함께 본다. 한 봇의 앞 리뷰 인정만으로 재요청을 멈추지 않는다
test("다른 믿는 봇이 막는 지적을 남겼으면 한 봇의 앞 리뷰를 인정해도 다시 요청한다", (t) => {
  const second = { ...BOT, login: "another-review-app" }
  const bots = [
    { ...BOT_SETTING, request_comment: COMMAND },
    { ...BOT_SETTING, login: second.login },
  ]
  const { tick, snapshot, posts } = setup(t, { queue: { auto_review: { trusted_bots: bots } } })
  const blocking = { author: second, state: "CHANGES_REQUESTED", submittedAt: "2026-01-01T00:03:00Z", body: "", commit: { oid: HEAD } }
  const next = { ...PR, head: NEXT }
  snapshot(NEXT, [receipt(HEAD)], { reviews: { nodes: [blocking], pageInfo: { hasNextPage: false } } })
  tick(0, next)
  tick(180_000, next)
  assert.equal(posts().length, 1)
})

// PR 651 리뷰: force-push 로 지워진 커밋의 리뷰는 인정하지 않으니 새 HEAD 에 다시 요청한다
test("리뷰한 커밋이 지금 PR 커밋 목록에 없으면 다시 요청한다", (t) => {
  const { tick, snapshot, posts } = setup(t)
  const next = { ...PR, head: NEXT }
  snapshot(NEXT, [receipt("c".repeat(40))])
  tick(0, next)
  tick(180_000, next)
  assert.equal(posts().length, 1)
})

test("봇 리뷰 중이거나 영수증이 있거나 P3 만 고쳤거나 이미 요청했으면 다시 요청하지 않는 이유를 남긴다", (t) => {
  const { snapshot, bots, repo, github } = setup(t)
  const request = (head = HEAD) => github.run(() => requestBotReview(repo, { ...PR, head }, head, bots, "loop"))
  const running = {
    author: BOT,
    createdAt: "2026-01-01T00:02:00Z",
    body: `<!-- codex-review-state:v1 ${JSON.stringify({ code_review: { commit_sha: HEAD, status: "in_progress" } })} -->`,
  }
  snapshot(HEAD, [running])
  assert.deepEqual(request(), { kind: "skip", reason: "봇이 지금 HEAD 를 리뷰하고 있다" })
  snapshot(HEAD, [receipt(HEAD)])
  assert.deepEqual(request(), { kind: "skip", reason: "지금 HEAD aaaaaaaa 의 봇 영수증이 이미 있다", receipt: true })
  snapshot(NEXT, [receipt(HEAD)], threads(thread(3, false)))
  assert.deepEqual(request(NEXT), { kind: "skip", reason: "앞 영수증 뒤로 다시 확인할 지적이 없다" })
  snapshot(HEAD, [requestMarker])
  assert.deepEqual(request(), { kind: "already", reason: "지금 HEAD aaaaaaaa 에 이미 요청했다" })
})

test("처음 본 틱에 그 HEAD 의 필수 CI 가 이미 끝났으면 기다리지 않고 바로 요청한다", (t) => {
  const { tick, snapshot, posts, github } = setup(t)
  const finished = (head: string, entry: { state: "passed" | "failed" | "pending"; required?: "passed" | "failed" | "pending" }) => ({
    ci: { "12": { head, ...entry } },
  })
  snapshot(HEAD, [], {}, { code: 1, stderr: "connection reset" })
  assert.match(tick(0, PR, finished(HEAD, { state: "passed" })).errors?.["review-request"] ?? "", /connection reset/)
  assert.equal(posts().length, 1, "끝난 필수 CI 면 기다리지 않고 요청을 시도한다")
  snapshot()
  tick(1, PR, finished(HEAD, { state: "failed" }))
  assert.equal(posts().length, 2, "필수 CI 가 실패로 끝나도 처음 본 틱에 바로 요청하고, 실패했던 요청은 다음 틱에 바로 다시 한다")
  const calls = github.calls.length
  tick(2, PR, finished(HEAD, { state: "passed" }))
  assert.equal(posts().length, 2)
  assert.equal(github.calls.length, calls, "같은 HEAD 를 바로 다시 읽지 않는다")

  const next = { ...PR, head: NEXT }
  snapshot(NEXT)
  tick(3, next, finished(NEXT, { state: "pending", required: "passed" }))
  assert.equal(posts().length, 3, "전체 체크가 아직이어도 필수 체크가 끝났으면 바로 요청한다")
  tick(4, next, finished(NEXT, { state: "passed" }))
  assert.equal(posts().length, 3, "요청한 직후 같은 HEAD 를 다시 요청하지 않는다")
})

test("필수 CI 가 끝난 Draft 에 리뷰를 요청하고 같은 HEAD 에 한 번만 등록한다", (t) => {
  const { tick, snapshot, posts } = setup(t)
  const draft = { ...PR, draft: true }
  const ci = { ci: { "12": { head: HEAD, state: "passed" as const } } }
  snapshot(HEAD, [], { isDraft: true })
  tick(0, draft, ci)
  assert.equal(posts().length, 1)
  tick(1, draft, ci)
  assert.equal(posts().length, 1)
})

test("처음 본 틱에 필수 CI 가 아직이거나 이번 틱에 읽지 못하면 기다리는 시간 뒤에 요청한다", (t) => {
  const { tick, snapshot, posts, github, repo } = setup(t)
  snapshot()
  const pendingRequired = { ci: { "12": { head: HEAD, state: "failed" as const, required: "pending" as const } } }
  tick(0, PR, pendingRequired)
  tick(100_000, PR, { ci: { "12": { head: HEAD, state: "passed" } } })
  tick(179_999, PR, pendingRequired)
  assert.equal(github.calls.length, 0, "처음 본 틱이 아니면 필수 CI 가 그 뒤에 끝나도 기다리는 시간을 채운다")
  tick(180_000, PR, pendingRequired)
  assert.equal(posts().length, 1, "기다리는 시간이 지나면 필수 CI 가 아직이어도 요청한다")

  const quiet = (extra: Partial<Pick<StepState, "ci" | "ciStale">>, pr: OwnPr = PR) => {
    rmSync(join(join(orchDir(repo), "state"), "review-requests.json"), { force: true })
    const before = github.calls.length
    tick(180_001, pr, extra)
    assert.equal(github.calls.length, before, JSON.stringify(extra))
    assert.equal(posts().length, 1)
  }
  quiet({ ci: { "12": { head: HEAD, state: "passed" } }, ciStale: new Set([12]) })
  quiet({ ci: { "12": { head: NEXT, state: "passed" } } })

  const next = { ...PR, head: NEXT }
  snapshot(NEXT)
  const stale = { ci: { "12": { head: NEXT, state: "passed" as const } }, ciStale: new Set([12]) }
  const read = github.calls.length
  tick(180_002, next, stale)
  tick(360_001, next, stale)
  assert.equal(posts().length, 1)
  assert.equal(github.calls.length, read, "규칙을 읽지 못한 틱은 끝난 CI 로 보지 않는다")
  tick(360_002, next, stale)
  assert.equal(posts().length, 2)
})

test("요청 댓글을 설정한 봇이 없으면 그 까닭으로 건너뛰고 댓글을 달지 않는다", (t) => {
  const { github, repo } = setup(t)
  const result = github.run(() => requestBotReview(repo, PR, HEAD, [{ ...autoMergeConfig({ queue: { auto_review: { trusted_bots: [BOT_SETTING] } } }).review!.trustedBots![0] }], "loop"))
  assert.deepEqual(result, { kind: "skip", reason: "요청 댓글(request_comment)을 설정한 믿는 봇이 없다" })
  assert.equal(github.posts().length, 0)
})

const QUOTA_TEXT = "You have reached your Codex usage limits for code reviews. You can see your limits in the Codex usage dashboard."
const quotaComment = (createdAt: string, id = "quota", body = QUOTA_TEXT) => ({ id, author: BOT, createdAt, body })

const quotaTimeline = (...ids: string[]) => ({
  timelineItems: { nodes: [{ __typename: "PullRequestCommit", commit: { oid: HEAD } }, ...ids.map((id) => ({ __typename: "IssueComment", id }))], pageInfo: { hasPreviousPage: false } },
})

function captureLog(t: TestContext) {
  const dir = tempDir("quota-log-", t)
  const file = join(dir, "loop.log")
  const previous = setLogFile(file)
  t.after(() => setLogFile(previous))
  return () => {
    try {
      return readFileSync(file, "utf8")
        .split("\n")
        .filter((line) => line.includes("REVIEW-QUOTA"))
    } catch {
      return []
    }
  }
}

const BASE = Date.parse("2026-01-01T00:10:00Z")
const HOUR = 3_600_000

test("봇이 사용 한도 댓글을 남기면 기본 간격 동안 재요청하지 않고 한 번만 알린다", (t) => {
  const { tick, snapshot, posts } = setup(t)
  const quotaLines = captureLog(t)
  snapshot(HEAD, [quotaComment("2026-01-01T00:01:00Z")], quotaTimeline("quota"))
  tick(BASE)
  tick(BASE + 180_000)
  tick(BASE + 180_000 + 30 * 60_000)
  tick(BASE + 50 * 60_000)
  assert.equal(posts().length, 0)
  assert.equal(quotaLines().length, 1)
})

test("멈춘 시간이 지나면 한도 댓글 뒤로 한 번 다시 요청하고 또 한도여도 다시 알리지 않는다", (t) => {
  const { tick, snapshot, posts } = setup(t)
  const quotaLines = captureLog(t)
  snapshot(HEAD, [quotaComment("2026-01-01T00:01:00Z")], quotaTimeline("quota"))
  tick(BASE)
  tick(BASE + 180_000)
  // 한도 댓글 시각 00:01 에서 한 시간이 지난 01:01 뒤
  const resumeAt = Date.parse("2026-01-01T01:02:00Z")
  tick(resumeAt)
  assert.equal(posts().length, 1)
  assert.match(posts()[0].argv.at(-1) ?? "", /orch-bot-review-resume:2026-01-01T00:01:00Z/)
  // 요청 뒤에도 봇이 다시 한도 댓글을 남겼다
  const again = quotaComment("2026-01-01T01:10:00Z", "quota2")
  snapshot(HEAD, [quotaComment("2026-01-01T00:01:00Z"), { ...requestMarker, createdAt: "2026-01-01T01:03:00Z", id: "req" }, again], quotaTimeline("quota", "req", "quota2"))
  tick(resumeAt + 3 * 60_000)
  tick(Date.parse("2026-01-01T02:11:00Z"))
  assert.equal(posts().length, 2)
  assert.equal(quotaLines().length, 1)
})

test("한도 댓글 뒤 봇이 정상 리뷰 영수증을 달면 한도로 보지 않고 다시 읽지 않는다", (t) => {
  const { tick, snapshot, posts } = setup(t)
  const quotaLines = captureLog(t)
  snapshot(HEAD, [quotaComment("2026-01-01T00:01:00Z")], quotaTimeline("quota"))
  tick(BASE)
  tick(BASE + 180_000)
  assert.equal(quotaLines().length, 1)
  snapshot(HEAD, [quotaComment("2026-01-01T00:01:00Z"), receipt(HEAD)], quotaTimeline("quota"))
  tick(BASE + 2 * HOUR)
  assert.equal(posts().length, 0)
})

test("한도 댓글에 해제 시각이 있으면 그 시각 전에는 재요청하지 않고 지나면 다시 요청한다", (t) => {
  const { tick, snapshot, posts } = setup(t)
  const quotaLines = captureLog(t)
  snapshot(HEAD, [quotaComment("2026-01-01T00:01:00Z", "quota", `${QUOTA_TEXT} resets 6am (UTC)`)], quotaTimeline("quota"))
  tick(BASE)
  tick(BASE + 180_000)
  assert.match(quotaLines()[0] ?? "", /해제 6am \(UTC\)/)
  tick(BASE + 30 * 60_000 + 180_000)
  tick(BASE + 5 * HOUR)
  assert.equal(posts().length, 0)
  tick(BASE + 6 * HOUR)
  assert.equal(posts().length, 1)
  assert.equal(quotaLines().length, 1)
})

test("루프 밖 요청도 한도 댓글의 멈춘 시간 안에는 요청하지 않고 지나면 요청한다", (t) => {
  const { snapshot, posts, gateRequest } = setup(t)
  const fresh = new Date(Date.now() - 60_000).toISOString()
  snapshot(HEAD, [quotaComment(fresh)], quotaTimeline("quota"))
  assert.equal(gateRequest().kind, "quota")
  assert.equal(posts().length, 0)
  snapshot(HEAD, [quotaComment("2026-01-01T00:01:00Z")], quotaTimeline("quota"))
  assert.equal(gateRequest().kind, "posted")
  // 조회에 요청 댓글이 아직 보이지 않아도 같은 한도 댓글에는 한 번만 요청한다
  assert.equal(gateRequest().kind, "already")
  assert.equal(posts().length, 1)
})

test("리뷰 회차 상한에 닿은 PR 은 한도 대기가 끝나도 재요청하지 않고 상한으로 알린다", (t) => {
  const { snapshot, posts, github, repo } = setup(t, { queue: { auto_review: { ...REVIEW, max_rounds: 1 } } })
  const cappedBots = autoMergeConfig({ queue: { auto_review: { ...REVIEW, max_rounds: 1 } } }).review?.trustedBots ?? []
  snapshot(HEAD, [{ ...receipt(NEXT), createdAt: "2025-12-31T00:00:00Z" }, quotaComment("2026-01-01T00:01:00Z")], {
    ...quotaTimeline("quota"),
    commits: { nodes: [NEXT, HEAD].map((oid) => ({ commit: { oid } })) },
  })
  const result = github.run(() => requestBotReview(repo, PR, HEAD, cappedBots, "loop", 1))
  assert.equal(result.kind, "capped")
  assert.equal(posts().length, 0)
})
