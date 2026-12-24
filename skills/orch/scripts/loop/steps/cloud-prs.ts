// 클라우드 PR 찾기: 끝나지 않은 클라우드 작업이나, 끝났지만 보드 연결이 남은 작업이 있을 때만 돈다. 저장소 설정을 꺼도 이미 도는 작업은 끝까지 본다.
//     이번 틱의 내 열린 PR 목록에서 작업의 PR 을 찾아(lib/cloud/track.ts) 기록을 pr-open 으로 바꾸고, PR 본문에 적힌 실제 모델과 effort 를 옮긴다.
//     보드 항목에는 PR 번호와 실제 브랜치를 적고, 시작할 때 연결하지 못한 이슈를 다시 연결한다. GitHub 는 이슈를 다시 연결할 때만 더 부른다.
//     첫 CI 결과를 아직 알리지 않은 PR 번호를 cloudFirst 로 넘긴다. CI 감시가 같은 실패를 따로 알리지 않게 하려는 것이다. 그 뒤의 실패는 클라우드 알림 단계(cloud-notices.ts)가 그 PR 을 연 세션에 보낸다.
//     PR 을 이 작업의 것으로 본 근거(prBy)도 적는다. 근거가 없거나 브랜치 이름뿐인 기록은 틱마다 지금 본문으로 다시 본다. 메인이 끝낸 작업의 PR 도 열려 있으면 본다. 담당 판정(loop/pr-ownership.ts)이 읽는다.
//     근거가 브랜치 이름뿐이면 틱마다 같은 목록에서 자기 표시나 세션 주소가 있는 PR 을 다시 찾아, 있으면 그 번호로 바꾼다(movePr). 남의 PR 이 같은 브랜치 이름으로 먼저 열렸을 수 있다.
//     옛 PR 이 닫혀 끝난 기록도 본다. 표시나 세션 주소로 확인된 기록은 다시 찾지 않고, 목록을 읽지 못한 틱에는 바꾸지 않는다.
//     번호를 바꾸면 보드의 옛 번호와 「PR 머지」 단계의 번호도 바꾼다(swapOnBoard). 이 작업이 적은 번호(기록의 boardPr)만 바꾸고, 사람이 적었는지 가릴 수 없으면 두고 오류 알림으로 한 번 알린다.
//     본문의 세션 주소는 번호와 근거를 적은 뒤에 지우고, 지우지 못했으면 다음 틱에 다시 지운다.
//     담당 저장소의 작업은 cloud-covered.ts 가 linkCloudPrs 에 그 저장소의 PR 목록을 주어 돈다. cloudFirst 는 이 저장소의 번호만 담는다.
import { existsSync } from "node:fs"
import { find, PR_LIST, sameItem, type BoardOp, type Item } from "../../../../../modules/work-board/ops.ts"
import { rowsOfPr, samePr } from "../../../../../modules/work-board/pr-rows.ts"
import { detailText, prNumbers, reflectedPrs, type BoardDetail } from "../../core/board.ts"
import { boardWorkerRows } from "../../core/board-workers.ts"
import { stagesOf } from "../../core/milestones.ts"
import { boardPath, writeBoard } from "../../lib/board/board-file.ts"
import { prMergeOps } from "../../lib/board/board-ops.ts"
import { itemSteps } from "../../lib/board/board.ts"
import { boardItemOf, settleCloudBoard } from "../../lib/cloud/board.ts"
import { actualOf } from "../../lib/cloud/prompt.ts"
import { cloudRecords, foundPr, movePr, surePr, unfinished, updateCloudRecord, type CloudRecord } from "../../lib/cloud/records.ts"
import { cloudPrOf, hideSession, prBasis, surePrOf } from "../../lib/cloud/track.ts"
import { mainCheckout } from "../../lib/git.ts"
import type { StepContext, StepResult, StepState } from "./context.ts"
import { reporter } from "./errors.ts"
import { log, oneLine, type OwnPr } from "./shared.ts"

// 끝난 기록의 보드 일을 다시 해 보는 시간
const SETTLE_MS = 60 * 60_000

// 틱 사이에 열리고 닫힌 PR 은 찾자마자 끝난다. 보드에 적지 못한 채 끝난 기록도 마저 적는다
const owed = (row: CloudRecord) => row.pr !== null && (row.itemPending || row.issueKey !== null || !row.prOnBoard || row.oldPr !== undefined)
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

