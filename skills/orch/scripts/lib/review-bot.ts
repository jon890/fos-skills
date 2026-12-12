import { createHash } from 'node:crypto'
import { DEFAULT_REVIEW_MAX_ROUNDS } from '../core/auto-merge.ts'
import type { ReviewCapHandling, ReviewNote, TrustedReviewBot } from '../core/auto-merge.ts'
import { isObject } from '../core/json.ts'
import { ghJson } from './gh.ts'
import { firstReviewOnly, type FirstReviewOnly, type PrFiles } from './review-once.ts'

export type ReviewTarget = { host: string; slug: string; number: string | number }
type Actor = { __typename: string; login: string } | null
type Comment = { id?: string; author: Actor; body: string; createdAt: string; updatedAt?: string }
type Review = { id?: string; author: Actor; body: string; submittedAt: string | null; state: string; commit: { oid: string } | null; comments?: { totalCount: number } }
// originalCommit 은 줄 댓글을 단 커밋이다. 지적이 인정하려는 리뷰의 커밋과 같거나 뒤인지 보는 데 쓴다
type ThreadComment = Pick<Comment, 'id' | 'author' | 'createdAt'> & {
  body?: string
  originalCommit?: { oid: string } | null
  pullRequestReview?: { id: string } | null
}
// replies 는 스레드의 마지막 댓글들이다. 사람이 단 답글의 리뷰 커밋은 답글을 단 때의 PR HEAD 라서, 지적을 고친 커밋과 같거나 뒤다
type ThreadReply = { author: Actor; pullRequestReview?: { commit: { oid: string } | null } | null }
type Thread = { id?: string; isResolved: boolean; comments: { nodes: ThreadComment[] }; replies?: { nodes: ThreadReply[] } }
// commits 는 PR 커밋의 oid 를 오래된 순으로 둔 것이다(마지막 100개). 없으면 커밋 순서를 모르는 것이다
// reactions 는 PR 본문에 단 리액션의 종류(EYES 같은 것)와 단 계정이다. 없으면 읽지 않은 것이다
// author 는 PR 을 연 계정이다. 없으면 읽지 않았거나 지워진 계정이다
// firstReviewOnly 는 첫 리뷰 한 번으로 끝내는 PR 의 까닭이다(문서만 바꾼 PR, loop none 지시서). 없으면 보통 PR 이다(lib/review-once.ts)
export type BotReviewData = { author?: Actor; comments: Comment[]; reviews: Review[]; reviewThreads: Thread[]; commits?: string[]; reactions?: { content: string; reactor: Actor }[]; timelineItems?: ReviewTimelineItem[]; firstReviewOnly?: FirstReviewOnly }
type ReviewTimelineItem = { __typename: string; id?: string; commit?: { oid: string }; afterCommit?: { oid: string } | null; requestedReviewer?: Actor }
type Connection = 'comments' | 'reviews' | 'reviewThreads' | 'timelineItems'
type TrustedReview = { ok: true; receipts: ReviewNote[] } | { ok: false; wait: string; pending?: true }
type BotReviewSnapshot = { ok: true; data: BotReviewData; ready: boolean } | { ok: false; wait: string }

const CONNECTIONS = ['comments', 'reviews', 'reviewThreads', 'timelineItems'] as const
const REVIEW_LOOKUP_FAILURE = '믿는 리뷰 봇의 댓글, 리뷰 또는 줄 댓글 스레드를 읽지 못했다'
const QUERY = `
query($owner:String!, $repo:String!, $number:Int!,
    $readComments:Boolean!, $readReviews:Boolean!, $readThreads:Boolean!,
    $readTimeline:Boolean!, $commentsAfter:String, $reviewsAfter:String, $threadsAfter:String, $timelineBefore:String) {
  repository(owner:$owner, name:$repo) {
    pullRequest(number:$number) {
      headRefOid
      headRefName
      files(first:100) { totalCount nodes { path } }
      author { __typename login }
      commits(last:100) { nodes { commit { oid } } }
      reactionGroups { content reactors(first:20) { nodes { __typename ... on Bot { login } ... on User { login } } } }
      state
      isDraft
      comments(first:50, after:$commentsAfter) @include(if:$readComments) {
        pageInfo { hasNextPage endCursor }
        nodes { id author { __typename login } body createdAt updatedAt }
      }
      reviews(first:50, after:$reviewsAfter) @include(if:$readReviews) {
        pageInfo { hasNextPage endCursor }
        nodes { id author { __typename login } body submittedAt state commit { oid } comments(first:1) { totalCount } }
      }
      timelineItems(last:50, before:$timelineBefore, itemTypes:[ISSUE_COMMENT,PULL_REQUEST_REVIEW,PULL_REQUEST_COMMIT,HEAD_REF_FORCE_PUSHED_EVENT,REVIEW_REQUESTED_EVENT,REVIEW_REQUEST_REMOVED_EVENT]) @include(if:$readTimeline) {
        pageInfo { hasPreviousPage startCursor }
        nodes {
          __typename
          ... on IssueComment { id }
          ... on PullRequestReview { id }
          ... on PullRequestCommit { commit { oid } }
          ... on HeadRefForcePushedEvent { afterCommit { oid } }
          ... on ReviewRequestedEvent { requestedReviewer { __typename ... on Bot { login } } }
          ... on ReviewRequestRemovedEvent { requestedReviewer { __typename ... on Bot { login } } }
        }
      }
      reviewThreads(first:50, after:$threadsAfter) @include(if:$readThreads) {
        pageInfo { hasNextPage endCursor }
        nodes {
          id isResolved
          comments(first:1) { nodes { id author { __typename login } createdAt body originalCommit { oid } pullRequestReview { id } } }
          replies: comments(last:20) { nodes { author { __typename login } pullRequestReview { commit { oid } } } }
        }
      }
    }
  }
}`

// gh pr view 는 봇 login 에서 [bot] 을 빼고 계정 종류도 내보내지 않는다.
// GraphQL 에서 계정 종류와 줄 댓글의 해결 여부를 읽고, 모든 페이지를 다 읽어야 판정한다.
export function loadTrustedBotReviews(repo: string, target: ReviewTarget, head: string, bots: readonly TrustedReviewBot[]): TrustedReview {
  const snapshot = loadBotReviewSnapshot(repo, target, head)
  return snapshot.ok ? judgeTrustedBotReviews(head, snapshot.data, bots) : snapshot
}

