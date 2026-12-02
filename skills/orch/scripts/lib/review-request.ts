// 루프와 머지 전 검사가 같은 HEAD 를 동시에 보더라도 댓글 확인과 등록을 한 번씩 한다.
import { createHash } from 'node:crypto'
import { readFileSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import type { TrustedReviewBot } from '../core/auto-merge.ts'
import { gh } from './gh.ts'
import { oneLine } from './output.ts'
import { withOwnerLock } from './owner-lock.ts'
import { makeParent, pathOf } from './paths.ts'
import { RunDeadline } from './proc.ts'
import { botRereviewAwaited, botReviewStarted, botReviewRunning, hasCurrentBotReceipt, judgeTrustedBotReviews, loadBotReviewSnapshot } from './review-bot.ts'
import type { ReviewTarget } from './review-bot.ts'

type RequestResult =
  | { kind: 'posted' | 'already' | 'skip' }
  | { kind: 'failed'; reason: string }

export function requestBotReview(repo: string, target: ReviewTarget, head: string, bots: readonly TrustedReviewBot[],
  source: 'loop' | 'gate'): RequestResult {
  const command = bots.find((bot) => bot.requestComment)?.requestComment
  if (!command) return { kind: 'skip' }
  const key = createHash('sha256').update(`${target.host}/${target.slug}/${target.number}`).digest('hex')
  const file = join(pathOf('state', repo), 'bot-review-requests', key)
  try {
    makeParent(file, repo)
    return withOwnerLock(`${file}.lock`, () => {
      // 방금 등록한 댓글을 GitHub 조회에 아직 돌려주지 않을 때도 다른 프로세스의 재요청을 막는다.
      try {
        if (readFileSync(file, 'utf8') === head) return { kind: 'already' }
      } catch (error) {
        if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error
      }
      const snapshot = loadBotReviewSnapshot(repo, target, head)
      if (!snapshot.ok) return { kind: 'failed', reason: snapshot.wait }
      if (!snapshot.ready) return { kind: 'skip' }
      const data = snapshot.data
      const marker = `<!-- orch-bot-review-request:${head} -->`
      if (data.comments.some((comment) => comment.body.split(/\r?\n/).includes(marker))) return { kind: 'already' }
      const judged = judgeTrustedBotReviews(head, data, bots)
      const running = source === 'gate' ? botReviewStarted : botReviewRunning
      if (bots.some((bot) => hasCurrentBotReceipt(head, data, bot) || running(head, data, bot)) ||
        (judged.ok && judged.receipts.length > 0)) return { kind: 'skip' }
      // 머지 전 검사가 결과를 읽은 직후 지금 HEAD 의 지적이 달렸으면 재요청해도 풀리지 않는다
      if (source === 'gate' && !judged.ok && !botRereviewAwaited(head, data, bots)) return { kind: 'skip' }
      const done = gh(['api', '--hostname', target.host, '-X', 'POST', `repos/${target.slug}/issues/${target.number}/comments`,
        '-f', `body=${command}\n\n${marker}`], { cwd: repo, cache: false })
      if (done.code !== 0) return { kind: 'failed', reason: `리뷰 요청 댓글 등록 실패: ${oneLine(done.stderr || done.stdout)}` }
      writeFileSync(file, head)
      return { kind: 'posted' }
    })
  } catch (error) {
    if (error instanceof RunDeadline) throw error
    return { kind: 'failed', reason: oneLine(String(error)) }
  }
}
