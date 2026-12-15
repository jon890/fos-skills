// 현재 HEAD 를 처음 본 시각을 기록한다. 주기가 지나면 GitHub 에서 HEAD 와 봇 상태를 새로 확인한다.
// 봇의 마지막 리뷰를 지금 HEAD 에도 인정하면 다시 요청하지 않는다. P0·P1 을 고친 push 에만 재리뷰를 부르고, P2 이하만 고친 push 는
// 다시 요청하지 않는다. 첫 리뷰 한 번으로 끝내는 PR(문서만 바꾼 PR, loop none 지시서. lib/review/review-once.ts)도 같다.
// 요청 뒤에도 봇이 실행에 실패했는지 주기마다 다시 확인한다.
import { readFileSync, renameSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { DEFAULT_REVIEW_MAX_ROUNDS, DEFAULT_REVIEW_REQUEST_AFTER_SEC } from '../../core/auto-merge.ts'
import { reviewCapLine } from '../../lib/review/review-bot.ts'
import { withOwnerLock } from '../../lib/owner-lock.ts'
import { makeParent, pathOf } from '../../lib/paths.ts'
import { requestBotReview } from '../../lib/review/review-request.ts'
import type { StepContext, StepResult, StepState } from './context.ts'
import { reporter } from './errors.ts'
import { log, oneLine } from './shared.ts'

type Observation = { head: string; since: number }

function readObservations(file: string): Record<string, Observation> {
  try {
    return JSON.parse(readFileSync(file, 'utf8'))
  } catch (e) {
    if ((e as NodeJS.ErrnoException).code === 'ENOENT') return {}
    throw e
  }
}

export function requestMissingBotReviews(ctx: StepContext, state: StepState, now = Date.now()): StepResult {
  const { prs } = state
  const review = ctx.autoMerge.review
  const bots = review?.trustedBots
  const command = bots?.find((bot) => bot.requestComment)?.requestComment
  if (!prs.ok || !bots || !command) return {}
  const delay = (review.requestAfterSec ?? DEFAULT_REVIEW_REQUEST_AFTER_SEC) * 1000
  const { report, errors } = reporter(ctx)
  const file = join(pathOf('state', ctx.repo), 'review-requests.json')
  const failures: string[] = []
  try {
    makeParent(file, ctx.repo)
    withOwnerLock(`${file}.lock`, () => {
      const records = readObservations(file)
      const open = new Set(prs.mine.map((pr) => String(pr.number)))
      for (const number of Object.keys(records)) if (!open.has(number)) delete records[number]
      for (const pr of prs.mine) {
        const previous = records[pr.number]
        if (!/^[0-9a-f]{40}$/.test(pr.head)) continue
        if (pr.draft || previous?.head !== pr.head) {
          records[pr.number] = { head: pr.head, since: now }
          continue
        }
        if (now - previous.since < delay) continue

        const result = requestBotReview(ctx.repo, pr, pr.head, bots, 'loop', review.maxRounds ?? DEFAULT_REVIEW_MAX_ROUNDS)
        if (result.kind === 'failed' || result.kind === 'exhausted') {
          failures.push(`#${pr.number} ${result.reason}`)
          continue
        }
        previous.since = now
        if (result.kind === 'posted') log(`BOT-REVIEW-REQUEST #${pr.number} ${pr.head.slice(0, 8)}`)
        if (result.kind === 'capped') log(reviewCapLine(pr.number, result.rounds, result.limit))
      }
      writeFileSync(`${file}.tmp`, `${JSON.stringify(records, null, 2)}\n`)
      renameSync(`${file}.tmp`, file)
    })
  } catch (e) {
    failures.push(oneLine(e))
  }
  report('review-request', failures.join(' | ') || null)
  return { errors }
}