// 번호를 아는 작업의 PR 본문으로 빠진 근거를 채우고, 남은 세션 주소를 지운다. 끝난 작업도 PR 이 열려 있으면 본다.
// 근거가 브랜치 이름뿐이면 자기 것으로 확실한 PR 로 번호를 바꾼다. mine 은 읽은 목록이어야 한다
export function settleBodies(repo: string, mine: OwnPr[]): void {
  for (const row of cloudRecords(repo)) {
    const pr = row.pr === null ? undefined : mine.find((one) => one.number === row.pr)
    const by = surePr(row) || !pr ? row.prBy : prBasis(row, pr.body)
    const sure = row.pr !== null && by === "branch" ? surePrOf(row, mine) : undefined
    if (sure) {
      relink(repo, row, sure)
      continue
    }
    if (!pr) continue
    if (by !== row.prBy) updateCloudRecord(repo, row.id, (entry) => void (entry.prBy = by))
    hideSession(by, pr)
  }
}

function relink(repo: string, row: CloudRecord, pr: OwnPr): void {
  const by = prBasis(row, pr.body)
  updateCloudRecord(repo, row.id, (entry) => {
    if (entry.pr !== row.pr || surePr(entry)) return
    movePr(entry, pr, Date.now(), by)
    entry.actual = actualOf(pr.body)
    log(`CLOUD-PR-MOVED ${row.id} #${row.pr} -> #${pr.number}`)
  })
  hideSession(by, pr)
}

// 항목의 PR 칸에 그 번호가 있는지
const listed = (item: Record<string, unknown> | undefined, pr: number): boolean => prNumbers(item?.pr).has(String(pr))

// 보드의 옛 번호를 새 번호로 바꿀 동작과, 바꾸지 않고 둔 이유. repo 는 PR 줄에 적힌 저장소다
function swapOps(item: Item, row: CloudRecord, old: { number: number; branch: string }, pr: number, repo: string, shared: boolean): { ops: BoardOp[]; kept: string[] } {
  const { id } = item
  const rows = rowsOfPr(item, repo, old.number)
  const workers = boardWorkerRows(item).filter((one) => one.pr === old.number)
  const merge = stagesOf(item)?.merge
  const step = itemSteps(item).find((one) => one.number === merge && new RegExp(`#${old.number}(?![0-9A-Za-z])`).test(one.text))
  if (prNumbers(item["merged-pr"]).has(String(old.number))) return { ops: [], kept: [`#${old.number} 의 머지가 이미 반영돼 되돌리지 않았다`] }
  if (!listed(item, old.number) && rows.length + workers.length === 0 && !step) return { ops: [], kept: [] }
  const keep = (why: string) => ({ ops: [], kept: [`#${old.number} 은 ${why} 떼지 않았다`] })
  if (item.status === "done") return keep("항목이 이미 끝나")
  if (row.boardPr !== old.number) return keep("사람이 적은 번호인지 가릴 수 없어")
  // 이 작업의 worker 줄과 PR 줄에는 settleCloudBoard 가 새 번호를 이미 걸었다. 옛 번호만 있는 줄은 다른 쪽이 붙인 것이다
  if (shared || workers.length || rows.some((one) => !one.prs.some((entry) => samePr(entry, repo, pr)))) return keep("다른 작업이나 줄도 그 번호를 써서")
  const ops: BoardOp[] = []
  const kept: string[] = []
  if (listed(item, old.number)) {
    if (!PR_LIST.test(String(item.pr))) return keep("사람이 PR 칸의 글을 고쳐")
    // 이미 머지로 반영했거나 되돌린 PR 을 다시 적으면 다음 PR 의 칸을 차지한다
    const next = [...prNumbers(item.pr)].flatMap((one) => (one !== String(old.number) ? [one] : reflectedPrs(item).has(String(pr)) ? [] : [String(pr)]))
    const branch = !item.branch || item.branch === old.branch || item.branch === row.specBranch ? { branch: row.branch } : {}
    ops.push({ kind: "set", id, fields: { pr: [...new Set(next)].join(", "), ...branch } })
  }
  for (const one of rows) ops.push({ kind: "pr-row", id, rowId: one.id, detach: String(old.number), repo })
  if (step) {
    // 보드 동기화가 번호를 적은 글 그대로일 때만 바꾼다. 번호를 뺀 글에 다시 적어 같은 글이 나오는지 본다
    const bare = step.text.replace(new RegExp(` #${old.number}(?![0-9A-Za-z])`), "")
    const details = (item.details as BoardDetail[]).map((line) => (detailText(line) === step.text ? bare : line))
    const written = (number: number) => prMergeOps({ ...item, details }, [String(number)])
    if (!step.done && written(old.number)[0]?.text === step.text) ops.push(...written(pr))
    else kept.push(`${step.number} 번 단계의 #${old.number} 은 사람이 쓴 글일 수 있어 두었다`)
  }
  return { ops, kept }
}

