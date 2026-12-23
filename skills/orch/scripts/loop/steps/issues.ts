// 기능 이슈 동기화(틱 3-3). lib/board/issues.ts 의 syncIssues 를 한 번 불러 새 기능 항목에 이슈를 만들고, 띄울 때 준비한 이슈를 보드에 연결하고,
//     보드와 이슈 기록을 비교해 이슈를 닫는다(docs/features/orch/issue-tracking/design.md 의 "닫기"). 돌려받은 줄은 loop.log 에 남기고
//     첫 낱말을 kind 로 주 Run 에 보낸다. 설정을 켠 저장소도, 이슈 기록도, 이슈 칸이 있는 항목도 없으면 GitHub 를 부르지 않는다.
//     보드를 읽는 단계라 느린 틱에 돈다. 실패는 출처 issues 의 오류 줄로 알린다(errors.ts 머리 주석의 "오류 줄 억제").
import { syncIssues } from "../../lib/board/issues.ts"
import { sendNotice } from "../../lib/coordinator/run-notice.ts"
import type { StepContext, StepResult, StepState } from "./context.ts"
import { reporter } from "./errors.ts"
import { log, oneLine } from "./shared.ts"

export async function syncIssueStep(ctx: StepContext, _state: StepState): Promise<StepResult> {
  const { report, errors } = reporter(ctx)
  try {
    for (const line of await syncIssues(ctx.repo)) {
      log(line)
      const at = line.indexOf(" ")
      try {
        sendNotice(at > 0 ? line.slice(0, at) : line, null, at > 0 ? line.slice(at + 1) : "", ctx.primary, ctx.repo)
      } catch (e) {
        log(`NOTICE-FAIL ${line.slice(0, Math.max(at, 0))} ${oneLine(e)}`)
      }
    }
    // 앞 틱의 실패만 해제한다. 오류가 없던 저장소의 결과 줄은 그대로다
    if (Object.keys(ctx.previous).some((key) => key === "issues" || key.startsWith("issues@"))) report("issues", null)
  } catch (e) {
    report("issues", oneLine(e))
  }
  return { errors }
}
