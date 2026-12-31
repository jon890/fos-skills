// 기능 항목의 PR 줄(`pr-rows`) 규칙. 보드 명령(board.ts), 보드 창(register.js), orch 가 같은 함수를 쓴다.
// 계약은 docs/features/board/board-feature-pr-rows/spec.md 와 design.md 가 소유한다. 창도 읽으므로 node 모듈을 import 하지 않는다.
// 줄의 형식은 board.schema.ts 의 PrRow 가 정한다.
import { prNumbers } from "../../skills/orch/scripts/core/board-pr-stages.ts"
import type { PrRow, RowPr } from "./board.schema.ts"

export type { PrRow, RowPr } from "./board.schema.ts"

export type TableRow = { number: number; name: string; requirements: string[]; predecessors: number[] }
export type MergedTablePr = { row: number; repo: string; number: number }
type Item = Record<string, unknown>
type WorkerRow = Record<string, unknown>

export const ROW_STATUS = {
  before: "차례 전",
  plan: "계획 전",
  working: "작업 중",
  ci: "CI 대기",
  review: "리뷰 대기",
  merge: "머지 대기",
  decision: "사용자 결정 대기",
  merged: "머지됨",
} as const
// 사용자 결정 대기 줄의 기본 기다림
const DECISION_WAIT = "사용자 결정"
// 열린 PR 이 여럿일 때 가장 앞선 병목을 고르는 순서
export const OPEN_ORDER: readonly string[] = [ROW_STATUS.ci, ROW_STATUS.review, ROW_STATUS.merge]

const isObject = (value: unknown): value is Record<string, unknown> => value !== null && typeof value === "object" && !Array.isArray(value)

// 항목의 PR 줄. 형식이 틀린 줄은 버린다. 돌려준 객체는 항목에 든 것 그대로라 고치면 항목이 바뀐다
export function prRowsOf(item: Item | null | undefined): PrRow[] {
  const rows = item?.["pr-rows"]
  if (!Array.isArray(rows)) return []
  return rows.filter((row): row is PrRow => isObject(row) && typeof row.id === "string" && typeof row.name === "string" && Array.isArray(row.prs))
}

export function hasPrRows(item: Item | null | undefined): boolean {
  return prRowsOf(item).length > 0
}

export function rowMerged(row: PrRow): boolean {
  return row.prs.length > 0 && row.prs.every((pr) => pr.merged === true)
}

// 줄 머리. 표에 있는 줄은 `PR2`, 표에서 빠진 줄은 머리 없이 이름만 쓴다
export function rowLabel(row: PrRow): string {
  return row.number === null ? "" : `PR${row.number}`
}

function prList(row: PrRow): string {
  return row.prs.map((pr) => `#${pr.number}`).join(", ")
}

function rowHeading(row: PrRow): string {
  return [rowLabel(row), row.name, prList(row)].filter(Boolean).join(" ")
}

// REQ3 의 한 줄 글. 진행 문구가 있으면 그 문구를, 없으면 자동 상태를 보이고 문구를 적은 뒤 상태가 바뀌면 괄호로 붙인다
export function rowText(row: PrRow): string {
  const progress = row.progress ? row.progress.text + (row.progress.status !== row.status ? ` (${row.status})` : "") : row.status
  const wait = row["wait-note"] ?? row.wait
  return [rowHeading(row), progress, ...(wait ? [`기다림: ${wait}`] : [])].join(" · ")
}

// 보드 창에 그릴 글. 상태로 「사용자 결정 대기」 가 보이는데 기다림도 「사용자 결정」 이면 기다림을 뺀다. 저장한 값과 rowText(보드 명령, 상태 확인 요청문)는 그대로다
export function rowPaneText(row: PrRow, showsPrStatus = false): string {
  if (showsPrStatus && row.open?.status === row.status) {
    const note = row["wait-note"]
    return [rowHeading(row), row.progress?.text, ...(note ? [`기다림: ${note}`] : [])].filter(Boolean).join(" · ")
  }
  const statusShown = !row.progress || row.progress.status !== row.status
  const repeated = statusShown && row.status === ROW_STATUS.decision && (row["wait-note"] ?? row.wait) === DECISION_WAIT
  return rowText(repeated ? { ...row, wait: undefined, "wait-note": undefined } : row)
}

