// 미답변 질문 확인: 600초 넘은 기술 질문 id 묶음이 바뀔 때 UNANSWERED 를 Run 에 보낸다.
// 다른 맥에서 온 질문이 있으면 본문 둘째 줄에 질문마다 `orch question close` 명령을 적는다.

import { createHash } from 'node:crypto'
import { readFileSync, renameSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { isUserDecision } from '../../lib/decisions.ts'
import { isRemoteQuestion } from '../../core/questions.ts'
import type { Message } from '../../core/questions.ts'
import { runKey } from '../../lib/loop.ts'
import { makeParent, pathOf } from '../../lib/paths.ts'
import { poll } from '../../lib/questions.ts'
import { sendNotice } from '../../lib/run-notice.ts'
import type { StepContext, StepResult, StepState } from './context.ts'
import { reporter } from './errors.ts'
import { REMIND_AFTER_SEC } from './questions.ts'
import { oneLine } from './shared.ts'

export function overdueTechnicalQuestions(pending: Message[], now = Date.now()): Message[] {
  return pending.filter(m => !isUserDecision(m) && now - Date.parse(String(m.created_at ?? m.createdAt ?? '')) >= REMIND_AFTER_SEC * 1000)
}

// 머리 주석의 「미답변 질문 확인」. 묶음이 바뀌었을 때만 알리고 기록을 쓴다. pending 이 null 이면 그 Run 의 질문을 읽지 못한 틱이라 아무것도 하지 않는다
async function watchUnanswered(repo: string, run: string, pending: ReturnType<typeof poll>['pending'] | null): Promise<void> {
  if (pending === null) return
  const overdue = overdueTechnicalQuestions(pending)
  const ids = overdue.map(m => String(m.id)).sort()
  const file = join(pathOf('state', repo), 'unanswered', `${runKey(run)}.json`)
  const hash = createHash('sha256').update(JSON.stringify(ids)).digest('hex')
  let previous = ''
  try { previous = JSON.parse(readFileSync(file, 'utf8')).hash } catch { /* 처음 확인한다 */ }
  if (previous === hash) return
  // 다른 맥 질문은 답해도 이쪽에서 알 수 없어 닫는 명령을 함께 적는다(core/questions.ts 의 closeHint)
  const hints = overdue.filter(isRemoteQuestion).map(m => String(m.id)).sort()
  const body = ids.join(', ') + (hints.length ? `\n다른 맥 질문은 답한 뒤 닫는다: ${hints.map(id => `orch question close ${id} --reason <이유>`).join('; ')}` : '')
  // 제목은 지금처럼 질문 id 묶음만 담는다
  if (ids.length) sendNotice('UNANSWERED', null, body, run, null, false, { subject: `UNANSWERED ${ids.join(', ').slice(0, 80)}` })
  makeParent(file, repo)
  writeFileSync(`${file}.tmp`, JSON.stringify({ hash, ids }))
  renameSync(`${file}.tmp`, file)
}

export async function checkUnanswered(ctx: StepContext, state: StepState): Promise<StepResult> {
  const { runs } = ctx
  const pendingDecisions = state.pending
  const { report, errors } = reporter(ctx)
  // 11. 미답변 질문 확인. 질문 조회에 성공한 Run 에서 오래 남은 기술 질문 묶음을 알린다
  for (const { run } of runs) {
    if (!run) continue
    try {
      report('waiter', (await watchUnanswered(ctx.repo, run, pendingDecisions.get(run) ?? null), null), { run })
    } catch (e) {
      report('waiter', oneLine(e), { run })
    }
  }
  return { errors }
}
