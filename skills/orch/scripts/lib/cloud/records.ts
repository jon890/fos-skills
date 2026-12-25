// 클라우드 세션에서 도는 작업의 기록. 형식과 상태 전이를 이 파일이 소유하고, 다른 모듈은 cloud-sessions.json 을 직접 쓰지 않는다.
// 설계: docs/features/orch/cloud-session-launch/design.md 의 「기록과 상태」.
//
// 상태  starting  자리를 잡고 시작하는 중
//       running   세션이 돌거나, 생겼는지 알 수 없다
//       overdue   기한이 지났는데 PR 이 없다
//       pr-open   PR 을 찾았다
//       ended     PR 이 닫혔거나 머지됐거나, 세션이 없었거나, 메인이 끝냈다
// starting, running, overdue 만 동시 수에 센다. 끝난 기록은 지우지 않는다. 시작, PR 열림, 끝난 시각을 맥 작업과 비교하려는 것이다.
// 읽지 못한 기록은 빈 목록으로 보지 않고 CloudRecordsError 를 던진다. 빈 목록으로 보면 도는 작업을 다시 시작한다.
import { existsSync, readFileSync } from "node:fs"
import { readKeys } from "../../core/config-zone.ts"
import { issueKey } from "../../core/issue-text.ts"
import { isObject } from "../../core/json.ts"
import { ConfigError, loadConfig } from "../config.ts"
import { savedText, saveText, real } from "../fs.ts"
import type { LaunchWait } from "../launch/launch-wait-row.ts"
import { cloudSettings } from "../machine/machine-config.ts"
import { withOwnerLock } from "../owner-lock.ts"
import { launchBranch } from "../spec/spec.ts"
import { cloudOnlySpec } from "../spec/spec-frontmatter.ts"
import { stateFile, type StatePlace } from "../state-layout.ts"
import { orderText, startText, type CloudNudge, type CloudOrder, type CloudProblem, type CloudRetry, type ProblemKind } from "./confirm.ts"

export type CloudState = "starting" | "running" | "overdue" | "pr-open" | "ended"
const STATES: readonly string[] = ["starting", "running", "overdue", "pr-open", "ended"] satisfies CloudState[]
const COUNTED: ReadonlySet<CloudState> = new Set(["starting", "running", "overdue"])

// 첫 CI 결과. checks 는 실패한 체크의 이름이다
export type CloudCi = { state: "passed" | "failed" | "pending"; checks: string[] }

// PR 을 이 작업의 것으로 본 근거. mark 는 본문에 한 줄로 있는 작업 표시, address 는 본문에 있던 이 세션의 주소, branch 는 그 밖(브랜치 이름과 만든 시각, 글 안에 든 표시)이다.
// branch 는 상대 인스턴스의 PR 일 수 있어 추적과 알림에만 쓰고 담당 판정(loop/pr-ownership.ts)에는 쓰지 않는다
export type PrBasis = "mark" | "address" | "branch"
const BASES: readonly unknown[] = ["mark", "address", "branch"] satisfies PrBasis[]

