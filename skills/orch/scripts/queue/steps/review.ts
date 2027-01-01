// 머지 전 검사와 머지 큐가 봇 리뷰가 끝나기를 기다리는 공통 경로.

import { reviewsAny } from "../../core/merge-readiness.ts"
import type { Reason, ReadinessSnapshot } from "../../core/merge-readiness.ts"
import type { TrustedReviewBot } from "../../core/auto-merge.ts"
import { autoMergeConfig, DEFAULT_GATE_REVIEW_REQUEST_AFTER_SEC, DEFAULT_REVIEW_MAX_ROUNDS } from "../../core/auto-merge.ts"
import { loadConfig } from "../../lib/config.ts"
import { acceptedHeads } from "../../lib/pr/merge-readiness.ts"
import { queuePollSeconds } from "../../lib/github/gh-budget.ts"
import { botRereviewAwaited, botReviewInProgress, declinedFindingIds, judgeTrustedBotReviews, loadBotReviewSnapshot, openedByBot, reviewCapLine, reviewRounds } from "../../lib/review/review-bot.ts"
import { requestBotReview } from "../../lib/review/review-request.ts"
import { WAIT_NOTE_SEC } from "./checks.ts"
import type { GateReason, StepContext, StepState } from "./model.ts"
import { NotReady } from "./model.ts"
import { log, nap, refuseWhenStopping, slowedPoll } from "./runtime.ts"

export const DEFAULT_MAX_WAIT = 540
export type ReviewWaitResult = { reasons: GateReason[]; notes: string[]; pending?: string; resume?: boolean }

// 머리 주석의 「봇 리뷰 대기」. 더 기다리면 풀릴 수 있는 리뷰 이유만 남았는가
// 머지 큐에서 봇이 연 PR 에 요청도 영수증도 없으면 request 다. 버전 봇 PR 처럼 작성자가 리뷰 요청을 달 주체가 없다
// rereview 의 request 는 리뷰를 요청할 주체가 없는 PR 이라 큐가 요청해야 한다는 뜻이다
type ReviewWaitStatus = { status: "wait" | "refresh" | "request" | "stop" } | { status: "rereview"; request: boolean } | { status: "cap"; rounds: number; limit: number; needsCoordinator?: true }

function reviewWaitState(state: StepState, reasons: readonly Reason[], bots: readonly TrustedReviewBot[], gate: boolean, maxRounds: number, heads: readonly string[] | undefined): ReviewWaitStatus {
  const ready = reasons.filter((r) => r.stage === "ready")
  if (!gate && reasons.some((r) => r.stage === "merge")) return { status: "stop" }
  if (ready.length === 0 || !ready.every((r) => r.kind === "review")) return { status: "stop" }
  if (ready.some((r) => r.code === "review-blocked")) return { status: "stop" }
  if (ready.some((r) => r.code === "fallback-pending")) return { status: "wait" }
  if (gate && ready.some((r) => r.code === "review-missing")) return { status: "wait" }
  const p = state.p
  const ids = state.o.declinedBot.filter((decision) => decision.pr === p.n).map((decision) => decision.finding)
  const snapshot = loadBotReviewSnapshot(state.repoDir, { host: p.apiHost, slug: `${p.owner}/${p.repo}`, number: p.n }, p.ph, ids.length > 0)
  if (!snapshot.ok) return { status: "stop" }
  const { allowed } = declinedFindingIds(snapshot.data, bots, ids)
  const counted = reviewRounds(snapshot.data, bots, maxRounds, allowed)
  if (counted.capped && counted.lastHasFindings) return { status: "cap", rounds: counted.rounds, limit: counted.limit }
  if (botRereviewAwaited(p.ph, snapshot.data, bots, allowed, maxRounds)) {
    if (gate && counted.capped) return { status: "cap", rounds: counted.rounds, limit: counted.limit, needsCoordinator: true }
    // 봇 PR 에 섞인 커밋이 앞 리뷰의 지적을 고쳤다. 루프는 봇 PR 에 재리뷰를 요청하지 않는다
    return { status: "rereview", request: heads !== undefined && !gate && openedByBot(snapshot.data) }
  }
  const judged = judgeTrustedBotReviews(p.ph, snapshot.data, bots, allowed, maxRounds)
  if (!judged.ok) {
    if (judged.pending) return { status: "wait" }
    return { status: heads && judged.unlisted && !gate && openedByBot(snapshot.data) ? "request" : "stop" }
  }
  if (bots.some((bot) => botReviewInProgress(p.ph, snapshot.data, bot))) return { status: "wait" }
  if (judged.receipts.some((note) => !heads || reviewsAny(note, heads))) return { status: "refresh" }
  return { status: !gate && openedByBot(snapshot.data) && ready.some((r) => r.code === "review-missing") ? "request" : "stop" }
}

