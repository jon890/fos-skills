// 배포 뒤 확인(보통 틱, 다음 단계 알림 바로 앞). 규칙은 lib/advance/step-checks.ts 머리 주석이 소유한다.
// 통과로 끝난 단계의 다음 단계 알림이 같은 틱에 나가도록 notifyStepReady 앞에서 돈다. 느린 틱과 gh 가 끊긴 틱에는 돌지 않는다.
// 실패와 거절 알림은 주 Run 에 바로 보낸다. 오류는 step-checks 칸에 남긴다.
import { existsSync } from 'node:fs'
import { boardPath } from '../../lib/board/board-file.ts'
import { ghTickOffline } from '../../lib/github/gh-tick.ts'
import { sendNotice } from '../../lib/coordinator/run-notice.ts'
import { checkStepChecks } from '../../lib/advance/step-checks.ts'
import type { StepContext, StepResult, StepState } from './context.ts'
import { reporter } from './errors.ts'
import { log, oneLine } from './shared.ts'

export async function runStepChecks(ctx: StepContext, _state: StepState): Promise<StepResult> {
  const { report, errors } = reporter(ctx)
  try {
    if (ghTickOffline() || !existsSync(boardPath(ctx.repo))) return { errors }
    const result = await checkStepChecks(ctx.repo, {
      log,
      notify: (kind, text) => sendNotice(kind, null, text, ctx.primary, ctx.repo, true, { subject: `${kind} ${text.split(':')[0]}` }),
    })
    // 새 오류 칸을 매 틱 더하지 않고, 실패했거나 앞 틱의 실패를 풀 때만 쓴다
    if (result.errors.length || Object.keys(ctx.previous).some((key) => key === 'step-checks' || key.startsWith('step-checks@'))) {
      report('step-checks', result.errors.length ? result.errors.join('; ') : null)
    }
  } catch (e) {
    report('step-checks', oneLine(e))
  }
  return { errors }
}
