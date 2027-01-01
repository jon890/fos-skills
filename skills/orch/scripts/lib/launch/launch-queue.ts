// 저장소마다 띄우기 요청을 등록 순서대로 보존한다. 목록 쓰기와 루프 재시도는 서로 다른 잠금을 쓴다.
// 다시 시도하는 요청(REPLAY_ID)은 앞에 결과 없는 항목이 모두 다른 실행에 선점됐을 때만 띄운다. 루프가 한 틱에 여러 건을 차례로 띄울 수 있게 하려는 것이다.
// 뜨지 못한 이유는 그 항목의 lastTry 에 남겨 맥 공용 차례 등록부(lib/machine/launch-turn.ts)와 30분 대기 알림이 쓴다.
// 차례에 들 항목이 없어도 대기가 남으면 등록부에 경로를 남겨 등록한 Run 의 루프가 찾게 한다.
// 시작 전에 잠깐의 문제로 거절된 요청은 retry 에 다음 시각을 적고 남긴다(launch-retry.ts). 그때까지 맥의 차례와 맥 공용 차례에 들지 않아 뒤의 요청을 막지 않는다.
//   기다리는 동안 같은 띄우기를 직접 다시 부르면 그 실행이 항목을 가져간다.
// 같은 지시서의 후속 지시가 worker 에게 갔는지 모르는 항목은 held 를 적어 붙잡는다(worker/send-to-worker.ts). 어느 차례에도 들지 않고 다른 인스턴스에 넘기지도 않는다.
//   사람이 같은 지시서로 다시 띄우거나 다시 보낸 지시가 거절돼 띄우기로 내려오면 확인을 마친 것으로 보고 지운다. 루프가 다시 부른 실행(REPLAY_ID)은 지우지 않고 그대로 남긴다.
// 분배(lib/distribution/distribute.ts)가 읽는 칸: item 은 띄우기와 이어 띄우기가 찾은 보드 항목 id, stage 는 지시서의 첫 기능 단계다. 둘 다 없을 수 있다.
//   spec 경로는 지시서의 loop none(작은 고침)과 인계 메시지에 넣을 본문을 읽는 데 쓴다. 없을 수 있다.
//   distributeNote 는 분배 단계가 넘기지 못한 이유(core/distribute.ts 머리 주석의 낱말로 시작)를 적어, 이유가 바뀔 때만 알리는 데 쓴다.
// 클라우드 칸: cloud 는 클라우드 세션에서 시작해도 되는 요청, cloudPending 은 정리를 기다려 아직 그 확인을 거치지 않은 요청이다.
//   cloudFirst 는 상주 루프가 클라우드에서 아직 시작해 보지 않은 요청이다. 맥의 차례에 들지 않아 맥은 띄우지 않고, 뒤의 요청도 막지 않는다.
//   루프가 시작하지 못하면 cloudFirst 를 지워 그때부터 등록한 순서로 맥의 차례를 기다린다. 루프가 멈췄으면 같은 띄우기를 다시 부른 쪽이 항목을 가져가 맥에서 띄운다(admitLaunch).
//   cloudBlocked 는 클라우드에서도 시작하지 못한 이유, cloudReturned 는 시작에 실패했거나 다른 맥에 넘겨 맥에서만 띄우는 이유다.
//   cloudOnly 는 지시서가 `cloud: only` 인 요청이다. 어느 경우에도 맥의 차례에 들지 않고 뒤의 요청도 막지 않는다. 무엇을 기다리는지는 cloudBlocked 에 적는다.
//   지시서를 고치면 달라지므로 상주 루프가 틱마다 지시서의 현재 값으로 맞춘다(syncCloudOnly).
//   cloudSpecLost 는 그 지시서를 읽지 못한다고 상주 루프가 이미 알렸다는 표시다. 다시 읽히면 지운다.
//   waitBoard 는 기다리는 동안 보드에 올린 항목이다(lib/cloud/board.ts 의 「기다리는 동안」). 시작하지 않고 목록에서 빠지면 editLaunchWaits 가 그 줄을
//   결과 LAUNCH-WAIT-DROPPED 로 파일에만 남기고, settleWaitBoards 가 보드와 이슈를 되돌린 뒤 지운다. 남긴 줄은 launchWaits 와 다른 고치기에 보이지 않는다.
//   cloudFailures 는 그 요청이 세션 없이 끝난 횟수다. 한도에 이르면 lib/cloud/dispatch.ts 가 결과를 붙여 한 번 알리고 뺀다.
// 열린 PR 상한  설정 pipeline.max_open_prs(core/open-pr-limit.ts)가 1 이상일 때만 새 작업(newWork)이 본다. 걸린 항목은 prHold 에 이유를 적고 맥과 클라우드의 차례에서 뺀다.
//   수는 대기 목록 잠금 안에서 센다. 그래야 맥과 클라우드가 거의 동시에 시작해도 하나만 마지막 자리를 받는다. 열린 PR 목록과 살아 있는 dispatch 는 잠금 앞에서 읽는다(openPrGate).
//   시작했지만 PR 이 없는 작업은 세 곳에서 읽는다: 준비 중인 띄우기(queue/open-pr-starts.json), 띄운 기록 가운데 살아 있는 dispatch, 클라우드에서 도는 작업.
//   newWork 와 openPrAck 는 등록할 때 정한 값을 끝까지 쓴다. 워크트리를 만든 뒤 다시 시도하면 인자가 --worktree 로 바뀌어 이어 고치는 일로 보이기 때문이다.
import { currentTicket } from "./start-channel.ts"
import { randomUUID } from "node:crypto"
import { existsSync, readFileSync } from "node:fs"
import { join, resolve } from "node:path"
import { writeFileAtomic } from "../../../../../modules/kit/atomic-write.ts"
import { issueKey } from "../../core/issue-text.ts"
import { isObject } from "../../core/json.ts"
import { limited, limitReason, openPrLimit, takesTurn, unopenedCount, type NewWork, type OpenPrs } from "../../core/open-pr-limit.ts"
import { LIVE_DISPATCH } from "../../core/workers.ts"
import { allWorkers, LookupError } from "../cleanup/ownership.ts"
import { optionValue } from "../args.ts"
import { withIssueLock } from "../board/issues.ts"
import { boardMoved, dropWaitItem, linkCloudIssue, raisable, raiseWaitItem, restWaitItem, validWaitBoard, type WaitBoard } from "../cloud/board.ts"
import { atDefaultRoot, cloudEnabled, cloudOnlyProblem, MAC_FIX } from "../cloud/gate.ts"
import { cloudRecords, counted, freshId, sessionRefusal, unfinishedClouds, type CloudRecord } from "../cloud/records.ts"
import { loadConfig } from "../config.ts"
import { locked } from "../flock.ts"
import { real } from "../fs.ts"
import { apiTarget, isOwnPr, ownAuthors } from "../github/gh.ts"
import { github, jsonResult } from "../github/port.ts"
import { waitingForFolder, FOLDER_WAIT_REASON } from "../layout/folder-wait.ts"
import { mainCheckout } from "../git.ts"
import { publishWaiting, type LastTry } from "../machine/launch-turn.ts"
import { finished, readRecords, recordedAtOf } from "../distribution/handoff-records.ts"
import { limitWaiting, retryWaiting } from "./launch-retry.ts"
import type { LaunchRequest, LaunchWait as WaitRow, ModelSwap } from "./launch-wait-row.ts"
import { allLaunches } from "./launched.ts"
import type { Launch } from "./launched-workers.schema.ts"
import { parseStarts, type Start } from "./open-pr-starts.schema.ts"
import { launchLoopRuns, otherLaunchLoop } from "../coordinator/main-coordinator.ts"
import { reviewPrOfSpec, verifySpecOf } from "../review/review.ts"
import { reserveWorker, type WorkerLease } from "../machine/machine-capacity.ts"
import { workSplit } from "../machine/work-mode.ts"
import { repoKind } from "../machine/work-repo.ts"
import { ensure, givenRoot, pathOf } from "../paths.ts"
import { noPrInstruction } from "../spec/completion.ts"
import { branchesOf, launchBranch } from "../spec/spec.ts"
import { cloudOnlySpec, readSpecFrontmatter, specMeta, type SpecFrontmatter } from "../spec/spec-frontmatter.ts"
import { identity, sameIdentity } from "../process.ts"
import { shQuote } from "../py.ts"
import { liveWait, readLive, readMoved } from "../folder-paths.ts"
import { rethrowUnavailable } from "../folder-place.ts"
import { withFolderFile } from "../usage-mark.ts"

export const REPLAY_ID = "ORCH_LAUNCH_WAIT_ID"
// relaunch 가 돌던 worker 를 끈 뒤 부르는 띄우기에 준다. 요청의 takesOver 가 된다
export const TAKES_OVER = "ORCH_LAUNCH_TAKES_OVER"
export const REPLAY_RUN = "ORCH_LAUNCH_WAIT_RUN"
export const REPLAY_FROM = "ORCH_LAUNCH_WAIT_FROM"
// 루프가 이번 틱에서 맡을 루프가 없다고 확인한 앞 항목
export const REPLAY_SKIP = "ORCH_LAUNCH_WAIT_SKIP"
// 띄우기가 worker-start 를 부르기 직전에 stderr 로 내는 표지. 뒤에 워크트리 경로가 온다. 대기열 루프가 판정 줄 없이 끝난 실행에서 읽는다
export const START_CALL = "LAUNCH-START-CALL"
export const START_FENCED = "LAUNCH-START-FENCED"
export const WAIT_NOTICE_MS = 30 * 60_000
// 같은 항목의 정리가 단계 줄을 고치기 전에 띄우기가 막힌 이유. 자리는 잡지 않는다(deferLaunch).
export const FINISH_WAIT_REASON = "같은 보드 항목의 정리(finish)가 돌아 단계가 아직 맞지 않는다. 정리가 끝나면 다시 판정한다"

