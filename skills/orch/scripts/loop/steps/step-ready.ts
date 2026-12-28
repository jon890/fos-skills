// 6-2. 다음 단계 알림. movement 설정과 무관하게 돌며 전송 성공만 보드별 알림 기록(lib/advance/step-ready.ts)에 남긴다.
// PR 줄이 있는 항목은 앞 PR 이 모두 머지돼 차례가 된 미머지 줄마다 `STEP-READY <항목> auto PR<번호> <이름>` 을 보낸다.
// 표에서 빠졌지만 열린 PR 이 걸려 남긴 줄은 `BOARD-PR-ROW-KEPT`, 배정된 줄이 없어진 worker 는 `BOARD-PR-ROW-UNASSIGNED` 로 알린다.
// 같은 보드를 여러 저장소의 루프가 봐도 기록이 하나라 같은 단계는 한 번만 알린다.
// 한도 확인 알림은 보드 유무·자동 진행 설정과 무관하게 머신 기록으로 보낸다.
// 한도 알림의 새 전이는 보드 유무·자동 진행 설정과 관계없이 머신 파일에 남긴다.
import { existsSync } from "node:fs"
import { readyNotices } from "../../core/step-ready.ts"
import { boardPath } from "../../lib/board/board-file.ts"
import { sendNotice } from "../../lib/coordinator/run-notice.ts"
import { boardReadySteps, liveSteps, withBoardNotices } from "../../lib/advance/step-ready.ts"
import { notifyLimitChecks, recordWorkerLimited, workerLimitedAt } from "../../lib/worker/worker-limited.ts"
import { brokenRow, worktreePaths } from "../../lib/worker/workers.ts"
import type { StepContext, StepResult, StepState } from "./context.ts"
import { reporter } from "./errors.ts"
import { stallEntries } from "../../core/loop.schema.ts"
import { log, oneLine, rowsOf } from "./shared.ts"

export async function notifyStepReady(ctx: StepContext, state: StepState): Promise<StepResult> {
  const { report, errors } = reporter(ctx)
  const failed: string[] = []
  try {
    const now = Date.now()
    try {
      failed.push(
        ...notifyLimitChecks(
          ctx.runs.flatMap(({ run }) => (run ? [run] : [])),
          now,
          (check) => {
            sendNotice(
              "LIMIT-CHECK",
              null,
              `${check.provider}: 아직 사용 한도인지 확인할 때다. 한도가 풀렸으면 새로 띄우는 일부터 모델 표의 후보로 돌아온다. 최초 한도 발생(초기화 시각을 알면 그 시각) 후 24시간이 지나면 이 확인 알림은 자동으로 끝난다.`,
              check.run,
              ctx.repo,
            )
          },
        ).map(oneLine),
      )
    } catch (error) {
      failed.push(oneLine(error))
    }
    const before = stallEntries(ctx.loaded?.stalls)
    if (Object.entries(state.stalls ?? {}).some(([id, row]) => row.limitedNotified && !before[id]?.limitedNotified)) recordWorkerLimited(now)
    if (!ctx.autoAdvance || !existsSync(boardPath(ctx.repo))) {
      report("step-ready", failed.length ? failed.join("; ") : null)
      return { errors }
    }
    const rows: Record<string, unknown>[] = []
    // 끝난 옛 dispatch 행은 resource 가 비어 있어도 판정을 막지 않는다. 살아 있는 행의 키가 빠졌을 때만 모른다고 본다(brokenRow)
    let known = ctx.runs.some((row) => row.run !== null)
    for (const { run } of ctx.runs) {
      const got = rowsOf(run ?? "", ctx.lookup)
      if (!got.ok || got.shapeOk === false || got.rows.some((row) => brokenRow(row))) known = false
      else rows.push(...got.rows)
    }
    ctx.lookup.paths ??= worktreePaths(ctx.repo)
    const prs = state.prs.ok && state.prs.mine.every((pr) => pr.branch.trim()) ? state.prs.mine.map((pr) => ({ number: String(pr.number), branch: pr.branch })) : null
    const steps = boardReadySteps(ctx.repo, known ? liveSteps(rows) : null, ctx.lookup.paths, prs)
    withBoardNotices(ctx.repo, boardPath(ctx.repo), (previous, untold) => {
      const result = readyNotices(previous, untold(steps), now, workerLimitedAt())
      for (const { id, key, kind, notice } of result.fire) {
        // PR 줄 알림(차례가 된 줄, 표에서 빠져 남긴 줄, 배정이 풀린 worker)은 기록의 열쇠가 줄마다 따로다
        const text = kind === "STEP-READY" ? `${id} ${notice.mark} ${notice.step}` : `${id} ${notice.step}`
        const subject = `${kind} ${text}`
        try {
          sendNotice(kind, null, text, ctx.primary, ctx.repo, false, { subject })
          result.records[key] = notice
          log(subject)
        } catch (error) {
          failed.push(oneLine(error))
        }
      }
      return result.records
    })
    report("step-ready", failed.length ? failed.join("; ") : null)
  } catch (error) {
    report("step-ready", oneLine(error))
  }
  return { errors }
}
