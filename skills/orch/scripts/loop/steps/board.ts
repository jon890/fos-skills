// 보드 동기화(틱 3, 워크트리 정리 전): 보드 파일(lib/board/board-file.ts 의 boardPath)이 없으면 건너뛴다. 있으면 열린 PR 목록과 --repo 를 board-sync 에 준다.
// worker_done 과 이미 읽은 Orca 행에서 끝남을 모아 --worker-ends 로, 끊김 줄의 되살림을 --worker-revivals 로 넘긴다.
// 줄의 PR 이 머지된 뒤 process_exited 로 끝난 dispatch(core/board-workers.ts 의 exitedAfterMerge)는 두 쪽 모두 done 으로 넘긴다.
// 성공한 worker_done 의 끝낸 단계(`steps=2,3`)와 PR 없는 지시서인지를 --worker-steps 로 넘긴다. board-sync 가 그 dispatch 의 항목 단계를 끝낸다.
//     결정이 남았을 때의 알림은 decisions.ts 가 맡는다.
// board-sync 가 0 으로 끝나면 못 맞춘 머지 알림 뒤에 자동 반영 알림(lib/board/board-auto-notice.ts 의 BOARD-AUTO)을 주 Run 에 보낸다.

import { notifyUnmatched } from '../../lib/board/board-unmatched.ts'
import { notifyAuto } from '../../lib/board/board-auto-notice.ts'
import { scriptPath } from '../../lib/commands.ts'
import { isFile } from '../../lib/fs.ts'
import { boardPath } from '../../lib/board/board-file.ts'
import { runAsync, scriptCommand } from '../../lib/proc.ts'
import { context, doneSteps, prDecisionOf, payload } from '../../lib/spec/completion.ts'
import { readFileSync } from 'node:fs'
import { boardItemOfDispatch, reviewPrOfDispatch, reviewPrOfItem, reviewPrsByItem, reviewOriginsByItem, isReviewItem } from '../../lib/review/review.ts'
import { launchHistory } from '../../lib/launch/launch-history.ts'
import { readBoard } from '../../lib/board/board.ts'
import type { StepContext, StepResult, StepState } from './context.ts'
import { reporter } from './errors.ts'
import { oneLine, relay, rowsOf, SWEEP_TIMEOUT_MS } from './shared.ts'
import { exitedAfterMerge, lostDispatches, rowsReviewPr, workingDispatches, workerEnds, workerRevivals } from '../../core/board-workers.ts'

