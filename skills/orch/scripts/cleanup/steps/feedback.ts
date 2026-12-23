// 끝난 저장소 몫 개선 후보 (저장소마다 한 번. --run 이 없어도 한다):
//     대상이 「이 저장소」 인 후보 가운데 기각한 것과, 채택한 PR 이 이 저장소에서 MERGED 인 것을 피드백 휴지통으로 옮긴다.
//     core 후보는 여기서 옮기지 않는다. 원래 저장소에 결과를 알린 뒤 옮기는 순서를 orch feedback notify 가 갖는다.
//     고르는 기준은 lib/records/feedback-loop.ts 의 finishedLocal 이 소유한다.
//     PR 상태는 묶음으로만 묻고, 채택한 후보가 없으면 묻지 않는다. 읽지 못한 PR 의 후보는 남기고 다음 정리가 다시 묻는다.
//     휴지통은 --trash 가 아니라 notify 와 같은 폴더다. collect 가 거기서 중복 후보의 대표를 찾는다.
import { basename, join } from "node:path"
import { mainCheckout } from "../../lib/git.ts"
import { feedbackTrash, finishedLocal, trashFinished } from "../../lib/records/feedback-loop.ts"
import type { StepContext, StepResult, StepState } from "./context.ts"
import { lookupOf } from "./prs.ts"

export async function cleanupFeedback(ctx: StepContext, _state: StepState): Promise<StepResult> {
  const { repo, args, log } = ctx
  const { finished, unknown } = finishedLocal(repo, (numbers) => lookupOf(repo).batchStates(numbers))
  // 워크트리 경로로 불러도 collect 가 찾는 주 checkout 의 이름을 쓴다
  const trashDir = join(feedbackTrash(), basename(mainCheckout(repo)))
  for (const { candidate, pr } of unknown) log(`개선 후보를 남긴다 ${candidate.file}: PR #${pr} 조회 실패`)
  for (const { candidate, why } of finished) {
    if (!args.apply) {
      log(`개선 후보를 휴지통으로 옮길 것 ${candidate.file}: ${why}`)
      continue
    }
    try {
      const dest = trashFinished(candidate, trashDir)
      if (dest) log(`개선 후보 옮김 ${candidate.file} -> ${dest}: ${why}`)
    } catch (e) {
      log(`개선 후보를 남긴다 ${candidate.file}: ${(e as Error).message}`)
    }
  }
  return {}
}
