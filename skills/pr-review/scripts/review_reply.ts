// 리뷰 스레드 답글을 PR 리뷰 하나로 묶어 단다. `review_threads.ts` 의 `reply` 와 `reply-batch` 가 부른다.
//
// 스레드마다 따로 단 답글(REST `pulls/<N>/comments/<id>/replies` 나 리뷰 없이 부른 `addPullRequestReviewThreadReply`)은
// GitHub 가 답글마다 리뷰를 하나씩 만든다. 두레이 GitHub 연동은 리뷰마다 알림을 보내 같은 알림이 답글 수만큼 간다.
// 그래서 내 pending 리뷰 하나에 답글을 모두 붙이고 `submitPullRequestReview` 를 한 번만 부른다.
//
// 순서:
//   1. 스레드마다 PR 과 내 댓글을 읽는다. 같은 본문의 내 댓글이 이미 있으면 건너뛴다(다시 돌리면 이어서 된다)
//   2. 내 pending 리뷰가 있으면 그것을 쓰고, 없으면 `addPullRequestReview` 로 event 없이 만든다
//   3. 스레드마다 `addPullRequestReviewThreadReply` 에 그 리뷰 ID 를 넘긴다
//   4. `submitPullRequestReview(event: COMMENT)` 를 한 번 부른다
//   5. `--resolve` 면 스레드를 resolve 한다. resolve 는 리뷰를 만들지 않아 알림이 가지 않는다
//      수정 커밋(`--fix-commit`)이 있으면 그 커밋이 원격 PR head 에 들어갔는지 먼저 확인한다.
//      고치지 않고 닫는 회신(`--no-fix`)은 커밋을 확인하지 않는다. 고치지 않은 근거는 회신 본문에 적는다
//
// 3이나 4에서 실패하면, 이번에 만든 pending 리뷰는 지워 남기지 않는다. 다시 돌리면 처음부터 단다.
// 원래 있던 pending 리뷰는 사용자가 쓰던 것일 수 있어 지우지 않는다. 다시 돌리면 이미 붙은 답글을 건너뛰고 이어서 낸다.
// 원래 있던 pending 리뷰에 이번 답글이 아닌 댓글이 있으면 리뷰를 낼 때 함께 공개된다.
// 사용자가 다른 목적으로 써 두던 초안일 수 있어, `--with-pending` 이 없으면 아무것도 달지 않고 종료 코드 3 으로 멈춘다.
//
// 본문은 GitHub 를 부르기 전에 `check_reply_body.ts` 와 같은 검사를 돈다(`checkBodies`).
// JSON map 은 본문 파일이 없어 그 스크립트로 따로 검사할 수 없기 때문이다.
// 걸리면 종료 코드 3 으로 멈추고, 의도한 참조라고 사용자가 확인하면 `--allow-refs` 로 넘긴다.

import { readFileSync, realpathSync, statSync } from "node:fs"
import { dirname, isAbsolute, join } from "node:path"
import { findings } from "./check_reply_body.ts"
import { write } from "./io.ts"
import { normalizeNewlines, pyDecode, pySplitLines, pyStrip } from "./kit/py.ts"

// eslint-disable-next-line @typescript-eslint/no-explicit-any
type Json = any

export type Gh = (args: string[]) => [number, string, string]
export type Entry = { tid: string; body: string }
// fixCommit 이나 noFix 가 있으면 회신 뒤 스레드를 resolve 한다. noFix 는 고치지 않고 근거를 회신해 닫는 경우다
export type Options = { pr?: number; host: string; repo?: string; fixCommit?: string; noFix?: boolean; dryRun: boolean; withPending?: boolean }
export const COMMIT_SHA = /^[0-9a-f]{40}$/i

const THREAD_QUERY = `
    query($id:ID!, $before:String) {
      node(id:$id) {
        ... on PullRequestReviewThread {
          id isResolved
          pullRequest { id number url }
          comments(last:100, before:$before) {
            nodes { body state viewerDidAuthor }
            pageInfo { hasPreviousPage startCursor }
          }
        }
      }
    }`

