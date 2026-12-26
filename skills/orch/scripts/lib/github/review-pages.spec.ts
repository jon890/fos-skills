// 봇 리뷰 쪽 읽기가 여러 쪽에 걸친 사이에 달린 지적을 놓치지 않는지 본다. 한 쪽을 주는 함수만 가짜로 둔다

import assert from "node:assert/strict"
import { test } from "node:test"
import { autoMergeConfig } from "../../core/auto-merge.ts"
import { judgeTrustedBotReviews } from "../review/review-bot.ts"
import { readReviewPages } from "./review-pages.ts"
import type { Connection, ReviewPageRequest, Thread } from "./review-pages.ts"
import { BOT, BOT_SETTING, receipt } from "../../../tests/fixtures/codex-review.ts"

const HEAD = "a".repeat(40)
const { trustedBots } = autoMergeConfig({ queue: { auto_review: { pass: "PASS", block: "BLOCK", trusted_bots: [BOT_SETTING] } } }).review!

const finding = (id: string): Thread => ({
  id,
  isResolved: false,
  comments: { nodes: [{ id: `${id}-1`, author: BOT, createdAt: "2026-01-01T00:03:00Z", body: "![P1 Badge] 지적", originalCommit: { oid: HEAD } }] },
})

// GitHub 처럼 50개씩 쪽을 준다. 타임라인은 한 쪽에 모두 준다. afterRequest 는 요청 하나를 답한 뒤에 서버에서 일어난 일이다
function server(rows: Record<Connection, unknown[]>, afterRequest: (count: number) => void = () => {}) {
  const requests: Connection[][] = []
  const fetchPage = (request: ReviewPageRequest) => {
    requests.push(request.read)
    const page: Record<string, unknown> = { headRefOid: HEAD, state: "OPEN" }
    for (const key of request.read) {
      if (key === "timelineItems") {
        page[key] = { nodes: [...rows[key]], pageInfo: { hasPreviousPage: false, startCursor: null } }
        continue
      }
      const from = Number(request.cursors[key] ?? 0)
      const nodes = rows[key].slice(from, from + 50)
      page[key] = { nodes, pageInfo: { hasNextPage: from + 50 < rows[key].length, endCursor: String(from + 50) } }
    }
    afterRequest(requests.length)
    return page
  }
  return { requests, read: () => readReviewPages(fetchPage, HEAD) }
}

const people = (count: number) =>
  Array.from({ length: count }, (_, i) => ({ id: `IC_${i}`, author: { __typename: "User", login: "dev" }, body: "의견", createdAt: "2026-01-01T00:00:00Z", updatedAt: "2026-01-01T00:00:00Z" }))

const timelineOf = (comments: readonly { id: string }[]) => comments.map(({ id }) => ({ __typename: "IssueComment", id }))
const threadIds = (got: ReturnType<typeof readReviewPages>) => (got.ok ? got.data.reviewThreads.map((thread) => thread.id) : null)

test("댓글의 뒤 쪽을 읽는 사이 봇이 영수증과 지적을 달면 그 지적도 읽어 막는다", () => {
  const comments = people(51)
  const rows = { comments: comments as unknown[], reviews: [], reviewThreads: [] as unknown[], timelineItems: timelineOf(comments) }
  const { read, requests } = server(rows, (count) => {
    if (count !== 1) return
    rows.comments.push({ ...receipt(HEAD), id: "IC_receipt" })
    rows.reviewThreads.push(finding("PRRT_new"))
  })
  const got = read()
  assert.ok(got.ok)
  assert.equal(got.data.comments.length, 52)
  assert.deepEqual(threadIds(got), ["PRRT_new"])
  assert.equal(judgeTrustedBotReviews(HEAD, got.data, trustedBots!).ok, false)
  assert.deepEqual(requests.at(-1), ["reviewThreads"])
})

test("리뷰의 뒤 쪽에서 새 리뷰를 받거나 뒤 쪽 댓글이 고쳐졌으면 스레드를 겹치지 않게 다시 읽는다", () => {
  const threads = Array.from({ length: 60 }, (_, i) => finding(`PRRT_${i}`))
  const comments = people(101)
  const again = [["reviewThreads"], ["reviewThreads"]]
  const review = { author: BOT, body: "", submittedAt: "2026-01-01T00:03:00Z", state: "COMMENTED", commit: { oid: HEAD } }
  const reviews = Array.from({ length: 101 }, (_, i) => ({ ...review, id: `PRR_${i}` }))
  const added = server({ comments: [], reviews, reviewThreads: threads, timelineItems: timelineOf(reviews.slice(0, 100)) })
  assert.equal(threadIds(added.read())?.length, 60)
  assert.deepEqual(added.requests.slice(3), again)
  const edited = server({
    comments: comments.map((one, i) => (i === 100 ? { ...one, updatedAt: "2026-01-01T00:05:00Z" } : one)),
    reviews: [],
    reviewThreads: threads,
    timelineItems: timelineOf(comments),
  })
  assert.equal(threadIds(edited.read())?.length, 60)
  assert.deepEqual(edited.requests.slice(3), again)
})

test("스레드를 읽은 뒤 달린 댓글과 리뷰가 없으면 스레드를 다시 읽지 않는다", () => {
  const threads = Array.from({ length: 60 }, (_, i) => finding(`PRRT_${i}`))
  const count = (comments: number, known: number, reviewThreads: Thread[]) => {
    const rows = people(comments)
    const one = server({ comments: rows, reviews: [], reviewThreads, timelineItems: timelineOf(rows.slice(0, known)) })
    assert.ok(one.read().ok)
    return one.requests.length
  }
  assert.equal(count(50, 0, []), 1)
  assert.equal(count(101, 101, threads), 3)
  // 스레드의 끝 쪽을 새 댓글과 같은 요청에서 읽었다
  assert.equal(count(60, 0, threads), 2)
})