// 머리 주석의 「봇 리뷰 대기」. 한도 안에 풀리지 않으면 pending 이유를 붙여 돌려준다
export async function waitReview<T extends ReviewWaitResult & { reasons: Reason[]; snapshot?: ReadinessSnapshot }>(
  stepContext: StepContext,
  state: StepState,
  first: T,
  read: () => Promise<T>,
  gate?: { remember: (progress: ReviewWaitResult) => void; waitLimit: string; requestReview: boolean },
): Promise<T & ReviewWaitResult> {
  const review = autoMergeConfig(loadConfig(state.repoDir)).review
  const bots = review?.trustedBots ?? []
  const maxRounds = review?.maxRounds ?? DEFAULT_REVIEW_MAX_ROUNDS
  const fallback = first.reasons.some((r) => "code" in r && r.code === "fallback-pending")
  const canRequest = !fallback && gate?.requestReview && bots.some((bot) => bot.requestComment)
  const initialRequestAt = review?.gateRequestAfterSec ?? DEFAULT_GATE_REVIEW_REQUEST_AFTER_SEC
  const limit = Math.min(Number(state.o.reviewTimeout) * 60, gate ? Infinity : DEFAULT_MAX_WAIT)
  let readiness = first
  if ((!fallback && bots.length === 0) || limit === 0) return readiness
  let waited = state.gateWait.review
  let attempt = 0
  let notes = Math.floor(waited / WAIT_NOTE_SEC)
  let requestChecked = false
  let requestError: string | undefined
  // 머지 큐가 봇이 연 PR 에 리뷰 요청을 이미 시도했는가. 한 번의 실행에서 한 번만 단다
  let botPrRequested = false
  // 상한이라 요청을 건너뛴 뒤에는 같은 실행에서 REVIEW-CAP 을 다시 내지 않는다
  let capHeld = false
  // 요청하지 않은 까닭은 바뀔 때만 한 줄 낸다. 재리뷰 대기는 같은 확인을 여러 번 한다
  let skipped: string | undefined
  const noteSkip = (n: string | number, reason: string) => {
    if (reason !== skipped) log(`REVIEW-REQUEST-SKIP #${n} ${reason}`)
    skipped = reason
  }
  const stop = async () => (attempt > 0 && readiness.reasons.some((r) => r.kind === "review") ? await read() : readiness)
  for (;;) {
    refuseWhenStopping(state.p.n)
    const heads = acceptedHeads(readiness.snapshot)
    const decided = reviewWaitState(state, readiness.reasons, bots, Boolean(gate), maxRounds, heads)
    const status = decided.status
    // 진행 표시를 따로 읽는 사이 리뷰가 끝났으면 최신 영수증으로 한 번 더 판정한다.
    if (status === "refresh") return await read()
    if (status === "cap") {
      if (!capHeld) log(reviewCapLine(state.p.n, decided.rounds, decided.limit))
      if (!decided.needsCoordinator) return await read()
      const text = `코디네이터 판단 필요: 리뷰 ${decided.rounds}/${decided.limit}회차로 상한에 닿았다. 고친 커밋의 현재 HEAD 를 확인한 영수증이 필요하다`
      const reason: Reason = { code: "review-cap", kind: "review", stage: "ready", text }
      return { ...readiness, reasons: [reason, ...readiness.reasons] }
    }
    if (status === "stop") return await stop()
    const canRequestHere = !botPrRequested && bots.some((bot) => bot.requestComment)
    if (status === "request" && !canRequestHere) return await stop()
    if (status === "request" || (decided.status === "rereview" && decided.request && canRequestHere)) {
      botPrRequested = true
      const p = state.p
      const result = requestBotReview(state.repoDir, { host: p.apiHost, slug: `${p.owner}/${p.repo}`, number: p.n }, p.ph, bots, "loop", maxRounds, { heads })
      if (result.kind === "capped") {
        log(reviewCapLine(p.n, result.rounds, result.limit))
        if (result.judgment) return await read()
        return await stop()
      }
      if (result.kind === "failed" || result.kind === "exhausted") process.stderr.write(`경고: #${p.n} ${result.reason}\n`)
      if (result.kind === "skip" || result.kind === "already" || result.kind === "quota") noteSkip(p.n, result.reason)
      // 재리뷰는 앞서 한 요청의 결과가 올 수 있어 새로 달지 않았어도 기다린다
      if (result.kind !== "posted" && (status === "request" || result.kind === "exhausted")) return await stop()
      if (result.kind === "posted") log(`BOT-REVIEW-REQUEST #${p.n} ${p.ph.slice(0, 8)}`)
    }
    if (state.mode === "quick") {
      // 이미 머지 전 명령을 낸 HEAD 면 걸린 이유를 돌려줘 보류하게 한다(gate.ts 의 holdWith). 제 차례에 다시 보면 명령이 같은 HEAD 에서 두 번 돈다
      if (state.p.commandHead === state.p.ph) return await stop()
      throw new NotReady("봇 리뷰 결과를 기다린다")
    }
    const waitingFor = status === "rereview" ? "고친 커밋의 봇 재리뷰" : "봇 리뷰"
    const waitLimit = gate && (status === "rereview" ? `${waitingFor} 대기 중이다. ${gate.waitLimit}` : gate.waitLimit)
    if (gate) gate.remember({ ...readiness, pending: waitLimit, resume: true })
    const left = stepContext.waitLeft?.() ?? Infinity
    let untilRequest = Infinity
    if (canRequest && !requestChecked) untilRequest = initialRequestAt - waited
    if (canRequest && (status === "rereview" || requestChecked)) untilRequest = 0
    if (untilRequest <= 0 && left > 0 && !capHeld) {
      const p = state.p
      const result = requestBotReview(state.repoDir, { host: p.apiHost, slug: `${p.owner}/${p.repo}`, number: p.n }, p.ph, bots, "gate", maxRounds, { heads })
      requestChecked = true
      if (result.kind === "capped") {
        log(reviewCapLine(p.n, result.rounds, result.limit))
        capHeld = true
        if (result.judgment) return await read()
        if (status === "rereview") {
          // 요청 여부를 다시 읽는 사이 상한에 닿았다. 최신 판정으로 대기를 계속할지 확인한다.
          readiness = await read()
          continue
        }
      } else {
        if (result.kind === "posted") log(`BOT-REVIEW-REQUEST #${p.n} ${p.ph.slice(0, 8)}`)
        if (result.kind === "skip" || result.kind === "already" || result.kind === "quota") noteSkip(p.n, result.reason)
        if (result.kind === "exhausted") {
          process.stderr.write(`경고: #${p.n} ${result.reason}\n`)
          return readiness
        }
        const error = result.kind === "failed" ? result.reason : undefined
        if (error && error !== requestError) process.stderr.write(`경고: #${p.n} ${error}\n`)
        requestError = error
      }
    }
    if (waited >= limit) return { ...readiness, pending: `${waitingFor}를 ${state.o.reviewTimeout}분 기다렸지만 끝나지 않았다` }
    if (left === 0) return gate ? { ...readiness, pending: waitLimit, resume: true } : readiness
    const seconds = Math.min(
      slowedPoll(stepContext, state.repoDir, queuePollSeconds(attempt++, Number(state.o.pollMinSec), Number(state.o.pollMaxSec))),
      limit - waited,
      left,
      untilRequest > 0 ? untilRequest : Infinity,
    )
    await nap(stepContext, seconds)
    waited += seconds
    state.gateWait.review = waited
    if (Math.floor(waited / WAIT_NOTE_SEC) > notes) {
      notes = Math.floor(waited / WAIT_NOTE_SEC)
      const why = readiness.reasons.find((r) => r.stage === "ready")?.text ?? ""
      log(`REVIEW-WAIT ${state.p.n} ${Math.floor(waited / 60)}분째 봇 리뷰를 기다린다(${why})`)
    }
    readiness = await read()
  }
}
