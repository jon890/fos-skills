// 테스트 시간 기록: 틱마다 lib/records/test-times.ts 의 testTimesTick 을 부른다. 30분 간격, 판단, 보드 반영과 알림 규칙은 그 머리 주석의 「틱」 이 소유한다.
//     설정 test_times.workflow 가 없으면 아무것도 하지 않는다. 이 틱에 GitHub 연결이 끊겼으면 건너뛰고 다음 틱이 다시 한다.
//     알림은 이 틱의 주 Run(StepContext.primary)에 보낸다. TEST-TIMES-SLOW 는 바로, TEST-TIMES-WEEKLY 는 모아 보낸다(lib/coordinator/notice-digest.ts 의 DIGEST_KINDS).
//     로그: 기록한 실행은 `TEST-TIMES-RECORDED <run…>`, 끊긴 실행은 `TEST-TIMES-SKIPPED <run…>`, 보드를 바꾸면 `TEST-TIMES-BOARD <created|updated|reopened> <파일 수>`.
//     조회, 내려받기, 보드 쓰기에 실패하면 errors 의 test-times 에 이유를 둔다(steps/errors.ts 의 「오류 줄 억제」). 다음 조회가 다시 한다

import { ghTickOffline } from "../../lib/github/gh-tick.ts"
import { sendNotice } from "../../lib/coordinator/run-notice.ts"
import { testTimesTick } from "../../lib/records/test-times.ts"
import type { StepContext, StepResult, StepState } from "./context.ts"
import { log, oneLine } from "./shared.ts"

export async function recordTestTimes(ctx: StepContext, _state: StepState): Promise<StepResult> {
  const errors: Record<string, string | null> = {}
  if (ghTickOffline()) return { errors }
  try {
    const got = testTimesTick(ctx.repo, (kind, text) => sendNotice(kind, null, text, ctx.primary, ctx.repo, false, { subject: `${kind} 느린 테스트` }))
    if (!got.ran) return { errors }
    if (got.collected?.recorded.length) log(`TEST-TIMES-RECORDED ${got.collected.recorded.join(" ")}`)
    if (got.collected?.skipped.length) log(`TEST-TIMES-SKIPPED ${got.collected.skipped.join(" ")}`)
    if (got.board && ["created", "updated", "reopened"].includes(got.board.action)) log(`TEST-TIMES-BOARD ${got.board.action} ${got.board.count}`)
    if (got.errors.length) {
      errors["test-times"] = oneLine(got.errors.join(" | "))
      log(`orch-loop: 테스트 시간 기록: ${errors["test-times"]}`)
    } else if (typeof ctx.previous?.["test-times"] === "string") {
      errors["test-times"] = null
    }
  } catch (e) {
    log(`orch-loop: 테스트 시간을 기록하지 못했다: ${oneLine(e)}`)
    errors["test-times"] = oneLine(e)
  }
  return { errors }
}
