import { reviewTrust } from "../pr/fallback-review.ts"
import { localPreflight } from "../pr/guarded-write.ts"
// 루프와 머지 전 검사가 같은 HEAD 를 동시에 보더라도 댓글 확인과 등록을 한 번씩 한다.
import { createHash } from "node:crypto"
import { DEFAULT_REVIEW_MAX_ROUNDS, type TrustedReviewBot } from "../../core/auto-merge.ts"
import { botQuotaLogins, reviewQuotaReset, reviewsAny } from "../../core/merge-readiness.ts"
import { quotaStillActive } from "../pr/merge-readiness.ts"
import { GhRateLimit, ghRateLimitOnly } from "../github/gh-call.ts"
import { github } from "../github/port.ts"
import { oneLine } from "../output.ts"
import { withOwnerLock } from "../owner-lock.ts"
import { savedText, saveText } from "../fs.ts"
import { stateFile } from "../state-layout.ts"
import { shQuote } from "../py.ts"
import { RunDeadline } from "../proc.ts"
import {
  botRereviewAwaited,
  botReviewStarted,
  botReviewRunning,
  failedBotReview,
  hasCurrentBotReceipt,
  judgeTrustedBotReviews,
  loadBotReviewSnapshot,
  REVIEW_BASELINE_PREFIX,
  REVIEW_RETRY_PREFIX,
  reviewJudgment,
  reviewRounds,
  rereviewNotNeeded,
} from "./review-bot.ts"
import type { BotReviewData, ReviewTarget } from "./review-bot.ts"

// skip 과 already 의 reason 은 요청하지 않은 까닭 한 줄이다. 명령과 머지 전 검사가 그대로 출력한다
type RequestResult =
  | { kind: "posted" }
  | { kind: "already"; reason: string }
  // receipt 는 지금 HEAD 의 봇 영수증이 있어 같은 HEAD 동안 결과가 바뀌지 않는다는 표시다. 루프가 다시 읽지 않는 데 쓴다
  | { kind: "skip"; reason: string; receipt?: true }
  | { kind: "failed" | "exhausted"; reason: string }
  | { kind: "capped"; rounds: number; limit: number; judgment: boolean }
  // 봇이 지금 HEAD 에 사용 한도 댓글만 남겼다. at 은 그 댓글의 시각, reset 은 댓글에 적힌 해제 시각(없으면 null)이다.
  // 루프는 그 시각이나 기본 간격까지 요청을 멈춘다
  | { kind: "quota"; login: string; at: string; reset: string | null; reason: string }

export const REVIEW_RESUME_PREFIX = "<!-- orch-bot-review-resume:"

// 한도 댓글에 해제 시각이 없을 때 요청을 멈추는 기본 간격
export const QUOTA_DEFAULT_PAUSE_MS = 60 * 60_000

// 한도 댓글에 적힌 해제 시각을 읽을 수 있는가. 댓글 시각을 지금으로 놓고 본다
export function quotaResetKnown(at: string, reset: string | null): boolean {
  return reset !== null && quotaStillActive(reset, at, Date.parse(at))
}

// 한도 댓글 뒤로 요청을 멈춰야 하는가. 해제 시각을 읽을 수 있으면 그 시각까지, 없으면 댓글에서 기본 간격까지다.
// 멈춘 시간이 지났는데 한도 댓글이 아직 마지막 글이면 다시 요청해도 된다(루프와 머지 전 검사가 같은 판정을 쓴다)
export function quotaPaused(at: string, reset: string | null, now: number): boolean {
  const stamp = Date.parse(at)
  if (!Number.isFinite(stamp) || now <= stamp) return true
  return quotaResetKnown(at, reset) ? quotaStillActive(reset as string, at, now) : now < stamp + QUOTA_DEFAULT_PAUSE_MS
}

