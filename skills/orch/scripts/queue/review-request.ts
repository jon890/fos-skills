// 사용법: orch queue review-request <PR> [--repo DIR]
//
// 믿는 봇 리뷰의 재요청을 한 번 부른다. 회차는 영수증이 가리키는 서로 다른 커밋 수다(lib/review/review-bot.ts 의 reviewRounds).
// 상한은 queue.auto_review.max_rounds 이고 기본 5 이며 첫 리뷰를 포함한다.
// 상한에 닿으면 요청하지 않고 REVIEW-CAP #<PR> <회차>/<상한> 을 낸다.
// 회차가 상한을 넘으면 지적 여부와 관계없이 사람 판단 필요 줄을 내고 종료 코드 1 이다.
// 상한과 같고 마지막 회차에 새 지적이 있으면 종료 코드 1 이다. 없으면 종료 코드 0 이다.
// queue.auto_review.on_cap 이 coordinator 면 그 새 지적은 사람 판단 필요 대신 coordinatorCapState 의 안내를 내고,
// 지금 HEAD 의 코디네이터 확인 댓글이 있으면 종료 코드 0 이다.
// 상한 전이고 request_comment 가 있으면 루프와 같은 요청을 단다.
// queue.auto_review.skip_authors 의 봇 PR 에 다른 커밋이 섞였으면 머지 큐처럼 그 커밋까지 확인한 영수증만 인정한다. 앞 커밋의 깨끗한 영수증이 있어도 요청한다.
// 요청하지 않으면 `요청하지 않는다: <까닭>` 이나 `이미 요청했다: <까닭>` 한 줄을 낸다(lib/review/review-request.ts 의 reason).
// 믿는 봇이 없거나 설정이 잘못되면 종료 코드 2 다. 믿는 봇이 없으면 이 PR 에 리뷰한 봇과 코디네이터가 넣을 설정 명령도 낸다.
// 조회가 실패하면 종료 코드 1 이다.

import { parseArgs } from "node:util"
import { autoMergeConfig, DEFAULT_REVIEW_MAX_ROUNDS } from "../core/auto-merge.ts"
import { expandArgs } from "../lib/args.ts"
import { ConfigError, loadConfig } from "../lib/config.ts"
import { apiTarget } from "../lib/github/gh.ts"
import { failureText, github } from "../lib/github/port.ts"
import { mainCheckout, repoArgProblem } from "../lib/git.ts"
import { oneLine } from "../lib/output.ts"
import { readAcceptedHeads } from "../lib/pr/merge-readiness.ts"
import { renderHelp, usageLine } from "../lib/help/format.ts"
import { withNext } from "../lib/help/next.ts"
import { REVIEW_REQUEST } from "../lib/help/queue.ts"
import { coordinatorCapState, loadBotReviewSnapshot, repoWriter, reviewCapLine, reviewJudgment, reviewRounds } from "../lib/review/review-bot.ts"
import type { ReviewRounds } from "../lib/review/review-bot.ts"
import { autoReviewHint, ordinaryReviewBots, requestBotReview } from "../lib/review/review-request.ts"

const USAGE = usageLine(REVIEW_REQUEST)

function judgmentLine(rounds: number, limit: number, needed: boolean): string | null {
  if (!needed) return null
  const counted: ReviewRounds = { rounds, limit, commits: [], capped: true, lastCommit: null, lastHasFindings: true }
  return reviewJudgment(counted)
}