export type CloudRecord = {
  // 대기 항목의 id. 세션 이름(orch-<id>)과 PR 본문의 표시에 쓴다
  id: string
  state: CloudState
  spec: string
  title: string
  // 지시서의 브랜치. PR 을 찾으면 그 PR 의 실제 브랜치로 고친다
  branch: string
  model: string
  effort: string | null
  // 세션이 PR 본문에 적은 실제 모델과 effort. null 은 모름이다
  actual: { model: string; effort: string | null } | null
  startedAt: number
  // 터미널을 열기 직전의 시각. null 이면 세션이 없다
  launchedAt: number | null
  prAt: number | null
  // 지시서의 pr_base. 세션에 이 브랜치를 base 로 PR 을 열라고 시켰다. 지시서에 없으면 이 칸도 없다
  base?: string
  // 마지막으로 본 PR 의 base. 닫힌 뒤에는 이 브랜치의 이력에서 머지를 찾는다
  prBase?: string
  endedAt: number | null
  terminal: string | null
  url: string | null
  pr: number | null
  // 없으면 이 칸이 생기기 전의 기록이다. 클라우드 PR 찾기(loop/steps/cloud-prs.ts)가 다음 틱에 채운다
  prBy?: PrBasis
  // 보드 항목과, 아직 보드에 연결하지 못한 이슈 기록의 이름(lib/board/issues.ts 의 key)
  item: string | null
  issueKey: string | null
  // 보드 항목을 만들지 못했다. 다음 틱에 다시 만든다. 보드에 두지 않는 작업이면 false 다
  itemPending: boolean
  // 지시서에 적힌 브랜치. branch 를 PR 의 실제 이름으로 고친 뒤에도 보드의 옛 이름을 알아본다
  specBranch: string
  // PR 번호를 보드에 적었는지
  prOnBoard: boolean
  // 이 작업의 PR 로 보드에 자동으로 적은 번호. 클라우드 PR 찾기나 보드 동기화(noteSyncedPr)가 적는다. 적기 전부터 보드에 있던 번호는 사람이 적었을 수 있어 이 칸에 두지 않는다.
  // oldPr 가 있는 동안에는 바꾸지 않는다. 옛 번호를 떼지 못했을 때 이 작업이 적은 것인지 다시 가려야 한다
  boardPr?: number
  // 번호를 바꾸기 전의 PR(movePr)이나, PR 을 찾기 전에 보드 동기화가 적은 다른 PR(foundPr). 보드에서 새 번호로 바꾸거나, 바꾸지 못한 이유를 알린 뒤에 지운다
  oldPr?: { number: number; branch: string }
  run: string | null
  ci: CloudCi | null
  // 보낸 알림. 보내지 못하면 적지 않는다
  notified: { start?: true; ci?: true; ciWait?: true; quiet?: true; idle?: true; overdue?: true; failed?: true; base?: true }
  // 기한이 지난 뒤 닫힌 PR 까지 든 목록에서 PR 을 찾지 못한 마지막 시각
  closedCheckedAt?: number
  // PR 을 모르는 동안 이 작업의 것이 아니라고 본 PR 번호. 열린 목록에 있었거나 닫힌 PR 까지 든 목록과 대조했다. 머지돼도 다시 조회하지 않는다
  seenPrs?: number[]
  // 시작 확인(confirm.ts). 첫 지시로 브랜치를 먼저 push 하게 한 시작에만 startSignal 이 있고, 없으면 옛 기록이라 확인하지 않는다.
  // startSeenAt 은 원격에서 그 브랜치를 처음 본 시각, retry 는 다시 시도한 횟수와 마지막 시각, 결과다
  startSignal?: true
  startSeenAt?: number
  retry?: CloudRetry
  // 다시 시도를 다 쓴 작업이나 PR 을 기다리는 작업의 브랜치를 마지막으로 fetch 한 시각. 실패한 fetch 도 적는다. 틱마다 프로세스가 달라 기록에 둔다
  branchCheckedAt?: number
  // 원격 작업 브랜치의 마지막 커밋과 그것을 처음 본 시각
  branchHead?: { sha: string; at: number }
  // 그 커밋에서 멈춘 것으로 의심해 이어서 하라고 보낸 글. 새 커밋을 보면 notified.idle 과 함께 지운다
  nudge?: CloudNudge
  // 세션을 시작한 Orca 계정의 id. 없으면 이 칸이 생기기 전의 기록이다. 메일 주소는 적지 않는다
  account?: string
  // 도는 세션에 마지막으로 보낸 지시. 본문은 적지 않는다
  order?: CloudOrder
  // 종류마다 세션에 보낸 PR 의 문제. 풀린 것을 보면 지운다
  problems?: Partial<Record<ProblemKind, CloudProblem>>
  // 문제는 있지만 세션이 고칠 것이 없다고 본 HEAD 와 시각, 그때 본 값(mark). 같은 값을 틱마다 다시 조회하지 않는다.
  // unread 는 리뷰 작성자의 권한을 읽지 못한 이유다. 있으면 더 짧은 간격으로 다시 조회한다
  passes?: Partial<Record<ProblemKind, { head: string; at: number; mark: string; why: string; unread?: string }>>
  // 보낸 뒤 PR 작성자가 답글을 단 리뷰 스레드. 메인에게 알렸고 다시 보내지 않는다
  answered?: string[]
  // 담당 저장소에서 PR 의 충돌과 리뷰를 마지막으로 본 시각. 브랜치 이름만으로 찾은 PR 이 닫혀 끝난 기록에는 자기 PR 을 찾으려고 열린 PR 목록을 마지막으로 읽은 시각을 적는다
  openCheckedAt?: number
  // 세션이 없어 항목을 되돌린 이유
  failure: string | null
  // 끝난 이유
  note: string | null
  // 되돌릴 대기 항목의 사본. returning 이면 아직 대기 목록에 넣지 않았다
  row: LaunchWait
  returning: boolean
}