export type { LaunchRequest } from "./launch-wait-row.ts"
export type LaunchWait = WaitRow & { waitBoard?: WaitBoard }

const textOrNone = (value: unknown) => value === undefined || typeof value === "string"

const validSwap = (swap: unknown): boolean =>
  swap === undefined ||
  (isObject(swap) &&
    typeof swap.reason === "string" &&
    [swap.from, swap.to].every((worker) => isObject(worker) && [worker.agent, worker.model, worker.effort].every((value) => typeof value === "string")))

const cloudFields = (row: Record<string, unknown>) =>
  (row.cloud === undefined || (isObject(row.cloud) && [row.cloud.key, row.cloud.issue].every((value) => value === null || typeof value === "string"))) &&
  (row.cloudPending === undefined || row.cloudPending === true) &&
  (row.cloudFirst === undefined || row.cloudFirst === true) &&
  (row.cloudOnly === undefined || row.cloudOnly === true) &&
  (row.cloudSpecLost === undefined || row.cloudSpecLost === true) &&
  (row.cloudFailures === undefined || Number.isInteger(row.cloudFailures)) &&
  (row.workAt === undefined || Number.isFinite(row.workAt)) &&
  validSwap(row.cloudSwap) &&
  validWaitBoard(row.waitBoard) &&
  textOrNone(row.cloudBlocked) &&
  textOrNone(row.cloudReturned)

function list(file: string): LaunchWait[] {
  try {
    const rows = JSON.parse(readMoved(file))
    if (
      !Array.isArray(rows) ||
      !rows.every(
        (row) =>
          row &&
          typeof row.id === "string" &&
          (row.command === "launch" || row.command === "resume") &&
          typeof row.cwd === "string" &&
          (row.run === undefined || typeof row.run === "string") &&
          textOrNone(row.originRepo) &&
          textOrNone(row.originRoot) &&
          textOrNone(row.unownedNotifiedRun) &&
          Array.isArray(row.args) &&
          row.args.every((arg: unknown) => typeof arg === "string") &&
          (row.worktree === undefined || typeof row.worktree === "string") &&
          (row.item === undefined || typeof row.item === "string") &&
          (row.stage === undefined || typeof row.stage === "string") &&
          (row.verification === undefined || typeof row.verification === "string") &&
          (row.distributeNote === undefined || typeof row.distributeNote === "string") &&
          (row.held === undefined || (isObject(row.held) && Number.isFinite(row.held.at) && typeof row.held.reason === "string")) &&
          cloudFields(row) &&
          (row.folderNew === undefined || typeof row.folderNew === "boolean") &&
          (row.newWork === undefined || row.newWork === "pr" || row.newWork === "no-pr") &&
          textOrNone(row.openPrAck) &&
          textOrNone(row.prHold) &&
          (row.spec === null || typeof row.spec === "string") &&
          Number.isFinite(row.registeredAt),
      )
    ) {
      throw new Error("띄우기 대기 목록 형식이 틀렸다")
    }
    // cloudFirst 를 모르는 옛 버전의 루프는 cloud 만 지우고 cloudFirst 를 남긴다. 그대로 두면 맥과 클라우드가 모두 건너뛴다
    for (const row of rows) if (!row.cloud || row.cloudReturned !== undefined) delete row.cloudFirst
    return rows.map((row: LaunchWait) => liveWait(row))
  } catch (e) {
    rethrowUnavailable(e)
    const code = (e as NodeJS.ErrnoException).code
    if (code === "ENOENT" || code === "ENOTDIR") return []
    throw new Error(`띄우기 대기 목록을 읽지 못했다 (${file}): ${(e as Error).message}`, { cause: e })
  }
}

export function launchWaits(repo: string): LaunchWait[] {
  return savedRows(repo).filter((row) => !isDropped(row))
}

const waitsFile = (repo: string): string => join(pathOf("queue", repo), "launch-wait.json")
const savedRows = (repo: string): LaunchWait[] => list(waitsFile(repo))

// 보드 복구를 기다리는 취소 건도 완료 기록 정리에서 보호한다.
export function pendingBoardItems(repo: string) {
  return savedRows(repo).flatMap((row) => [row.item, row.waitBoard?.item].filter((id): id is string => typeof id === "string"))
}

// 목록에서 빠졌지만 보드를 아직 되돌리지 않은 줄. 결과를 붙여 두어 이 값을 모르는 옛 버전도 다시 띄우지 않는다
const DROPPED = "LAUNCH-WAIT-DROPPED"
const isDropped = (row: LaunchWait): boolean => row.outcome?.kind === DROPPED
const asDropped = (row: LaunchWait): LaunchWait => ({ ...row, outcome: { kind: DROPPED, text: "시작하지 않고 대기 목록에서 빠졌다" } })

// 이 띄우기가 쓸 검증 등록 번호. 대기열이 다시 부른 것이면 그 항목의, 같은 지시서가 아직 기다리면 그 항목의 번호다. 번호가 없는 옛 항목은 항목 id 가 번호를 대신한다.
// admitLaunch 와 deferLaunch 가 REPLAY_ID 를 지우므로 그 앞에서 부른다
export function verificationNumber(repo: string, spec: string): string {
  const replay = process.env[REPLAY_ID]
  const row = launchWaits(repo).find((entry) => (replay ? entry.id === replay : !entry.outcome && entry.command === "launch" && entry.spec === spec))
  return row?.verification ?? row?.id ?? replay ?? randomUUID()
}

export function launchClaimActive(row: LaunchWait): boolean {
  return row.claimedBy !== undefined && row.claimedIdentity !== undefined && sameIdentity(row.claimedIdentity, identity(row.claimedBy))
}

export function launchWaitLoopWarning(repo: string, id: string): string {
  const row = launchWaits(repo).find((entry) => entry.id === id)
  if (!row || row.outcome || row.claimedAt !== undefined) return ""
  if (launchLoopRuns(repo).length > 0) return ""
  const customRoot = launchWaitRoot(repo) !== undefined
  const other = atDefaultRoot(() => otherLaunchLoop(mainCheckout(repo), row.run, customRoot))
  if (other === true) return ""
  const reason = other === false ? "맡을 상주 루프가 없어 자동으로 다시 시도하지 않는다" : "맡을 상주 루프를 확인하지 못했다. 없으면 자동으로 다시 시도하지 않는다"
  const fix = customRoot ? "이 작업 폴더를 쓰는 루프나 등록한 Run 의 루프를 켠다" : "이 저장소의 루프를 켜거나, 실행 중인 루프의 담당 목록(pipeline.main_repos)에 이 저장소를 더한다"
  return `. ${reason}. ${fix}`
}

export function launchWaitRoot(repo: string): string | undefined {
  const given = givenRoot(mainCheckout(repo), process.env.ORCH_DIR)
  return given && !given.moves ? real(given.root) : undefined
}

// 붙잡은 항목의 이유와 확인할 명령. 코디네이터는 담당 저장소가 아닌 폴더에 있을 수 있어 wait-drop 에 저장소를 적는다
export function heldText(repo: string, row: LaunchWait): string {
  const drop = `orch worker wait-drop ${row.id} --repo ${shQuote(repo)}`
  const own = row.args.slice(0, row.args.includes("--") ? row.args.indexOf("--") : undefined)
  const runArgs = row.run && !own.some((arg) => arg === "--run" || arg.startsWith("--run=")) ? ["--run", row.run] : []
  const launch = ["orch", "worker", row.command, ...runArgs, ...row.args].map(shQuote).join(" ")
  return (
    `${row.held?.reason ?? ""} 대기 항목 ${row.id} 를 자동으로 띄우지 않는다. worker 화면을 확인한다. ` +
    `갔으면 \`${drop}\` 로 버린다. 가지 않았으면 \`${drop} && cd ${shQuote(row.cwd)} && ${launch}\` 로 띄운다`
  )
}

// 루프가 다시 부르는 사이 붙잡힌 항목의 결과. 표시와 다른 칸을 그대로 둔다
const stillHeld = (row: LaunchWait) => ({ id: row.id, reason: "후속 지시가 worker 에게 갔는지 몰라 붙잡은 항목이다. 코디네이터가 확인할 때까지 띄우지 않는다" })

// 붙잡은 표시를 지워 다시 차례를 기다리게 한다. 붙잡을 때 알린 시각을 남기면 그 뒤로 오래 기다려도 30분 알림이 가지 않는다
function freeHeld(row: LaunchWait): boolean {
  if (!row.held) return false
  delete row.held
  row.notifiedAt = null
  return true
}

// 새 작업도 재시도할 때는 --worktree 를 받는다. 처음 등록한 값을 우선하고 옛 기록에만 인자를 본다.
export function newLocalLaunch(row: LaunchRequest): boolean {
  if (row.command !== "launch" || row.takesOver || row.reuseTerminal || row.replaceTerminal) return false
  if (row.folderNew !== undefined) return row.folderNew
  if (row.newWork !== undefined) return true
  if (row.worktree) return false
  const args = row.args.slice(0, row.args.includes("--") ? row.args.indexOf("--") : undefined)
  return !args.some((arg) => /^--(?:task|retry-of|worktree|resume-remote|continued-from)(?:=|$)/.test(arg))
}

function registerWait(request: LaunchRequest): LaunchWait {
  return { ...request, folderNew: newLocalLaunch(request), id: randomUUID(), registeredAt: Date.now(), notifiedAt: null }
}

export function folderBlocks(row: LaunchWait, waiting: boolean): boolean {
  return waiting && !row.outcome && row.claimedAt === undefined && !row.cloudFirst && !row.cloudOnly && newLocalLaunch(row)
}