const PENDING_QUERY = `
    query($pr:ID!) {
      node(id:$pr) {
        ... on PullRequest {
          reviews(first:20, states:[PENDING]) { nodes { id body viewerDidAuthor comments { totalCount } } }
        }
      }
    }`

const ADD_REVIEW = `
    mutation($pr:ID!) {
      addPullRequestReview(input:{pullRequestId:$pr}) { pullRequestReview { id } }
    }`

const ADD_REPLY = `
    mutation($review:ID!, $threadId:ID!, $body:String!) {
      addPullRequestReviewThreadReply(input:{pullRequestReviewId:$review, pullRequestReviewThreadId:$threadId, body:$body}) {
        comment { url }
      }
    }`

const SUBMIT_REVIEW = `
    mutation($review:ID!) {
      submitPullRequestReview(input:{pullRequestReviewId:$review, event:COMMENT}) { pullRequestReview { url } }
    }`

const DELETE_REVIEW = `
    mutation($review:ID!) {
      deletePullRequestReview(input:{pullRequestReviewId:$review}) { pullRequestReview { id } }
    }`

const RESOLVE = `
    mutation($threadId:ID!) {
      resolveReviewThread(input:{threadId:$threadId}) { thread { id isResolved } }
    }`

export class MapError extends Error {}

function isFile(path: string): boolean {
  try {
    return statSync(path).isFile()
  } catch {
    return false
  }
}

function readBody(path: string, label: string): string {
  if (!isFile(path)) throw new MapError(`${label}: 본문 파일을 읽을 수 없다: ${path}`)
  const body = normalizeNewlines(pyDecode(readFileSync(path)))
  if (!pyStrip(body)) throw new MapError(`${label}: 본문 파일이 비어 있다: ${path}`)
  return body
}

// map 을 [{스레드 ID, 본문}] 으로 푼다.
//
// 첫 글자가 `{` 면 JSON 객체 `{"THREAD_ID": "본문"}` 이다.
// 아니면 줄마다 `THREAD_ID<탭>본문파일` 이고 빈 줄과 `#` 줄은 건너뛴다. 상대 경로는 base 기준이다.
// 하나라도 틀리면 아무것도 달지 않도록 `MapError` 를 던진다.
export function parseMap(text: string, base: string): Entry[] {
  const entries: Entry[] = []
  if (pyStrip(text).startsWith("{")) {
    let data: unknown
    try {
      data = JSON.parse(text)
    } catch (error) {
      throw new MapError(`JSON 을 읽지 못했다: ${(error as Error).message}`)
    }
    if (!data || typeof data !== "object" || Array.isArray(data)) throw new MapError('JSON 은 {"THREAD_ID": "본문"} 객체여야 한다')
    for (const [tid, body] of Object.entries(data as Record<string, unknown>)) {
      if (!pyStrip(tid) || typeof body !== "string" || !pyStrip(body)) throw new MapError(`스레드 ${tid}: 본문은 비지 않은 문자열이어야 한다`)
      entries.push({ tid: pyStrip(tid), body })
    }
  } else {
    pySplitLines(text).forEach((line, index) => {
      const label = `줄 ${index + 1}`
      if (!pyStrip(line) || pyStrip(line).startsWith("#")) return
      const parts = line.split("\t")
      if (parts.length !== 2 || !pyStrip(parts[0]) || !pyStrip(parts[1])) throw new MapError(`${label}: \`THREAD_ID<탭>본문파일\` 꼴이 아니다: ${line}`)
      const file = pyStrip(parts[1])
      entries.push({ tid: pyStrip(parts[0]), body: readBody(isAbsolute(file) ? file : join(base, file), label) })
    })
  }
  if (entries.length === 0) throw new MapError("달 답글이 없다")
  const seen = new Set<string>()
  for (const { tid } of entries) {
    if (seen.has(tid)) throw new MapError(`스레드 ${tid} 가 두 번 나온다`)
    seen.add(tid)
  }
  return entries
}

