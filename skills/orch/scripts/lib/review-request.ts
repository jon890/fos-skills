// 루프와 머지 전 검사가 같은 HEAD 를 동시에 보더라도 댓글 확인과 등록을 한 번씩 한다.
import { createHash } from 'node:crypto'
import { readFileSync, renameSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { DEFAULT_REVIEW_MAX_ROUNDS, type TrustedReviewBot } from '../core/auto-merge.ts'
import { gh } from './gh.ts'
import { oneLine } from './output.ts'
import { withOwnerLock } from './owner-lock.ts'
import { makeParent, pathOf } from './paths.ts'
import { RunDeadline } from './proc.ts'
import { botRereviewAwaited, botReviewStarted, botReviewRunning, failedBotReview, hasCurrentBotReceipt, judgeTrustedBotReviews, loadBotReviewSnapshot, REVIEW_BASELINE_PREFIX, REVIEW_RETRY_PREFIX, reviewJudgment, reviewRounds, rereviewNotNeeded } from './review-bot.ts'
import type { ReviewTarget } from './review-bot.ts'

type RequestResult =
  | { kind: 'posted' | 'already' | 'skip' }
  | { kind: 'failed' | 'exhausted'; reason: string }
  | { kind: 'capped'; rounds: number; limit: number; judgment: boolean }

export function requestBotReview(repo: string, target: ReviewTarget, head: string, bots: readonly TrustedReviewBot[],
  source: 'loop' | 'gate', maxRounds = DEFAULT_REVIEW_MAX_ROUNDS): RequestResult {
  const bot = bots.find((candidate) => candidate.requestComment)
  if (!bot) return { kind: 'skip' }
  const key = createHash('sha256').update(`${target.host}/${target.slug}/${target.number}`).digest('hex')
  const file = join(pathOf('state', repo), 'bot-review-requests', key)
  try {
    makeParent(file, repo)
    return withOwnerLock(`${file}.lock`, () => {
      let local: string[] = []
      try {
        local = readFileSync(file, 'utf8').split('\n')
      } catch (error) {
        if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error
      }
      const snapshot = loadBotReviewSnapshot(repo, target, head)
      if (!snapshot.ok) return { kind: 'failed', reason: snapshot.wait }
      if (!snapshot.ready) return { kind: 'skip' }
      const data = snapshot.data
      const marker = `<!-- orch-bot-review-request:${head} -->`
      const requests = data.comments.filter((comment) => comment.body.split(/\r?\n/).includes(marker))
      const failure = failedBotReview(head, data, bot)
      const retryLine = `${REVIEW_RETRY_PREFIX}${failure?.fingerprint} -->`
      const baselineLine = `${REVIEW_BASELINE_PREFIX}${failure?.fingerprint} -->`
      // 로컬 기록은 댓글 조회가 늦을 때 쓰고, 댓글 표지는 다른 워크트리나 재시작 뒤에도 시도 횟수를 보존한다.
      const markers = requests.flatMap((comment) => comment.body.split(/\r?\n/))
      if (local[0] === head) markers.push(...local.slice(1))
      const retry = markers.find((line) => line.startsWith(REVIEW_RETRY_PREFIX))
      const requested = local[0] === head || requests.length > 0
      const judged = judgeTrustedBotReviews(head, data, bots, undefined, maxRounds)
      if (bots.some((candidate) => hasCurrentBotReceipt(head, data, candidate))) return { kind: 'skip' }
      if (requested && (!failure || retry === retryLine || markers.includes(baselineLine))) return { kind: 'already' }
      const started = (candidate: TrustedReviewBot) => source === 'gate' && !requested
        ? botReviewStarted(head, data, candidate, maxRounds)
        : botReviewRunning(head, data, candidate)
      if (bots.some(started)) return { kind: 'skip' }
      if (retry) {
        return { kind: 'exhausted', reason: `${bot.login} 봇의 현재 커밋 리뷰가 재요청 뒤에도 실행에 실패했다` }
      }
      if (requested && failure && requests.length > 0 && requests.every((comment) => failure.at < comment.createdAt)) {
        return { kind: 'already' }
      }
      if (judged.ok && judged.receipts.length > 0) return { kind: 'skip' }
      const counted = reviewRounds(data, bots, maxRounds)
      // 머지 전 검사가 결과를 읽은 직후 지금 HEAD 의 지적이 달렸으면 재요청해도 풀리지 않는다.
      // 상한에 닿은 경우는 건너뛰지 않고 아래에서 capped 로 돌린다.
      if (source === 'gate' && !judged.ok && !botRereviewAwaited(head, data, bots, undefined, maxRounds) && !counted.capped) return { kind: 'skip' }
      if (counted.capped) return { kind: 'capped', rounds: counted.rounds, limit: counted.limit, judgment: reviewJudgment(counted) !== null }
      // P2 이하만 고친 push 와 첫 리뷰 한 번으로 끝내는 PR 은 재리뷰를 요청하지 않는다. 미해결 스레드는 worker 가 회신하고 닫으면 앞 영수증으로 넘어간다
      if (rereviewNotNeeded(data, bots)) return { kind: 'skip' }
      const detail = requested ? retryLine : failure ? baselineLine : undefined
      const body = [bot.requestComment, '', marker, ...(detail ? [detail] : [])].join('\n')
      const done = gh(['api', '--hostname', target.host, '-X', 'POST', `repos/${target.slug}/issues/${target.number}/comments`,
        '-f', `body=${body}`], { cwd: repo, cache: false })
      if (done.code !== 0) return { kind: 'failed', reason: `리뷰 요청 댓글 등록 실패: ${oneLine(done.stderr || done.stdout)}` }
      writeFileSync(`${file}.tmp`, detail ? `${head}\n${detail}` : head)
      renameSync(`${file}.tmp`, file)
      return { kind: 'posted' }
    })
  } catch (error) {
    if (error instanceof RunDeadline) throw error
    return { kind: 'failed', reason: oneLine(String(error)) }
  }
}
