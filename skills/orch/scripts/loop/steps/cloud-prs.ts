// 클라우드 PR 찾기: 끝나지 않은 클라우드 작업이 있을 때만 돈다. 저장소 설정을 꺼도 이미 도는 작업은 끝까지 본다.
//     이번 틱의 내 열린 PR 목록에서 작업의 PR 을 찾아(lib/cloud/track.ts) 기록을 pr-open 으로 바꾸고, PR 본문에 적힌 실제 모델과 effort 를 옮긴다.
//     보드 항목에는 PR 번호와 실제 브랜치를 적고, 시작할 때 연결하지 못한 이슈를 다시 연결한다. GitHub 를 더 부르지 않는다.
//     첫 CI 결과를 아직 알리지 않은 PR 번호를 cloudFirst 로 넘긴다. CI 감시가 같은 실패를 따로 알리지 않게 하려는 것이다.
import { linkCloudIssue, linkCloudPr } from "../../lib/cloud/board.ts"
import { actualOf } from "../../lib/cloud/prompt.ts"
import { cloudRecords, foundPr, unfinishedClouds, updateCloudRecord } from "../../lib/cloud/records.ts"
import { cloudPrOf } from "../../lib/cloud/track.ts"
import type { StepContext, StepResult, StepState } from "./context.ts"
import { reporter } from "./errors.ts"
import { log, oneLine } from "./shared.ts"

export async function findCloudPrs(ctx: StepContext, state: StepState): Promise<StepResult> {
  const { report, errors } = reporter(ctx)
  const { repo } = ctx
  const failed: string[] = []
  try {
    const rows = unfinishedClouds(repo).filter((row) => row.launchedAt !== null)
    if (rows.length === 0 && !ctx.previous[`cloud@${ctx.primary}`]) return {}
    const mine = state.prs.ok ? state.prs.mine : []
    for (const row of rows) {
      const pr = row.pr === null ? cloudPrOf(row, mine) : mine.find((one) => one.number === row.pr)
      if (pr) {
        const actual = row.actual ?? actualOf(pr.body)
        if (row.pr === null || row.branch !== pr.branch || (actual && !row.actual)) {
          updateCloudRecord(repo, row.id, (entry) => {
            if (entry.pr === null) {
              foundPr(entry, pr, Date.now())
              log(`CLOUD-PR ${row.id} #${pr.number}`)
            }
            entry.branch = pr.branch
            entry.actual = actual
          })
        }
      }
      try {
        const linked = row.issueKey === null || (await linkCloudIssue(repo, row.item, row.issueKey, log))
        const number = pr?.number ?? row.pr
        const onBoard = row.prOnBoard || (number !== null && linkCloudPr(repo, row.item, { number, branch: pr?.branch ?? row.branch, before: row.branch }))
        if ((linked && row.issueKey !== null) || onBoard !== row.prOnBoard) {
          updateCloudRecord(repo, row.id, (entry) => {
            if (linked) entry.issueKey = null
            entry.prOnBoard = onBoard
          })
        }
      } catch (error) {
        failed.push(`${row.id}: ${oneLine(error)}`)
      }
    }
    report("cloud", failed.length ? `보드에 연결하지 못했다: ${failed.join("; ")}` : null)
    return { errors, cloudFirst: new Set(cloudRecords(repo).flatMap((row) => (row.state === "pr-open" && row.pr !== null && !row.notified.ci ? [row.pr] : []))) }
  } catch (error) {
    report("cloud", oneLine(error))
    return { errors }
  }
}