// 저장된 작업 중은 배정 이력이다. 실제 활동은 두 창 모두 본문 뒤에 별도로 붙인다.
export function liveRowText(row: PrRow, activity?: { working: boolean; answering: boolean }, showsPrStatus = false) {
  if (row.status !== ROW_STATUS.working) return rowPaneText(row, showsPrStatus)
  const wait = row["wait-note"] ?? (showsPrStatus && row.open?.status === row.status ? undefined : row.wait)
  const note = row.progress?.text || (activity?.working || activity?.answering ? "" : "배정")
  return [rowHeading(row), note, wait ? "기다림: " + wait : ""].filter(Boolean).join(" · ")
}

// REQ7 의 묶은 줄. `머지됨: PR1 #1060, PR2 #1100`
export function mergedGroupText(rows: PrRow[]): string {
  return "머지됨: " + rows.map((row) => [rowLabel(row) || row.name, prList(row)].filter(Boolean).join(" ")).join(", ")
}

// 화면과 list 가 그릴 순서. 머지된 줄이 둘 이상이면 한 줄로 묶어 맨 위에 두고 나머지는 저장 순서다
export function rowViews(item: Item): Array<{ kind: "merged-group"; rows: PrRow[]; text: string } | { kind: "row"; row: PrRow; text: string }> {
  const rows = prRowsOf(item)
  const merged = rows.filter(rowMerged)
  const group = merged.length > 1
  return [
    ...(group ? [{ kind: "merged-group" as const, rows: merged, text: mergedGroupText(merged) }] : []),
    ...rows.filter((row) => !group || !rowMerged(row)).map((row) => ({ kind: "row" as const, row, text: rowText(row) })),
  ]
}

function workerRows(item: Item): WorkerRow[] {
  return Array.isArray(item.workers) ? item.workers.filter(isObject) : []
}

// 그 줄에 배정된 작업 중 워커 줄
export function rowWorkers(item: Item, row: PrRow): WorkerRow[] {
  return workerRows(item).filter((worker) => worker["pr-row"] === row.id && worker.status === "working")
}

// 아직 머지되지 않은 앞 줄. 표 순서로 낸다
export function rowBlockers(rows: PrRow[], row: PrRow): PrRow[] {
  return rows.filter((one) => row.after.includes(one.id) && !rowMerged(one))
}

// 차례가 됐는가. 머지되지 않았고 남은 앞 줄이 없다
export function rowReady(rows: PrRow[], row: PrRow): boolean {
  return !rowMerged(row) && rowBlockers(rows, row).length === 0
}

// 자동 상태와 기본 기다림을 다시 계산한다. 줄이나 워커 배정을 고친 쓰기 뒤에 부른다
export function settleRows(item: Item): void {
  const rows = prRowsOf(item)
  for (const row of rows) {
    if (rowMerged(row)) {
      row.status = ROW_STATUS.merged
      // 모든 연결 PR 이 머지되면 덮어쓰기와 마지막 조회 값을 지운다
      for (const key of ["wait", "progress", "wait-note", "open", "decision"] as const) delete row[key]
      continue
    }
    if (!row.prs.some((pr) => !pr.merged)) delete row.open
    const blockers = rowBlockers(rows, row)
    const working = rowWorkers(item, row).length > 0
    if (!working) delete row.decision
    if (blockers.length > 0) {
      row.status = ROW_STATUS.before
      row.wait = `${blockers.map((one) => rowLabel(one) || one.name).join(", ")} 머지`
    } else if (row.decision) {
      row.status = ROW_STATUS.decision
      row.wait = DECISION_WAIT
    } else if (row.open) {
      // 상태가 빈 글이면 열린 PR 은 없고 해결할 이유만 있다(머지 없이 닫힌 PR). 상태는 워커 유무로 정한다
      row.status = row.open.status || (working ? ROW_STATUS.working : ROW_STATUS.plan)
      if (row.open.wait) row.wait = row.open.wait
      else delete row.wait
    } else {
      row.status = working ? ROW_STATUS.working : ROW_STATUS.plan
      delete row.wait
    }
  }
}