// 셋째 인자(반영하지 않기로 한 지적을 읽을지)는 옛 호출을 위해 남긴다. 줄 댓글의 부모 리뷰는 해결한 P2 판정에도 쓰여 늘 읽는다
export function loadBotReviewSnapshot(repo: string, target: ReviewTarget, head: string, _readDeclined = false, timeoutMs?: number): BotReviewSnapshot {
  const [owner, name] = target.slug.split('/')
  const args = ['api', 'graphql', '--hostname', target.host, '-f', `query=${QUERY}`,
    '-f', `owner=${owner}`, '-f', `repo=${name}`, '-F', `number=${target.number}`]
  const rows: Record<Connection, unknown[]> = { comments: [], reviews: [], reviewThreads: [], timelineItems: [] }
  const cursors = new Map<Connection, string | null>(CONNECTIONS.map((key) => [key, null]))
  let ready = true
  let commits: string[] | undefined
  let reactions: BotReviewData['reactions']
  let author: Actor | undefined
  let branch: string | undefined
  let files: PrFiles | undefined
  while (cursors.size > 0) {
    const pageArgs = [...args,
      '-F', `readComments=${cursors.has('comments')}`, '-F', `readReviews=${cursors.has('reviews')}`,
      '-F', `readThreads=${cursors.has('reviewThreads')}`, '-F', `readTimeline=${cursors.has('timelineItems')}`]
    for (const [key, field] of [['comments', 'commentsAfter'], ['reviews', 'reviewsAfter'], ['reviewThreads', 'threadsAfter'], ['timelineItems', 'timelineBefore']] as const) {
      const cursor = cursors.get(key)
      if (cursor) pageArgs.push('-f', `${field}=${cursor}`)
    }
    const got = ghJson<{ data?: { repository?: { pullRequest?: Record<string, unknown> } } }>(pageArgs, { cwd: repo, cache: false, ...(timeoutMs === undefined ? {} : { timeoutMs }) })
    const pr = got.ok ? got.data?.data?.repository?.pullRequest : undefined
    if (!pr) return { ok: false, wait: REVIEW_LOOKUP_FAILURE }
    if (pr.headRefOid !== head) return { ok: false, wait: '믿는 리뷰 봇의 결과를 조회하는 동안 PR HEAD 가 바뀌었다' }
    if (commits === undefined && isObject(pr.commits) && Array.isArray(pr.commits.nodes)) {
      commits = pr.commits.nodes.flatMap((node) => (isObject(node) && isObject(node.commit) && typeof node.commit.oid === 'string' ? [node.commit.oid.toLowerCase()] : []))
    }
    if (reactions === undefined && Array.isArray(pr.reactionGroups)) {
      reactions = pr.reactionGroups.flatMap((group) => {
        if (!isObject(group) || typeof group.content !== 'string' || !isObject(group.reactors) || !Array.isArray(group.reactors.nodes)) return []
        const content = group.content
        return group.reactors.nodes.flatMap((node) => isObject(node) && typeof node.__typename === 'string' && typeof node.login === 'string'
          ? [{ content, reactor: { __typename: node.__typename, login: node.login } }] : [])
      })
    }
    if (branch === undefined && typeof pr.headRefName === 'string') branch = pr.headRefName
    if (files === undefined && isObject(pr.files) && typeof pr.files.totalCount === 'number' && Array.isArray(pr.files.nodes)) {
      files = { total: pr.files.totalCount, paths: pr.files.nodes.flatMap((node) => (isObject(node) && typeof node.path === 'string' ? [node.path] : [])) }
    }
    if (author === undefined && isObject(pr.author) && typeof pr.author.__typename === 'string' && typeof pr.author.login === 'string') {
      author = { __typename: pr.author.__typename, login: pr.author.login }
    }
    ready &&= pr.state === 'OPEN' && pr.isDraft === false
    for (const [key, previous] of cursors) {
      const page = pr[key]
      if (!isObject(page) || !Array.isArray(page.nodes) || !page.nodes.every(isObject) || !isObject(page.pageInfo)) {
        return { ok: false, wait: REVIEW_LOOKUP_FAILURE }
      }
      if (key === 'timelineItems') {
        // 현재 HEAD 가 들어온 뒤의 요청만 필요하다. 타임라인은 최신 페이지부터 읽는다.
        rows[key].unshift(...page.nodes)
        const { hasPreviousPage, startCursor } = page.pageInfo
        if (page.nodes.some((item) => timelineCommit(item as ReviewTimelineItem) === head) || hasPreviousPage === false) cursors.delete(key)
        else if (hasPreviousPage === true && typeof startCursor === 'string' && startCursor && startCursor !== previous) cursors.set(key, startCursor)
        else return { ok: false, wait: REVIEW_LOOKUP_FAILURE }
        continue
      }
      const { hasNextPage, endCursor } = page.pageInfo
      if (hasNextPage === true && typeof endCursor === 'string' && endCursor && endCursor !== previous) cursors.set(key, endCursor)
      else if (hasNextPage === false) cursors.delete(key)
      else return { ok: false, wait: REVIEW_LOOKUP_FAILURE }
      rows[key].push(...page.nodes)
    }
  }
  const once = firstReviewOnly(repo, branch, files)
  return { ok: true, data: { ...(rows as Omit<BotReviewData, 'commits' | 'reactions'>), ...(author ? { author } : {}), ...(commits ? { commits } : {}), ...(reactions ? { reactions } : {}), ...(once ? { firstReviewOnly: once } : {}) }, ready }
}

// 버전 봇처럼 사람이 아닌 계정이 연 PR 인가. 이런 PR 에는 작성자가 리뷰 요청을 달지 않는다
export function openedByBot(data: BotReviewData): boolean {
  return data.author?.__typename === 'Bot'
}

function fromBot(author: Actor, bot: TrustedReviewBot): boolean {
  return author?.__typename === 'Bot' && author.login.toLowerCase() === bot.login
}

function receiptCommit(body: string, bot: TrustedReviewBot): string | null {
  if (!body.split(/\r?\n/).some((line) => line.trim() === bot.receiptMarker)) return null
  const commits = new Set(Array.from(body.matchAll(bot.reviewedCommit), (match) => match[1]?.toLowerCase()))
  const [commit] = commits
  return commits.size === 1 && commit && /^[0-9a-f]{7,40}$/.test(commit) ? commit : null
}

export function hasCurrentBotReceipt(head: string, data: BotReviewData, bot: TrustedReviewBot): boolean {
  const matches = (body: string): boolean => {
    const commit = receiptCommit(body, bot)
    return commit !== null && head.startsWith(commit)
  }
  return data.comments.some((comment) => fromBot(comment.author, bot) && matches(comment.body)) ||
    data.reviews.some((review) => fromBot(review.author, bot) && review.state !== 'PENDING' &&
      review.state !== 'DISMISSED' && review.state !== 'CHANGES_REQUESTED' &&
      review.commit?.oid.toLowerCase() === head && matches(review.body))
}

const CODEX_LOGIN = 'chatgpt-codex-connector'
const RUNNING_STATUSES = ['in_progress', 'running', 'pending', 'queued']
export const REVIEW_RETRY_PREFIX = '<!-- orch-bot-review-retry:'
export const REVIEW_BASELINE_PREFIX = '<!-- orch-bot-review-baseline:'