function request(repo: string, pr: string): number {
  const review = autoMergeConfig(loadConfig(repo)).review
  const bots = ordinaryReviewBots(review?.trustedBots ?? [])
  const viewed = github().pulls.viewJson(pr, review?.skipAuthors?.length ? "headRefOid,url,headRefName,baseRefName,isDraft" : "headRefOid,url", { cwd: repo })
  if (!viewed.ok) {
    console.error(failureText(viewed.failure))
    return 1
  }
  const data = viewed.value as { headRefOid?: unknown; url?: unknown; headRefName?: unknown; baseRefName?: unknown; isDraft?: unknown }
  const head = typeof data.headRefOid === "string" ? data.headRefOid.toLowerCase() : ""
  const url = typeof data.url === "string" ? data.url : ""
  if (!/^[0-9a-f]{40}$/.test(head)) {
    console.error("PR HEAD 를 읽지 못했다")
    return 1
  }
  const located = apiTarget(url)
  if (!located) {
    console.error("PR URL 에서 저장소를 읽지 못했다")
    return 1
  }
  const target = { ...located, number: pr }
  if (review?.trustedBots?.length && !bots.length) {
    console.log("대체 리뷰는 게시 워크플로에서만 요청한다")
    return 0
  }
  if (!review || bots.length === 0) {
    console.error("믿는 리뷰 봇이 없다: queue.auto_review.trusted_bots 가 비어 있어 요청할 봇을 모른다. 다음: 아래 안내대로 코디네이터가 설정한다")
    for (const line of autoReviewHint(repo, target, head)) console.error(line)
    return 2
  }
  const snapshot = loadBotReviewSnapshot(repo, target, head)
  if (!snapshot.ok) {
    console.error(withNext(snapshot.wait, "잠시 뒤 다시 실행한다"))
    return 1
  }
  const maxRounds = review.maxRounds ?? DEFAULT_REVIEW_MAX_ROUNDS
  const counted = reviewRounds(snapshot.data, bots, maxRounds)
  const reportCap = (rounds: number, limit: number, judgment: string | null): number => {
    console.log(reviewCapLine(pr, rounds, limit))
    if (!judgment) return 0
    console.log(judgment)
    return 1
  }
  if (counted.capped) {
    const cap = review.onCap === "coordinator" ? coordinatorCapState(head, snapshot.data, bots, counted, pr, repoWriter(repo, target)) : { kind: "none" as const }
    if (cap.kind === "wait") return reportCap(counted.rounds, counted.limit, cap.wait)
    return reportCap(counted.rounds, counted.limit, cap.kind === "confirmed" ? null : reviewJudgment(counted))
  }
  if (!bots.some((bot) => bot.requestComment)) {
    console.log(`리뷰 ${counted.rounds}/${counted.limit}회차라 요청할 수 있지만 request_comment 가 없다. 다음: 코디네이터가 queue.auto_review 의 request_comment 를 설정한다`)
    return 0
  }
  let heads: string[] | undefined
  if (review.skipAuthors?.length) {
    const accepted = readAcceptedHeads({ repo, ...located, number: Number(pr), head, branch: String(data.headRefName ?? ""), base: String(data.baseRefName ?? ""), draft: data.isDraft === true })
    if (!accepted.ok) {
      console.error(withNext(accepted.error, "잠시 뒤 다시 실행한다"))
      return 1
    }
    heads = accepted.heads
  }
  const result = requestBotReview(repo, target, head, bots, "loop", maxRounds, { heads })
  if (result.kind === "capped") return reportCap(result.rounds, result.limit, judgmentLine(result.rounds, result.limit, result.judgment))
  if (result.kind === "posted") {
    console.log(`BOT-REVIEW-REQUEST #${pr} ${head.slice(0, 8)}`)
    return 0
  }
  if (result.kind === "failed" || result.kind === "exhausted") {
    console.error(result.reason)
    return 1
  }
  console.log(`${result.kind === "already" ? "이미 요청했다" : "요청하지 않는다"}: ${result.reason}`)
  return 0
}

export function main(argv: string[]): number {
  const options = { repo: { type: "string" }, help: { type: "boolean", short: "h" } } as const
  let positionals: string[]
  let repoArg: string
  try {
    const parsed = parseArgs({ args: expandArgs(argv, options), options, allowPositionals: true, strict: true })
    if (parsed.values.help) {
      console.log(renderHelp(REVIEW_REQUEST))
      return 0
    }
    positionals = parsed.positionals
    if (positionals.length !== 1 || !/^\d+$/.test(positionals[0])) {
      console.error(USAGE)
      return 2
    }
    repoArg = parsed.values.repo ?? process.cwd()
  } catch (error) {
    console.error(oneLine((error as Error).message))
    console.error(USAGE)
    return 2
  }
  const problem = repoArgProblem(repoArg)
  if (problem) {
    console.error(problem)
    return 2
  }
  try {
    return request(mainCheckout(repoArg), positionals[0])
  } catch (error) {
    if (error instanceof ConfigError) {
      console.error(error.message)
      return 2
    }
    console.error(oneLine(error instanceof Error ? error.message : String(error)))
    return 1
  }
}

if (import.meta.main) process.exitCode = main(process.argv.slice(2))