function nextRowId(used: Iterable<string>): string {
  const max = Math.max(0, ...[...used].map((id) => Number(/^r(\d+)$/.exec(id)?.[1] ?? 0)))
  return `r${max + 1}`
}

// REQ8. 새 표와 옛 줄을 이름으로 대조한다. 이름이 같은 줄은 식별자, PR, 문구를 가진 채 새 순번과 자리로 옮긴다.
// 표에 없는 줄 가운데 머지된 줄과 끝나지 않은 PR 이 걸린 줄(kept)은 표 뒤에 남기고, PR 이 없는 미머지 줄(removed)은 없앤다
export function reconcileRows(old: PrRow[], table: TableRow[]): { rows: PrRow[]; kept: PrRow[]; removed: PrRow[] } {
  const pool = [...old]
  const used = new Set(old.map((row) => row.id))
  const byNumber = new Map<number, PrRow>()
  const rows = table.map((entry) => {
    const name = entry.name.trim()
    const at = pool.findIndex((row) => row.name.trim() === name)
    const found = at >= 0 ? pool.splice(at, 1)[0] : undefined
    const id = found?.id ?? nextRowId(used)
    used.add(id)
    const row: PrRow = { ...(found ?? { status: ROW_STATUS.plan, prs: [] }), id, number: entry.number, name, requirements: [...entry.requirements], after: [] }
    delete row.was
    byNumber.set(entry.number, row)
    return row
  })
  for (const entry of table) byNumber.get(entry.number)!.after = entry.predecessors.flatMap((number) => byNumber.get(number)?.id ?? [])
  const kept: PrRow[] = []
  const removed: PrRow[] = []
  for (const row of pool) {
    if (!rowMerged(row) && row.prs.length === 0) {
      removed.push(row)
      continue
    }
    const left: PrRow = { ...row, ...(row.number === null ? {} : { was: row.number }), number: null, after: [] }
    rows.push(left)
    if (!rowMerged(row)) kept.push(left)
  }
  return { rows, kept, removed }
}

// 설계 표를 항목에 적용한다. 없앤 줄에 배정됐던 워커 줄의 배정도 푼다(unassigned 는 그 워크트리 이름이다)
export function applyTable(item: Item, table: TableRow[], commit: string, mergedPr?: MergedTablePr): { created: PrRow[]; kept: PrRow[]; removed: PrRow[]; unassigned: string[] } {
  const before = new Set(prRowsOf(item).map((row) => row.id))
  const { rows, kept, removed } = reconcileRows(prRowsOf(item), table)
  // 첫 설계 표를 만든 PR 이 구현도 마쳤다면 그 줄에 이미 머지된 PR 로 등록한다
  if (mergedPr) {
    const row = rows.find((one) => one.number === mergedPr.row)
    if (!row || before.size > 0) throw new Error(`처음 만드는 PR 줄 ${mergedPr.row} 에만 설계 PR 을 걸 수 있다`)
    row.prs.push({ repo: mergedPr.repo, number: mergedPr.number, merged: true })
  }
  item["pr-rows"] = rows
  item["pr-rows-design"] = commit
  const gone = new Set(removed.map((row) => row.id))
  const unassigned: string[] = []
  for (const worker of workerRows(item)) {
    if (typeof worker["pr-row"] !== "string" || !gone.has(worker["pr-row"])) continue
    // 배정이 풀린 워커는 표시를 남긴다. 그 워커의 이후 PR 을 다른 줄에 추측해 붙이지 않고, 다시 배정하라는 알림의 근거로 쓴다
    setWorkerRow(worker, { via: "release", lost: true })
    unassigned.push(String(worker.worktree ?? ""))
  }
  settleRows(item)
  return { created: rows.filter((row) => !before.has(row.id)), kept, removed, unassigned }
}