export class CloudRecordsError extends Error {}

const FILE = "cloud-sessions.json"
export const cloudFile = (place: StatePlace) => stateFile(place, FILE)

const text = (value: unknown): value is string => typeof value === "string"
const maybe = (check: (value: unknown) => boolean) => (value: unknown) => value === null || check(value)
const time = (value: unknown) => typeof value === "number" && Number.isFinite(value)
const optional = (check: (value: unknown) => boolean) => (value: unknown) => value === undefined || check(value)
const sentOrder = (value: unknown) => isObject(value) && time(value.at) && text(value.outcome) && text(value.result)
const each = (check: (value: unknown) => boolean) => optional((all) => isObject(all) && Object.values(all).every(check))
const texts = optional((all) => Array.isArray(all) && all.every(text))
const problem = (value: unknown) =>
  sentOrder(value) &&
  isObject(value) &&
  text(value.head) &&
  time(value.count) &&
  optional(time)(value.movedAt) &&
  texts(value.threads) &&
  texts(value.unread) &&
  texts(value.noted) &&
  each(time)(value.sentAt)
const pass = (value: unknown) => isObject(value) && text(value.head) && time(value.at) && text(value.mark) && text(value.why) && optional(text)(value.unread)

function valid(row: unknown): row is CloudRecord {
  return (
    isObject(row) &&
    [row.id, row.spec, row.title, row.branch, row.model].every(text) &&
    STATES.includes(row.state as string) &&
    time(row.startedAt) &&
    [row.launchedAt, row.prAt, row.endedAt, row.pr].every(maybe(time)) &&
    [row.effort, row.terminal, row.url, row.item, row.issueKey, row.run, row.failure, row.note].every(maybe(text)) &&
    maybe(isObject)(row.actual) &&
    maybe(isObject)(row.ci) &&
    isObject(row.notified) &&
    (row.closedCheckedAt === undefined || time(row.closedCheckedAt)) &&
    (row.seenPrs === undefined || (Array.isArray(row.seenPrs) && row.seenPrs.every(time))) &&
    (row.startSignal === undefined || row.startSignal === true) &&
    (row.startSeenAt === undefined || time(row.startSeenAt)) &&
    (row.retry === undefined || (isObject(row.retry) && time(row.retry.count) && time(row.retry.at) && text(row.retry.result))) &&
    (row.branchCheckedAt === undefined || time(row.branchCheckedAt)) &&
    optional((head) => isObject(head) && text(head.sha) && time(head.at))(row.branchHead) &&
    optional((sent) => isObject(sent) && time(sent.at) && text(sent.result))(row.nudge) &&
    optional(text)(row.account) &&
    [row.base, row.prBase].every(optional(text)) &&
    optional((by) => BASES.includes(by))(row.prBy) &&
    optional(time)(row.boardPr) &&
    optional((old) => isObject(old) && time(old.number) && text(old.branch))(row.oldPr) &&
    optional((order) => sentOrder(order) && isObject(order) && text(order.kind))(row.order) &&
    each(problem)(row.problems) &&
    each(pass)(row.passes) &&
    texts(row.answered) &&
    optional(time)(row.openCheckedAt) &&
    isObject(row.row) &&
    row.row.id === row.id &&
    typeof row.returning === "boolean" &&
    typeof row.prOnBoard === "boolean" &&
    typeof row.itemPending === "boolean" &&
    text(row.specBranch)
  )
}

