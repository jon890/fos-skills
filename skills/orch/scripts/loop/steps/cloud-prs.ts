// 클라우드 PR 찾기: 끝나지 않은 클라우드 작업이나, 끝났지만 보드 연결이 남은 작업이 있을 때만 돈다. 저장소 설정을 꺼도 이미 도는 작업은 끝까지 본다.
//     이번 틱의 내 열린 PR 목록에서 작업의 PR 을 찾아(lib/cloud/track.ts) 기록을 pr-open 으로 바꾸고, PR 본문에 적힌 실제 모델과 effort 를 옮긴다.
//     보드 항목에는 PR 번호와 실제 브랜치를 적고, 시작할 때 연결하지 못한 이슈를 다시 연결한다. GitHub 는 이슈를 다시 연결할 때만 더 부른다.
//     첫 CI 결과를 아직 알리지 않은 PR 번호를 cloudFirst 로 넘긴다. CI 감시가 같은 실패를 따로 알리지 않게 하려는 것이다. 그 뒤의 실패는 클라우드 알림 단계(cloud-notices.ts)가 그 PR 을 연 세션에 보낸다.
//     PR 을 이 작업의 것으로 본 근거(prBy)도 적는다. 근거가 없거나 브랜치 이름뿐인 기록은 틱마다 지금 본문으로 다시 본다. 메인이 끝낸 작업의 PR 도 열려 있으면 본다. 담당 판정(loop/pr-ownership.ts)이 읽는다.
//     근거가 브랜치 이름뿐이면 틱마다 같은 목록에서 자기 표시나 세션 주소가 있는 PR 을 다시 찾아, 있으면 그 번호로 바꾼다(movePr). 남의 PR 이 같은 브랜치 이름으로 먼저 열렸을 수 있다.
//     이 작업을 인용만 한 PR 로 바꾸지 않게 처음 찾을 때보다 엄격한 근거만 쓴다(lib/cloud/track.ts 의 surePrOf).
//     옛 PR 이 닫혀 끝난 기록도 보고, 보드 항목이 끝나지 않았으면 다시 추적한다. 항목이 끝났거나 없으면 새 PR 이 있다고 한 번 알리기만 한다. 표시나 세션 주소로 확인된 기록은 다시 찾지 않고, 목록을 읽지 못한 틱에는 바꾸지 않는다.
//     닫혀 끝난 기록의 PR 이 같은 번호로 다시 열리면 이어서 추적한다(reopen). 보드 항목의 조건은 같고, 항목이 끝났거나 없으면 그대로 둔다. 메인이 끝낸 기록, 같은 브랜치로 더 늦게 시작한 작업이 있는 기록(지시서의 브랜치와 실제 브랜치를 모두 본다), 이 인스턴스의 PR 로 확인되지 않는 기록(loop/pr-ownership.ts)은 되살리지 않는다.
//     번호를 바꾸면 보드의 옛 번호와 「PR 머지」 단계의 번호도 바꾼다(swapOnBoard). 자동으로 적은 번호(기록의 boardPr. 보드 동기화가 먼저 적은 번호도 든다)만 바꾸고, 사람이 적었는지 가릴 수 없으면 두고 오류 알림으로 한 번 알린다.
//     PR 을 처음 찾았을 때 보드 동기화가 이미 다른 PR 의 번호를 적어 두었으면 그 번호도 같은 규칙으로 바꾼다(lib/cloud/records.ts 의 foundPr).
//     메인이 끝낸 기록은 보드를 건드리지 않는다. 같은 항목과 지시서 브랜치로 더 늦게 시작한 작업이 있으면 보드 줄이 그 작업의 것이라 쓰지 않고 한 번 알린다(heldBoard).
//     본문의 세션 주소는 번호와 근거를 적은 뒤에 지우고, 지우지 못했으면 다음 틱에 다시 지운다.
//     담당 저장소의 작업은 cloud-covered.ts 가 linkCloudPrs 에 그 저장소의 PR 목록을 주어 돈다. cloudFirst 는 이 저장소의 번호만 담는다.
import { reconcileCodex } from "../../lib/cloud/codex-pr.ts"
import { existsSync } from "node:fs"
import { find, PR_LIST, sameItem, type BoardOp, type Item } from "../../../../../modules/work-board/ops.ts"
import { rowsOfPr, samePr } from "../../../../../modules/work-board/pr-rows.ts"
import { detailText, prNumbers, reflectedPrs, type BoardDetail } from "../../core/board.ts"
import { boardWorkerRows } from "../../core/board-workers.ts"
import { boardPath, writeBoard } from "../../lib/board/board-file.ts"
import { prMergeOps } from "../../lib/board/board-ops.ts"
import { boardItemOf, listed, mergeStepOf, prWritten, settleCloudBoard } from "../../lib/cloud/board.ts"
import { actualOf } from "../../lib/cloud/prompt.ts"
import {
  cloudRecords,
  editCloudRecords,
  foundPr,
  leftEnded,
  mainEnded,
  movePr,
  prGone,
  reopenPr,
  surePr,
  unfinished,
  updateCloudRecord,
  type CloudRecord,
  type PrBasis,
} from "../../lib/cloud/records.ts"
import { cloudPrOf, hideSession, prBasis, surePrOf } from "../../lib/cloud/track.ts"
import { mainCheckout } from "../../lib/git.ts"
import { peerPrFilter } from "../pr-ownership.ts"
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
      relink(repo, row, sure.pr, sure.by)
      continue
    }
    if (!pr) continue
    if (by !== row.prBy) updateCloudRecord(repo, row.id, (entry) => void (entry.prBy = by))
    if (prGone(row) && !leftEnded(row)) reopen(repo, row, pr)
    hideSession(by, pr)
  }
}

