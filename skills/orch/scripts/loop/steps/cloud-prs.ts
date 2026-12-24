// 클라우드 PR 찾기: 끝나지 않은 클라우드 작업이나, 끝났지만 보드 연결이 남은 작업이 있을 때만 돈다. 저장소 설정을 꺼도 이미 도는 작업은 끝까지 본다.
//     이번 틱의 내 열린 PR 목록에서 작업의 PR 을 찾아(lib/cloud/track.ts) 기록을 pr-open 으로 바꾸고, PR 본문에 적힌 실제 모델과 effort 를 옮긴다.
//     보드 항목에는 PR 번호와 실제 브랜치를 적고, 시작할 때 연결하지 못한 이슈를 다시 연결한다. GitHub 는 이슈를 다시 연결할 때만 더 부른다.
//     첫 CI 결과를 아직 알리지 않은 PR 번호를 cloudFirst 로 넘긴다. CI 감시가 같은 실패를 따로 알리지 않게 하려는 것이다. 그 뒤의 실패는 클라우드 알림 단계(cloud-notices.ts)가 그 PR 을 연 세션에 보낸다.
//     PR 을 이 작업의 것으로 본 근거(prBy)도 적는다. 근거가 없거나 브랜치 이름뿐인 기록은 틱마다 지금 본문으로 다시 본다. 메인이 끝낸 작업의 PR 도 열려 있으면 본다. 담당 판정(loop/pr-ownership.ts)이 읽는다.
//     본문의 세션 주소는 번호와 근거를 적은 뒤에 지우고, 지우지 못했으면 다음 틱에 다시 지운다.
//     담당 저장소의 작업은 cloud-covered.ts 가 linkCloudPrs 에 그 저장소의 PR 목록을 주어 돈다. cloudFirst 는 이 저장소의 번호만 담는다.
import { existsSync } from "node:fs"
import { settleCloudBoard } from "../../lib/cloud/board.ts"
import { actualOf } from "../../lib/cloud/prompt.ts"
import { cloudRecords, foundPr, surePr, unfinished, updateCloudRecord, type CloudRecord } from "../../lib/cloud/records.ts"
import { cloudPrOf, hasOwnSession, hideSession, prBasis } from "../../lib/cloud/track.ts"
import type { StepContext, StepResult, StepState } from "./context.ts"
import { reporter } from "./errors.ts"
import { log, oneLine, type OwnPr } from "./shared.ts"

// 끝난 기록의 보드 일을 다시 해 보는 시간
const SETTLE_MS = 60 * 60_000

// 틱 사이에 열리고 닫힌 PR 은 찾자마자 끝난다. 보드에 적지 못한 채 끝난 기록도 마저 적는다
const owed = (row: CloudRecord) => row.pr !== null && (row.itemPending || row.issueKey !== null || !row.prOnBoard)
// 이 단계가 볼 작업인지
export const linkable = (row: CloudRecord): boolean => row.launchedAt !== null && (unfinished(row) || owed(row))

export async function findCloudPrs(ctx: StepContext, state: StepState): Promise<StepResult> {
  const { report, errors } = reporter(ctx)
  const { repo } = ctx
  try {
    if (state.prs.ok) settleBodies(repo, state.prs.mine)
    const rows = cloudRecords(repo).filter(linkable)
    if (rows.length === 0 && !ctx.previous[`cloud@${ctx.primary}`]) return {}
    const failed = await linkCloudPrs(repo, rows, state.prs.ok ? state.prs.mine : [])
    report("cloud", failed)
    return { errors, cloudFirst: new Set(cloudRecords(repo).flatMap((row) => (row.state === "pr-open" && row.pr !== null && !row.notified.ci ? [row.pr] : []))) }
  } catch (error) {
    report("cloud", oneLine(error))
    return { errors }
  }
}

// 번호를 아는 작업의 PR 본문으로 빠진 근거를 채우고, 남은 세션 주소를 지운다. 끝난 작업도 PR 이 열려 있으면 본다
export function settleBodies(repo: string, mine: OwnPr[]): void {
  for (const row of cloudRecords(repo)) {
    const pr = row.pr === null ? undefined : mine.find((one) => one.number === row.pr)
    if (!pr) continue
    const by = surePr(row) ? row.prBy : prBasis(row, pr.body)
    if (by !== row.prBy) updateCloudRecord(repo, row.id, (entry) => void (entry.prBy = by))
    if (by !== "branch" && hasOwnSession(row, pr.body)) hideSession(pr)
  }
}

// 한 저장소의 작업에 PR 과 보드를 연결한다. mine 은 그 저장소의 내 열린 PR 이다. 연결하지 못한 이유를 돌려주고, 없으면 null 이다
export async function linkCloudPrs(repo: string, rows: CloudRecord[], mine: OwnPr[]): Promise<string | null> {
  const failed: string[] = []
  for (const row of rows) {
    const pr = row.pr === null ? cloudPrOf(row, mine) : mine.find((one) => one.number === row.pr)
    if (pr) {
      const actual = row.actual ?? actualOf(pr.body)
      if (row.pr === null || row.branch !== pr.branch || (actual && !row.actual)) {
        updateCloudRecord(repo, row.id, (entry) => {
          // 그 사이 메인이 끝낸 작업(cloud-done)을 되살리지 않는다
          if (entry.pr === null && !unfinished(entry)) return
          if (entry.pr === null) {
            foundPr(entry, pr, Date.now(), prBasis(entry, pr.body))
            log(`CLOUD-PR ${row.id} #${pr.number}`)
          }
          entry.branch = pr.branch
          entry.actual = actual
        })
        if (row.pr === null) hideSession(pr)
      }
    }
    try {
      const now = cloudRecords(repo).find((entry) => entry.id === row.id)
      if (now) await settleCloudBoard(repo, now, log)
    } catch (error) {
      failed.push(`${row.id}: ${oneLine(error)}`)
    }
    // 끝난 기록은 `cloud-done` 으로 멈출 수 없어 여기서 그친다. 지시서가 없으면 항목을 만들 수 없으므로 바로 그친다
    const left = cloudRecords(repo).find((entry) => entry.id === row.id)
    if (!left || unfinished(left) || !owed(left)) continue
    if (Date.now() - (left.endedAt ?? 0) < SETTLE_MS && !(left.itemPending && !existsSync(left.spec))) continue
    failed.push(`${row.id}: 끝난 작업의 보드 항목, 이슈, PR 연결을 마치지 못해 그만둔다. PR #${left.pr} 을 보드에 직접 적는다`)
    updateCloudRecord(repo, row.id, (entry) => Object.assign(entry, { itemPending: false, issueKey: null, prOnBoard: true }))
  }
  return failed.length ? `보드에 연결하지 못했다: ${failed.join("; ")}` : null
}