// Codex 요약 댓글의 codex-review-state 가 지금 HEAD 를 어디까지 리뷰했는가. 그 HEAD 의 상태가 없으면 null 이다
function codexReviewState(head: string, data: BotReviewData, bot: TrustedReviewBot): {
  status: 'running' | 'finished' | 'failed'; comment: Comment
} | null {
  if (bot.login !== CODEX_LOGIN) return null
  let found: ReturnType<typeof codexReviewState> = null
  for (const comment of data.comments) {
    if (!fromBot(comment.author, bot)) continue
    const state = /^<!-- codex-review-state:v1 (.+) -->$/m.exec(comment.body)?.[1]
    if (!state) continue
    try {
      const review = JSON.parse(state)?.code_review
      if (review?.commit_sha !== head) continue
      const at = comment.updatedAt ?? comment.createdAt
      if (found && at < (found.comment.updatedAt ?? found.comment.createdAt)) continue
      const status = RUNNING_STATUSES.includes(review.status) ? 'running' : review.status === 'failed' ? 'failed' : 'finished'
      found = { status, comment }
    } catch {
      continue
    }
  }
  return found
}

function failureOf(comment: Comment): { fingerprint: string; at: string } {
  const at = comment.updatedAt ?? comment.createdAt
  return { fingerprint: createHash('sha256').update(JSON.stringify([comment.id, at, comment.body])).digest('hex'), at }
}

export function failedBotReview(head: string, data: BotReviewData, bot: TrustedReviewBot): ReturnType<typeof failureOf> | undefined {
  const state = codexReviewState(head, data, bot)
  return state?.status === 'failed' ? failureOf(state.comment) : undefined
}

// 현재 HEAD 의 대기 중인 요청이나 진행 표시가 있으면 새 요청도 기다린다. Codex 는 PR 요약 댓글을 갱신해 진행 상태를 알린다.
export function botReviewRunning(head: string, data: BotReviewData, bot: TrustedReviewBot): boolean {
  if (data.reviews.some((review) => fromBot(review.author, bot) && review.state === 'PENDING' && review.commit?.oid === head)) return true
  return codexReviewState(head, data, bot)?.status === 'running' || botReviewRequested(head, data, bot)
}

// 머지 전 검사 --wait 가 봇 리뷰를 더 기다릴지 보는 진행 표시. botReviewRunning 에 더해, 봇이 PR 본문에 👀(EYES) 리액션을 달았고
// 지금 HEAD 의 영수증도 끝난 리뷰 상태도 없으면 리뷰 중으로 본다.
// 👀 는 커밋에 묶이지 않아 리뷰가 끝난 뒤에도 남을 수 있다. 그래서 시간 상한이 있는 머지 전 검사 대기만 쓰고, 루프의 리뷰 요청과 앞 리뷰 인정은 쓰지 않는다
export function botReviewInProgress(head: string, data: BotReviewData, bot: TrustedReviewBot): boolean {
  if (botReviewRunning(head, data, bot)) return true
  const eyes = (data.reactions ?? []).some((reaction) => reaction.content === 'EYES' && fromBot(reaction.reactor, bot))
  return eyes && codexReviewState(head, data, bot) === null && !hasCurrentBotReceipt(head, data, bot)
}

export function botReviewStarted(head: string, data: BotReviewData, bot: TrustedReviewBot, maxRounds = DEFAULT_REVIEW_MAX_ROUNDS): boolean {
  return botReviewRunning(head, data, bot) || codexReviewState(head, data, bot) !== null ||
    data.reviews.some((review) => fromBot(review.author, bot) && review.commit?.oid === head) ||
    // PR 본문의 👀 만으로는 지적을 고친 새 HEAD 에서 리뷰를 시작했는지 알 수 없다.
    // 재리뷰 대기는 설정한 상한으로 본다. 기본값 4를 쓰면 상한을 늘린 뒤에도 남은 👀 가 요청을 건너뛴다.
    (botReviewInProgress(head, data, bot) && !botRereviewAwaited(head, data, [bot], undefined, maxRounds))
}

function timelineCommit(item: ReviewTimelineItem): string | undefined {
  if (item.__typename === 'PullRequestCommit') return item.commit?.oid
  if (item.__typename === 'HeadRefForcePushedEvent') return item.afterCommit?.oid
  return undefined
}

// orch 요청 댓글은 HEAD 를 직접 적는다. 일반 댓글과 GitHub 리뷰 요청은 PR 타임라인에서 그 HEAD 가 들어온 뒤에 있어야 한다.
export function botReviewRequested(head: string, data: BotReviewData, bot: TrustedReviewBot): boolean {
  const summary = codexReviewState(head, data, bot)
  const finished = hasCurrentBotReceipt(head, data, bot) || summary?.status === 'finished' ||
    data.reviews.some((review) => fromBot(review.author, bot) && review.commit?.oid === head &&
      review.state !== 'PENDING' && review.state !== 'DISMISSED')
  if (finished) return rerequestedAfterResult(head, data, bot)

  if (summary?.status === 'failed') {
    const { fingerprint } = failureOf(summary.comment)
    return data.comments.some((comment) => {
      const [command, ...lines] = comment.body.trim().split(/\r?\n/)
      return command.trim() === bot.requestComment && lines.includes(`<!-- orch-bot-review-request:${head} -->`) &&
        [REVIEW_RETRY_PREFIX, REVIEW_BASELINE_PREFIX].some((prefix) => lines.includes(`${prefix}${fingerprint} -->`))
    })
  }

  const timeline = data.timelineItems ?? []
  const headAt = timeline.findLastIndex((item) => timelineCommit(item) === head)
  const sinceHead = headAt < 0 ? [] : timeline.slice(headAt + 1)
  const assignment = sinceHead.findLast((item) =>
    (item.__typename === 'ReviewRequestedEvent' || item.__typename === 'ReviewRequestRemovedEvent') &&
    fromBot(item.requestedReviewer ?? null, bot))
  if (assignment?.__typename === 'ReviewRequestedEvent') return true

  if (!bot.requestComment) return false
  const commentIds = new Set(sinceHead.filter((item) => item.__typename === 'IssueComment').map((item) => item.id))
  return data.comments.some((comment) => {
    const [command, ...lines] = comment.body.trim().split(/\r?\n/)
    if (command.trim() !== bot.requestComment) return false
    const marker = lines.find((line) => line.startsWith('<!-- orch-bot-review-request:'))
    return marker === undefined ? Boolean(comment.id && commentIds.has(comment.id)) : marker === `<!-- orch-bot-review-request:${head} -->`
  })
}

// 지금 HEAD 의 영수증이나 봇 리뷰가 나온 뒤 PR 타임라인에 다시 단 요청 댓글이 있는가. 지적을 고쳤다고 회신하며 단 재요청은
// 고친 커밋이 push 되기 전일 수 있어, 앞 결과로 통과시키지 않고 그 요청의 결과를 기다린다(fos-assistant #1504).
// 순서는 시각이 아니라 타임라인 순서로 본다. 결과가 타임라인에 없으면(요약 댓글만 끝남) 지금처럼 기다리지 않는다
function rerequestedAfterResult(head: string, data: BotReviewData, bot: TrustedReviewBot): boolean {
  if (!bot.requestComment) return false
  const timeline = data.timelineItems ?? []
  const headAt = timeline.findLastIndex((item) => timelineCommit(item) === head)
  if (headAt < 0) return false
  const results = new Set<string>()
  for (const comment of data.comments) {
    const commit = fromBot(comment.author, bot) ? receiptCommit(comment.body, bot) : null
    if (comment.id && commit && head.startsWith(commit)) results.add(comment.id)
  }
  for (const review of data.reviews) {
    if (review.id && fromBot(review.author, bot) && review.commit?.oid.toLowerCase() === head &&
      review.state !== 'PENDING' && review.state !== 'DISMISSED') results.add(review.id)
  }
  const requests = new Set(data.comments.flatMap((comment) => {
    const [command, ...lines] = comment.body.trim().split(/\r?\n/)
    const marker = lines.find((line) => line.startsWith('<!-- orch-bot-review-request:'))
    const forHead = marker === undefined || marker === `<!-- orch-bot-review-request:${head} -->`
    return comment.id && command.trim() === bot.requestComment && forHead ? [comment.id] : []
  }))
  const lastResult = timeline.findLastIndex((item, at) => at > headAt && item.id !== undefined && results.has(item.id))
  if (lastResult < 0) return false
  return timeline.slice(lastResult + 1).some((item) => item.__typename === 'IssueComment' && item.id !== undefined && requests.has(item.id))
}