// 끝난 기록을 다시 추적해도 되는지. 마무리까지 끝난 항목이 후속 PR 때문에 다시 도는 것으로 보이면 같은 지시서를 띄우지 못한다. 지운 항목도 끝난 것으로 본다
function openItem(repo: string, row: CloudRecord): boolean {
  if (row.item === null) return true
  const item = boardItemOf(repo, row.item)
  return item !== undefined && item.status !== "done"
}

// 닫혀 끝난 기록의 PR 이 열린 목록에 다시 있으면 이어서 추적한다. 보드나 담당 범위를 읽지 못하면 다음 틱에 다시 본다.
// 틱이 함께 쓰는 ctx.skipPeerPr 는 처음 부를 때 클라우드 기록을 읽어 둔다. 여기서 부르면 뒤 단계가 이번 틱에 찾은 PR 을 모르므로 따로 만든다
function reopen(repo: string, row: CloudRecord, pr: OwnPr): void {
  try {
    if (!openItem(repo, row) || peerPrFilter(repo)(pr.number, pr.branch)) return
  } catch (error) {
    log(`CLOUD-PR-WAIT ${row.id} 보드나 담당 범위를 읽지 못해 다시 열린 PR #${pr.number} 을 추적하지 않는다: ${oneLine(error)}`)
    return
  }
  editCloudRecords(repo, (rows) => {
    const entry = rows.find((one) => one.id === row.id)
    if (!entry || entry.pr !== pr.number || !prGone(entry) || entry.endedAt !== row.endedAt) return
    // 같은 브랜치로 더 늦게 시작한 작업이나 그 PR 을 추적하는 작업이 있으면 두 세션이 한 브랜치를 고치게 된다. 세션을 만들지 못한 작업은 이어받은 것이 아니다.
    // 세션이 지시서와 다른 이름의 브랜치로 PR 을 열 수 있어, 두 작업의 지시서 브랜치와 실제 브랜치, PR 의 브랜치를 모두 비교한다
    const branches = [entry.specBranch, entry.branch, pr.branch]
    const sameBranch = (one: CloudRecord) => branches.includes(one.specBranch) || branches.includes(one.branch)
    const taken = (one: CloudRecord) => (unfinished(one) && one.pr === pr.number) || (one.startedAt > entry.startedAt && one.failure === null && sameBranch(one))
    if (rows.some((one) => one.id !== entry.id && taken(one))) return
    reopenPr(entry, Date.now())
    log(`CLOUD-PR-REOPENED ${entry.id} #${pr.number}`)
  })
}

