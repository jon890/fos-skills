// 공통 지침 조각의 갱신 PR: pipeline.fragment_prs 가 true 인 저장소에서 기준 브랜치의 사본이 낡았으면 표지 사이만 바꾼 PR 을 열거나 갱신한다.
//     판단과 쓰기는 lib/setup/fragment-pr.ts 가 소유한다. 설정이 꺼져 있으면(기본) 아무것도 하지 않는다.
//     열거나 갱신했으면 FRAGMENT-PR(pr 그 PR)을 주 Run 에 보낸다. 머지는 다른 PR 과 같은 조건으로 메인이나 자동 머지가 한다.
//     PR 을 쓰지 않은 이유는 `; ` 로 이어 errors 의 fragment-pr 에 둔다. 같은 이유는 다시 알리지 않는다(errors.ts 의 「오류 줄 억제」).

import { defaultBase } from "../../lib/git.ts"
import { sendNotice } from "../../lib/coordinator/run-notice.ts"
import { syncFragmentPr } from "../../lib/setup/fragment-pr.ts"
import type { StepContext, StepResult, StepState } from "./context.ts"
import { reporter } from "./errors.ts"
import { log, oneLine } from "./shared.ts"

export function syncFragmentPrs(ctx: StepContext, _state: StepState): StepResult {
  if (!ctx.fragmentPrs) return {}
  const { report, errors } = reporter(ctx)
  const base = defaultBase(ctx.repo)
  if (base === null) {
    report("fragment-pr", "origin/HEAD 가 없어 기준 브랜치를 모른다. `git remote set-head origin -a` 를 부른다")
    return { errors }
  }
  try {
    const { action, pr, url, names, holds } = syncFragmentPr(ctx.repo, base)
    if (action !== null) {
      const text = `공통 지침 조각(${names.join(", ")})의 갱신 PR 을 ${action === "opened" ? "열었다" : "갱신했다"}. ${url}`
      log(`FRAGMENT-PR #${pr} ${text}`)
      try {
        sendNotice("FRAGMENT-PR", pr, text, ctx.primary, ctx.repo)
      } catch (e) {
        // 다음 틱에는 할 일이 없어 다시 보내지 않는다. 오류로 남겨 메인이 PR 을 알게 한다
        holds.push(`갱신 PR 알림을 보내지 못했다(${url}): ${oneLine(e)}`)
      }
    }
    report("fragment-pr", holds.length > 0 ? holds.join("; ") : null)
  } catch (e) {
    report("fragment-pr", oneLine(e))
  }
  return { errors }
}