// 줄 댓글 첫 줄의 등급 배지(![P1 Badge]). 읽지 못하면 null 이다
const BADGE = /!\[P(\d) Badge\]/
const BADGES = /!\[P(\d) Badge\]/g

// 줄 댓글은 첫 배지로 등급을 읽는다. P0·P1·P2 이거나 배지를 읽지 못하면 막는 지적이다(안전한 쪽. 코디네이터 2026-11-26)
function blockingThread(body: string | undefined): boolean {
  const level = BADGE.exec(body ?? '')?.[1]
  return level === undefined || Number(level) <= 2
}

// 리뷰 본문과 이슈 댓글 본문에 P0·P1·P2 배지가 하나라도 있는가
function blockingBadge(body: string): boolean {
  return Array.from(body.matchAll(BADGES)).some((match) => Number(match[1]) <= 2)
}

// 스레드와 첫 댓글은 같은 지적이다. 여러 지적을 담을 수 있는 리뷰 본문과 총평은
// 한 ID 만으로 지적 하나를 가리킬 수 없어 제외한다.
export function declinedFindingIds(data: BotReviewData, bots: readonly TrustedReviewBot[], ids: readonly string[]): {
  allowed: Set<string>; missing: string[]
} {
  const allowed = new Set<string>()
  if (ids.length === 0) return { allowed, missing: [] }
  const matched = new Set<string>()
  const trusted = (author: Actor) => bots.some((bot) => fromBot(author, bot))
  for (const thread of data.reviewThreads) {
    const first = thread.comments.nodes[0]
    if (!thread.isResolved || !first || !trusted(first.author) || !blockingThread(first.body)) continue
    const aliases = [thread.id, first.id].filter((id): id is string => Boolean(id))
    const selected = aliases.filter((id) => ids.includes(id))
    if (selected.length === 0) continue
    for (const id of selected) matched.add(id)
    for (const id of aliases) allowed.add(id)
  }
  for (const comment of data.comments) {
    if (!comment.id || !ids.includes(comment.id) || !trusted(comment.author)) continue
    const badges = Array.from(comment.body.matchAll(BADGES))
    if (badges.length !== 1 || Number(badges[0][1]) > 2) continue
    matched.add(comment.id)
    allowed.add(comment.id)
  }
  return { allowed, missing: ids.filter((id) => !matched.has(id)) }
}

const sameCommit = (a: string, b: string) => a.startsWith(b) || b.startsWith(a)

// PR 커밋 목록에서 그 커밋의 자리. 목록에 없거나 목록을 모르면 -1 이다
function commitOrder(data: BotReviewData, commit: string): number {
  return data.commits?.findIndex((one) => sameCommit(one, commit)) ?? -1
}

// 해결한 스레드에 사람이 단 마지막 답글의 커밋. 답글이 없으면 undefined, 답글 커밋을 모르거나 PR 커밋 목록 밖이면 null 이다.
// 수정 회신은 고친 커밋을 push 한 뒤 달므로 이 커밋은 지적을 고친 커밋과 같거나 뒤다
function fixedCommit(data: BotReviewData, thread: Thread): string | null | undefined {
  if (!thread.isResolved) return undefined
  const commits = (thread.replies?.nodes ?? []).filter((reply) => reply.author !== null && reply.author.__typename !== 'Bot')
    .map((reply) => reply.pullRequestReview?.commit?.oid.toLowerCase())
  if (commits.length === 0) return undefined
  if (commits.some((commit) => commit === undefined || commitOrder(data, commit) < 0)) return null
  return (commits as string[]).reduce((last, commit) => commitOrder(data, commit) > commitOrder(data, last) ? commit : last)
}

// 막는 지적 하나. at 은 지적이 묶인 커밋(모르면 undefined), fixed 는 fixedCommit 의 값이다(스레드에만 있다).
// minor 는 고친 뒤 재리뷰 없이 회신만 하는 줄 댓글 지적이다. 첫 배지가 P2 이거나 첫 리뷰 한 번으로 끝내는 PR 의 줄 댓글이다(사용자 결정 2026-12-12).
// minor 지적도 스레드가 미해결이면 judgeTrustedBotReviews 가 막는다. 고친 커밋의 새 영수증만 요구하지 않는다
type Blocking = { at: string | undefined; fixed?: string | null; minor?: true }

// 줄 댓글 첫 배지가 P2 인가. 배지를 읽지 못하면 아니다(안전한 쪽)
function minorThread(body: string | undefined): boolean {
  return BADGE.exec(body ?? '')?.[1] === '2'
}

// 봇의 막는 지적 목록(아래 judgeTrustedBotReviews 의 표)
function blockingFindings(data: BotReviewData, bot: TrustedReviewBot, declined?: ReadonlySet<string>): Blocking[] {
  const blocking: Blocking[] = []
  // 부모 리뷰마다 이미 판정한 줄 댓글 수와, 그 가운데 처리를 마친 지적(반영하지 않기로 한 것, 해결한 minor 지적)이 있는지
  const clearCommentsByReview = new Map<string, { count: number; settled: boolean }>()
  const markClear = (reviewId: string | undefined, settled: boolean) => {
    if (!reviewId) return
    const previous = clearCommentsByReview.get(reviewId)
    clearCommentsByReview.set(reviewId, { count: (previous?.count ?? 0) + 1, settled: settled || previous?.settled === true })
  }
  for (const thread of data.reviewThreads) {
    const first = thread.comments.nodes[0]
    if (!first || !fromBot(first.author, bot)) continue
    const waived = !!(thread.isResolved && (declined?.has(thread.id ?? '') || declined?.has(first.id ?? '')))
    if (blockingThread(first.body) && !waived) {
      const fixed = fixedCommit(data, thread)
      const minor = data.firstReviewOnly !== undefined || minorThread(first.body)
      blocking.push({ at: first.originalCommit?.oid.toLowerCase(), ...(fixed === undefined ? {} : { fixed }), ...(minor ? { minor: true as const } : {}) })
      // minor 지적의 빈 부모 리뷰는 그 지적과 같은 것이라 따로 재리뷰 대상으로 세지 않는다. 미해결 스레드는 판정이 따로 막는다
      if (minor) markClear(first.pullRequestReview?.id, true)
      continue
    }
    markClear(first.pullRequestReview?.id, waived)
  }
  for (const review of data.reviews) {
    if (!fromBot(review.author, bot) || review.state === 'PENDING' || review.state === 'DISMISSED') continue
    const commit = receiptCommit(review.body, bot)
    const reviewOid = review.commit?.oid.toLowerCase()
    const matchesReview = commit && reviewOid?.startsWith(commit)
    // 본문이 비었고 모든 댓글을 확인했으면 이미 판정한 줄 지적과 부모 리뷰를 두 번 세지 않는다.
    const clear = review.id ? clearCommentsByReview.get(review.id) : undefined
    const duplicate = review.body.trim() === '' && clear?.settled && clear.count === review.comments?.totalCount
    if (review.state === 'CHANGES_REQUESTED' || (review.state === 'COMMENTED' && !matchesReview && !duplicate) || blockingBadge(review.body)) blocking.push({ at: reviewOid })
  }
  for (const comment of data.comments) {
    if (fromBot(comment.author, bot) && blockingBadge(comment.body) && !declined?.has(comment.id ?? '')) {
      blocking.push({ at: receiptCommit(comment.body, bot) ?? undefined })
    }
  }
  return blocking
}