function parse(raw: string | null, where: string): CloudRecord[] {
  if (raw === null) return []
  let rows: unknown
  try {
    rows = JSON.parse(raw)
  } catch (error) {
    throw new CloudRecordsError(`클라우드 작업 기록을 읽지 못했다(${where}): ${(error as Error).message}`)
  }
  if (!Array.isArray(rows) || !rows.every(valid)) throw new CloudRecordsError(`클라우드 작업 기록의 형식이 틀렸다(${where})`)
  return rows
}

export function cloudRecords(place: StatePlace): CloudRecord[] {
  const file = cloudFile(place)
  let raw: string | null
  try {
    raw = savedText(file)
  } catch (error) {
    // 대기 목록처럼 orch 루트가 폴더가 아니면 기록이 있을 수 없다
    if ((error as NodeJS.ErrnoException).code === "ENOTDIR") return []
    throw new CloudRecordsError(`클라우드 작업 기록을 읽지 못했다(${file}): ${(error as Error).message}`)
  }
  return parse(raw, String(file))
}

// 기록을 읽고 고쳐 쓴다. 대기 목록 잠금의 콜백 안에서도 부르므로 동기다
export function editCloudRecords<T>(repo: string, edit: (rows: CloudRecord[]) => T, waitMs?: number): T {
  const file = cloudFile(repo)
  return withOwnerLock(
    file.beside(".lock"),
    () => {
      const rows = cloudRecords(repo)
      const before = JSON.stringify(rows)
      const result = edit(rows)
      const after = JSON.stringify(rows)
      if (after !== before) saveText(file, `${after}\n`)
      return result
    },
    waitMs === undefined ? {} : { waitMs },
  )
}

export function updateCloudRecord(repo: string, id: string, edit: (row: CloudRecord) => void): CloudRecord | null {
  return editCloudRecords(repo, (rows) => {
    const row = rows.find((entry) => entry.id === id)
    if (row) edit(row)
    return row ?? null
  })
}

// starting 일 때만 고친다. 그 사이 복구나 사람이 다른 상태로 넘겼으면 고치지 않고 false 다
export function updateStarting(repo: string, id: string, edit: (row: CloudRecord) => void): boolean {
  let edited = false
  updateCloudRecord(repo, id, (row) => {
    if (row.state !== "starting") return
    edit(row)
    edited = true
  })
  return edited
}

export const counted = (row: CloudRecord): boolean => COUNTED.has(row.state)
// 세션이 없어 끝낸 작업도 대기 목록에 되돌리기 전까지는 끝나지 않았다. 그 사이에 다시 띄우면 되돌린 항목과 겹친다
export const unfinished = (row: CloudRecord): boolean => row.state !== "ended" || row.returning
export const unfinishedClouds = (place: StatePlace): CloudRecord[] => cloudRecords(place).filter(unfinished)

// 기록의 PR 이 이 작업의 것으로 확실한지
export const surePr = (row: CloudRecord): boolean => row.pr !== null && (row.prBy === "mark" || row.prBy === "address")

// 이 기능에 딸린 작업인지. 인계를 막는 판정(board/board-handoff.ts)과 PR 의 담당 판정(loop/pr-ownership.ts)이 함께 쓴다.
// 보드에 두지 않는 작업은 기록에 항목이 없어 이슈로도 보고, 새 항목을 적은 작업은 다른 항목과 브랜치가 같을 수 있어 브랜치로도 본다
export function ofFeature(row: CloudRecord, feature: { ids: unknown[]; issue: unknown; branch: unknown }): boolean {
  const key = issueKey(feature.issue)
  return (row.item !== null && feature.ids.includes(row.item)) || (!!feature.branch && row.specBranch === feature.branch) || (key !== null && issueKey(row.row.cloud?.issue) === key)
}