// 번호를 바꾼 작업의 보드를 맞춘다. 바꾸지 않고 둔 것이 있으면 알릴 글을 돌려준다. 보드에 쓰지 못하면 던지고 다음 틱에 다시 한다
function swapOnBoard(repo: string, row: CloudRecord): string | null {
  const { oldPr: old, pr } = row
  if (!old || pr === null) return null
  const item = boardItemOf(repo, row.item) as Item | undefined
  const shared = cloudRecords(repo).some((one) => one.id !== row.id && one.item === row.item && one.pr === old.number)
  const { ops, kept } = item ? swapOps(item, row, old, pr, mainCheckout(repo), shared) : { ops: [], kept: [] }
  if (item && ops.length) {
    // 정한 뒤에 항목이 바뀌었으면 쓰지 않는다
    const done = writeBoard(boardPath(repo), (board) => {
      const now = find(board, item.id)
      return now && sameItem(now, item) ? ops : { refuse: { kind: "stale", message: `읽은 뒤 ${item.id} 가 바뀌어 저장하지 않았다` } }
    })
    if (done.code !== 0) throw new Error(done.stderr.trim() || `보드 명령 종료 코드 ${done.code}`)
  }
  updateCloudRecord(repo, row.id, (entry) => {
    delete entry.oldPr
    if (entry.boardPr !== old.number) return
    if (ops.length) entry.boardPr = pr
    else delete entry.boardPr
  })
  return kept.length ? `이 작업의 PR 을 #${old.number} 에서 #${pr} 으로 바꿨다. 보드 항목 ${item!.id} 의 ${kept.join(". ")}. 확인하고 보드에 직접 맞춘다` : null
}

// 한 저장소의 작업에 PR 과 보드를 연결한다. mine 은 그 저장소의 내 열린 PR 이다. 연결하지 못한 이유를 돌려주고, 없으면 null 이다
export async function linkCloudPrs(repo: string, rows: CloudRecord[], mine: OwnPr[]): Promise<string | null> {
  const failed: string[] = []
  for (const given of rows) {
    // rows 를 읽은 뒤에 settleBodies 가 번호를 바꿨을 수 있다
    const row = cloudRecords(repo).find((entry) => entry.id === given.id)
    if (!row) continue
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
        if (row.pr === null) hideSession(prBasis(row, pr.body), pr)
      }
    }
    try {
      const now = cloudRecords(repo).find((entry) => entry.id === row.id)
      if (now) {
        // 항목을 아직 모르면 그 번호가 전부터 있었는지도 모른다
        const fresh = now.pr !== null && !now.prOnBoard && now.item !== null && !listed(boardItemOf(repo, now.item), now.pr)
        await settleCloudBoard(repo, now, log)
        if (fresh && listed(boardItemOf(repo, now.item), now.pr!)) updateCloudRecord(repo, row.id, (entry) => void (entry.boardPr = now.pr!))
        const kept = swapOnBoard(repo, now)
        if (kept) failed.push(`${row.id}: ${kept}`)
      }
    } catch (error) {
      failed.push(`${row.id}: ${oneLine(error)}`)
    }
    // 끝난 기록은 `cloud-done` 으로 멈출 수 없어 여기서 그친다. 지시서가 없으면 항목을 만들 수 없으므로 바로 그친다
    const left = cloudRecords(repo).find((entry) => entry.id === row.id)
    if (!left || unfinished(left) || !owed(left)) continue
    if (Date.now() - (left.endedAt ?? 0) < SETTLE_MS && !(left.itemPending && !existsSync(left.spec))) continue
    failed.push(`${row.id}: 끝난 작업의 보드 항목, 이슈, PR 연결을 마치지 못해 그만둔다. PR #${left.pr} 을 보드에 직접 적는다`)
    updateCloudRecord(repo, row.id, (entry) => {
      Object.assign(entry, { itemPending: false, issueKey: null, prOnBoard: true })
      delete entry.oldPr
    })
  }
  return failed.length ? `보드에 연결하지 못했다: ${failed.join("; ")}` : null
}
