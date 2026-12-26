// 질문 전달과 기다리는 기능 분배(틱 15-1). lib/distribution/distribute.ts 의 relaySyncTick 을 먼저, 이어서 distributeTick 을 한 번 부른다.
//     대기 목록 재시도(15) 바로 뒤에 돌아, 이 맥이 띄우지 못한 기능만 본다.
//     relaySyncTick 은 분배 설정과 관계없이 받은편지함의 인계와 질문 전달 처리, 질문의 다시 보내기, 주소 변경 알림, 장부 다시 만들기를 한다.
//     distributeTick 은 넘김 장부 끝내기(분배를 끈 저장소도), 루프가 넘긴 인계의 다시 보내기와 무응답 알림, 대기 시간을 넘긴 기능 넘기기를 한다.
//     순서와 알림 kind 는 lib/distribution/distribute.ts 머리 주석이 소유한다. 돌려받은 알림은 loop.log 에 남기고 주 Run 에 보낸다.
//     갔는지 모르는 답의 RELAY-ANSWER 는 보낸 뒤에 lib/distribution/relay.ts 의 answerTold 로 적는다. 보내지 못했으면 다음 틱이 다시 낸다.
//     설정 문제의 DISTRIBUTE-CONFIG 도 보낸 뒤에 configTold 로 적는다. 보내지 못했으면 다음 틱이 다시 낸다.
//     보냈지만 적지 못한 것은 `told:distribute` 로 다음 틱에 넘겨 다시 보내지 않고(lib/worker/told-notices.ts), 적지 못한 이유를 오류 줄로 알린다.
//     주 Run 이 없으면 인계와 질문을 받을 받은편지함이 없어 돌지 않는다.
//     GitHub 에 닿지 않는 틱(offline)에는 relaySyncTick 만 질문 전달 제목에 한해 돌린다. 질문과 답은 GitHub 를 거치지 않는다.
//     장부 끝내기, 맡음 확인, 이슈 만들기는 모두 GitHub 조회라 다음 틱으로 미룬다.
//     실패는 출처 distribute 의 오류 줄로 알린다(errors.ts 머리 주석의 「오류 줄 억제」).
import { configTold, distributeTick, relaySyncTick, type Notice } from "../../lib/distribution/distribute.ts"
import { answerTold } from "../../lib/distribution/relay.ts"
import { ghTickOffline } from "../../lib/github/gh-tick.ts"
import { sendNotice } from "../../lib/coordinator/run-notice.ts"
import { readTold, toldErrors } from "../../lib/worker/told-notices.ts"
import type { StepContext, StepResult, StepState } from "./context.ts"
import { reporter } from "./errors.ts"
import { log, oneLine } from "./shared.ts"

export type DistributeDeps = { tick?: typeof distributeTick; relay?: typeof relaySyncTick; offline?: boolean }

const UNSAVED = "주 Run 에 알린 설정 문제를 기록하지 못했다"

export async function distributeStep(ctx: StepContext, _state: StepState, deps: DistributeDeps = {}): Promise<StepResult> {
  if (!ctx.primary) return {}
  const { report, errors } = reporter(ctx)
  const offline = deps.offline ?? ghTickOffline()
  // 주 Run 에 갔지만 적지 못한 설정 문제. 열쇠는 Notice 의 memo 이고 값은 그 글이다
  const told = readTold(ctx.previous, "distribute")
  let unsaved: string | null = null
  const remember = (notice: Notice) => {
    if (!notice.memo) return
    try {
      configTold(ctx.repo, notice)
      delete told[notice.memo]
    } catch (e) {
      told[notice.memo] = notice.text
      unsaved = oneLine(e)
    }
  }
  const tell = async (notices: Notice[]) => {
    for (const notice of notices) {
      if (notice.memo && told[notice.memo] === notice.text) {
        remember(notice)
        continue
      }
      log(`${notice.kind} ${notice.text}`)
      try {
        // 넘김, 받음, 질문과 답은 코디네이터가 바로 알아야 한다. 모아 보내지 않는다
        sendNotice(notice.kind, null, notice.text, ctx.primary!, ctx.repo, true)
      } catch (e) {
        log(`NOTICE-FAIL ${notice.kind} ${oneLine(e)}`)
        continue
      }
      remember(notice)
      if (notice.kind !== "RELAY-ANSWER") continue
      try {
        await answerTold(ctx.repo, ctx.primary!, notice.text)
      } catch (e) {
        log(`RELAY-WAIT ${notice.text.split(" ")[0]} 알렸다는 표시를 쓰지 못해 다음 틱에 다시 알린다: ${oneLine(e)}`)
      }
    }
  }
  try {
    await tell(await (deps.relay ?? relaySyncTick)(ctx.repo, ctx.primary, { offline }, log))
    if (!offline) {
      // 풀린 문제는 지워 다시 생기면 알린다. 틱이 뒤에서 던져도 지운다
      const settled = (slot: string) => void delete told[slot]
      await tell(await (deps.tick ?? distributeTick)(ctx.repo, ctx.primary, { settled }, log))
    }
    if (unsaved !== null) report("distribute", UNSAVED, { detail: unsaved })
    // offline 틱은 쓰기를 다시 해 보지 않으므로 앞 틱의 쓰기 실패를 풀린 것으로 보지 않는다
    else if (Object.entries(ctx.previous).some(([key, why]) => (key === "distribute" || key.startsWith("distribute@")) && !(offline && String(why).startsWith(UNSAVED)))) report("distribute", null)
  } catch (e) {
    report("distribute", oneLine(e))
  }
  return { errors: { ...errors, ...toldErrors(ctx.previous, "distribute", told) } }
}