function relink(repo: string, row: CloudRecord, pr: OwnPr, by: PrBasis): void {
  let revive = true
  try {
    if (prGone(row)) revive = openItem(repo, row)
  } catch (error) {
    log(`CLOUD-PR-WAIT ${row.id} 보드를 읽지 못해 PR 을 #${pr.number} 으로 바꾸지 않는다: ${oneLine(error)}`)
    return
  }
  let moved = false
  updateCloudRecord(repo, row.id, (entry) => {
    // 그 사이 메인이 끝냈거나 다른 틱이 끝낸 기록은 다음 틱에 지금 상태로 다시 본다
    if (entry.pr !== row.pr || entry.state !== row.state || entry.note !== row.note || surePr(entry)) return
    movePr(entry, pr, Date.now(), by, revive)
    entry.actual = actualOf(pr.body)
    log(`CLOUD-PR-MOVED ${row.id} #${row.pr} -> #${pr.number}`)
    moved = true
  })
  // 바꾸지 못했는데 주소를 지우면 다음 틱에 이 PR 을 고를 근거가 없다
  if (moved) hideSession(by, pr)
}

// 보드의 옛 번호를 새 번호로 바꿀 동작과, 바꾸지 않고 둔 이유. repo 는 PR 줄에 적힌 저장소다
function swapOps(item: Item, row: CloudRecord, old: { number: number; branch: string }, pr: number, repo: string, shared: boolean): { ops: BoardOp[]; kept: string[] } {
  const { id } = item
  const rows = rowsOfPr(item, repo, old.number)
  const workers = boardWorkerRows(item).filter((one) => one.pr === old.number)
  const step = mergeStepOf(item, old.number)
  if (prNumbers(item["merged-pr"]).has(String(old.number))) return { ops: [], kept: [`#${old.number} 의 머지가 이미 반영돼 되돌리지 않았다`] }
  if (!listed(item, old.number) && rows.length + workers.length === 0 && !step) return { ops: [], kept: [] }
  const keep = (why: string) => ({ ops: [], kept: [`#${old.number} 은 ${why} 떼지 않았다`] })
  if (item.status === "done") return keep("항목이 이미 끝나")
  if (row.boardPr !== old.number) return keep("사람이 적은 번호인지 가릴 수 없어")
  // 이 작업의 worker 줄과 PR 줄에는 settleCloudBoard 가 새 번호를 이미 걸었다. 옛 번호만 있는 줄은 다른 쪽이 붙인 것이다
  if (shared || workers.length || rows.some((one) => !one.prs.some((entry) => samePr(entry, repo, pr)))) return keep("다른 작업이나 줄도 그 번호를 써서")
  // 옛 번호가 빠지고 새 번호도 없이 다른 값이 있으면 사람이 고친 것이다. 단계만 바꾸면 칸과 단계가 서로 다른 PR 을 가리킨다
  if (!listed(item, old.number) && !listed(item, pr) && String(item.pr ?? "").trim()) return keep("사람이 PR 칸을 다른 값으로 고쳐")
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

const movedText = (row: CloudRecord): string => `이 작업의 PR 을 #${row.oldPr!.number} 에서 #${row.pr} 으로 바꿨다`

// 번호를 바꿨지만 보드에 쓰지 않을 이유. 써도 되면 null 이다
function heldBoard(repo: string, row: CloudRecord): string | null {
  if (leftEnded(row)) return `새 PR #${row.pr} 이 열려 있다. 보드 항목 ${row.item} 이 끝났거나 없어 다시 추적하지 않는다. 이어서 볼 PR 인지 확인한다`
  if (mainEnded(row)) return `${movedText(row)}. 메인이 끝낸 작업이라 보드는 맞추지 않았다. 옛 번호가 남았는지 확인한다`
  // 세션을 만들지 못한 작업은 이어받은 것이 아니다. 항목을 아직 모르는 작업은 브랜치로만 본다
  const next = cloudRecords(repo).find(
    (one) => one.id !== row.id && one.startedAt > row.startedAt && one.failure === null && one.specBranch === row.specBranch && (row.itemPending ? true : row.item !== null && one.item === row.item),
  )
  return next ? `${movedText(row)}. 같은 항목을 더 늦게 시작한 작업 ${next.id} 이 있어 보드에 쓰지 않았다. 보드의 번호가 맞는지 확인한다` : null
}

// 번호를 바꾼 작업의 보드를 맞춘다. wrote 는 이번에 새 번호를 직접 적었다는 뜻이다. 바꾸지 않고 둔 것이 있으면 알릴 글을 돌려준다. 보드에 쓰지 못하면 던지고 다음 틱에 다시 한다
function swapOnBoard(repo: string, row: CloudRecord, wrote: boolean): string | null {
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
    if (ops.length || wrote) entry.boardPr = pr
    else delete entry.boardPr
  })
  return kept.length ? `${movedText(row)}. 보드 항목 ${item!.id} 의 ${kept.join(". ")}. 확인하고 보드에 직접 맞춘다` : null
}