// 본문마다 재트리거 토큰과 auto-link 를 찾아 `[THREAD_ID]:줄: 종류 \`글자\`` 줄로 낸다. 기준은 `check_reply_body.ts` 가 소유한다
export function checkBodies(entries: Entry[]): string[] {
  const out: string[] = []
  for (const { tid, body } of entries) {
    for (const [lineno, kind, text] of findings(Buffer.from(body))) out.push(`[${tid}]:${lineno}: ${kind} \`${text}\``)
  }
  return out
}

// map 파일이나 `-`(표준 입력)을 읽어 푼다
export function loadMap(source: string, stdin: () => string): Entry[] {
  if (source === "-") return parseMap(stdin(), process.cwd())
  let bytes: Uint8Array
  try {
    bytes = readFileSync(source)
  } catch (error) {
    throw new MapError(`map 파일을 읽을 수 없다: ${source} (${(error as Error).message})`)
  }
  return parseMap(normalizeNewlines(pyDecode(bytes)), dirname(realpathSync(source)))
}

class Failed extends Error {}

// 아무것도 달기 전에 판정한 입력 오류. 다시 돌려도 결과가 같으므로 GitHub 호출 실패(1)와 나눠 2 로 낸다
class BadInput extends Error {}

function call(gh: Gh, query: string, vars: Record<string, string>): Json {
  const args = ["api", "graphql", "-f", `query=${query}`]
  for (const [key, value] of Object.entries(vars)) args.push("-f", `${key}=${value}`)
  const [code, out, err] = gh(args)
  if (code !== 0) throw new Failed(pyStrip(err) || pyStrip(out) || `gh 종료 코드 ${code}`)
  try {
    return JSON.parse(out).data ?? {}
  } catch {
    throw new Failed(`GitHub 응답을 읽지 못했다: ${pyStrip(out)}`)
  }
}

function matchingReplies(gh: Gh, entry: Entry, firstPage: Json): { posted: boolean; pending: boolean } {
  const body = pyStrip(entry.body)
  let posted = false
  let pending = false
  let page = firstPage
  const seen = new Set<string>()
  while (true) {
    if (!Array.isArray(page?.nodes) || typeof page.pageInfo?.hasPreviousPage !== "boolean") {
      throw new Failed(`스레드 ${entry.tid} 의 댓글 페이지를 읽지 못했다`)
    }
    for (const comment of page.nodes) {
      if (!comment?.viewerDidAuthor || pyStrip(comment.body ?? "") !== body) continue
      if (comment.state === "PENDING") pending = true
      else posted = true
    }
    if (!page.pageInfo.hasPreviousPage) return { posted, pending }

    const before = page.pageInfo.startCursor
    if (typeof before !== "string" || !before || seen.has(before)) {
      throw new Failed(`스레드 ${entry.tid} 의 이전 댓글 페이지를 찾지 못했다`)
    }
    seen.add(before)
    page = call(gh, THREAD_QUERY, { id: entry.tid, before }).node?.comments
  }
}

type Plan = { prId: string; prNumber: number; repo: string; todo: Entry[]; skipped: string[]; skippedPending: number; unresolved: string[] }

