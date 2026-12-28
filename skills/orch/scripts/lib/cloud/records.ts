// 클라우드 세션에서 도는 작업의 기록. 읽고 쓰는 일과 상태 전이를 이 파일이 소유하고, 다른 모듈은 cloud-sessions.json 을 직접 쓰지 않는다. 형식은 cloud-sessions.schema.ts 에 있다.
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
import { ConfigError, loadConfig } from "../config.ts"
import { savedText, saveText, real } from "../fs.ts"
import type { LaunchWait, ModelSwap } from "../launch/launch-wait-row.ts"
import { cloudSettings, loadMachineSection } from "../machine/machine-config.ts"
import { workRepoBlock } from "../machine/work-repo.ts"
import { withOwnerLock } from "../owner-lock.ts"
import { launchBranch } from "../spec/spec.ts"
import { cloudOnlySpec } from "../spec/spec-frontmatter.ts"
import { stateFile, type StatePlace } from "../state-layout.ts"
import { parseCloudRecords, type CloudRecord, type CloudState, type CloudWork, type OrderKind, type OrderOutcome, type PrBasis } from "./cloud-sessions.schema.ts"
import { orderText, startText } from "./confirm.ts"
import { livePathOr, liveWait } from "../folder-paths.ts"

export type { CloudCi, CloudRecord, CloudState, PrBasis } from "./cloud-sessions.schema.ts"

const COUNTED: ReadonlySet<CloudState> = new Set(["starting", "running", "overdue"])

export class CloudRecordsError extends Error {}

const FILE = "cloud-sessions.json"
export const cloudFile = (place: StatePlace) => stateFile(place, FILE)