// 고친 뒤 재리뷰가 필요한 지적(minor 가 아닌 것)
function rereviewFindings(data: BotReviewData, bot: TrustedReviewBot, declined?: ReadonlySet<string>): Blocking[] {
  return blockingFindings(data, bot, declined).filter((finding) => !finding.minor)
}

// 지금 PR 커밋 목록에 있는 영수증이 하나라도 있는 PR 에서 재리뷰를 요청할 까닭이 없는가. 봇마다 PR 커밋 순서로 그 봇의 가장 뒤 영수증이
// 아직 확인하지 못한 재리뷰 지적(P0·P1 이나 등급을 모르는 지적)이 없으면 참이다. 확인하지 못한 지적은 judgeTrustedBotReviews 와 같다.
// 그 영수증의 커밋과 같거나 뒤 커밋에 묶였거나 커밋을 모르는 지적, 또는 고친 커밋이 그 영수증보다 뒤이거나 모르는 지적이다.
// 앞 회차의 P1 을 이미 재리뷰로 확인했으면 그 뒤 P2 만 고친 push 에 다시 요청하지 않는다.
// 첫 리뷰 한 번으로 끝내는 PR 은 줄 댓글이 모두 minor 라 리뷰 본문 지적과 변경 요청만 남고, 그 지적은 판정처럼 요청도 막지 않는다.
// 첫 리뷰 요청과, force-push 로 리뷰한 커밋이 PR 에서 사라진 뒤의 요청은 막지 않는다
export function rereviewNotNeeded(data: BotReviewData, bots: readonly TrustedReviewBot[], declined?: ReadonlySet<string>): boolean {
  const listedOf = (bot: TrustedReviewBot) => receiptPoints(data, [bot]).map((point) => commitOrder(data, point.commit)).filter((at) => at >= 0)
  if (!bots.some((bot) => listedOf(bot).length > 0)) return false
  // 판정처럼 봇마다 그 봇의 마지막 영수증을 기준으로 그 봇의 지적을 본다. 영수증이 없는 봇의 지적은 확인하지 못한 것이다
  return bots.every((bot) => {
    const listed = listedOf(bot)
    const findings = rereviewFindings(data, bot, declined)
    if (listed.length === 0) return findings.length === 0
    const base = Math.max(...listed)
    return !findings.some((finding) => unchecked(finding, base))
  })
  function unchecked(finding: Blocking, base: number): boolean {
    const at = finding.at === undefined ? -1 : commitOrder(data, finding.at)
    if (at < 0 || at >= base) return true
    if (finding.fixed === undefined) return false
    if (finding.fixed === null) return true
    const fixed = commitOrder(data, finding.fixed)
    return fixed < 0 || fixed > base
  }
}

// 재리뷰 회차. 믿는 봇 영수증이 가리키는 서로 다른 커밋 수다. 같은 커밋의 짧은 해시는 긴 쪽으로 합친다.
// 상한은 첫 리뷰를 포함한다. 마지막 회차는 커밋 순서가 가장 뒤인 영수증이고, 순서가 같거나 모르면 더 이른 시각이다.
export type ReviewRounds = {
  rounds: number
  limit: number
  commits: string[]
  capped: boolean
  lastCommit: string | null
  lastHasFindings: boolean
}

type ReceiptPoint = { commit: string; at: string }

function receiptPoints(data: BotReviewData, bots: readonly TrustedReviewBot[]): ReceiptPoint[] {
  const points: ReceiptPoint[] = []
  for (const bot of bots) {
    for (const review of data.reviews) {
      if (!fromBot(review.author, bot) || review.state === 'PENDING' || review.state === 'DISMISSED') continue
      const captured = receiptCommit(review.body, bot)
      const oid = review.commit?.oid.toLowerCase()
      if (!captured || !oid?.startsWith(captured) || !review.submittedAt || !Number.isFinite(Date.parse(review.submittedAt))) continue
      points.push({ commit: oid.length >= captured.length ? oid : captured, at: review.submittedAt })
    }
    for (const comment of data.comments) {
      if (!fromBot(comment.author, bot)) continue
      const commit = receiptCommit(comment.body, bot)
      if (!commit || !Number.isFinite(Date.parse(comment.createdAt))) continue
      points.push({ commit, at: comment.createdAt })
    }
  }
  return points
}

function distinctReceipts(points: ReceiptPoint[]): ReceiptPoint[] {
  const merged: ReceiptPoint[] = []
  for (const point of points) {
    const index = merged.findIndex((one) => sameCommit(one.commit, point.commit))
    if (index < 0) {
      merged.push({ commit: point.commit, at: point.at })
      continue
    }
    const hit = merged[index]
    merged[index] = {
      commit: hit.commit.length >= point.commit.length ? hit.commit : point.commit,
      at: Date.parse(point.at) < Date.parse(hit.at) ? point.at : hit.at,
    }
  }
  return merged
}

function lastReceipt(data: BotReviewData, points: ReceiptPoint[]): ReceiptPoint | undefined {
  let last: ReceiptPoint | undefined
  for (const point of points) {
    if (!last) {
      last = point
      continue
    }
    const order = commitOrder(data, point.commit)
    const lastOrder = commitOrder(data, last.commit)
    if (order !== lastOrder) {
      if (order < 0) continue
      if (lastOrder < 0 || order > lastOrder) last = point
      continue
    }
    if (Date.parse(point.at) < Date.parse(last.at)) last = point
  }
  return last
}

// 상한에 세는 회차. 첫 영수증과, 바로 앞 영수증(PR 커밋 순서)에 재리뷰가 필요한 지적(P0·P1)이 있던 영수증만 센다.
// P2 이하만 고친 push 나 지적 없는 push 뒤에 봇이 스스로 다시 돈 리뷰는 세지 않는다(사용자 결정 2026-12-12, PR #1028).
// 커밋 순서를 모르는 영수증은 센다(안전한 쪽)
function countedRounds(data: BotReviewData, points: ReceiptPoint[], majorAt: (commit: string) => boolean): number {
  const known = points.filter((point) => commitOrder(data, point.commit) >= 0)
    .sort((a, b) => commitOrder(data, a.commit) - commitOrder(data, b.commit))
  const counted = known.filter((point, index) => index === 0 || majorAt(known[index - 1].commit)).length
  return counted + points.length - known.length
}