function plan(gh: Gh, entries: Entry[], opts: Options): Plan {
  let prId = ""
  let prNumber = 0
  let prRepo = ""
  const todo: Entry[] = []
  const skipped: string[] = []
  const unresolved: string[] = []
  let skippedPending = 0
  for (const entry of entries) {
    const node = call(gh, THREAD_QUERY, { id: entry.tid }).node
    if (!node || !node.pullRequest) throw new BadInput(`리뷰 스레드가 아니거나 찾을 수 없다: ${entry.tid}`)
    const url = URL.parse(node.pullRequest.url ?? "")
    const repo = url?.pathname.split("/").slice(1, 3).join("/").toLowerCase()
    if (!repo || url?.host.toLowerCase() !== opts.host.toLowerCase() || (opts.repo && repo !== opts.repo.toLowerCase())) {
      throw new BadInput(`스레드 ${entry.tid} 는 지정한 호스트 또는 저장소의 PR 에 속하지 않는다`)
    }
    if (!prId) {
      prId = node.pullRequest.id
      prNumber = node.pullRequest.number
      prRepo = repo
    } else if (node.pullRequest.id !== prId) {
      throw new BadInput(`스레드 ${entry.tid} 는 PR #${node.pullRequest.number} 의 것이다. 한 번에 한 PR 만 단다`)
    }
    if (opts.pr !== undefined && node.pullRequest.number !== opts.pr) throw new BadInput(`스레드 ${entry.tid} 는 PR #${node.pullRequest.number} 의 것이다(--pr ${opts.pr})`)
    if (!node.isResolved) unresolved.push(entry.tid)
    const matches = matchingReplies(gh, entry, node.comments)
    if (matches.posted || matches.pending) {
      skipped.push(entry.tid)
      if (matches.pending) skippedPending += 1
    } else {
      todo.push(entry)
    }
  }
  return { prId, prNumber, repo: prRepo, todo, skipped, skippedPending, unresolved }
}

// PR 과 커밋을 같은 호스트의 API 로 대조한다. 로컬에 없는 원격 커밋도 확인한다.
function checkFixCommit(gh: Gh, p: Plan, fixCommit: string): void {
  const [headCode, headOut] = gh(["api", `repos/${p.repo}/pulls/${p.prNumber}`, "--jq", ".head.sha"])
  const head = headOut.trim()
  if (headCode === 0 && COMMIT_SHA.test(head)) {
    if (head.toLowerCase() === fixCommit) return
    const [code, status] = gh(["api", `repos/${p.repo}/compare/${fixCommit}...${head}`, "--jq", ".status"])
    if (code === 0 && ["ahead", "identical"].includes(status.trim())) return
  }
  throw new Failed(`수정 커밋 ${fixCommit} 이 PR #${p.prNumber} 의 원격 head 에 포함됐는지 확인하지 못했다. push 한 뒤 PR head 를 확인한다. 스레드는 닫지 않았다`)
}

function findPending(gh: Gh, prId: string): { id: string; comments: number; hasBody: boolean } | null {
  const reviews = call(gh, PENDING_QUERY, { pr: prId }).node?.reviews?.nodes ?? []
  const mine = reviews.find((r: Json) => r.viewerDidAuthor)
  return mine ? { id: mine.id, comments: mine.comments?.totalCount ?? 0, hasBody: Boolean(pyStrip(mine.body ?? "")) } : null
}

