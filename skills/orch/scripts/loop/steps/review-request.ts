// 현재 HEAD 를 처음 본 시각을 기록한다. 주기가 지나면 GitHub 에서 HEAD 와 봇 상태를 새로 확인한다.
// 봇의 마지막 리뷰를 지금 HEAD 에도 인정하면 다시 요청하지 않는다. P0·P1 을 고친 push 에만 재리뷰를 부르고, P2 이하만 고친 push 는
// 다시 요청하지 않는다. 첫 리뷰 한 번으로 끝내는 PR(문서만 바꾼 PR, loop none 지시서. lib/review/review-once.ts)도 같다.
// 요청 뒤에도 봇이 실행에 실패했는지 다시 확인하되, 이미 요청한 HEAD 는 간격을 늘려 읽는다(nextRecheck).
// 지금 HEAD 의 봇 영수증을 본 뒤로는 같은 HEAD 동안 다시 읽지 않는다. HEAD 가 바뀌면 처음부터 기다린다.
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

// since 는 HEAD 를 처음 본 시각이거나 마지막으로 확인한 시각이다. next 가 있으면 since 대신 그 시각부터 다시 읽는다.
// last 는 마지막 확인 결과의 종류다. receipt 면 같은 HEAD 동안 다시 읽지 않고, requested 면 다음 간격을 늘린다
export type Observation = { head: string; since: number; next?: number; last?: 'receipt' | 'requested' }

// 이미 요청한 HEAD 를 다시 읽는 간격의 상한. 봇 실행 실패를 늦어도 이만큼 안에 알아챈다
export const RECHECK_MAX_MS = 30 * 60_000

export function recheckDue(record: Observation, now: number, delay: number): boolean {
  if (record.last === 'receipt') return false
  return now >= (record.next ?? record.since + delay)
}

// 확인 결과에 따라 같은 HEAD 를 다음에 읽을 시각을 정한다. 실패와 상한 초과는 이 함수를 거치지 않고 다음 주기에 바로 다시 읽는다.
// receipt: 같은 HEAD 동안 다시 읽지 않는다. requested: 주기의 2배부터 확인할 때마다 2배씩 늘리고 RECHECK_MAX_MS 에서 멈춘다. other: 주기를 그대로 쓴다
export function nextRecheck(record: Observation, kind: 'receipt' | 'requested' | 'other', now: number, delay: number): Observation {
  if (kind === 'receipt') return { head: record.head, since: now, last: 'receipt' }
  if (kind === 'other') return { head: record.head, since: now }
  const gap = record.last === 'requested' && record.next !== undefined ? record.next - record.since : delay
  return { head: record.head, since: now, next: now + Math.max(delay, Math.min(gap * 2, RECHECK_MAX_MS)), last: 'requested' }
}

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
        if (!recheckDue(previous, now, delay)) continue

        const result = requestBotReview(ctx.repo, pr, pr.head, bots, 'loop', review.maxRounds ?? DEFAULT_REVIEW_MAX_ROUNDS)
        if (result.kind === 'failed' || result.kind === 'exhausted') {
          failures.push(`#${pr.number} ${result.reason}`)
          continue
        }
        const kind = result.kind === 'skip' && result.receipt ? 'receipt' : result.kind === 'already' ? 'requested' : 'other'
        records[pr.number] = nextRecheck(previous, kind, now, delay)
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