// 맥의 차례를 기다리는 항목. 붙잡혔거나, 클라우드에서 아직 시작해 보지 않았거나, 클라우드에서만 시작하거나, 열린 PR 상한에 걸렸거나, 다시 시도할 시각이 되지 않은 항목은 아니다
export const waitsForMac = (row: LaunchWait, now: number): boolean => !row.outcome && !row.cloudFirst && !row.cloudOnly && row.prHold === undefined && !row.held && !retryWaiting(row, now)

// 차례를 아직 못 받은 가장 이른 요청을 맥 공용 등록부에 적는다. 그 차례 밖의 대기만 있으면 발견용으로 경로를 남긴다
export function publishLaunchTurn(repo: string, rows: LaunchWait[], now = Date.now()): void {
  const moving = rows.length > 0 && waitingForFolder(repo)
  const waiting = rows.filter((row) => !folderBlocks(row, moving) && waitsForMac(row, now) && row.claimedAt === undefined).sort((a, b) => a.registeredAt - b.registeredAt)
  const head = workFirst(waiting, now).at(0) ?? null
  const root = launchWaitRoot(repo)
  if (!head && rows[0]) {
    const row = rows[0]
    publishWaiting(repo, { id: row.id, registeredAt: row.registeredAt, lastTry: { at: now, cause: "other", reason: "" } }, now, root)
    return
  }
  publishWaiting(repo, head && { id: head.id, registeredAt: head.registeredAt, target: turnRepo(repo, head, now), ...(head.lastTry ? { lastTry: head.lastTry } : {}) }, now, root)
}

// 대기 목록을 읽어 맥 공용 차례 등록부를 맞추고 그 목록을 낸다. 빈 목록이면 등록부의 기록을 지운다.
// 다른 저장소의 루프는 그 기록으로만 이 목록을 찾는다. 폴더를 옮기는 사이의 읽기를 빈 목록으로 보고 지우면 요청이 뜨지 않으므로 읽기와 지우기를 한 사용 표시 안에서 한다
export function refreshLaunchTurn(repo: string, now = Date.now()): LaunchWait[] {
  return withFolderFile(waitsFile(repo), (file) => {
    const rows = list(file).filter((row) => !isDropped(row))
    publishLaunchTurn(repo, rows, now)
    return rows
  })
}

// 요청의 대상 저장소. 만들어 둔 워크트리, --repo, 띄운 폴더 순이다
function targetRepo({ worktree, args, cwd }: Pick<LaunchRequest, "worktree" | "args" | "cwd">): string {
  return resolve(cwd, worktree ?? optionValue(args, "--repo") ?? "")
}

// 출근한 동안 개인 자리의 상한에 막힌 요청이 그 상한을 보지 않는 요청을 막지 않게 앞뒤를 바꾼다. 꺼져 있으면 그대로 돌려준다.
// 회사 저장소의 요청(ORCH_DIR 로 여러 저장소가 한 목록을 쓸 때만 섞인다), 돌던 worker 를 끄고 이어 띄우는 요청, 나머지 순이다.
// 저장소 사이의 차례는 lib/machine/launch-turn.ts 가 본다
function workFirst<T extends Pick<LaunchRequest, "worktree" | "args" | "cwd" | "takesOver">>(rows: T[], now: number): T[] {
  const split = workSplit(now)
  if (!split) return rows
  const rank = new Map(rows.map((row) => [row, process.env.ORCH_DIR && repoKind(targetRepo(row), split.settings) === "work" ? 0 : row.takesOver ? 1 : 2]))
  return [...rows].sort((a, b) => rank.get(a)! - rank.get(b)!)
}

// 자리와 차례를 볼 때 쓰는 저장소. 출근한 동안 여러 저장소가 한 목록을 쓰면 목록을 가진 저장소가 아니라 요청의 실제 저장소로 회사인지 판정한다
export function turnRepo(repo: string, row: Pick<LaunchRequest, "worktree" | "args" | "cwd">, now: number): string {
  return process.env.ORCH_DIR && workSplit(now) ? mainCheckout(targetRepo(row)) : repo
}

// 다시 시도할 수 있는 항목. 앞에 결과 없는 항목이 모두 살아 있는 실행에 선점됐을 때만 그 뒤를 띄운다
export function nextLaunchWait(rows: LaunchWait[], now = Date.now()): LaunchWait | undefined {
  for (const row of workFirst(rows, now)) {
    if (!waitsForMac(row, now)) continue
    if (row.claimedAt === undefined) return row
    if (!launchClaimActive(row)) return undefined
  }
  return undefined
}

// left 는 보드를 아직 되돌리지 않은 줄이다. settleWaitBoards 와 lowerWaitItem 만 쓴다.
// 부르는 쪽이 인계 잠금을 쥐고 있을 수 있다(board/board-handoff.ts 의 handingOver). 이슈 잠금도 같은 파일이라 여기서 이슈를 고치면 영구히 멈춘다. 되돌릴 일만 파일에 남긴다
export async function editLaunchWaits<T>(repo: string, edit: (rows: LaunchWait[], left: LaunchWait[]) => T): Promise<T> {
  const dir = ensure("queue", repo)
  // 잠금을 기다리는 사이 작업 폴더의 이름이 바뀌었을 수 있어 잡은 뒤의 자리를 쓴다. 다른 저장소의 루프도 이 목록을 고친다
  return locked(join(dir, "launch-wait.lock"), () =>
    withFolderFile(join(dir, "launch-wait.json"), (file) => {
      const all = list(file)
      const rows = all.filter((row) => !isDropped(row))
      const left = all.filter(isDropped)
      const raised = rows.filter((row) => row.waitBoard)
      const before = JSON.stringify([...rows, ...left])
      const result = edit(rows, left)
      left.push(...leftBehind(repo, raised, rows))
      const after = JSON.stringify([...rows, ...left])
      publishLaunchTurn(repo, rows)
      if (before !== after) {
        writeFileAtomic(file, after + "\n", { mode: 0o600 })
      }
      return result
    }),
  )
}

// ---- 기다리는 작업의 보드 ----

const boardFail = (id: string, error: unknown): void => void process.stderr.write(`CLOUD-BOARD-FAIL ${id} 기다리던 작업의 보드 항목을 되돌리지 못했다: ${(error as Error).message}\n`)

// 맥에서 떴거나 떴는지 모르는 결과(loop/steps/launch-queue.ts)
const MAYBE_STARTED: ReadonlySet<string> = new Set(["LAUNCH-WAIT-STARTED", "LAUNCH-WAIT-UNKNOWN"])

// 시작하지 않고 목록에서 빠져 보드를 되돌릴 줄. 클라우드에서 시작했거나 맥에서 뜬 항목은 그 작업의 것이라 뺀다
function leftBehind(repo: string, raised: LaunchWait[], rows: LaunchWait[]): LaunchWait[] {
  const gone = raised.filter((row) => row.waitBoard && !MAYBE_STARTED.has(row.outcome?.kind ?? "") && !rows.some((entry) => entry === row || entry.id === row.id))
  if (gone.length === 0) return []
  let started = new Set<string>()
  try {
    started = new Set(unfinishedClouds(repo).map((record) => record.id))
  } catch {
    // 기록이 깨져도 목록은 고친다. settleWaitBoards 가 기록을 다시 읽을 수 있을 때까지 보드를 건드리지 않는다
  }
  return gone.filter((row) => !started.has(row.id)).map(asDropped)
}

// 같은 보드 항목을 쓰는 다른 작업이 클라우드에서 도는지. own 은 이 줄의 기록이다
const runsOn = (clouds: CloudRecord[], own: string, item: string): boolean =>
  clouds.some((record) => record.id !== own && (record.item === item || (record.row as LaunchWait).waitBoard?.item === item))

const specMetaOf = (row: LaunchWait): SpecFrontmatter | null => {
  try {
    const spec = readSpecFrontmatter(readLive(row.spec!))
    return spec.format === "frontmatter" ? spec.meta : null
  } catch {
    return null
  }
}

// 지금 보드에서 할 일이 있는 줄. 잠금 앞에서 한 번, 잠금 안에서 한 번 본다. 같은 항목을 쓰는 다른 작업이 남은 줄은 그 작업이 끝날 때까지 미룬다
function boardWork(repo: string, all: LaunchWait[]): { rest: LaunchWait[]; moved: LaunchWait[]; drop: LaunchWait[] } {
  const raised = all.filter((row) => row.waitBoard)
  if (raised.length === 0) return { rest: [], moved: [], drop: [] }
  const clouds = unfinishedClouds(repo)
  const free = raised.filter((row) => !runsOn(clouds, row.id, row.waitBoard!.item))
  const rows = free.filter((row) => !isDropped(row))
  return {
    rest: rows.filter((row) => row.waitBoard!.begun),
    // 맥의 차례로 넘어간 줄은 다시 올리는 확인이 없어 띄우기가 시작할 때 맞춘다
    moved: rows.filter((row) => {
      if (!row.cloud || row.outcome || row.claimedAt !== undefined || !row.spec) return false
      const meta = specMetaOf(row)
      return meta !== null && boardMoved(row.waitBoard, meta)
    }),
    drop: free.filter((row) => isDropped(row) && !all.some((other) => !isDropped(other) && other.waitBoard?.item === row.waitBoard!.item) && !preparing(repo, row)),
  }
}

const handoffsOf = (repo: string, { waitBoard }: LaunchWait) =>
  readRecords(repo).filter((record) => record.role === "send" && (record.item === waitBoard!.item || (Boolean(waitBoard!.saved?.issue) && record.issue === waitBoard!.saved!.issue)))