function parse(raw: string | null, where: string): CloudRecord[] {
  if (raw === null) return []
  let value: unknown
  try {
    value = JSON.parse(raw)
  } catch (error) {
    throw new CloudRecordsError(`클라우드 작업 기록을 읽지 못했다(${where}): ${(error as Error).message}`)
  }
  const rows = parseCloudRecords(value)
  if (!rows) throw new CloudRecordsError(`클라우드 작업 기록의 형식이 틀렸다(${where})`)
  // 만든 뒤 폴더를 옮겼으면 지시서와 돌려보낼 대기 줄의 경로가 옛 이름이다
  return rows.map((row) => ({ ...row, spec: livePathOr(row.spec), row: liveWait(row.row) }))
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

export const counted = (row: CloudRecord): boolean => (row.codex ? row.state !== "ended" && row.codex.finishedAt === undefined : COUNTED.has(row.state))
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

export const CODEX_DIAGNOSTIC_NOTE = "맥에 진단 파일 있음"

// 지시서와 다른 모델로 시작할 때의 글. 시작 줄, 대기 목록, 클라우드 작업 목록, 시작 알림이 함께 쓴다
const named = ({ agent, model, effort }: ModelSwap["from"]): string => `${agent} ${model} ${effort}`

export const swapText = ({ from, to, reason }: ModelSwap): string => `${named(from)} 대신 ${named(to)}(${reason})`

// 상태 명령과 목록 명령이 함께 쓰는 한 줄. 읽는 쪽이 칸을 나눌 수 있게 빈 칸은 `-` 로 둔다
// reason 은 Codex 의 중단, 결정 사유 한 줄(codex-run.ts 의 codexReason)이다. 없으면 진단 파일이 있다는 것만 적는다
export function cloudLine(row: CloudRecord, now = Date.now(), reason: string | null = null): string {
  if (row.codex)
    return [
      "CLOUD",
      row.id,
      "Codex",
      row.state,
      row.failure ?? row.codex.handoff ?? row.codex.result ?? (row.codex.turnAt ? "실행 중" : row.codex.sessionAt ? "세션 생성" : "시작 확인 중"),
      Math.floor((now - row.startedAt) / 1000) + "초",
      row.codex.remote ?? "미확인",
      row.pr ? "#" + row.pr : "-",
      ...(row.codex.hasDiagnostic ? [reason ? `이유: ${reason}` : CODEX_DIAGNOSTIC_NOTE] : []),
    ].join(" ")
  const actual = row.actual ? `${row.actual.model}/${row.actual.effort ?? "모름"}` : "모름"
  const waiting = startText(row, now)
  const cells = [
    ...(waiting ? [waiting] : []),
    `시작 ${new Date(row.startedAt).toISOString()}`,
    `주소 ${row.url ?? "모름"}`,
    `PR ${row.pr === null ? "-" : `#${row.pr}`}`,
    ...(row.row.cloudSwap ? [`모델 바꿈 ${swapText(row.row.cloudSwap)}`] : []),
    `실제 모델 ${actual}`,
    ...(row.order ? [orderText(row.order)] : []),
  ]
  return `CLOUD ${row.id} ${row.state} ${cells.join(" ")} ${row.title}${row.note ? ` (${row.note})` : ""}`
}

// ---- 상태 전이 ----

type NewSpec = { path: string; title: string; branch: string; model: string; effort: string | null; base?: string | null; work?: CloudWork }

export function newCloudRecord(row: LaunchWait, spec: NewSpec, now: number): CloudRecord {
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
    ...(spec.work ? { work: spec.work } : {}),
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
  for (const key of ["readyAt", "prBase", "problems", "passes", "answered", "openCheckedAt"] as const) delete row[key]
  for (const key of ["ci", "ciWait", "base"] as const) delete row.notified[key]
}

// 닫혀 끝난 기록의 PR 이 같은 번호로 다시 열렸을 때 이어서 추적한다. CI 를 기다린 시간은 다시 찾은 때부터 잰다
export function reopenPr(row: CloudRecord, now: number): void {
  Object.assign(row, { state: "pr-open", endedAt: null, note: null, prAt: now })
  delete row.readyAt
  delete row.notified.ciWait
  // 첫 CI 결과를 알린 기록의 ci 는 passed 나 failed 다. 아니면 닫혔다는 알림이 남긴 표시라 지워 첫 결과를 알리게 한다
  if (row.ci?.state !== "passed" && row.ci?.state !== "failed") delete row.notified.ci
}

// 세션에 보낼 지시를 결과를 모르는 것으로 적고 그 시각을 돌려준다. 앞 지시는 덮이므로 실패하지 않은 앞 시각을 earlier 로 옮긴다.
// 결과를 채울 때 시각으로 지시를 가리므로, 앞 지시와 같은 밀리초에 시작해도 다른 시각을 준다
export function startOrder(row: CloudRecord, kind: OrderKind, result: string, now: number): number {
  const earlier = orderTimes(row)
  const at = Math.max(now, (row.order?.at ?? 0) + 1)
  row.order = { kind, at, outcome: "unknown", result, ...(earlier.length ? { earlier } : {}) }
  return at
}

// at 에 시작한 지시의 결과를 채운다. 보내는 사이 다른 지시가 기록을 덮었으면 earlier 만 고친다.
// 실패했으면 자기 시각만 빼고, 아니면 그보다 앞선 시각은 더 쓸 일이 없어 지운다. 그래서 목록에는 실패하지 않은 마지막 지시와 결과가 나지 않은 지시만 남는다
export function settleOrder(row: CloudRecord, at: number, sent: { outcome: OrderOutcome; result: string }): void {
  const { order } = row
  if (!order) return
  if (order.at === at) Object.assign(order, sent)
  else if (!order.earlier?.includes(at)) return
  const left = (order.earlier ?? []).filter((time) => (sent.outcome === "failed" ? time !== at : time >= at))
  if (left.length) order.earlier = left
  else delete order.earlier
}

// 보냈거나 갔는지 모르는 지시의 시각(ms). 실패한 지시는 들지 않는다
export const orderTimes = (row: CloudRecord): number[] => [...(row.order?.earlier ?? []), ...(row.order && row.order.outcome !== "failed" ? [row.order.at] : [])]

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

// 세션을 만들지 않고 끝낸 뒤 클라우드의 차례로 되돌린다. 맥으로 되돌렸다는 시작 실패 알림은 보내지 않는다
export function retryCloud(row: CloudRecord, reason: string, now: number): void {
  failCloud(row, reason, now)
  row.again = true
  row.notified.failed = true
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

export const MAC_FIX = "맥에서 띄우려면 지시서의 `cloud` 줄을 지운다"
export const ENABLE_FIX = "`orch config set cloud.enabled true` 로 켠다"
export const ACCOUNT_FIX = "`orch config set cloud.account <Orca 의 Claude 계정 id> --machine` 으로 정한다"
export const CODEX_ENABLE_FIX = "`orch config set cloud.codex.enabled true` 로 켠다"

// 회사 저장소이거나 개인 저장소라고 확인하지 못해 클라우드로 보내지 않는 이유. 판정은 lib/machine/work-repo.ts 한 곳이 한다. fix 가 없으면 기다리면 풀릴 수 있다
export function workBarred(repo: string): { reason: string; fix?: string } | null {
  const block = workRepoBlock(repo)
  if (!block) return null
  return { reason: block.reason, ...(block.settled ? { fix: MAC_FIX } : block.fix ? { fix: block.fix } : {}) }
}

// 이 저장소에서 클라우드를 쓰지 않는 이유. 쓰면 null 이다. 회사 저장소면 설정을 켜라고 안내하지 않는다
export function cloudOff(repo: string): { reason: string; fix?: string } | null {
  return workBarred(repo) ?? (switchedOn(repo) ? null : { reason: "이 저장소의 cloud.enabled 가 꺼져 있다", fix: ENABLE_FIX })
}

// 저장소가 클라우드 시작을 켰고 회사 저장소가 아닌지
export const cloudEnabled = (repo: string): boolean => switchedOn(repo) && workBarred(repo) === null

// 저장소 설정의 cloud.enabled. 설정이 틀렸으면 꺼진 것으로 본다
function switchedOn(repo: string): boolean {
  try {
    return readKeys(loadConfig(repo), "cloud", ["enabled"]).enabled === true
  } catch (error) {
    if (error instanceof ConfigError) return false
    throw error
  }
}

export function codexEnabled(repo: string): boolean {
  try {
    return cloudEnabled(repo) && readKeys(loadConfig(repo), "cloud", ["codex"]).codex?.enabled === true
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
  const off = cloudOff(repo)
  if (off) return no(off.reason, off.fix ?? "잠시 뒤 다시 띄운다")
  const codex = meta.worker.agent === "codex"
  if (codex && !codexEnabled(repo)) return no("이 저장소의 cloud.codex.enabled 가 꺼져 있다", CODEX_ENABLE_FIX)
  try {
    if (!codex && !cloudSettings().account) return no("머신 설정 cloud.account 가 없다", ACCOUNT_FIX)
    if (codex) loadMachineSection("cloud")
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
  const taken = "branch" in branch ? rows.find((row) => (row.codex || counted(row)) && row.branch === branch.branch) : undefined
  return taken ? `같은 브랜치 ${taken.branch} 의 작업이 클라우드에서 도는 중이다(${taken.id}). ${done(taken.id)}` : null
}

export const blocksCodexPr = (row: CloudRecord, branch: string, number: number): boolean => !!row.codex && row.state !== "ended" && row.branch === branch && (row.pr !== number || !!row.codex.handoff)