// 상태 명령과 목록 명령이 함께 쓰는 한 줄. 읽는 쪽이 칸을 나눌 수 있게 빈 칸은 `-` 로 둔다
export function cloudLine(row: CloudRecord, now = Date.now()): string {
  const actual = row.actual ? `${row.actual.model}/${row.actual.effort ?? "모름"}` : "모름"
  const waiting = startText(row, now)
  const cells = [
    ...(waiting ? [waiting] : []),
    `시작 ${new Date(row.startedAt).toISOString()}`,
    `주소 ${row.url ?? "모름"}`,
    `PR ${row.pr === null ? "-" : `#${row.pr}`}`,
    `실제 모델 ${actual}`,
    ...(row.order ? [orderText(row.order)] : []),
  ]
  return `CLOUD ${row.id} ${row.state} ${cells.join(" ")} ${row.title}${row.note ? ` (${row.note})` : ""}`
}

// ---- 상태 전이 ----

export function newCloudRecord(row: LaunchWait, spec: { path: string; title: string; branch: string; model: string; effort: string | null; base?: string | null }, now: number): CloudRecord {
  return {
    id: row.id,
    state: "starting",
    spec: spec.path,
    title: spec.title,
    branch: spec.branch,
    model: spec.model,
    effort: spec.effort,
    actual: null,
    startedAt: now,
    launchedAt: null,
    prAt: null,
    ...(spec.base ? { base: spec.base } : {}),
    endedAt: null,
    terminal: null,
    url: null,
    pr: null,
    item: row.item ?? null,
    issueKey: row.cloud?.key ?? null,
    itemPending: false,
    specBranch: spec.branch,
    prOnBoard: false,
    run: row.run ?? null,
    ci: null,
    notified: {},
    failure: null,
    note: null,
    row: structuredClone(row),
    returning: false,
  }
}

// 찾은 PR 을 적는다. 찾기 전에 보드 동기화가 같은 브랜치의 다른 PR 을 보드에 적었으면 그 번호를 oldPr 로 남겨, 번호를 바꾼 때와 같은 규칙으로 보드를 맞추게 한다
export function foundPr(row: CloudRecord, pr: { number: number; branch: string }, now: number, by?: PrBasis): void {
  if (row.pr === null && row.boardPr !== undefined && row.boardPr !== pr.number) row.oldPr = { number: row.boardPr, branch: row.specBranch }
  row.state = "pr-open"
  row.pr = pr.number
  if (by) row.prBy = by
  row.branch = pr.branch
  row.prAt = now
}

// 추적하던 PR 이 닫혀 루프가 끝낸 기록의 이유. 끝내는 쪽(loop/steps/cloud-notices.ts)도 이 상수를 쓴다. 메인이 끝낸 기록과 가린다.
// 이미 저장된 기록에 든 글이라 바꾸면 옛 기록을 다시 추적하지 못한다
export const PR_GONE = "PR 이 닫혔거나 머지됐다"
export const prGone = (row: CloudRecord): boolean => row.state === "ended" && row.note === PR_GONE
// 메인이 끝낸 기록(worker/cloud.ts). 같은 지시서를 다시 시작했을 수 있어 바뀐 번호를 보드에 적지 않는다
export const mainEnded = (row: CloudRecord): boolean => row.state === "ended" && row.note !== PR_GONE

// 브랜치 이름만으로 붙잡은 번호를 이 작업의 것으로 확인된 PR 로 바꾼다. 옛 PR 에서 본 것(CI, base, 보낸 문제와 알림)은 지워 새 PR 을 처음부터 본다.
// 옛 PR 이 닫혀 끝난 기록은 revive 일 때만 다시 추적한다. 되살리지 않는 기록은 담당 판정이 읽을 번호와 근거만 고치고 보드에 적지 않는다.
// 메인이 끝낸 기록은 알릴 것도 없어 oldPr 를 남기지 않는다
export function movePr(row: CloudRecord, pr: { number: number; branch: string }, now: number, by: PrBasis, revive: boolean): void {
  if (row.pr === null) return
  const old = { number: row.pr, branch: row.branch }
  const main = mainEnded(row)
  const rest = main || (prGone(row) && !revive)
  foundPr(row, pr, now, by)
  if (rest) row.state = "ended"
  else Object.assign(row, { endedAt: null, note: null })
  Object.assign(row, { prOnBoard: rest, actual: null, ci: null, ...(main ? {} : { oldPr: old }) })
  for (const key of ["prBase", "problems", "passes", "answered", "openCheckedAt"] as const) delete row[key]
  for (const key of ["ci", "ciWait", "base"] as const) delete row.notified[key]
}