// 인계 준비 표시는 보낼지 취소할지 정해지지 않았다
const preparing = (repo: string, row: LaunchWait): boolean => handoffsOf(repo, row).some((record) => record.state === "preparing")
// 넘긴 기능의 항목과 이슈는 인계가 정리한다
const handed = (repo: string, row: LaunchWait): boolean => handoffsOf(repo, row).some((record) => !finished(record) || recordedAtOf(record) > row.registeredAt)

export const waitBoardsPending = (repo: string): boolean => Object.values(boardWork(repo, savedRows(repo))).some((rows) => rows.length > 0)

// 남겨 둔 보드 일을 한다. 세션 없이 끝난 항목을 wait 로 돌리고, 지시서의 board 를 고친 항목은 되돌려 다시 찾게 하고, 빠진 항목을 되돌린다.
// 이슈 잠금(인계 잠금과 같은 파일)을 잡으므로 그 잠금을 쥔 채 부르지 않는다. 하지 못한 일은 파일에 남아 다음에 다시 한다
export async function settleWaitBoards(repo: string): Promise<void> {
  try {
    if (!waitBoardsPending(repo)) return
    await withIssueLock(repo, () =>
      editLaunchWaits(repo, (rows, left) => {
        const attempt = (row: LaunchWait, act: () => void): boolean => {
          try {
            act()
            return true
          } catch (error) {
            boardFail(row.id, error)
            return false
          }
        }
        const { rest, moved } = boardWork(repo, [...rows, ...left])
        for (const row of rest) if (attempt(row, () => restWaitItem(repo, row.waitBoard!))) delete row.waitBoard!.begun
        for (const row of moved) {
          left.push(asDropped({ ...row }))
          delete row.waitBoard
        }
        for (const row of boardWork(repo, [...rows, ...left]).drop) {
          const done = attempt(row, () => {
            if (handed(repo, row)) return
            restWaitItem(repo, row.waitBoard!)
            dropWaitItem(repo, row.waitBoard!)
          })
          if (done) left.splice(left.indexOf(row), 1)
        }
      }),
    )
  } catch (error) {
    boardFail("-", error)
  }
}

// 띄우기가 맥에서 가져간 대기 항목이 뜨지 못했거나 그 항목을 쓰지 않을 때 되돌린다. 다시 시도하는 실행이 선점한 줄에서도 뗀다
export async function lowerWaitItem(repo: string, waited: WaitBoard): Promise<void> {
  try {
    await editLaunchWaits(repo, (rows, left) => {
      for (const row of rows) if (row.claimedBy === process.pid && row.waitBoard?.item === waited.item) delete row.waitBoard
      left.push(asDropped({ id: randomUUID(), command: "launch", spec: null, args: [], cwd: repo, registeredAt: Date.now(), notifiedAt: null, waitBoard: waited }))
    })
  } catch (error) {
    return boardFail(waited.item, error)
  }
  await settleWaitBoards(repo)
}

// 클라우드에서 시작할 대기 항목을 보드에 올린다. 띄우기가 등록한 직후(id)와 상주 루프의 클라우드 단계가 부른다. 한 번 올린 항목은 다시 보지 않는다.
// held 는 다른 맥에 넘긴 일처럼 아직 올리지 않을 항목을 가린다. 보드에 쓰지 못하면 알리고 두어 다음 틱이 다시 한다. 이슈는 이번에 만든 항목에만 연결한다. 연결하지 않으면 이슈 동기화가 그 항목의 이슈를 하나 더 만든다
export async function raiseCloudWaits(repo: string, log: (line: string) => void, only: { id?: string; held?: (row: LaunchWait, meta: SpecFrontmatter) => boolean } = {}): Promise<void> {
  const { id, held } = only
  const fail = (row: string, error: unknown) => log(`CLOUD-BOARD-FAIL ${row} 기다리는 작업을 보드에 올리지 못했다: ${(error as Error).message.split("\n")[0]}`)
  const waits = (row: LaunchWait) => row.command === "launch" && row.cloud && row.spec && !row.outcome && row.claimedAt === undefined && !row.waitBoard && (id === undefined || row.id === id)
  // 올릴 항목이면 raiseWaitItem 의 입력을 낸다. 보드에 두지 않거나 이름이 겹친 항목은 틱마다 잠금을 잡지 않게 잠금 앞에서도 본다
  const targetOf = (row: LaunchWait) => {
    if (!waits(row)) return null
    const text = readLive(row.spec!)
    const spec = readSpecFrontmatter(text)
    if (spec.format !== "frontmatter" || !spec.meta.branch || held?.(row, spec.meta)) return null
    const target = { meta: spec.meta, text, branch: spec.meta.branch, known: row.item ?? null, name: optionValue(row.args, "--name") ?? row.id }
    return raisable(repo, target) ? target : null
  }
  const each = <T>(row: LaunchWait, act: () => T): T | null => {
    try {
      return act()
    } catch (error) {
      fail(row.id, error)
      return null
    }
  }
  try {
    const ids = new Set(
      launchWaits(repo)
        .filter((row) => each(row, () => targetOf(row)))
        .map((row) => row.id),
    )
    if (ids.size === 0) return
    const made = await editLaunchWaits(repo, (rows) => {
      const started = new Set(unfinishedClouds(repo).map((record) => record.id))
      return rows.filter((row) =>
        each(row, () => {
          const target = ids.has(row.id) && !started.has(row.id) ? targetOf(row) : null
          const waited = target && raiseWaitItem(repo, target, row.cloud!)
          if (waited) row.waitBoard = waited
          return waited?.copy !== undefined
        }),
      )
    })
    for (const row of made) await linkCloudIssue(repo, row.waitBoard!.item, row.cloud!.key, log).catch((error: Error) => fail(row.id, error))
  } catch (error) {
    fail(id ?? "-", error)
  }
}

// ---- 열린 PR 상한 ----

// live 는 살아 있는 dispatch, recorded 는 live 를 읽기 전에 있던 띄운 기록이다. 그 뒤에 생긴 기록은 살아 있는 것으로 본다
export type OpenPrGate = { limit: number; open: OpenPrs; recorded: ReadonlySet<string>; live: ReadonlySet<string> }

// 열린 내 PR. 필드가 열린 PR 공유 목록(lib/github/gh-open-prs.ts) 안에 있어 루프와 다른 명령이 받은 응답을 나눠 쓴다. 읽지 못하면 null 이다
function readOpenPrs(repo: string): OpenPrs | null {
  try {
    const got = jsonResult<unknown>(github().pulls.list({ state: "open", limit: 200, fields: "number,author,url,headRefName" }, { cwd: repo }))
    if (!got.ok || !Array.isArray(got.data)) return null
    const authors = new Map<string, string[]>()
    const branches: string[] = []
    for (const pr of got.data) {
      const host = isObject(pr) ? apiTarget(String(pr.url ?? ""))?.host : null
      if (!host) return null
      if (!authors.has(host)) {
        const own = ownAuthors(repo, host)
        if (!own) return null
        authors.set(host, own)
      }
      const login = isObject(pr.author) && typeof pr.author.login === "string" ? pr.author.login : ""
      if (isOwnPr({ author: { login } }, authors.get(host)!)) branches.push(String(pr.headRefName ?? ""))
    }
    return { count: branches.length, branches: new Set(branches) }
  } catch {
    return null
  }
}

// 상한을 보는 데 쓸 값을 잠금 앞에서 읽는다. 설정을 껐거나 열린 PR 을 읽지 못했으면 null 이고, 그때는 막지 않는다.
// known 은 루프가 이번 틱에 이미 읽은 열린 PR 이다. null 은 그 틱이 읽지 못했다는 뜻이다
export async function openPrGate(repo: string, known?: OpenPrs | null): Promise<OpenPrGate | null> {
  const limit = openPrLimit(loadConfig(repo))
  if (limit === 0) return null
  const open = known === undefined ? readOpenPrs(repo) : known
  if (!open) return null
  const recorded = new Set(allLaunches(repo).map((row) => row.dispatch))
  let live = new Set<string>()
  // 열린 PR 만으로 상한에 이르렀으면 worker 를 조회하지 않는다. 조회하지 못하면 맥과 클라우드의 시작 확인이 같은 까닭으로 스스로 미룬다
  if (open.count < limit && recorded.size > 0) {
    try {
      live = new Set((await allWorkers()).filter((row) => LIVE_DISPATCH.has(String(row.dispatchStatus))).map((row) => String(row.dispatchId)))
    } catch (error) {
      if (!(error instanceof LookupError)) throw error
    }
  }
  return { limit, open, recorded, live }
}

// 상한을 본 띄우기가 자리를 받은 때부터 띄운 기록을 남길 때까지의 표시. 프로세스가 끝나면 세지 않는다
const startsFile = (repo: string): string => join(pathOf("queue", repo), "open-pr-starts.json")

function activeStarts(repo: string): Start[] {
  let rows: unknown
  try {
    rows = JSON.parse(readFileSync(startsFile(repo), "utf8"))
  } catch {
    return []
  }
  return parseStarts(rows).filter((row) => sameIdentity(row.identity, identity(row.pid)))
}

// 대기 목록 잠금 안에서만 부른다
function noteStart(repo: string, spec: string | null): void {
  const owner = identity(process.pid)
  if (!owner) throw new Error("띄우기 프로세스를 확인하지 못했다")
  let branch = spec ?? String(process.pid)
  try {
    const found = launchBranch(readFileSync(spec ?? "", "utf8"))
    if ("branch" in found) branch = found.branch
  } catch {
    // 브랜치를 모르면 지시서 경로로 센다
  }
  writeFileAtomic(startsFile(repo), `${JSON.stringify([...activeStarts(repo), { branch, pid: process.pid, identity: owner }])}\n`, { mode: 0o600 })
}