// 같은 PR 인가. 저장소를 모르는 쪽이 있으면 번호만 본다
export function samePr(pr: RowPr, repo: string, number: number): boolean {
  return pr.number === number && (!pr.repo || !repo || pr.repo === repo)
}

// 그 PR 이 걸린 줄들
export function rowsOfPr(item: Item, repo: string, number: number): PrRow[] {
  return prRowsOf(item).filter((row) => row.prs.some((pr) => samePr(pr, repo, number)))
}

// 줄에 실제 PR 을 더한다. 이미 있으면 저장소만 채운다. 바뀌었으면 true
export function addRowPr(row: PrRow, repo: string, number: number): boolean {
  const found = row.prs.find((pr) => samePr(pr, repo, number))
  if (!found) {
    row.prs.push({ repo, number })
    return true
  }
  if (!found.repo && repo) {
    found.repo = repo
    return true
  }
  return false
}

// worker 줄을 PR 줄에 배정하거나 푸는 경로. 경로마다 옛 PR 을 지우는 때와 줄에 거는 PR 이 달라 여기 모은다
export type RowMove =
  // worker-add --feature-stage 가 구현 이후 단계를 줄에 배정한다. 이번에 PR 을 주지 않았고 줄이 바뀌었거나(배정이 없던 worker 포함) 브랜치가 바뀌면 옛 PR 을 지운다
  | { via: "stage"; row: PrRow; repo: string; changedBranch: boolean; givenPr: boolean }
  // 단계 없는 worker-add 가 줄 번호나 대상 PR 로 배정한다. 이번에 PR 을 주지 않았고 다른 줄에서 옮겼거나 브랜치가 바뀌면 옛 PR 을 지운다. 줄 번호로 배정했을 때만 PR 을 건다
  | { via: "worker"; row: PrRow; repo: string; changedBranch: boolean; givenPr: boolean; byNumber: boolean }
  // pr-row --assign. 항목이 이미 머지를 반영한 PR(merged)은 앞 작업의 것이라 지우고, 남은 PR 은 줄에 건다
  | { via: "assign"; row: PrRow; repo: string; merged: readonly string[] }
  // undo 가 기록한 배정으로 돌린다. 기능 단계 연결, 보고 표시, PR 은 기록이 따로 돌린다
  | { via: "restore"; rowId: string | null }
  // 배정을 푼다. 줄이 사라졌으면 lost 로 표시를 남기고, 단계 줄로 일하는 worker 로 바뀌었으면 표시도 지운다
  | { via: "release"; lost: boolean }

