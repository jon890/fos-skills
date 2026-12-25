// 봇 리뷰 GraphQL 쪽들을 끝까지 읽어 한 장면(ReviewNodes)으로 모으는 순수 함수다.
// 쪽을 넘기는 판단과 노드 해석만 여기 있고, 한 쪽을 받아 오는 일(fetchPage)은 포트 구현이 준다.
// gh 구현(gh-port.ts)은 gh api graphql 로, 메모리 모델(tests/fixtures/github-memory-model.ts)은 저장한 노드로 쪽을 준다.

import { isObject } from "../../core/json.ts"
import { timelineCommit } from "../../core/review-timeline.ts"
import { limitText } from "./gh-budget.ts"

// 봇 리뷰 판정(lib/review/review-bot.ts)이 읽는 GraphQL 노드의 꼴
export type Actor = { __typename: string; login: string } | null
export type Comment = { id?: string; author: Actor; body: string; createdAt: string; updatedAt?: string }
export type Review = { id?: string; author: Actor; body: string; submittedAt: string | null; state: string; commit: { oid: string } | null; comments?: { totalCount: number } }
// originalCommit 은 줄 댓글을 단 커밋이다. 지적이 인정하려는 리뷰의 커밋과 같거나 뒤인지 보는 데 쓴다
export type ThreadComment = Pick<Comment, "id" | "author" | "createdAt"> & {
  body?: string
  originalCommit?: { oid: string } | null
  pullRequestReview?: { id: string } | null
}
// replies 는 스레드의 마지막 댓글들이다. 사람이 단 답글의 리뷰 커밋은 답글을 단 때의 PR HEAD 라서, 지적을 고친 커밋과 같거나 뒤다
export type ThreadReply = { author: Actor; pullRequestReview?: { commit: { oid: string } | null } | null }
export type Thread = { id?: string; isResolved: boolean; comments: { nodes: ThreadComment[] }; replies?: { nodes: ThreadReply[] } }
// commits 는 PR 커밋의 oid 를 오래된 순으로 둔 것이다(마지막 100개). 없으면 커밋 순서를 모르는 것이다
// reactions 는 PR 본문에 단 리액션의 종류(EYES 같은 것)와 단 계정이다. 없으면 읽지 않은 것이다
// author 는 PR 을 연 계정이다. 없으면 읽지 않았거나 지워진 계정이다
// firstReviewOnly 는 첫 리뷰 한 번으로 끝내는 PR 의 까닭이다(문서만 바꾼 PR, loop none 지시서). 없으면 보통 PR 이다(lib/review/review-once.ts)
// lib/review/review-bot.ts 의 BotReviewData 는 여기에 첫 리뷰 한 번으로 끝내는 까닭(firstReviewOnly)을 더한 것이다
export type ReviewNodes = {
  author?: Actor
  comments: Comment[]
  reviews: Review[]
  reviewThreads: Thread[]
  commits?: string[]
  reactions?: { content: string; reactor: Actor }[]
  timelineItems?: ReviewTimelineItem[]
}
// PR 의 바뀐 파일 수와 앞 100개 경로(lib/review/review-once.ts 의 PrFiles 와 같은 꼴). review-once.ts 를 import 하면 순환이 생겨 여기 둔다
export type PrFiles = { total: number; paths: string[] }
export type ReviewTimelineItem = { __typename: string; id?: string; commit?: { oid: string }; afterCommit?: { oid: string } | null; requestedReviewer?: Actor }

export type Connection = "comments" | "reviews" | "reviewThreads" | "timelineItems"
export const CONNECTIONS: readonly Connection[] = ["comments", "reviews", "reviewThreads", "timelineItems"]
export const REVIEW_LOOKUP_FAILURE = "믿는 리뷰 봇의 댓글, 리뷰 또는 줄 댓글 스레드를 읽지 못했다"

// 이번 쪽에서 읽을 연결과 그 커서. 커서가 없으면 첫 쪽이다(timelineItems 는 끝 쪽부터 거꾸로 읽는다)
export type ReviewPageRequest = { read: Connection[]; cursors: Partial<Record<Connection, string>> }
// 한 쪽의 pullRequest 노드. 읽지 못하면 undefined 다
export type ReviewPageFetch = (request: ReviewPageRequest) => Record<string, unknown> | undefined

// branch 와 files 는 첫 리뷰 한 번으로 끝내는 PR 인지 정하는 데 쓴다(lib/review/review-once.ts)
// cause 는 조회 한도인지 가릴 gh 의 실패 글이다(gh-budget.ts 의 limitText). 시각처럼 부를 때마다 바뀌는 값이 들 수 있어 판정과 안내에 쓰는 wait 와 나눈다
export type ReviewPages = { ok: true; data: ReviewNodes; open: boolean; branch?: string; files?: PrFiles } | { ok: false; wait: string; cause?: string }

// 읽지 못한 결과에 gh 의 실패 글을 붙인다. failure 가 없으면 그대로다. 응답에 든 댓글은 붙이지 않는다. 댓글의 한도 문구 때문에 다른 고장이 한도로 읽힌다
export function withCause(pages: ReviewPages, failure: { stdout: string; stderr: string } | undefined): ReviewPages {
  return pages.ok || !failure ? pages : { ...pages, cause: limitText(failure).trim() }
}