// 지시서로 본 새 작업의 종류. 리뷰와 검증은 null 이다. 등록할 때와 띄운 기록을 남길 때 함께 써서 두 판단이 어긋나지 않는다
export function newWorkOfSpec(text: string, noPr: boolean): NewWork | null {
  const spec = readSpecFrontmatter(text)
  if (spec.format === "frontmatter" ? spec.meta.kind !== "work" : reviewPrOfSpec(text) !== null || verifySpecOf(text)) return null
  return noPr || noPrInstruction(text) ? "no-pr" : "pr"
}

// PR 을 여는 작업의 기록인가. opens_pr 이 없는 기록(옛 기록, 후속 지시)은 지시서로 추정한다. 머지를 사람이 하는 지시서도 completion 은 none 이라 지시서를 다시 본다
function opensPr(launch: Launch): boolean {
  if (launch.opens_pr !== undefined) return launch.opens_pr
  if (launch.completion === "none") {
    const meta = specMeta(launch.spec ?? null)
    if (meta?.kind !== "work" || meta.merge?.by !== "human") return false
  }
  try {
    return newWorkOfSpec(readLive(launch.spec ?? ""), false) === "pr"
  } catch {
    return launch.completion !== "none"
  }
}

function unopened(repo: string, gate: OpenPrGate): number {
  // 준비 중인 띄우기를 먼저 읽는다. 그 사이 끝난 띄우기는 띄운 기록을 이미 남겼다
  const starts = activeStarts(repo).map((row) => row.branch)
  const launched = allLaunches(repo).filter((row) => (!gate.recorded.has(row.dispatch) || gate.live.has(row.dispatch)) && opensPr(row))
  const clouds = cloudRecords(repo).filter(counted)
  return unopenedCount(gate.open, [...starts, ...launched.map((row) => row.branch ?? row.worktree), ...clouds.map((row) => row.branch)])
}

// 대기 목록 잠금 안에서 본 기다리는 이유. row 가 목록에 없으면 맨 뒤에 등록할 요청이다
function holdReason(
  repo: string,
  gate: OpenPrGate | null,
  rows: LaunchWait[],
  row: Pick<LaunchRequest, "newWork" | "openPrAck">,
  started?: number,
  moving = gate !== null && waitingForFolder(repo),
): string | null {
  if (!gate || !limited(row)) return null
  const at = rows.indexOf(row as LaunchWait)
  const now = Date.now()
  const ahead = (at < 0 ? rows : rows.slice(0, at)).filter((entry) => !folderBlocks(entry, moving) && takesTurn(entry, now)).length
  return limitReason(gate.limit, gate.open.count, started ?? unopened(repo, gate), ahead)
}

function setHold(row: LaunchWait, reason: string | null): boolean {
  if (reason) row.prHold = reason
  else delete row.prHold
  return reason !== null
}

// 클라우드에서 시작하기 직전의 항목. 대기 목록 잠금 안에서 부르고, 걸렸으면 이유를 적고 돌려준다
export function holdStart(repo: string, gate: OpenPrGate | null, rows: LaunchWait[], row: LaunchWait): string | null {
  const reason = holdReason(repo, gate, rows, row)
  setHold(row, reason)
  return reason
}

// 기다리는 새 작업의 prHold 를 지금 수로 맞춘다. 자리가 있는 만큼 앞의 항목부터 풀린다.
// keep 은 이번 틱의 다시 시도가 상한에 걸린 항목이다. 그 실행이 더 새 목록을 봤으므로 표시를 풀지 않는다
export async function syncOpenPrHold(repo: string, gate: OpenPrGate | null, keep: ReadonlySet<string> = new Set()): Promise<void> {
  if (!launchWaits(repo).some((row) => row.prHold !== undefined || (gate && limited(row)))) return
  await editLaunchWaits(repo, (rows) => {
    const started = gate ? unopened(repo, gate) : 0
    const moving = gate !== null && waitingForFolder(repo)
    for (const row of rows) if (!row.outcome && row.claimedAt === undefined && !keep.has(row.id)) setHold(row, holdReason(repo, gate, rows, row, started, moving))
  })
}

// 이미 있는 항목에 요청의 상한 값을 옮긴다. newWork 는 옛 항목에만 새로 적고, --open-pr-ack 을 주면 그 항목이 이유와 새 인자를 받는다
function takeLimit(row: LaunchWait, request: LaunchRequest): void {
  if (row.claimedAt === undefined && row.newWork === undefined && request.newWork) row.newWork = request.newWork
  if (request.openPrAck === undefined || row.newWork === undefined || row.openPrAck !== undefined || row.claimedAt !== undefined) return
  row.openPrAck = request.openPrAck
  if (row.worktree) {
    // 워크트리를 만든 뒤 다시 시도하는 항목이다. 처음 명령의 인자로 바꾸면 이미 있는 워크트리를 새로 만들다 실패하므로 이유만 더한다
    const at = row.args.indexOf("--")
    row.args = row.args.toSpliced(at < 0 ? row.args.length : at, 0, `--open-pr-ack=${request.openPrAck}`)
    // 처음 명령으로 부른 요청이 자리를 받으면 워크트리를 다시 만들다 실패한다. 다시 시도할 시각을 지워 이 항목이 차례를 갖게 한다
    if (!request.worktree) delete row.retry
  } else {
    row.args = request.args
    row.cwd = request.cwd
  }
  delete row.prHold
}

// 클라우드 우선에서 일반 시작으로 넘어가도 같은 재실행의 조회값을 쓴다.
function requestGate(repo: string, request: LaunchRequest): Promise<OpenPrGate | null> {
  if (!request.newWork) return Promise.resolve(null)
  const ticket = currentTicket()
  const open = ticket && ticket.repo === mainCheckout(repo) && ticket.root === launchWaitRoot(repo) ? ticket.open : undefined
  return openPrGate(repo, open ? { count: open.count, branches: new Set(open.branches) } : open)
}

function recordTry(row: LaunchWait, failure: Pick<LastTry, "reason" | "cause" | "retryAt">): void {
  const at = Date.now()
  const lockBusy = failure.cause === "busy" && failure.retryAt !== undefined
  row.lastTry = { ...failure, at, ...(lockBusy ? { busySince: row.lastTry?.busySince ?? at } : {}) }
}

export function clearCloud(row: LaunchWait): void {
  delete row.cloud
  delete row.cloudPending
  delete row.cloudFirst
  delete row.cloudBlocked
  delete row.cloudOnly
  delete row.cloudSwap
}

export function setSwap(row: LaunchWait, swap: ModelSwap | undefined): void {
  if (swap) row.cloudSwap = swap
  else delete row.cloudSwap
}

// 출근 모드가 고른 항목을 지금 띄울 모델에 맞춘다. 기다리는 사이 Codex 클라우드를 켜거나 끄면 띄울 제공자도 바뀐다.
// 제공자를 옛값으로 두면 시작 직전 확인이 "에이전트가 달라졌다" 로 틱마다 막아 맥에 자리가 날 때까지 묶인다
export function fitCloud(row: LaunchWait, agent: string, swap: ModelSwap | undefined): void {
  setSwap(row, swap)
  if (!row.cloud) return
  if (agent === "codex") row.cloud.provider = "codex"
  else delete row.cloud.provider
}

// 지시서가 더는 `cloud: only` 가 아닌 항목에서 그 표시와, 그 표시 때문에 적은 이유와 횟수를 지운다
export function dropOnly(row: LaunchWait): void {
  if (!row.cloudOnly) return
  delete row.cloudOnly
  delete row.cloudFailures
  delete row.cloudSpecLost
  delete row.cloudBlocked
}

// 요청의 클라우드 표시를 대기 항목에 옮긴다. 클라우드에서 되돌아온 항목에는 다시 적지 않는다. 적으면 틱마다 실패를 되풀이한다
function markCloud(row: LaunchWait, request: LaunchRequest): void {
  dropOnly(row)
  // 루프가 적은 이유는 맥에서 다시 시도한 뒤에도 남긴다
  const blocked = request.cloudBlocked ?? row.cloudBlocked
  clearCloud(row)
  if (request.workAt !== undefined) row.workAt = request.workAt
  if (request.cloudReturned) row.cloudReturned = request.cloudReturned
  if (row.cloudReturned !== undefined) return
  setSwap(row, request.cloudSwap)
  if (request.cloud) {
    row.cloud = request.cloud
    if (blocked) row.cloudBlocked = blocked
  } else if (request.cloudPending) row.cloudPending = true
}

// 클라우드에서만 시작하는 항목이 기다리는 이유. 대기 목록 명령과 30분 알림이 cloudBlocked 를 그대로 보인다
export const onlyWait = (reason: string): string => `맥에서는 띄우지 않고 기다린다. ${reason}`

// `cloud: only` 인 요청의 표시. 맥으로 되돌아왔던 항목이어도 지시서를 only 로 바꿨으면 클라우드만 기다린다.
// 되돌아온 항목의 id 는 끝난 기록이 쓰고 있어 새 id 로 바꾼다. 부른 쪽은 이 뒤의 row.id 를 쓴다
function markOnly(repo: string, row: LaunchWait, request: Pick<LaunchRequest, "cloud" | "cloudBlocked">): void {
  row.id = freshId(cloudRecords(repo), row.id)
  clearCloud(row)
  delete row.cloudReturned
  // 맥에서 다시 시도할 시각이다. 남기면 클라우드 시작까지 그때로 미뤄진다
  delete row.retry
  row.cloudOnly = true
  if (request.cloud) {
    row.cloud = request.cloud
    if (request.cloudBlocked) row.cloudBlocked = onlyWait(request.cloudBlocked)
    else row.cloudFirst = true
  } else {
    row.cloudPending = true
    row.cloudBlocked = onlyWait(request.cloudBlocked ?? FINISH_WAIT_REASON)
  }
}