// worker 줄을 PR 줄에 배정하거나 푼다. 옛 PR, 옛 기능 단계 연결, 보고 표시, 배정 풀림 표시의 정리와 줄의 PR 연결은 이 함수만 한다.
// 정리가 빠지면 머지된 PR 이 새 줄에 걸리거나, 끝난 단계의 PR 로 읽혀 줄이 끝나지 않는다
export function setWorkerRow(worker: WorkerRow, move: RowMove): void {
  if (move.via === "release") {
    delete worker["pr-row"]
    if (move.lost) worker["pr-row-lost"] = true
    else delete worker["pr-row-lost"]
    return
  }
  if (move.via === "restore") {
    if (move.rowId === null) {
      delete worker["pr-row"]
      return
    }
    worker["pr-row"] = move.rowId
    delete worker["pr-row-lost"]
    return
  }
  const { row } = move
  const old = worker["pr-row"]
  const own = [...prNumbers(worker.pr)]
  const open = own.filter((number) => !(move.via === "assign" && move.merged.includes(number)))
  const drop =
    move.via === "stage"
      ? !move.givenPr && (old !== row.id || move.changedBranch)
      : move.via === "worker"
        ? !move.givenPr && (move.changedBranch || (old !== undefined && old !== row.id))
        : own.length > 0 && open.length === 0
  if (drop) worker.pr = null
  worker["pr-row"] = row.id
  delete worker["pr-row-lost"]
  // 기능 단계 연결과 보고 표시가 남으면 이 줄의 PR 머지를 끝난 단계의 PR 이나 PR 없는 보고로 읽어 줄이 끝나지 않는다
  delete worker["feature-steps"]
  delete worker["feature-report"]
  // worker-add 는 PR 칸이 번호 하나일 때만 건다. pr-row --assign 은 설명이 붙은 칸(`#492 (v2)`)도 읽고, 머지를 반영하지 않은 번호가 여럿이면 어느 PR 이 이 줄의 것인지 몰라 걸지 않는다
  const link = move.via === "stage" ? typeof worker.pr === "number" : move.via === "worker" ? move.byNumber && typeof worker.pr === "number" : open.length === 1
  // 머지를 반영한 번호를 빼고 하나만 남긴다. 여럿이면 나중에 그 PR 을 옮기거나 뗄 때 이 worker 의 배정이 따라가지 않는다
  if (link && move.via === "assign" && own.length > 1) worker.pr = Number(open[0])
  if (link) addRowPr(row, move.repo, move.via === "assign" ? Number(open[0]) : (worker.pr as number))
}

// 그 PR 의 머지를 줄에 적는다. 걸린 줄이 없으면 빈 목록이다
export function mergeRowPr(item: Item, repo: string, number: number): PrRow[] {
  const rows = rowsOfPr(item, repo, number)
  for (const row of rows)
    for (const pr of row.prs)
      if (samePr(pr, repo, number)) {
        pr.merged = true
        if (!pr.repo && repo) pr.repo = repo
      }
  if (rows.length > 0) settleRows(item)
  return rows
}

// 진행률에 더할 [머지된 줄 수, 전체 줄 수]. 묶은 줄도 PR 수만큼 센다
export function rowsProgress(item: Item): [number, number] {
  const rows = prRowsOf(item)
  return [rows.filter(rowMerged).length, rows.length]
}

const HIDDEN_STAGE = /^\s*\d+[.)]?\s+(?:\[(?:auto|ask)\]\s+)?기능 (?:implementation|verify|docs-consolidate)(?:\s|$)/
const FINAL_STAGE = /^\s*\d+[.)]?\s+(?:\[(?:auto|ask)\]\s+)?기능 (?:verify|docs-consolidate)(?:\s|$)/