export async function syncBoard(ctx: StepContext, state: StepState): Promise<StepResult> {
  const { prs } = state
  const { report, errors } = reporter(ctx)
  // 3. 보드 동기화. 저장소 공유 일이라 한 번이고 알림은 주 Run 에 간다
  try {
    if (isFile(boardPath(ctx.repo))) {
      const sync = process.env.BOARD_SYNC || scriptPath('board-sync')
      const args = ['--repo', ctx.repo]
      const reviews = new Set<number>()
      const byItem = reviewPrsByItem(ctx.repo)
      const boardItems = readBoard(boardPath(ctx.repo))
      const origins = reviewOriginsByItem(ctx.repo, boardItems)
      const openItems = boardItems
        .filter((item) => item.status !== 'done' && isReviewItem(item, origins) && (rowsReviewPr(item) ?? reviewPrOfItem(String(item.id), byItem)) !== null)
        .map((item) => String(item.id))
      const watched = workingDispatches(boardItems)
      // 끊김으로 적힌 줄도 틱마다 다시 본다. 그 사이 dispatch 가 다시 살아 있거나 성공으로 끝났으면 줄을 고친다
      const lost = lostDispatches(boardItems)
      if (watched.size || lost.size) {
        const rows = ctx.runs.flatMap((run) => {
          if (!run.run) return []
          const result = rowsOf(run.run, ctx.lookup)
          return result.ok ? result.rows : []
        })
        const reported = new Set(
          [...ctx.completions.values()].flat().flatMap((message) => {
            const dispatch = context(message)[1]
            return dispatch ? [String(dispatch)] : []
          }),
        )
        const ends = workerEnds(rows, reported, watched)
        const revivals = workerRevivals(rows, reported, lost)
        // PR 이 머지된 뒤 완료 보고 없이 프로세스가 끝난 worker 는 남은 일이 없어 끊김이 아니라 완료로 본다
        for (const id of exitedAfterMerge(boardItems, rows)) {
          if (watched.has(id)) ends[id] = 'done'
          if (lost.has(id)) revivals[id] = 'done'
        }
        if (Object.keys(ends).length) args.push('--worker-ends', JSON.stringify(ends))
        if (Object.keys(revivals).length) args.push('--worker-revivals', JSON.stringify(revivals))
      }
      const pending = new Set(openItems.flatMap((id) => (/^review-pr-(\d+)$/.test(id) ? [Number(id.slice('review-pr-'.length))] : [])))
      const items = new Set<string>()
      const messages = [...ctx.completions.values()].flat().filter((message) => (message.outcome ?? payload(message).outcome) === 'succeeded')
      if (openItems.length && messages.length) {
        const history = new Map(launchHistory(ctx.repo).map((row) => [row.dispatch, row]))
        const known = new Map<string, number | null>()
        for (const message of messages) {
          const dispatch = context(message)[1]
          if (!dispatch) continue
          const id = String(dispatch)
          if (!known.has(id)) known.set(id, reviewPrOfDispatch(ctx.repo, id, history))
          const pr = known.get(id)
          // worker_done 은 그 dispatch 가 맡은 항목만 닫는다. 같은 PR 의 다른 리뷰·검증 항목은 그 항목의 worker 나 대상 PR 머지로 닫는다
          if (pr == null) continue
          const item = boardItemOfDispatch(ctx.repo, id, history)
          if (item && openItems.includes(item)) items.add(item)
          else if (!item && pending.has(pr)) reviews.add(pr)
        }
      }
      const steps = workerSteps(ctx.repo, messages)
      if (Object.keys(steps).length) args.push('--worker-steps', JSON.stringify(steps))
      if (reviews.size) args.push('--completed-reviews', JSON.stringify([...reviews]))
      if (items.size) args.push('--completed-items', JSON.stringify([...items]))
      if (prs.ok) args.push('--open-prs', JSON.stringify(prs.mine.map((pr) => ({ number: pr.number, headRefName: pr.branch, title: pr.title }))))
      const done = await runAsync(scriptCommand(sync, args), { cwd: ctx.repo, timeoutMs: SWEEP_TIMEOUT_MS })
      relay(done)
      let follow: Awaited<ReturnType<typeof runAsync>> | null = null
      if (done.code === 0) {
        // 다른 세션 PR 연결(board/board-follow.ts). board-sync 가 먼저 돌아 그쪽이 맡는 PR 을 반영한 뒤에 본다
        follow = await runAsync(scriptCommand(process.env.BOARD_FOLLOW || scriptPath('board-follow'), ['--repo', ctx.repo, ...(ctx.primary ? ['--run', ctx.primary] : [])]), {
          cwd: ctx.repo,
          timeoutMs: SWEEP_TIMEOUT_MS,
        })
        // 연결이 없는 틱의 끝 줄(BOARD-FOLLOW-DONE 0)만 나왔으면 로그에 남기지 않는다
        if (follow.code !== 0 || follow.stderr.trim() || follow.stdout.trim() !== 'BOARD-FOLLOW-DONE 0') relay(follow)
        notifyUnmatched(ctx.repo, ctx.primary)
        try {
          notifyAuto(ctx.repo, boardPath(ctx.repo), ctx.primary)
        } catch (e) {
          console.error(`NOTICE-FAIL BOARD-AUTO ${oneLine(e)}`)
        }
      }
      report('board', done.code !== 0 ? `종료 코드 ${done.code}` : follow && follow.code !== 0 ? `board-follow 종료 코드 ${follow.code}` : null, {
        output: done.code !== 0 ? done.stderr || done.stdout : follow?.stderr || done.stderr || done.stdout,
      })
    } else {
      report('board', null)
    }
  } catch (e) {
    report('board', oneLine(e))
  }
  return { errors }
}

// dispatch → { steps, noPr }. steps 는 worker_done 이 적은 끝낸 단계 번호(없으면 null), noPr 은 그 dispatch 의 지시서가 PR 없는 일인지다.
// 둘 다 없는 dispatch 는 넣지 않는다. 지시서를 읽지 못하면 PR 없는 일로 보지 않는다(번호 없는 보고로 맡은 단계를 끝내지 않는다)
export function workerSteps(repo: string, messages: Record<string, unknown>[]): Record<string, { steps: number[] | null; noPr: boolean }> {
  const found: Record<string, { steps: number[] | null; noPr: boolean }> = {}
  let history: Map<string, { spec?: string | null }> | null = null
  for (const message of messages) {
    const dispatch = context(message)[1]
    if (!dispatch) continue
    const id = String(dispatch)
    history ??= new Map(launchHistory(repo).map((row) => [row.dispatch, row]))
    const spec = history?.get(id)?.spec
    let text = ''
    try {
      text = spec ? readFileSync(spec, 'utf8') : ''
    } catch {
      text = ''
    }
    const noPr = Boolean(text) && prDecisionOf(text).decision === 'no-pr'
    const steps = doneSteps(message) ?? found[id]?.steps ?? null
    if (steps || noPr) found[id] = { steps, noPr }
  }
  return found
}