export function reviewRounds(data: BotReviewData, bots: readonly TrustedReviewBot[], limit = DEFAULT_REVIEW_MAX_ROUNDS, declined?: ReadonlySet<string>): ReviewRounds {
  const points = distinctReceipts(receiptPoints(data, bots))
  const last = lastReceipt(data, points)
  const lastCommit = last?.commit
  const majors = bots.flatMap((bot) => rereviewFindings(data, bot, declined))
  const majorAt = (commit: string) => majors.some((finding) => finding.at !== undefined && sameCommit(finding.at, commit))
  const lastHasFindings = lastCommit !== undefined && majorAt(lastCommit)
  const rounds = countedRounds(data, points, majorAt)
  return {
    rounds,
    limit,
    commits: points.map((point) => point.commit),
    capped: rounds >= limit,
    lastCommit: lastCommit ?? null,
    lastHasFindings,
  }
}

export function reviewJudgment(rounds: ReviewRounds, acknowledgeCap = false): string | null {
  // acknowledgeCap 은 사람이 판단한 뒤 상한에 닿았거나 넘긴 막음을 모두 넘긴다. 상한 전 회차에서는 아무것도 넘기지 않는다.
  if (acknowledgeCap && rounds.capped) return null
  // 상한에 닿은 것(회차 >= 상한)과 넘긴 것(회차 > 상한)은 다르다. 넘기면 마지막 회차가 깨끗해도 통과시키지 않는다.
  if (rounds.rounds > rounds.limit) {
    return `사람 판단 필요: 리뷰 ${rounds.rounds}/${rounds.limit}회차가 상한을 넘었다`
  }
  if (!rounds.capped || !rounds.lastHasFindings) return null
  return `사람 판단 필요: 리뷰 ${rounds.rounds}/${rounds.limit}회차의 마지막 영수증에 새 지적이 있다`
}

// 코디네이터 확인 댓글(queue.auto_review.on_cap 이 coordinator 일 때). 표지에 지금 HEAD 의 40자리 커밋을 담아
// 그 뒤 push 하면 옛 HEAD 의 확인으로 넘기지 않는다. worker 터미널은 이 표지를 단 댓글을 달지 못한다(hooks/block-review-cap-comment.ts)
export const REVIEW_CAP_CONFIRM_PREFIX = '<!-- orch-review-cap-confirm:'

export function reviewCapConfirmMarker(head: string): string {
  return `${REVIEW_CAP_CONFIRM_PREFIX}${head.toLowerCase()} -->`
}

// 코디네이터가 확인 댓글을 다는 명령. pr 을 모르면 <PR> 자리를 남긴다. zsh 의 ! 확장을 피하려 작은따옴표로 감싼다
export function reviewCapConfirmCommand(pr: string | number | undefined, head: string): string {
  return `gh pr comment ${pr ?? '<PR>'} --body '${reviewCapConfirmMarker(head)} 재리뷰 상한 뒤 코디네이터가 diff 를 확인했다: <까닭>'`
}

// 상한 처리 정책. onCap 은 설정의 queue.auto_review.on_cap, pr 은 안내 명령에 넣을 PR 번호,
// canConfirm 은 확인 댓글 작성자를 인정할지다(repoWriter)
export type CapPolicy = { onCap?: ReviewCapHandling; pr?: string | number; canConfirm?: (login: string) => boolean }

const CONFIRM_PERMISSIONS = new Set(['admin', 'maintain', 'write'])

// 계정이 저장소에 쓰기 이상 권한(admin, maintain, write)을 가졌는지 GitHub 에 묻는다. 조회가 실패하면 인정하지 않는다.
// 같은 판정 안에서 계정마다 한 번만 묻는다
export function repoWriter(repo: string, target: Pick<ReviewTarget, 'host' | 'slug'>): (login: string) => boolean {
  const known = new Map<string, boolean>()
  return (login) => {
    const cached = known.get(login)
    if (cached !== undefined) return cached
    const got = ghJson<{ permission?: unknown }>(['api', '--hostname', target.host, `repos/${target.slug}/collaborators/${login}/permission`], { cwd: repo, cache: false })
    const allowed = got.ok && typeof got.data.permission === 'string' && CONFIRM_PERMISSIONS.has(got.data.permission)
    known.set(login, allowed)
    return allowed
  }
}

type CoordinatorCap = { kind: 'none' } | { kind: 'confirmed' } | { kind: 'wait'; wait: string }

// on_cap 이 coordinator 일 때 상한과 같은 회차의 마지막 영수증에 새 지적이 있으면(사람 판단 대신) 아래 차례로 본다.
//   1. 믿는 봇의 미해결 줄 댓글 스레드가 있으면 기다린다. worker 가 고치고 해결해야 한다
//   2. 지금 HEAD 가 PR 커밋 순서로 마지막 영수증 커밋보다 뒤가 아니면 기다린다. 고친 커밋이 있어야 한다
//   3. 사람 계정(Bot 아님)이 단 댓글에 지금 HEAD 의 확인 표지가 있고 capPolicy.canConfirm 이 그 계정을 인정하면 넘긴다.
//      canConfirm 은 저장소 쓰기 이상 권한을 실제로 조회한다(repoWriter). 없으면 아무도 인정하지 않는다.
//      권한 없는 외부 사용자나 읽기 전용 조직 구성원이 표지를 달아 넘기지 못하게 하려는 것이다. 없으면 확인 댓글을 다는 명령을 안내한다
// 상한을 넘은 회차(REVIEW-CAP-EXCEEDED)와 새 지적이 없는 상한 회차는 여기서 다루지 않는다(none)
export function coordinatorCapState(head: string, data: BotReviewData, bots: readonly TrustedReviewBot[], counted: ReviewRounds, pr?: string | number, canConfirm?: (login: string) => boolean): CoordinatorCap {
  if (!counted.capped || counted.rounds > counted.limit || !counted.lastHasFindings || !counted.lastCommit) return { kind: 'none' }
  const label = `리뷰 ${counted.rounds}/${counted.limit}회차`
  const open = bots.find((bot) => data.reviewThreads.some((thread) => !thread.isResolved && fromBot(thread.comments.nodes[0]?.author ?? null, bot)))
  if (open) return { kind: 'wait', wait: `${label}(상한)의 ${open.login} 봇 지적 스레드가 남았다. 지적을 고치고 스레드를 해결하면 코디네이터가 diff 를 확인한다` }
  const headAt = commitOrder(data, head.toLowerCase())
  const lastAt = commitOrder(data, counted.lastCommit)
  if (headAt < 0 || lastAt < 0 || headAt <= lastAt) return { kind: 'wait', wait: `${label}(상한)의 마지막 지적을 고친 커밋이 없다. 고친 커밋을 push 하면 코디네이터가 diff 를 확인한다` }
  const marker = reviewCapConfirmMarker(head)
  const confirmed = data.comments.some((comment) => comment.author !== null && comment.author.__typename !== 'Bot' &&
    comment.body.includes(marker) && canConfirm?.(comment.author.login) === true)
  if (confirmed) return { kind: 'confirmed' }
  return { kind: 'wait', wait: `코디네이터 확인 필요: ${label}(상한)의 마지막 지적을 고쳤다. 코디네이터가 diff 를 읽고 지금 HEAD 의 확인 댓글을 남긴다: ${reviewCapConfirmCommand(pr, head)}` }
}