// 띄우기를 다시 부르지 않아도 기다리는 항목의 cloudOnly 를 지시서의 현재 값에 맞춘다. 상주 루프가 클라우드 시작과 맥 재시도 앞에서 부른다.
// 지시서를 읽지 못하면 그대로 둔다. 고치는 중인 only 작업을 맥에서 띄우지 않으려는 것이다
export async function syncCloudOnly(repo: string): Promise<void> {
  const changed = (row: LaunchWait) => {
    // 붙잡은 항목은 다시 띄울 때 맞춘다. 지금 고치면 id 가 바뀌어 알린 명령이 항목을 찾지 못한다
    if (row.outcome || row.held || row.claimedAt !== undefined || row.command !== "launch") return null
    const meta = specMeta(row.spec)
    return meta && (meta.cloud === "only") !== Boolean(row.cloudOnly) ? meta : null
  }
  if (!launchWaits(repo).some(changed)) return
  await editLaunchWaits(repo, (rows) => {
    for (const row of rows) {
      const meta = changed(row)
      if (!meta) continue
      // 이슈를 준비하지 않은 항목은 cloudPending 으로 띄우기를 다시 거친다
      if (meta.cloud === "only") markOnly(repo, row, row.cloud ? { cloud: row.cloud } : { cloudBlocked: "지시서를 클라우드에서만 시작하도록 고쳐 띄우기 확인을 다시 거친다" })
      else {
        dropOnly(row)
        if (!meta.cloud) clearCloud(row)
      }
    }
  })
}

function stayOnMac(row: LaunchWait, reason: string): void {
  dropOnly(row)
  clearCloud(row)
  row.cloudReturned = reason
}

// 대기할 루프가 없거나 클라우드와 중복으로 시작할 때 띄우기를 거절한다
export class LaunchRefused extends Error {
  constructor(message: string) {
    super(message)
    // 잡지 않는 호출부는 stack 을 그대로 낸다. 사람이 읽을 이유 한 줄만 보이게 한다
    this.stack = message
  }
}

export class CloudRefused extends LaunchRefused {}

function checkFolderLoop(repo: string, request: LaunchRequest): void {
  if (launchLoopRuns(repo).length > 0) return
  const root = launchWaitRoot(repo)
  if (atDefaultRoot(() => otherLaunchLoop(mainCheckout(repo), request.run, root !== undefined)) !== true) {
    throw new LaunchRefused(`${FOLDER_WAIT_REASON}. 대기를 맡을 상주 루프를 찾지 못해 띄우기를 거절했다`)
  }
}

function refuseCloud(repo: string, request: Pick<LaunchRequest, "spec">): void {
  const refusal = sessionRefusal(repo, request.spec)
  if (refusal) throw new CloudRefused(refusal)
}

// 켰거나 도는 작업이 있는 저장소만 클라우드 기록과 표시를 본다
const cloudInUse = (repo: string): boolean => unfinishedClouds(repo).length > 0 || cloudEnabled(repo)

// 대기 목록을 읽지 못하면 뺄 항목이 없는 것으로 본다. 클라우드를 쓰지 않는 저장소의 전달을 목록 때문에 막지 않는다
function heldIds(repo: string, spec: string): string[] {
  try {
    return launchWaits(repo).flatMap((row) => (row.held && row.command === "launch" && row.spec === spec && !row.outcome ? [row.id] : []))
  } catch {
    return []
  }
}

// 지시서를 살아 있는 맥의 worker 에게 직접 맡기기 직전에 부른다. 클라우드에서 도는 지시서면 CloudRefused 를 던진다.
// 기다리던 같은 지시서의 항목은 클라우드에서 시작하지 않게 한다. 그대로 두면 같은 일이 두 곳에서 돈다.
// 그 항목들의 id 를 돌려준다. 부른 쪽은 전달을 확인한 뒤 dropHanded 로 뺀다.
// 클라우드를 쓰지 않는 저장소는 붙잡은 항목만 돌려준다. 이미 전달한 일을 띄우라고 계속 안내하지 않게 한다. 다른 항목은 건드리지 않는다
export async function handToMac(repo: string, spec: string | null): Promise<string[]> {
  if (cloudOnlySpec(spec)) throw new CloudRefused(`클라우드에서만 시작하는 지시서(cloud: only)라 맥의 worker 에게 맡기지 않는다. ${MAC_FIX}`)
  if (!spec) return []
  if (!cloudInUse(repo)) return heldIds(repo, spec)
  return editLaunchWaits(repo, (rows) => {
    refuseCloud(repo, { spec })
    const same = rows.filter((row) => row.spec === spec && !row.outcome)
    for (const row of same) if (row.cloud || row.cloudPending) stayOnMac(row, "기다리는 동안 맥의 worker 에게 직접 맡겼다")
    return same.filter((row) => row.command === "launch").map((row) => row.id)
  })
}

// 직접 맡긴 지시서의 전달을 확인한 뒤 부른다. 남기면 이어받은 워크트리의 브랜치가 지시서와 다를 때 같은 작업이 한 번 더 뜬다.
// 이미 띄우는 중인 항목은 그 실행의 것이라 두고 알린다. 전달은 끝났으므로 실패해도 던지지 않고, 사람에게 보일 줄을 돌려준다
export async function dropHanded(repo: string, ids: string[]): Promise<string[]> {
  if (ids.length === 0) return []
  try {
    return await editLaunchWaits(repo, (rows) =>
      ids.flatMap((id) => {
        const at = rows.findIndex((row) => row.id === id)
        if (at < 0) return []
        if (rows[at].claimedAt !== undefined || rows[at].outcome)
          return [`같은 지시서의 대기 항목 ${id} 는 이미 띄우는 중이거나 띄운 뒤라 빼지 못했다. 같은 작업이 두 번 떴는지 worker 목록을 확인한다`]
        rows.splice(at, 1)
        return [`지시서를 직접 맡겨 대기 항목 ${id} 를 뺐다`]
      }),
    )
  } catch (error) {
    return [`지시서를 직접 맡겼지만 대기 항목을 빼지 못했다(${(error as Error).message}). ${ids.map((id) => `orch worker wait-drop ${id} --repo ${shQuote(repo)}`).join(", ")} 로 뺀다`]
  }
}

// 직접 맡기려던 지시서가 시작하지 못한 것이 분명할 때 부른다. 붙잡은 항목에 차례를 준다. 실패해도 던지지 않고, 사람에게 보일 줄을 돌려준다
export async function releaseHeld(repo: string, ids: string[]): Promise<string[]> {
  if (ids.length === 0) return []
  try {
    return await editLaunchWaits(repo, (rows) =>
      rows.flatMap((row) =>
        ids.includes(row.id) && !row.outcome && row.claimedAt === undefined && freeHeld(row) ? [`지시서를 직접 맡기지 못해 붙잡은 대기 항목 ${row.id} 가 다시 차례를 기다린다`] : [],
      ),
    )
  } catch (error) {
    return [`경고: 붙잡은 대기 항목에 차례를 주지 못했다(${(error as Error).message}). \`orch worker wait-list --repo ${shQuote(repo)}\` 로 본다`]
  }
}

// 클라우드에서만 시작하는 지시서의 worker 를 맥에서 이어 띄우지 않는 이유. 아니면 null 이다
export const resumeRefusal = (spec: string | null): string | null =>
  cloudOnlySpec(spec) ? "클라우드에서만 시작하는 지시서(cloud: only)라 맥에서 이어 띄우지 않는다. 맥에서 이어 가려면 지시서의 `cloud` 줄을 지운다" : null

// 표시할 때 클라우드에서 시작할 수 없는 요청이었으면(launch-worker 의 cloudWish) 거절한다
function requireCloud(request: LaunchRequest): void {
  if (request.cloud || request.cloudPending) return
  throw new CloudRefused(
    `클라우드에서만 시작하는 지시서(cloud: only)인데 맥에서만 띄울 수 있는 인자(--base, --worktree, --task, --resume-remote, --no-pr, 원격 선택)가 있거나 맥에서 이미 도는 일이다. 인자를 빼거나 맥의 작업을 끝낸 뒤 다시 띄운다. ${MAC_FIX}`,
  )
}

// 클라우드에서만 시작하는 요청을 대기 목록에 넣는다. 맥의 자리는 보지 않는다. 기다려도 시작할 수 없으면 넣지 않고 거절한다
async function queueCloudOnly(repo: string, request: LaunchRequest, meta: SpecFrontmatter, replay: string | undefined): Promise<{ id: string; reason: string }> {
  requireCloud(request)
  const problem = cloudOnlyProblem(repo, meta)
  if (problem) throw new CloudRefused(`클라우드에서만 시작하는 지시서(cloud: only)인데 ${problem}`)
  const gate = await requestGate(repo, request)
  return editLaunchWaits(repo, (rows) => {
    refuseCloud(repo, request)
    let row = replay ? replayedRow(rows, replay, request) : rows.find((entry) => sameRequest(entry, request))
    if (row?.claimedAt !== undefined) throw new CloudRefused(`같은 지시서를 맥에서 띄우는 중이다(${row.id}). 결과를 확인한 뒤 다시 띄운다`)
    if (!row) {
      row = registerWait(request)
      rows.push(row)
    }
    if (replay && row.held) return stillHeld(row)
    if (!replay) rememberWaitRun(row, request)
    freeHeld(row)
    takeLimit(row, request)
    markOnly(repo, row, request)
    const hold = holdStart(repo, gate, rows, row)
    return { id: row.id, reason: hold ?? "클라우드에서만 시작하는 작업이라 맥에서 띄우지 않고 기다린다" }
  })
}

const sameRequest = (row: LaunchWait, request: LaunchRequest): boolean =>
  !row.outcome && row.command === request.command && (request.command === "launch" ? row.spec === request.spec : row.resumeDispatch === request.resumeDispatch)