// 옛 PR 이 닫혀 끝난 뒤 번호만 바꾸고 되살리지 않은 기록인지. 끝난 뒤에 번호를 찾은 때는 그때뿐이다
export const leftEnded = (row: CloudRecord): boolean => prGone(row) && row.prAt !== null && row.endedAt !== null && row.endedAt < row.prAt

// 그 항목의 작업 가운데 match 에 맞는 가장 늦게 시작한 것. 세션을 만들지 못한 작업은 뺀다. items 는 항목의 id 와 그 항목에 합친 옛 id 다
export const latestJob = (rows: CloudRecord[], items: string[], match: (row: CloudRecord) => boolean): CloudRecord | undefined =>
  rows.filter((one) => one.item !== null && items.includes(one.item) && one.launchedAt !== null && one.failure === null && match(one)).sort((a, b) => b.startedAt - a.startedAt)[0]

// 보드 동기화가 브랜치 이름으로 이은 PR 번호를 그 브랜치의 작업에 적는다. 보드에 저장한 뒤에 부른다. 먼저 적으면 저장하지 못한 번호를 자동으로 적은 것으로 본다.
// 아직 PR 을 찾지 못한 작업에도 적는다. 같은 틱에서 보드 동기화가 PR 찾기보다 먼저 돈다
export function noteSyncedPr(repo: string, items: string[], branch: string, pr: number): void {
  const owner = (rows: CloudRecord[]): CloudRecord | undefined => {
    const row = latestJob(rows, items, (one) => one.branch === branch || one.specBranch === branch)
    return row && !mainEnded(row) && !row.oldPr && (row.pr === null || row.pr === pr) && row.boardPr !== pr ? row : undefined
  }
  // 클라우드 작업이 없는 저장소에서는 기록 잠금을 잡지 않는다
  if (!owner(cloudRecords(repo))) return
  editCloudRecords(repo, (rows) => {
    const row = owner(rows)
    if (row) row.boardPr = pr
  })
}

// 원격 작업 브랜치의 새 커밋을 적는다. 앞 커밋에서 멈췄다고 보낸 글과 알림은 지나간 일이라 지운다
export function movedHead(row: CloudRecord, sha: string, now: number): void {
  row.branchHead = { sha, at: now }
  delete row.nudge
  delete row.notified.idle
}

export function seePrs(row: CloudRecord, numbers: number[]): void {
  const added = numbers.filter((number) => !row.seenPrs?.includes(number))
  if (added.length) row.seenPrs = [...(row.seenPrs ?? []), ...new Set(added)]
}

export function endCloud(row: CloudRecord, note: string, now: number): void {
  row.state = "ended"
  row.endedAt = now
  row.note = note
}

// 세션이 돌거나 생겼을 수 있는 작업으로 넘긴다. 도는 작업에 옛 실패 이유가 남으면 시작 실패 알림이 함께 나간다
export function runCloud(row: CloudRecord, found: { url: string } | { note: string }): void {
  row.state = "running"
  row.failure = null
  if ("url" in found) row.url = found.url
  else row.note = found.note
}

// 세션이 없는 것을 확인한 작업을 끝내고 대기 목록에 되돌릴 표시를 남긴다
export function failCloud(row: CloudRecord, reason: string, now: number): void {
  endCloud(row, "세션을 만들지 못했다", now)
  row.failure = reason
  row.returning = true
  // 시작 실패 알림(loop/steps/cloud-notices.ts)은 맥의 대기 목록으로 되돌렸다고 알린다. 클라우드에서만 시작하는 작업은 되풀이해 실패했을 때 대기열 단계가 한 번 알린다
  if (row.row.cloudOnly) row.notified.failed = true
}