export function reviewCapLine(pr: string | number, rounds: number, limit: number): string {
  return `REVIEW-CAP #${pr} ${rounds}/${limit}`
}

export function reviewCapExceededLine(pr: string | number, rounds: number, limit: number): string {
  return `REVIEW-CAP-EXCEEDED #${pr} ${rounds}/${limit}`
}

export function reviewCapAckLine(pr: string | number, reason: string): string {
  return `REVIEW-CAP-ACK #${pr} ${reason}`
}

// 머지 전 검사 --wait 가 고친 커밋의 재리뷰를 기다릴지 본다. 막는 지적을 남긴 봇이 있고, 모든 봇의 막는 지적이 PR 커밋 순서로
// 지금 HEAD 보다 앞 커밋에 묶였으며, 지적을 남긴 봇 가운데 HEAD 영수증이 아직 없는 봇이 있으면 참이다. 판단은 커밋 순서로만 한다.
// HEAD 에 묶이거나 커밋·순서를 모르는 막는 지적이 하나라도 있으면 거짓이다(기다리지 않고 지금처럼 GATE-FAIL)
export function botRereviewAwaited(head: string, data: BotReviewData, bots: readonly TrustedReviewBot[], declined?: ReadonlySet<string>, maxRounds = DEFAULT_REVIEW_MAX_ROUNDS): boolean {
  if (reviewJudgment(reviewRounds(data, bots, maxRounds, declined))) return false
  const headAt = commitOrder(data, head.toLowerCase())
  if (headAt < 0) return false
  const before = (commit: string | undefined) => commit !== undefined && commitOrder(data, commit) >= 0 && commitOrder(data, commit) < headAt
  const flagged = bots.map((bot) => ({ bot, blocking: rereviewFindings(data, bot, declined) })).filter((one) => one.blocking.length > 0)
  if (flagged.length === 0 || !flagged.every((one) => one.blocking.every((finding) => before(finding.at)))) return false
  return flagged.some((one) => !hasCurrentBotReceipt(head, data, one.bot))
}