// PR 줄이 생긴 항목에서 화면과 진행률에서 빼는 구현 이후 자동 단계 줄인가. text 는 앞 표시(✓ 등)를 뗀 줄 글이다.
// PR 줄이 모두 머지된 뒤의 기능 전체 verify, docs-consolidate 는 끝나지 않았으면(done 이 false) 숨기지 않는다.
// 숨기면 마지막 PR 머지 때 항목이 done 이 되고 남은 기능 검증 단계가 보드에서 사라진다. done 을 주지 않으면 예전처럼 숨긴다
export function hiddenStageLine(item: Item, text: string, done?: boolean): boolean {
  // 설명은 `: 설명` 이나 붙여 쓴 괄호로 시작한다(feature-stages.ts 의 STAGE_TAIL 과 같다)
  const head = text.split(/[:(（]/, 1)[0]
  if (!hasPrRows(item) || !HIDDEN_STAGE.test(head)) return false
  return !(done === false && FINAL_STAGE.test(head) && prRowsOf(item).every(rowMerged))
}

// 기능 단계 글(`기능 implementation 2/3`)이 구현 이후 단계인가. 띄울 때 PR 줄에 배정할지 정한다
export function laterStage(stage: string): boolean {
  return /^기능 (?:implementation|verify|docs-consolidate)(?:\s|$)/.test(stage)
}

// 브랜치 이름 끝 쪽의 `-prN` 번호. 없으면 undefined
export function branchRowNumber(branch: string | null | undefined): number | undefined {
  const found = [...String(branch ?? "").matchAll(/-pr(\d+)(?!\d)/gi)].at(-1)
  const number = found ? Number(found[1]) : 0
  return number > 0 ? number : undefined
}

// 기능 단계 글(`기능 implementation 2/4`)의 설계 PR 나눔 번호. 구현 단계가 아니면 undefined
export function stagePart(stages: readonly string[] | undefined): number | undefined {
  for (const stage of stages ?? []) {
    const found = /^기능 implementation ([1-9]\d*)\/\d+(?:\s|$)/.exec(stage.replace(/^\[(?:auto|ask)\] /, ""))
    if (found) return Number(found[1])
  }
  return undefined
}

// 줄을 고르는 규칙(REQ6). 번호(지시서 pr_row)를 주면 그 줄, PR 을 주면 그 PR 이 걸린 한 줄, 그 worker 가 이미 맡은 미머지 줄(keep),
// 브랜치 이름의 -prN, 설계 PR 나눔 번호(part) 순으로 고른다. 근거가 모두 없으면 null 이다. 가장 앞 미머지 줄로 추측하지 않는다.
// 근거가 가리키는 줄이 없거나 서로 다르면 이유 글을 돌려준다
export function pickRow(item: Item, want: { number?: number; rowId?: string; pr?: number; repo?: string; keep?: string; branch?: string | null; part?: number }): PrRow | string | null {
  const rows = prRowsOf(item)
  const label = (row: PrRow) => rowLabel(row) || row.name
  const listed =
    rows
      .filter((row) => row.number !== null)
      .map((row) => `${row.number} ${row.name}`)
      .join(", ") || "없음"
  const byPr = want.pr === undefined ? [] : rowsOfPr(item, want.repo ?? "", want.pr)
  let explicit: PrRow | undefined
  if (want.rowId !== undefined) {
    explicit = rows.find((row) => row.id === want.rowId)
    if (!explicit) return `PR 줄 ${want.rowId} 가 없다. 있는 줄: ${rows.map((row) => `${row.id} ${row.name}`).join(", ") || "없음"}`
  } else if (want.number !== undefined) {
    explicit = rows.find((row) => row.number === want.number)
    if (!explicit) return `PR 줄 ${want.number} 가 없다. 있는 줄: ${listed}`
  }
  if (explicit) {
    if (byPr.length === 1 && byPr[0] !== explicit) return `지시서의 PR 줄 ${label(explicit)} 과 PR #${want.pr} 가 걸린 줄 ${label(byPr[0])} 이 다르다`
    return explicit
  }
  if (byPr.length === 1) return byPr[0]
  const kept = want.keep === undefined ? undefined : rows.find((row) => row.id === want.keep && !rowMerged(row))
  if (kept) return kept
  for (const [number, source] of [
    [branchRowNumber(want.branch), `브랜치 이름 ${want.branch} 의 PR 번호`],
    [want.part, "설계 PR 나눔 번호"],
  ] as const) {
    if (number === undefined) continue
    const found = rows.find((row) => row.number === number)
    if (!found) return `${source} ${number} 에 맞는 PR 줄이 없다. 있는 줄: ${listed}`
    return found
  }
  return null
}

// 줄을 고를 근거가 없을 때 알리는 글
export function unpickedText(id: string, worktree: string): string {
  return `PR 줄을 고를 근거(지시서 board.pr_row, 브랜치 이름의 -prN, 설계 PR 나눔 번호)가 없어 줄에 붙이지 않았다. orch board pr-row ${id} <번호> --assign ${worktree} 로 붙인다`
}

// 줄에서 PR 을 뗀다. 뗐으면 true
export function detachRowPr(row: PrRow, repo: string, number: number): boolean {
  const before = row.prs.length
  row.prs = row.prs.filter((pr) => !samePr(pr, repo, number))
  return row.prs.length !== before
}

// PR 을 다른 줄로 옮긴다. 걸린 줄에서 떼고 대상 줄에 건다. 어느 줄에도 없던 PR 은 merged 를 따라 머지로 적는다
export function moveRowPr(item: Item, target: PrRow, repo: string, number: number, merged: boolean): { from: PrRow[]; changed: boolean } {
  const from = rowsOfPr(item, repo, number).filter((row) => row !== target)
  const was = [...from, target].flatMap((row) => row.prs.filter((pr) => samePr(pr, repo, number)))
  const isMerged = merged || was.some((pr) => pr.merged === true)
  const known = was.find((pr) => pr.repo)?.repo ?? repo
  for (const row of from) detachRowPr(row, repo, number)
  const existing = target.prs.find((pr) => samePr(pr, repo, number))
  let changed = from.length > 0
  if (!existing) {
    target.prs.push({ repo: known, number, ...(isMerged ? { merged: true } : {}) })
    changed = true
  } else if (isMerged && existing.merged !== true) {
    existing.merged = true
    changed = true
  }
  return { from, changed }
}

// 항목을 끝낼 때인가. 줄이 모두 머지됐고 다른 미완료 단계가 없다
export function rowsItemDone(item: Item, openSteps: number): boolean {
  const rows = prRowsOf(item)
  return rows.length > 0 && rows.every(rowMerged) && openSteps === 0
}

const PROGRESS_WORDS = /머지|병합|열림|열렸|열었|리뷰|통과|실패|반영|(?<![A-Za-z])(?:CI|merged?|opened?|review(?:ed)?|push(?:ed)?)(?![A-Za-z])/i

// 번호 뒤에 영문자나 숫자가 이어지면(메시지 id `#49dfc2f9`) PR 번호가 아니다. 한글 조사(`#49를`)는 받는다
// REQ9. PR 줄 밖의 일반 줄이 PR 줄의 `PRn`, 이름, 걸린 `#번호` 를 진행 낱말과 함께 쓰면 그 줄을 돌려준다
export function handLineRow(item: Item, text: string): PrRow | null {
  const rows = prRowsOf(item)
  if (rows.length === 0 || !PROGRESS_WORDS.test(text)) return null
  const numbers = new Set([...text.matchAll(/(?<![A-Za-z0-9])PR\s?(\d+)(?![A-Za-z0-9])/gi)].map((match) => Number(match[1])))
  const prs = new Set([...text.matchAll(/#(\d+)(?![A-Za-z0-9])/g)].map((match) => Number(match[1])))
  return rows.find((row) => (row.number !== null && numbers.has(row.number)) || (row.name.trim() !== "" && text.includes(row.name)) || row.prs.some((pr) => prs.has(pr.number))) ?? null
}

// 되돌리기 기록과 지문이 보는 값. 다시 계산하는 값(status, wait, open, decision)은 뺀다
export function rowCore(row: PrRow): Record<string, unknown> {
  return {
    number: row.number,
    was: row.was ?? null,
    name: row.name,
    requirements: row.requirements,
    after: row.after,
    prs: row.prs.map((pr) => ({ repo: pr.repo, number: pr.number, merged: pr.merged === true })),
    progress: row.progress ?? null,
    "wait-note": row["wait-note"] ?? null,
  }
}

// 지문에 넣을 글. 줄의 고정 값, 적용한 설계 커밋, 워커 배정을 묶는다. 해시는 node 를 쓰는 쪽(modules/work-board/item.ts 의 prRowsRev)이 낸다
export function rowsRevText(item: Item | undefined): string {
  if (!item) return "[]"
  return JSON.stringify([
    prRowsOf(item).map((row) => [row.id, rowCore(row)]),
    typeof item["pr-rows-design"] === "string" ? item["pr-rows-design"] : null,
    workerRows(item)
      .filter((worker) => typeof worker["pr-row"] === "string")
      .map((worker) => [worker.worktree ?? null, worker.dispatch ?? null, worker["pr-row"]]),
  ])
}
