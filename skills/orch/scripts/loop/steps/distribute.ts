// 기다리는 기능 분배(틱 15-1). lib/distribute.ts 의 distributeTick 을 한 번 부른다. 대기 목록 재시도(15) 바로 뒤에 돌아, 이 맥이 띄우지 못한 기능만 본다.
//     넘김 장부 끝내기는 분배를 끈 저장소에서도 돈다. 분배를 켠 저장소(설정 distribute.enabled)에서는 받은편지함의 인계 처리, 루프가 넘긴 인계의
//     다시 보내기와 무응답 알림, 대기 시간을 넘긴 기능 넘기기를 한다. 순서와 알림 kind 는 lib/distribute.ts 머리 주석이 소유한다.
//     돌려받은 알림은 loop.log 에 남기고 주 Run 에 보낸다. 주 Run 이 없으면 인계를 받을 받은편지함이 없어 돌지 않는다.
//     GitHub 에 닿지 않는 틱(ghTickOffline)에는 루프가 이 단계를 부르지 않는다. 장부 끝내기, 맡음 확인, 이슈 만들기가 모두 GitHub 조회라 다음 틱으로 미룬다.
//     실패는 출처 distribute 의 오류 줄로 알린다(errors.ts 머리 주석의 「오류 줄 억제」).
import { distributeTick } from '../../lib/distribute.ts'
import { sendNotice } from '../../lib/run-notice.ts'
import type { StepContext, StepResult, StepState } from './context.ts'
import { reporter } from './errors.ts'
import { log, oneLine } from './shared.ts'

export async function distributeStep(ctx: StepContext, _state: StepState, deps: { tick?: typeof distributeTick } = {}): Promise<StepResult> {
  if (!ctx.primary) return {}
  const { report, errors } = reporter(ctx)
  try {
    for (const notice of await (deps.tick ?? distributeTick)(ctx.repo, ctx.primary, {}, log)) {
      log(`${notice.kind} ${notice.text}`)
      try {
        // 넘김과 받음은 코디네이터가 바로 알아야 한다. 모아 보내지 않는다
        sendNotice(notice.kind, null, notice.text, ctx.primary, ctx.repo, true)
      } catch (e) {
        log(`NOTICE-FAIL ${notice.kind} ${oneLine(e)}`)
      }
    }
    if (Object.keys(ctx.previous).some((key) => key === 'distribute' || key.startsWith('distribute@'))) report('distribute', null)
  } catch (e) {
    report('distribute', oneLine(e))
  }
  return { errors }
}