// 수동 명령의 회차 계산도 자동 요청과 같은 봇만 보아야 한다.
export function ordinaryReviewBots(bots: readonly TrustedReviewBot[]): readonly TrustedReviewBot[] {
  if (!reviewTrust()) return bots
  return bots.filter((candidate) => candidate.login.replace(/\[bot\]$/, "") !== "chatgpt-codex-connector" && !/^@codex\s+review\b/i.test(candidate.requestComment?.trim() ?? ""))
}

// options.now 는 판정에 쓸 시각(밀리초)이다. 없으면 지금이다.
// options.heads 는 리뷰로 인정하는 커밋이다(core/merge-readiness.ts 의 ForeignCommits). 있으면 그 밖의 커밋을 확인한 영수증은 없는 것으로 보고 요청한다
export function requestBotReview(
  repo: string,
  target: ReviewTarget,
  head: string,
  bots: readonly TrustedReviewBot[],
  source: "loop" | "gate",
  maxRounds = DEFAULT_REVIEW_MAX_ROUNDS,
  options: { now?: number; heads?: readonly string[] } = {},
): RequestResult {
  const linked = Boolean(reviewTrust())
  bots = ordinaryReviewBots(bots)
  const bot = bots.find((candidate) => candidate.requestComment)
  if (!bot) return { kind: "skip", reason: "요청 댓글(request_comment)을 설정한 믿는 봇이 없다" }
  const suffix = linked ? "/" + bot.login + "/" + bot.requestComment : ""
  const key = createHash("sha256")
    .update(`${target.host}/${target.slug}/${target.number}` + suffix)
    .digest("hex")
  // 줄의 모양은 bot-review-requests.schema.ts 가 정의한다
  const file = stateFile(repo, "bot-review-requests", key)
  try {
    return withOwnerLock(file.beside(".lock"), () => {
      const local = savedText(file)?.split("\n") ?? []
      const snapshot = loadBotReviewSnapshot(repo, target, head)
      if (!snapshot.ok) return { kind: "failed", reason: snapshot.wait }
      if (!snapshot.open) return { kind: "skip", reason: "PR 이 열려 있지 않다" }
      const data = snapshot.data
      const marker = `<!-- orch-bot-review-request:${head} -->`
      const requests = data.comments.filter((comment) => {
        const lines = comment.body.split(/\r?\n/)
        return (!linked || lines[0].trim() === bot.requestComment) && lines.includes(marker)
      })
      const failure = failedBotReview(head, data, bot)
      const retryLine = `${REVIEW_RETRY_PREFIX}${failure?.fingerprint} -->`
      const baselineLine = `${REVIEW_BASELINE_PREFIX}${failure?.fingerprint} -->`
      // 로컬 기록은 댓글 조회가 늦을 때 쓰고, 댓글 표지는 다른 워크트리나 재시작 뒤에도 시도 횟수를 보존한다.
      const markers = requests.flatMap((comment) => comment.body.split(/\r?\n/))
      if (local[0] === head) markers.push(...local.slice(1))
      const retry = markers.find((line) => line.startsWith(REVIEW_RETRY_PREFIX))
      const requested = local[0] === head || requests.length > 0
      const judged = judgeTrustedBotReviews(head, data, bots, undefined, maxRounds)
      if (bots.some((candidate) => hasCurrentBotReceipt(head, data, candidate))) return { kind: "skip", reason: `지금 HEAD ${head.slice(0, 8)} 의 봇 영수증이 이미 있다`, receipt: true }
      // 한도 댓글이 마지막 글이면 재요청은 같은 한도 댓글만 부른다. 멈추는 시간과 알림은 부른 쪽이 정한다
      const quotaComment = botQuotaLogins(data, [bot], head).includes(bot.login)
        ? data.comments
            .filter((comment) => comment.author?.__typename === "Bot" && comment.author.login.toLowerCase() === bot.login)
            .sort((a, b) => Date.parse(a.createdAt) - Date.parse(b.createdAt))
            .at(-1)
        : undefined
      const quotaReset = quotaComment ? reviewQuotaReset(quotaComment.body) : null
      if (quotaComment && quotaPaused(quotaComment.createdAt, quotaReset, options.now ?? Date.now())) {
        return {
          kind: "quota",
          login: bot.login,
          at: quotaComment.createdAt,
          reset: quotaReset,
          reason: `${bot.login} 봇이 사용 한도라 리뷰하지 못한다. 한도가 풀릴 때까지 요청을 멈춘다`,
        }
      }
      if (requested && !quotaComment && (!failure || retry === retryLine || markers.includes(baselineLine))) return { kind: "already", reason: `지금 HEAD ${head.slice(0, 8)} 에 이미 요청했다` }
      if (quotaComment) {
        const capped = reviewRounds(data, bots, maxRounds)
        if (capped.capped) return { kind: "capped", rounds: capped.rounds, limit: capped.limit, judgment: reviewJudgment(capped) !== null }
        const resumeLine = `${REVIEW_RESUME_PREFIX}${quotaComment.createdAt} -->`
        // 댓글 조회가 늦어도 같은 한도 댓글에는 재개 요청을 한 번만 올린다
        if (local[0] === head && local.includes(resumeLine)) return { kind: "already", reason: "한도 해제 뒤 이미 다시 요청했다" }
        const body = [bot.requestComment, "", marker, resumeLine].join("\n")
        localPreflight({ kind: "comment", cwd: repo, repo: target, number: Number(target.number), oid: head })
        const done = github().pulls.comment(target, target.number, body, { cwd: repo })
        if (!done.ok) return { kind: "failed", reason: `리뷰 요청 댓글 등록 실패: ${oneLine(done.failure.stderr || done.failure.stdout)}` }
        saveText(file, `${head}\n${resumeLine}`)
        return { kind: "posted" }
      }
      const started = (candidate: TrustedReviewBot) => (source === "gate" && !requested ? botReviewStarted(head, data, candidate, maxRounds) : botReviewRunning(head, data, candidate))
      if (bots.some(started)) return { kind: "skip", reason: "봇이 지금 HEAD 를 리뷰하고 있다" }
      if (retry) {
        return { kind: "exhausted", reason: `${bot.login} 봇의 현재 커밋 리뷰가 재요청 뒤에도 실행에 실패했다` }
      }
      if (requested && failure && requests.length > 0 && requests.every((comment) => failure.at < comment.createdAt)) {
        return { kind: "already", reason: "실행 실패 뒤 이미 다시 요청했다" }
      }
      const { heads } = options
      if (judged.ok && judged.receipts.some((note) => !heads || reviewsAny(note, heads))) return { kind: "skip", reason: "앞 커밋의 봇 리뷰에 차단 지적이 없어 그 영수증을 인정한다" }
      const counted = reviewRounds(data, bots, maxRounds)
      // 머지 전 검사가 결과를 읽은 직후 지금 HEAD 의 지적이 달렸으면 재요청해도 풀리지 않는다.
      // 상한에 닿은 경우는 건너뛰지 않고 아래에서 capped 로 돌린다.
      if (source === "gate" && !judged.ok && !botRereviewAwaited(head, data, bots, undefined, maxRounds) && !counted.capped) {
        return { kind: "skip", reason: "지금 HEAD 에 막는 지적이 달려 있어 재요청해도 풀리지 않는다. 지적을 고쳐 push 한다" }
      }
      if (counted.capped) return { kind: "capped", rounds: counted.rounds, limit: counted.limit, judgment: reviewJudgment(counted) !== null }
      // 앞 영수증으로 처리한 지적과 재리뷰 대상이 아닌 지적은 요청에서 뺀다.
      if (!heads && rereviewNotNeeded(data, bots)) return { kind: "skip", reason: "앞 영수증 뒤로 다시 확인할 지적이 없다" }
      const detail = requested ? retryLine : failure ? baselineLine : undefined
      const body = [bot.requestComment, "", marker, ...(detail ? [detail] : [])].join("\n")
      localPreflight({ kind: "comment", cwd: repo, repo: target, number: Number(target.number), oid: head })
      const done = github().pulls.comment(target, target.number, body, { cwd: repo })
      if (!done.ok) return { kind: "failed", reason: `리뷰 요청 댓글 등록 실패: ${oneLine(done.failure.stderr || done.failure.stdout)}` }
      saveText(file, detail ? `${head}\n${detail}` : head)
      return { kind: "posted" }
    })
  } catch (error) {
    if (error instanceof RunDeadline) throw error
    // 머지 큐는 한도가 풀리기를 기다린 뒤 다시 판정한다. 머지 전 검사는 지금처럼 실패로 적고 리뷰 대기를 이어 간다
    if (error instanceof GhRateLimit && ghRateLimitOnly()) throw error
    return { kind: "failed", reason: oneLine(String(error)) }
  }
}