// 같은 명령을 다시 등록하면 Run 을 남기지 않았던 옛 항목을 그대로 이어서 맡긴다
function rememberWaitRun(row: LaunchWait, request: LaunchRequest): void {
  if (row.claimedAt !== undefined || !request.run) return
  const owner = row.run || optionValue(row.args, "--run") || optionValue(row.args, "--ru")
  if (owner && owner !== request.run) return
  row.run = request.run
  if (!row.originRepo && request.originRepo) {
    row.originRepo = request.originRepo
    if (request.originRoot) row.originRoot = request.originRoot
  }
}

// 다시 시도하는 항목. 결과가 붙었거나 선점됐거나 요청이 다르면 던진다
function replayedRow(rows: LaunchWait[], id: string, request: LaunchRequest): LaunchWait {
  const own = rows.find((row) => row.id === id)
  if (!own || own.outcome || own.claimedAt !== undefined || own.command !== request.command || JSON.stringify(own.args) !== JSON.stringify(request.args)) {
    throw new Error(`대기 목록의 ${id} 항목을 띄울 수 없다`)
  }
  return own
}

// 맥의 자리를 보지 않고, 상주 루프가 클라우드에서 먼저 시작할 항목으로 넣는다. 부르는 쪽이 루프가 도는지와 지금 시작할 수 있는지를 먼저 본다.
// 같은 지시서가 이미 맥의 차례를 기다리거나 클라우드에서 되돌아왔으면 null 이다. 부른 쪽은 admitLaunch 로 간다.
// 클라우드에서만 시작하는 지시서도 null 이다. 부른 쪽의 안내가 시작하지 못하면 맥에서 띄운다고 적으므로 admitLaunch 가 따로 넣는다
export async function queueCloudFirst(repo: string, request: LaunchRequest & { cloud: NonNullable<LaunchRequest["cloud"]> }): Promise<{ id: string; hold?: string } | null> {
  if (cloudOnlySpec(request.spec)) return null
  const replay = process.env[REPLAY_ID]
  const gate = await requestGate(repo, request)
  const queued = await editLaunchWaits(repo, (rows) => {
    refuseCloud(repo, request)
    const held = (row: LaunchWait) => {
      const hold = holdStart(repo, gate, rows, row)
      return { id: row.id, ...(hold ? { hold } : {}) }
    }
    if (replay) {
      const own = replayedRow(rows, replay, request)
      // 붙잡힌 항목은 부른 쪽이 이어 부르는 admitLaunch 가 남긴다
      if (own.held || own.cloudReturned !== undefined) return null
      takeLimit(own, request)
      markCloud(own, request)
      own.cloudFirst = true
      return held(own)
    }
    const same = rows.find((row) => sameRequest(row, request))
    if (same) {
      rememberWaitRun(same, request)
      takeLimit(same, request)
    }
    // 지시서를 only 에서 true 로 고친 항목이다. 표시를 지우고 새 요청처럼 클라우드에서 먼저 시작해 본다
    if (same?.cloudOnly && same.claimedAt === undefined) {
      markCloud(same, request)
      same.cloudFirst = true
    }
    if (same?.cloudFirst) freeHeld(same)
    if (same) return same.cloudFirst ? held(same) : null
    const row: LaunchWait = { ...registerWait(request), cloudFirst: true }
    rows.push(row)
    return held(row)
  })
  if (queued) delete process.env[REPLAY_ID]
  return queued
}

// 클라우드에서 시작해 볼 루프가 없거나 저장소가 껐을 때, 기다리던 항목을 모두 맥의 차례로 돌린다. 클라우드에서만 시작하는 항목은 이유를 적고 계속 기다린다
export async function releaseCloudFirst(repo: string, reason: string): Promise<void> {
  const blocked = onlyWait(reason)
  if (!launchWaits(repo).some((row) => row.cloudFirst || (row.cloudOnly && row.cloudBlocked !== blocked))) return
  await editLaunchWaits(repo, (rows) => {
    for (const row of rows) {
      delete row.cloudFirst
      if (row.cloudOnly) row.cloudBlocked = blocked
    }
  })
}

export async function admitLaunch(
  repo: string,
  request: LaunchRequest,
  reserve = reserveWorker,
): Promise<{ lease: WorkerLease | null; replayed: boolean; handed?: string[]; taken?: WaitBoard } | { id: string; reason: string }> {
  // 맥이 가져간 대기 항목이 보드에 올린 것. 띄우기가 그 항목에 worker 를 잇는다
  let taken: WaitBoard | undefined
  const replay = process.env[REPLAY_ID]
  delete process.env[REPLAY_ID]
  const skip = new Set(replay ? (process.env[REPLAY_SKIP] ?? "").split(",") : [])
  delete process.env[REPLAY_SKIP]
  const only = request.command === "launch" ? cloudOnlySpec(request.spec) : null
  if (only) return queueCloudOnly(repo, request, only, replay)
  const refusal = request.command === "resume" ? resumeRefusal(request.spec) : null
  if (refusal) throw new CloudRefused(refusal)
  const waited = replay ? launchWaits(repo).find((row) => row.id === replay) : undefined
  if (waited?.newWork) request = { ...request, newWork: waited.newWork, ...(waited.openPrAck === undefined ? {} : { openPrAck: waited.openPrAck }) }
  const gate = await requestGate(repo, request)
  // 차례는 등록 시각 순이다. 다시 시도하는 요청은 등록했던 시각을, 새 요청은 지금을 쓴다
  const takesOver = request.takesOver || waited?.takesOver
  const moving = waitingForFolder(repo)
  const wait = moving && !takesOver && newLocalLaunch(waited ?? request)
  if (wait && !replay) checkFolderLoop(repo, request)
  const turn = { repo, registeredAt: waited?.registeredAt ?? Date.now() }
  // 켰거나 도는 작업이 있는 저장소는 자리를 확정할 때마다 대기 목록 잠금 안에서 클라우드 기록을 본다. 루프가 같은 지시서를 시작하는 중일 수 있다
  const cloud = cloudInUse(repo)
  // 열린 PR 상한에 걸렸으면 대기 목록에 남긴다. 이미 띄우는 중인 같은 요청은 아래의 확인이 다룬다
  const held = (rows: LaunchWait[]): { id: string; reason: string } | null => {
    const own = replay ? replayedRow(rows, replay, request) : rows.find((row) => sameRequest(row, request))
    if (own?.claimedAt !== undefined) return null
    if (replay && own?.held) return stillHeld(own)
    if (own) {
      if (!replay) rememberWaitRun(own, request)
      takeLimit(own, request)
    }
    const reason = holdReason(repo, gate, rows, own ?? request)
    if (!reason) {
      delete own?.prHold
      return null
    }
    const row: LaunchWait = own ?? registerWait(request)
    freeHeld(row)
    if (own) markCloud(own, request)
    else rows.push(row)
    if (limitWaiting(row)) delete row.retry
    row.prHold = reason
    return { id: row.id, reason }
  }
  // admitted 는 맥의 자리를 잡은 뒤인가다
  const check = (rows: LaunchWait[], failure?: Pick<LastTry, "reason" | "cause" | "retryAt">, admitted = false) => {
    if (cloud) refuseCloud(repo, request)
    const hold = held(rows)
    if (hold) return hold
    const now = Date.now()
    const order = workFirst<LaunchRequest>([...rows, request], now)
    const head = rows.find((row) => !folderBlocks(row, moving) && waitsForMac(row, now) && order.indexOf(row) < order.indexOf(request))
    if (replay) {
      const own = replayedRow(rows, replay, request)
      markCloud(own, request)
      // 여기까지 왔으면 띄우기가 맥의 한도 확인을 통과했다. 남기면 한도가 풀렸는데도 다음 확인까지 맥의 차례에 들지 못한다
      if (limitWaiting(own)) delete own.retry
      // 앞 항목이 아직 띄울 차례를 넘기지 않았다. 앞 실행이 끝나 결과를 정리하는 중일 수 있어 실패로 끝내지 않고 다시 대기한다
      // 클라우드 기록과 함께 남은 항목은 루프의 복구가 정하므로 차례를 막지 않는다
      const held = new Set(cloud ? unfinishedClouds(repo).map((row) => row.id) : [])
      const next = nextLaunchWait(rows.filter((row) => !folderBlocks(row, moving) && !held.has(row.id) && !skip.has(row.id)))
      if (next?.id !== replay) {
        const ahead = next ? "이 저장소의 앞 요청이 먼저 차례를 기다린다" : "이 저장소의 앞 요청이 끝나 결과를 정리하는 중이다"
        recordTry(own, failure ?? { reason: ahead, cause: "busy" })
        return { id: replay, reason: failure?.reason ?? ahead }
      }
      if (failure) {
        recordTry(own, failure)
        return { id: replay, reason: failure.reason }
      }
      const owner = identity(process.pid)
      if (!owner) throw new Error("재시도 프로세스를 확인하지 못했다")
      own.claimedAt = Date.now()
      own.claimedBy = process.pid
      own.claimedIdentity = owner
      taken = own.waitBoard
      if (gate && request.newWork === "pr") noteStart(repo, request.spec)
      return null
    }
    const same = rows.find((row) => sameRequest(row, request))
    if (!failure && !head) {
      // 클라우드 시작을 기다리던 같은 요청을 맥이 가져간다. 항목을 빼야 루프가 같은 작업을 시작하지 못한다. 자리를 잡기 전에는 그대로 둔다
      if (same && admitted) {
        taken = same.waitBoard
        // 목록에서 빠져도 보드를 되돌리지 않는다. 뜨지 못하면 띄우기가 되돌린다
        delete same.waitBoard
        rows.splice(rows.indexOf(same), 1)
      }
      if (gate && admitted && request.newWork === "pr") noteStart(repo, request.spec)
      return null
    }
    // 바로 띄우지 못해 차례를 기다린다. 다시 부른 것이 확인을 마쳤다는 뜻이라 붙잡은 표시를 지운다
    if (same) {
      rememberWaitRun(same, request)
      freeHeld(same)
    }
    if (same && request.takesOver) same.takesOver = true
    if (same?.cloudFirst) {
      // 클라우드에서 시작할 수 없어 부른 요청이다. 이제 맥의 차례를 기다린다
      markCloud(same, request)
      if (failure) recordTry(same, failure)
      return { id: same.id, reason: failure?.reason ?? "이 저장소에 먼저 등록된 요청이 있다" }
    }
    if (same) {
      if (same.claimedAt === undefined) {
        markCloud(same, request)
        if (wait && failure) {
          recordTry(same, failure)
          return { id: same.id, reason: failure.reason }
        }
      }
      return { id: same.id, reason: "이미 같은 요청을 등록했다" }
    }
    const row = registerWait(request)
    if (failure) recordTry(row, failure)
    rows.push(row)
    return { id: row.id, reason: failure?.reason ?? "이 저장소에 먼저 등록된 요청이 있다" }
  }
  if (wait) {
    const queued = await editLaunchWaits(repo, (rows) => check(rows, { cause: "other", reason: FOLDER_WAIT_REASON }))
    if (queued) return queued
    throw new Error("작업 폴더 이동을 기다릴 요청을 등록하지 못했다")
  }
  // 상한에 걸린 요청은 맥의 자리를 잡아 보지 않는다
  if (gate) {
    const queued = await editLaunchWaits(repo, (rows) => {
      if (cloud) refuseCloud(repo, request)
      return held(rows)
    })
    if (queued) return queued
  }
  if (!replay && !request.reuseTerminal && !request.replaceTerminal && launchWaits(repo).some((row) => !row.outcome)) {
    const queued = await editLaunchWaits(repo, (rows) => check(rows))
    if (queued) return queued
  }
  const admitted = await reserve({ reuseTerminal: request.reuseTerminal, replaceTerminal: request.replaceTerminal, takesOver, turn })
  if ("reason" in admitted) {
    const queued = await editLaunchWaits(repo, (rows) => check(rows, admitted))
    if (queued) return queued
    throw new Error("대기 요청을 등록하지 못했다")
  }
  try {
    const reused = !replay && (admitted.lease === null || admitted.replacing)
    if (reused || (!replay && !cloud && !gate && !existsSync(join(pathOf("queue", repo), "launch-wait.json")))) {
      const handed = await handToMac(repo, request.spec)
      return { ...admitted, replayed: false, ...(handed.length ? { handed } : {}) }
    }
    const queued = await editLaunchWaits(repo, (rows) => check(rows, undefined, true))
    if (!queued) return { ...admitted, replayed: Boolean(replay), ...(taken ? { taken } : {}) }
    admitted.lease?.finish()
    return queued
  } catch (error) {
    admitted.lease?.finish()
    throw error
  }
}