function addedOrEdited(row: Record<string, unknown>, timeline: readonly unknown[]): boolean {
  if (typeof row.updatedAt === "string" && row.updatedAt !== row.createdAt) return true
  return typeof row.id === "string" && !timeline.some((item) => isObject(item) && item.id === row.id)
}

export function readReviewPages(fetchPage: ReviewPageFetch, head: string): ReviewPages {
  const rows: Record<Connection, unknown[]> = { comments: [], reviews: [], reviewThreads: [], timelineItems: [] }
  const cursors = new Map<Connection, string | null>(CONNECTIONS.map((key) => [key, null]))
  // 스레드를 끝까지 읽은 뒤의 요청에서 받은 댓글과 리뷰
  let late: Record<string, unknown>[] = []
  let open = true
  let commits: string[] | undefined
  let reactions: ReviewNodes["reactions"]
  let author: Actor | undefined
  let branch: string | undefined
  let files: PrFiles | undefined
  while (cursors.size > 0) {
    const request: ReviewPageRequest = { read: [...cursors.keys()], cursors: {} }
    for (const [key, cursor] of cursors) if (cursor) request.cursors[key] = cursor
    const pr = fetchPage(request)
    if (!pr) return { ok: false, wait: REVIEW_LOOKUP_FAILURE }
    if (pr.headRefOid !== head) return { ok: false, wait: "믿는 리뷰 봇의 결과를 조회하는 동안 PR HEAD 가 바뀌었다" }
    if (commits === undefined && isObject(pr.commits) && Array.isArray(pr.commits.nodes)) {
      commits = pr.commits.nodes.flatMap((node) => (isObject(node) && isObject(node.commit) && typeof node.commit.oid === "string" ? [node.commit.oid.toLowerCase()] : []))
    }
    if (reactions === undefined && Array.isArray(pr.reactionGroups)) {
      reactions = pr.reactionGroups.flatMap((group) => {
        if (!isObject(group) || typeof group.content !== "string" || !isObject(group.reactors) || !Array.isArray(group.reactors.nodes)) return []
        const content = group.content
        return group.reactors.nodes.flatMap((node) =>
          isObject(node) && typeof node.__typename === "string" && typeof node.login === "string" ? [{ content, reactor: { __typename: node.__typename, login: node.login } }] : [],
        )
      })
    }
    if (branch === undefined && typeof pr.headRefName === "string") branch = pr.headRefName
    if (files === undefined && isObject(pr.files) && typeof pr.files.totalCount === "number" && Array.isArray(pr.files.nodes)) {
      files = { total: pr.files.totalCount, paths: pr.files.nodes.flatMap((node) => (isObject(node) && typeof node.path === "string" ? [node.path] : [])) }
    }
    if (author === undefined && isObject(pr.author) && typeof pr.author.__typename === "string" && typeof pr.author.login === "string") {
      author = { __typename: pr.author.__typename, login: pr.author.login }
    }
    open &&= pr.state === "OPEN"
    for (const [key, previous] of cursors) {
      const page = pr[key]
      if (!isObject(page) || !Array.isArray(page.nodes) || !page.nodes.every(isObject) || !isObject(page.pageInfo)) {
        return { ok: false, wait: REVIEW_LOOKUP_FAILURE }
      }
      if (key === "timelineItems") {
        // 현재 HEAD 가 들어온 뒤의 요청만 필요하다. 타임라인은 최신 쪽부터 읽는다.
        rows[key].unshift(...page.nodes)
        const { hasPreviousPage, startCursor } = page.pageInfo
        if (page.nodes.some((item) => timelineCommit(item as ReviewTimelineItem) === head) || hasPreviousPage === false) cursors.delete(key)
        else if (hasPreviousPage === true && typeof startCursor === "string" && startCursor && startCursor !== previous) cursors.set(key, startCursor)
        else return { ok: false, wait: REVIEW_LOOKUP_FAILURE }
        continue
      }
      const { hasNextPage, endCursor } = page.pageInfo
      if (hasNextPage === true && typeof endCursor === "string" && endCursor && endCursor !== previous) cursors.set(key, endCursor)
      else if (hasNextPage === false) cursors.delete(key)
      else return { ok: false, wait: REVIEW_LOOKUP_FAILURE }
      rows[key].push(...page.nodes)
      if (!request.read.includes("reviewThreads")) late.push(...page.nodes)
    }
    // 스레드를 읽은 뒤에 달리거나 고쳐진 댓글과 리뷰가 있으면 그것과 함께 단 지적이 스레드 목록에 없을 수 있다. 스레드를 처음부터 다시 읽는다.
    // 타임라인은 첫 요청에서 끝 쪽을 읽으므로 거기 없는 ID 는 그 뒤에 달렸거나, 읽은 쪽보다 오래된 것이다
    if (cursors.size === 0 && late.some((row) => addedOrEdited(row, rows.timelineItems))) {
      late = []
      rows.reviewThreads = []
      cursors.set("reviewThreads", null)
    }
  }
  const data = { ...(rows as Omit<ReviewNodes, "commits" | "reactions">), ...(author ? { author } : {}), ...(commits ? { commits } : {}), ...(reactions ? { reactions } : {}) }
  return { ok: true, data, open, ...(branch === undefined ? {} : { branch }), ...(files === undefined ? {} : { files }) }
}