// 설정을 넣을 수 있는 리뷰 봇의 값. 영수증 표지와 커밋 줄은 실제 PR 의 봇 댓글에서 확인했다(fos-assistant, fos-skills 2026-12-14)
const KNOWN_BOTS: Record<string, { receipt_marker: string; reviewed_commit: string; request_comment: string }> = {
  "chatgpt-codex-connector[bot]": {
    receipt_marker: "<!-- codex-review-receipt:v1 -->",
    reviewed_commit: "^\\*\\*Reviewed commit:\\*\\* `([0-9a-fA-F]{7,40})`[ \\t]*\\r?$",
    request_comment: "@codex review",
  },
}

// 리뷰나 댓글을 남긴 봇 계정. 설정 꼴(`<이름>[bot]`)로 내고, 처음 나온 순서이며 중복은 뺀다.
// GraphQL 은 봇 login 에서 [bot] 을 빼고 계정 종류(__typename)를 따로 준다
export function reviewedBots(data: BotReviewData): string[] {
  const logins: string[] = []
  for (const { author } of [...data.reviews, ...data.comments]) {
    if (author?.__typename !== "Bot") continue
    const login = `${author.login.toLowerCase().replace(/\[bot\]$/, "")}[bot]`
    if (!logins.includes(login)) logins.push(login)
  }
  return logins
}