// 한 저장소의 작업에 PR 과 보드를 연결한다. mine 은 그 저장소의 내 열린 PR 이다. 연결하지 못한 이유와 한 번 알릴 일을 돌려주고, 없으면 null 이다
export async function linkCloudPrs(repo: string, rows: CloudRecord[], mine: OwnPr[]): Promise<string | null> {
  const failed: string[] = []
  // 실패가 아니라 한 번 알리고 끝나는 일
  const told: string[] = []
  for (const given of rows) {
    if (given.codex && given.state === "running" && !given.codex.handoff) {
      try {
        reconcileCodex(repo, given.id)
      } catch {
        failed.push("Codex 작업 " + given.id + " 처리 실패")
        continue
      }
    }
    // rows 를 읽은 뒤에 settleBodies 가 번호를 바꿨을 수 있다
    const row = cloudRecords(repo).find((entry) => entry.id === given.id)
    if (!row) continue
    const pr = row.codex ? undefined : row.pr === null ? cloudPrOf(row, mine) : mine.find((one) => one.number === row.pr)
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
      let now = cloudRecords(repo).find((entry) => entry.id === row.id) ?? null
      const held = now?.oldPr && heldBoard(repo, now)
      if (held) {
        now = updateCloudRecord(repo, row.id, (entry) => {
          entry.prOnBoard = true
          delete entry.oldPr
          delete entry.boardPr
        })
        told.push(`${row.id}: ${held}`)
      }
      if (now) {
        // 항목을 아직 모르면 그 번호가 전부터 있었는지도 모른다
        const before = now.item === null ? undefined : boardItemOf(repo, now.item)
        const fresh = now.pr !== null && !now.prOnBoard && before !== undefined && !prWritten(before, mainCheckout(repo), now.pr)
        await settleCloudBoard(repo, now, log)
        const wrote = fresh && listed(boardItemOf(repo, now.item), now.pr!)
        if (now.oldPr) {
          const kept = swapOnBoard(repo, now, wrote)
          if (kept) told.push(`${row.id}: ${kept}`)
        } else if (wrote) {
          const { pr: number } = now
          updateCloudRecord(repo, row.id, (entry) => void (entry.boardPr = number!))
        }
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
  return [...(failed.length ? [`보드에 연결하지 못했다: ${failed.join("; ")}`] : []), ...told].join("; ") || null
}