// 봇마다 영수증(리뷰한 커밋)을 하나 골라 인정할지 본다(스펙 docs/features/merge-readiness/spec.md 의 DECISION15, PR 651 리뷰).
// 시각은 판단에 쓰지 않는다. 막는 지적은 모두 그 지적이 본 커밋에 묶어 커밋 순서로만 본다.
//
// | 막는 지적이 오는 곳 | 막는 조건 | 묶는 커밋 |
// | --- | --- | --- |
// | 줄 댓글 스레드(봇이 연 것) | 첫 배지가 P0·P1·P2 이거나 배지를 읽지 못함. 미해결이면 곧바로 기다린다 | 댓글의 originalCommit. 고친 커밋은 사람이 단 마지막 답글의 리뷰 커밋 |
// | 리뷰 state | CHANGES_REQUESTED, 또는 영수증이 리뷰 커밋과 맞지 않는 COMMENTED(등급을 모른다) | 리뷰의 commit |
// | 리뷰 본문 | P0·P1·P2 배지 | 리뷰의 commit |
// | 이슈 댓글 본문 | P0·P1·P2 배지 | 그 댓글의 영수증 커밋. 없으면 모른다 |
//
//   - 영수증은 봇의 이슈 댓글이나 리뷰에 든 receipt_marker 와 리뷰한 커밋이다. 리뷰 영수증은 GitHub 가 기록한 리뷰 커밋과 맞아야 한다.
//     고르는 영수증은 지금 HEAD 의 것이 먼저이고, 없으면 PR 커밋 순서로 가장 뒤 커밋의 것이다.
//   - 고른 영수증의 커밋과 같거나 PR 커밋 순서로 그 뒤 커밋에 묶인 막는 지적이 하나라도 있으면 인정하지 않는다. 커밋이나 순서를 모르는 막는 지적도 막는다.
//     minor 지적(첫 배지가 P2 인 줄 댓글, 첫 리뷰 한 번으로 끝내는 PR 의 줄 댓글)은 이 조건과 아래 고친 커밋 조건에서 빼고, 스레드 해결만 본다.
//     P2 이하는 고치고 회신만 하고 재리뷰를 받지 않는다(사용자 결정 2026-12-12).
//     같은 커밋을 다시 리뷰받아도 풀리지 않는다. 고친 뒤 커밋의 영수증이 있어야 한다.
//   - 해결한 스레드에 사람이 답글을 달았으면 고른 영수증의 커밋이 그 답글의 커밋과 같거나 뒤여야 한다. 지적 뒤 기준 브랜치 병합 같은 커밋을
//     리뷰받고 나서 고친 커밋을 push 하면, 고친 커밋은 리뷰받지 않았다. 답글 커밋을 모르면 지금 HEAD 의 영수증만 인정한다.
//     답글 없이 닫은 스레드는 고친 커밋을 모르므로 지적 커밋만 본다.
//   - 지금 HEAD 가 아닌 영수증은 그 커밋이 지금 PR 커밋 목록(마지막 100개)에 있어야 한다. 없으면(force-push 로 지웠거나 목록 밖) 기다린다.
//   - 현재 HEAD 에 요청한 봇의 결과가 없으면 기다린다. 결과가 나온 뒤 PR 타임라인에 다시 단 요청도 그 결과를 기다린다.
//   - 앞 커밋의 영수증을 인정하려는데 믿는 봇 가운데 하나라도 지금 HEAD 를 리뷰하는 중이면 기다린다.
//   - 영수증이 없는데 막는 지적이 있으면 기다린다. 둘 다 없는 봇은 영수증을 내지 않는다.
//   - 배지는 작성자가 Bot 이고 trusted_bots 의 login 인 글만 읽는다. 누구나 쓸 수 있는 글로 통과시키지 않는다(사용자 2026-11-24).
export function judgeTrustedBotReviews(head: string, data: BotReviewData, bots: readonly TrustedReviewBot[], declined?: ReadonlySet<string>, maxRounds = DEFAULT_REVIEW_MAX_ROUNDS, acknowledgeCap = false, capPolicy: CapPolicy = {}): TrustedReview {
  // 상한을 넘기거나 상한의 마지막 회차에 새 지적이 있으면 재요청으로 풀리지 않는다. 진행 중인 리뷰를 기다리지 않는다.
  // acknowledgeCap 은 회차가 상한에 닿았거나 넘었을 때만 쓴다. 상한 판정과 지금 HEAD 영수증 요구를 넘기고,
  // 봇의 미해결 줄 댓글 스레드는 그대로 막는다. 상한 전 회차에서는 아무것도 넘기지 않는다.
  // capPolicy.onCap 이 coordinator 면 상한 회차의 새 지적은 사람 판단 대신 coordinatorCapState 로 본다.
  // 지금 HEAD 의 코디네이터 확인 댓글이 있으면 acknowledgeCap 과 같게 넘긴다.
  const counted = reviewRounds(data, bots, maxRounds, declined)
  let confirmed = false
  if (!acknowledgeCap && capPolicy.onCap === 'coordinator') {
    const cap = coordinatorCapState(head, data, bots, counted, capPolicy.pr, capPolicy.canConfirm)
    if (cap.kind === 'wait') return { ok: false, wait: cap.wait }
    confirmed = cap.kind === 'confirmed'
  }
  const capAcked = acknowledgeCap || confirmed
  const judgment = reviewJudgment(counted, capAcked)
  if (judgment) return { ok: false, wait: judgment }
  if (capAcked && counted.capped) {
    const acked: ReviewNote[] = []
    for (const bot of bots) {
      if (data.reviewThreads.some((thread) => !thread.isResolved && fromBot(thread.comments.nodes[0]?.author ?? null, bot))) {
        return { ok: false, wait: `${bot.login} 봇의 미해결 줄 댓글 스레드가 있다` }
      }
      acked.push({ body: '', at: '', commit: head, receiptBot: bot.login, capAck: true, ...(confirmed ? { capConfirmed: true } : {}) })
    }
    return { ok: true, receipts: acked }
  }
  const receipts: ReviewNote[] = []
  let invalidReceipt: string | undefined
  const headOid = head.toLowerCase()
  const order = (commit: string) => commitOrder(data, commit)
  type Candidate = ReviewNote & { reviewed: string; onHead: boolean }
  for (const bot of bots) {
    const candidate: Candidate[] = []
    // reviewed 는 GitHub 가 기록한 리뷰의 커밋이다. 리뷰 영수증은 그 커밋이 지금 HEAD 와 같을 때만 지금 HEAD 의 것이다
    const addReceipt = (commit: string | null, at: string | null, reviewed?: string) => {
      if (commit && at && Number.isFinite(Date.parse(at))) {
        const onHead = reviewed === undefined ? headOid.startsWith(commit) : reviewed === headOid
        candidate.push({
          body: '', at, commit: onHead ? head : (reviewed ?? commit), receiptBot: bot.login, reviewed: (reviewed ?? commit).toLowerCase(), onHead,
          ...(onHead ? {} : { earlier: true }),
        })
      }
    }
    if (data.reviewThreads.some((thread) => !thread.isResolved && fromBot(thread.comments.nodes[0]?.author ?? null, bot))) {
      return { ok: false, wait: `${bot.login} 봇의 미해결 줄 댓글 스레드가 있다` }
    }
    const blocking = blockingFindings(data, bot, declined)
    const rereview = blocking.filter((finding) => !finding.minor)
    for (const review of data.reviews) {
      if (!fromBot(review.author, bot) || review.state === 'PENDING' || review.state === 'DISMISSED') continue
      const commit = receiptCommit(review.body, bot)
      const reviewOid = review.commit?.oid.toLowerCase()
      if (review.state !== 'CHANGES_REQUESTED' && commit && reviewOid?.startsWith(commit)) addReceipt(commit, review.submittedAt, reviewOid)
    }
    for (const comment of data.comments) {
      if (fromBot(comment.author, bot)) addReceipt(receiptCommit(comment.body, bot), comment.createdAt)
    }
    // 지금 HEAD 의 영수증이 먼저, 그다음 PR 커밋 순서로 뒤 커밋의 영수증이다
    candidate.sort((a, b) => Number(a.onHead) - Number(b.onHead) || order(a.reviewed) - order(b.reviewed))
    const last = candidate.at(-1)
    if (!last) {
      if (blocking.length > 0) return { ok: false, wait: `${bot.login} 봇이 지적을 남겼다. 지적을 해결한 뒤 현재 HEAD 의 영수증을 다시 받아야 한다` }
      continue
    }
    // 막는 지적의 커밋이 고른 영수증의 커밋과 같거나 그 뒤인가. 커밋이나 순서를 모르면 그렇다고 본다(안전한 쪽)
    const sameOrAfter = (commit: string | undefined): boolean => {
      if (!commit) return true
      if (sameCommit(commit, last.reviewed)) return true
      const at = order(commit)
      const base = order(last.reviewed)
      return at < 0 || base < 0 || at >= base
    }
    if (rereview.some((finding) => sameOrAfter(finding.at))) {
      return { ok: false, wait: `${bot.login} 봇이 재리뷰가 필요한 지적(P0·P1)을 남겼다. 고친 커밋에서 현재 HEAD 의 영수증을 다시 받아야 한다` }
    }
    // 고른 영수증이 지적을 고친 커밋보다 앞인가. 지금 HEAD 의 영수증은 고친 커밋을 언제나 포함한다
    const beforeFix = (fixed: string | null | undefined): boolean => {
      if (fixed === undefined || last.onHead) return false
      if (fixed === null) return true
      const at = order(fixed)
      const base = order(last.reviewed)
      return at < 0 || base < 0 || at > base
    }
    if (rereview.some((finding) => beforeFix(finding.fixed))) {
      return { ok: false, wait: `${bot.login} 봇의 재리뷰가 필요한 지적(P0·P1)을 고친 커밋을 아직 리뷰받지 않았다. 고친 커밋에서 현재 HEAD 의 영수증을 다시 받아야 한다` }
    }
    // force-push 로 지워진 커밋의 리뷰를 인정하지 않는다. 리뷰한 커밋이 지금 PR 커밋 목록에 없으면 기다린다
    if (last.earlier && order(last.reviewed) < 0) {
      invalidReceipt ??= `${bot.login} 봇이 리뷰한 커밋이 지금 PR 커밋 목록에 없다. 현재 HEAD 의 영수증을 다시 받아야 한다`
      continue
    }
    const { reviewed: _reviewed, onHead: _onHead, ...note } = last
    receipts.push(note)
  }
  const requested = bots.find((bot) => botReviewRequested(head, data, bot))
  if (requested) return { ok: false, pending: true, wait: `${requested.login} 봇에 요청한 현재 HEAD 의 리뷰 결과를 기다린다` }
  if (invalidReceipt) {
    // 앞 영수증을 쓸 수 없어도 이미 진행 중인 새 리뷰로 이 사유가 풀릴 수 있다.
    const pending = bots.some((bot) => botReviewInProgress(head, data, bot))
    return { ok: false, wait: invalidReceipt, ...(pending ? { pending: true } : {}) }
  }
  // 앞 리뷰를 인정하려면 믿는 봇 가운데 누구도 지금 HEAD 를 리뷰하는 중이 아니어야 한다
  const reviewing = receipts.some((note) => note.earlier) ? bots.find((bot) => botReviewRunning(head, data, bot)) : undefined
  if (reviewing) return { ok: false, pending: true, wait: `${reviewing.login} 봇이 현재 HEAD 를 리뷰하는 중이다` }
  return { ok: true, receipts }
}