// 믿는 봇 설정이 없을 때 낼 안내 줄. 리뷰한 봇을 보이고, 값을 아는 봇이면 코디네이터가 넣을 명령을 준다
export function autoReviewHintLines(found: { ok: true; logins: string[] } | { ok: false; error: string }): string[] {
  if (!found.ok) return [`이 PR 에 리뷰한 봇을 읽지 못했다: ${found.error}`]
  if (found.logins.length === 0) return ["이 PR 에 리뷰나 댓글을 남긴 봇이 아직 없다. 봇 리뷰가 달린 뒤 다시 실행하면 넣을 설정을 안내한다"]
  const lines = [`이 PR 에 리뷰나 댓글을 남긴 봇: ${found.logins.join(", ")}`]
  const known = found.logins.filter((login) => KNOWN_BOTS[login])
  if (known.length > 0) {
    const value = JSON.stringify({ trusted_bots: known.map((login) => ({ login, ...KNOWN_BOTS[login] })) })
    lines.push(`코디네이터가 넣을 설정: orch config set queue.auto_review ${shQuote(value)} --json`)
  }
  const unknown = found.logins.filter((login) => !KNOWN_BOTS[login])
  if (unknown.length > 0) {
    lines.push(`${unknown.join(", ")} 는 넣을 값을 모른다. 영수증 표지와 커밋 줄은 orch config show --all queue.auto_review 의 예를 보고 정한다`)
  }
  return lines
}

// 지금 HEAD 의 리뷰 기록을 읽어 안내 줄을 낸다. 머지 전 검사와 review-request 가 설정이 없을 때 부른다
export function autoReviewHint(repo: string, target: ReviewTarget, head: string): string[] {
  const snapshot = loadBotReviewSnapshot(repo, target, head)
  return autoReviewHintLines(snapshot.ok ? { ok: true, logins: reviewedBots(snapshot.data) } : { ok: false, error: snapshot.wait })
}