// 자리를 잡지 않고 대기 목록에만 넣는다. 같은 지시서의 미완료 줄이 있으면 그 줄의 이유만 갱신한다.
// 다시 시도(REPLAY_ID)는 그 줄만 갱신하고 새 줄을 만들지 않는다. retryAt 을 두지 않아 루프는 다음 틱에 한 번 다시 본다.
export async function deferLaunch(repo: string, request: LaunchRequest, reason = FINISH_WAIT_REASON): Promise<{ id: string; reason: string }> {
  const replay = process.env[REPLAY_ID]
  delete process.env[REPLAY_ID]
  const only = request.command === "launch" && cloudOnlySpec(request.spec) !== null
  if (!only && !request.cloudPending && waitingForFolder(repo)) {
    const waited = replay ? launchWaits(repo).find((row) => row.id === replay) : undefined
    if (newLocalLaunch(waited ?? request)) {
      if (!replay) checkFolderLoop(repo, request)
      reason = FOLDER_WAIT_REASON
    }
  }
  const failure = { reason, cause: "other" as const }
  if (only) requireCloud(request)
  const mark = (row: LaunchWait) => (only ? markOnly(repo, row, request) : markCloud(row, request))
  return editLaunchWaits(repo, (rows) => {
    if (replay) {
      const own = replayedRow(rows, replay, request)
      if (own.held) return stillHeld(own)
      mark(own)
      if (limitWaiting(own)) delete own.retry
      recordTry(own, failure)
      return { id: own.id, reason: failure.reason }
    }
    const same = rows.find((row) => sameRequest(row, request))
    if (same) {
      if (same.claimedAt === undefined) {
        rememberWaitRun(same, request)
        freeHeld(same)
        mark(same)
        recordTry(same, failure)
      }
      return { id: same.id, reason: same.claimedAt === undefined ? failure.reason : "이미 같은 요청을 등록했다" }
    }
    const row: LaunchWait = registerWait(request)
    mark(row)
    recordTry(row, failure)
    rows.push(row)
    return { id: row.id, reason: failure.reason }
  })
}

// 다른 맥에 넘긴 기능의 대기 항목은 클라우드에서 시작하지 않게 한다. 인계가 끝나면 보드 항목이 지워져, 뒤에서는 어느 대기 항목이 그 기능인지 알 수 없다.
// 클라우드에서만 시작하는 항목은 맥에 남길 수 없어 결과를 붙인다. 상주 루프가 한 번 알리고 뺀다.
// ids 는 항목과 그것이 흡수한 항목의 id 다. 항목 없이 이슈만 준비한 요청은 issue 로, 새 항목을 적은 요청은 다른 항목과 브랜치가 같을 수 있어 지시서의 branch 로도 찾는다
export async function keepOffCloud(repo: string, feature: { ids: string[]; issue: unknown; branch: unknown }): Promise<void> {
  const key = issueKey(feature.issue)
  const onBranch = (row: LaunchWait) => {
    if (!feature.branch || !row.spec) return false
    try {
      return branchesOf(readLive(row.spec))[0] === feature.branch
    } catch (error) {
      rethrowUnavailable(error)
      return false
    }
  }
  const same = (row: LaunchWait) =>
    !row.outcome && (row.cloud || row.cloudPending) && ((row.item !== undefined && feature.ids.includes(row.item)) || (key !== null && issueKey(row.cloud?.issue) === key) || onBranch(row))
  if (!launchWaits(repo).some(same)) return
  await editLaunchWaits(repo, (rows) => {
    for (const row of rows.filter(same)) {
      if (row.cloudOnly) row.outcome = { kind: "LAUNCH-WAIT-HANDOFF", text: "기다리는 동안 다른 맥에 넘기기로 해 클라우드에서 시작하지 않는다. 맥에서도 띄우지 않았다. 인계를 거두면 다시 띄운다" }
      else stayOnMac(row, "기다리는 동안 다른 맥에 넘기기로 했다")
    }
  })
}

export async function dropLaunchWait(repo: string, id: string): Promise<boolean> {
  const done = await editLaunchWaits(repo, (rows) => {
    const at = rows.findIndex((row) => row.id === id && (row.outcome || !launchClaimActive(row)))
    if (at < 0) return false
    rows.splice(at, 1)
    return true
  })
  await settleWaitBoards(repo)
  return done
}

// 분배가 넘긴 기능의 대기 항목을 한 번에 지운다. 결과가 붙었거나 선점된 항목은 띄우기 쪽이 다루므로 두고, 지운 수를 돌려준다
export async function dropLaunchWaitsOfItem(repo: string, item: string): Promise<number> {
  return editLaunchWaits(repo, (rows) => {
    let dropped = 0
    for (let at = rows.length - 1; at >= 0; at--) {
      const row = rows[at]
      if (row.item !== item || row.outcome || row.claimedAt !== undefined) continue
      rows.splice(at, 1)
      dropped++
    }
    return dropped
  })
}

// 상주 루프가 다시 부른 요청(REPLAY_ID)이 기다리는 사이 그 브랜치의 기능을 다른 인스턴스에 넘겼으면 시작하지 않을 이유를 낸다.
// 넘긴 기능의 항목은 dropLaunchWaitsOfItem 이 지우지만, 등록할 때 보드 항목을 하나로 정하지 못한 요청은 item 이 없어 남는다. 그 요청을 시작 직전에 막는다.
// 끝나지 않은 인계는 언제나 막는다. 회신까지 끝난 인계는 요청을 등록한 뒤에 보낸 것만 막는다. 되돌아온 기능은 verificationTargets 가 없어 막지 않는다.
// 브랜치 없이 넘긴 기능은 기록에 비교할 브랜치가 없어 막지 못한다. 추측해서 막지 않는다.
// admitLaunch 와 deferLaunch 가 REPLAY_ID 를 지우므로 그 앞에서 부른다. 인계 기록을 읽지 못하면 막지 않는다
export function replayHandedOver(repo: string, branch: string | null | undefined): string | null {
  const id = process.env[REPLAY_ID]
  if (!id || !branch) return null
  try {
    const row = launchWaits(repo).find((entry) => entry.id === id)
    if (!row) return null
    const record = readRecords(repo).find(
      (r) =>
        r.role === "send" &&
        (finished(r) ? r.verificationTargets?.some((t) => t.branch === branch) && row.registeredAt < recordedAtOf(r) : r.branch === branch || r.verificationTargets?.some((t) => t.branch === branch)),
    )
    if (!record) return null
    return `브랜치 ${branch} 의 기능을 인계 ${record.id} 로 다른 인스턴스(${record.peer.environment})에 ${record.state === "preparing" ? "넘기려고 표시했다" : "넘겼다"}. 여기서 시작하지 않는다`
  } catch (error) {
    rethrowUnavailable(error)
    return null
  }
}