// 끝난 기록이 id 를 쓰고 있으면 다시 시작할 때 쓸 새 id, 아니면 그대로다. 기록은 id 로 찾으므로 한 id 의 기록은 하나여야 한다.
// 같은 기록 목록에서는 늘 같은 id 가 나와, 대기 항목을 넣다가 끊겨도 두 번 들어가지 않는다
export function freshId(records: CloudRecord[], id: string): string {
  const used = new Set(records.filter((row) => row.state === "ended").map((row) => row.id))
  const base = id.replace(/-r\d+$/, "")
  let fresh = id
  for (let count = 1; used.has(fresh); count++) fresh = `${base}-r${count}`
  return fresh
}

// ---- 다시 띄우기 거부 ----

export const ENABLE_FIX = "`orch config set cloud.enabled true` 로 켠다"
export const ACCOUNT_FIX = "`orch config set cloud.account <Orca 의 Claude 계정 id> --machine` 으로 정한다"

// 저장소가 클라우드 시작을 켰는지. 설정이 틀렸으면 꺼진 것으로 본다
export function cloudEnabled(repo: string): boolean {
  try {
    return readKeys(loadConfig(repo), "cloud", ["enabled"]).enabled === true
  } catch (error) {
    if (error instanceof ConfigError) return false
    throw error
  }
}

// 띄우기 명령이 맨 앞에서 묻는 거부 이유. 없으면 null 이다
export function cloudRefusal(repo: string, spec: string | null): string | null {
  return sessionRefusal(repo, spec) ?? onlyRefusal(repo, spec)
}

// `cloud: only` 인 지시서를 기다려도 클라우드에서 시작할 수 없는 이유. 설정만 본다. 요청의 인자는 launch-worker 가 바로 뒤에, 나머지는 대기 목록에 넣기 전에 gate.ts 의 cloudOnlyProblem 이 본다
function onlyRefusal(repo: string, spec: string | null): string | null {
  const meta = cloudOnlySpec(spec)
  if (!meta) return null
  const no = (reason: string, fix: string) => `클라우드에서만 시작하는 지시서(cloud: only)인데 ${reason}. ${fix}`
  if (!cloudEnabled(repo)) return no("이 저장소의 cloud.enabled 가 꺼져 있다", ENABLE_FIX)
  try {
    if (!cloudSettings().account) return no("머신 설정 cloud.account 가 없다", ACCOUNT_FIX)
  } catch (error) {
    if (!(error instanceof ConfigError)) throw error
    return no("머신 설정을 읽지 못했다", error.message)
  }
  return null
}

// 클라우드에서 도는 작업과 같은 지시서이거나, 그 작업이 PR 을 열기 전의 같은 브랜치면 거부하는 이유. 없으면 null 이다
export function sessionRefusal(repo: string, spec: string | null): string | null {
  if (spec === null) return null
  const rows = unfinishedClouds(repo)
  if (rows.length === 0) return null
  const back = rows.find((row) => row.returning && real(row.spec) === real(spec))
  if (back) return `같은 지시서가 클라우드에서 시작하지 못해 대기 목록으로 돌아가는 중이다(${back.id}). 상주 루프의 다음 틱 뒤에 다시 띄운다`
  const done = (id: string) => `PR 이나 세션을 확인하고, 끝난 작업이면 \`orch worker cloud-done --id ${id}\` 로 끝낸 뒤 다시 띄운다`
  const same = rows.find((row) => real(row.spec) === real(spec))
  if (same) return `같은 지시서가 클라우드에서 도는 중이다(${same.id}, ${same.state}). ${done(same.id)}`
  if (!existsSync(spec)) return null
  const branch = launchBranch(readFileSync(spec, "utf8"))
  const taken = "branch" in branch ? rows.find((row) => counted(row) && row.branch === branch.branch) : undefined
  return taken ? `같은 브랜치 ${taken.branch} 의 작업이 클라우드에서 도는 중이다(${taken.id}). ${done(taken.id)}` : null
}