// 답글을 리뷰 하나로 단다. 종료 코드: 0 성공, 1 GitHub 호출 실패, 2 스레드 입력 오류, 3 사용자 확인이 필요해 멈췄다
export function replyAsReview(gh: Gh, entries: Entry[], opts: Options): number {
  let created: string | null = null
  try {
    const p = plan(gh, entries, opts)
    const pending = findPending(gh, p.prId)
    // 원래 있던 pending 리뷰의 댓글 중 이번 map 에 없는 것. 리뷰를 내면 함께 나간다
    const others = pending ? Math.max(0, pending.comments - p.skippedPending) : 0
    const submit = p.todo.length > 0 || p.skippedPending > 0
    const resolveIds = opts.fixCommit || opts.noFix ? p.unresolved : []
    // 스레드가 이미 닫혀 있어도 답글이 이 커밋으로 고쳤다고 말하므로 확인한다
    if (opts.fixCommit && (submit || resolveIds.length)) checkFixCommit(gh, p, opts.fixCommit)
    const mark = opts.dryRun ? "할 일: " : ""

    const drafts: string[] = []
    if (pending?.hasBody) drafts.push("총평 본문")
    if (others > 0) drafts.push(`다른 초안 댓글 ${others}건`)
    const draftSummary = drafts.join(", ")
    if (pending && submit && drafts.length && !opts.withPending) {
      write(2, `멈춤: 내 pending 리뷰(${pending.id})에 이번 답글과 함께 공개될 내용이 있다 (${draftSummary}). 리뷰를 내면 함께 공개된다.\n`)
      write(2, "사용자에게 확인받고, 함께 내도 되면 --with-pending 을 붙여 다시 돌린다. 아무것도 달지 않았다\n")
      return 3
    }
    if (submit) write(1, `${mark}PR #${p.prNumber} 리뷰: ${pending ? `내 pending 리뷰를 이어 쓴다(${pending.id})` : "새 pending 리뷰를 만든다"}\n`)
    if (submit && drafts.length) write(2, `알림: 내 pending 리뷰에서 다음 내용이 함께 나간다 (${draftSummary})\n`)
    for (const tid of p.skipped) write(1, `[${tid}] 같은 답글이 이미 있어 건너뛴다\n`)

    if (opts.dryRun) {
      for (const { tid } of p.todo) write(1, `${mark}[${tid}] 답글을 단다\n`)
      write(1, submit ? `${mark}리뷰를 COMMENT 로 한 번 낸다\n` : "새로 달 답글이 없어 리뷰를 내지 않는다\n")
      for (const tid of resolveIds) write(1, `${mark}[${tid}] resolve 한다\n`)
      return 0
    }

    if (submit) {
      let reviewId = pending?.id
      if (!reviewId) {
        reviewId = call(gh, ADD_REVIEW, { pr: p.prId }).addPullRequestReview?.pullRequestReview?.id
        if (!reviewId) throw new Failed("pending 리뷰를 만들지 못했다")
        created = reviewId
      }
      for (const entry of p.todo) {
        const url = call(gh, ADD_REPLY, { review: reviewId, threadId: entry.tid, body: entry.body }).addPullRequestReviewThreadReply?.comment?.url
        write(1, `[${entry.tid}] 답글을 붙였다 ${url ?? ""}\n`.replace(" \n", "\n"))
      }
      const url = call(gh, SUBMIT_REVIEW, { review: reviewId }).submitPullRequestReview?.pullRequestReview?.url
      created = null
      write(1, `리뷰를 냈다: ${url ?? reviewId}\n`)
    } else {
      write(1, "새로 달 답글이 없어 리뷰를 내지 않는다\n")
    }

    // 회신을 내는 동안 PR head 가 바뀔 수 있어 닫기 직전에 다시 확인한다.
    if (opts.fixCommit && resolveIds.length && submit) checkFixCommit(gh, p, opts.fixCommit)
    let failed = 0
    for (const tid of resolveIds) {
      try {
        const thread = call(gh, RESOLVE, { threadId: tid }).resolveReviewThread?.thread
        write(1, `${thread?.id ?? tid} resolved=${thread?.isResolved ?? false}\n`)
        if (thread?.isResolved !== true) throw new Failed("GitHub 가 닫혔다고 답하지 않았다")
      } catch (error) {
        if (!(error instanceof Failed)) throw error
        write(2, `[${tid}] resolve 실패: ${error.message}\n`)
        failed = 1
      }
    }
    if (failed) write(2, `${submit ? "답글은 모두 나갔다. " : ""}같은 명령을 다시 돌리면 단 답글은 건너뛰고 남은 스레드만 resolve 한다\n`)
    return failed
  } catch (error) {
    if (error instanceof BadInput) {
      write(2, `${error.message}\n아무것도 달지 않았다. map 을 고쳐 다시 돌린다\n`)
      return 2
    }
    if (!(error instanceof Failed)) throw error
    write(2, `${error.message}\n`)
    if (created) {
      try {
        call(gh, DELETE_REVIEW, { review: created })
        write(2, "이번에 만든 pending 리뷰를 지웠다. 같은 명령을 다시 돌리면 처음부터 단다\n")
      } catch (cleanup) {
        if (!(cleanup instanceof Failed)) throw cleanup
        write(2, `pending 리뷰(${created})를 지우지 못했다: ${cleanup.message}. 같은 명령을 다시 돌리면 그 리뷰에 이어서 단다\n`)
      }
    } else {
      write(2, "같은 명령을 다시 돌리면 이미 붙은 답글은 건너뛰고 이어서 단다\n")
    }
    return 1
  }
}
