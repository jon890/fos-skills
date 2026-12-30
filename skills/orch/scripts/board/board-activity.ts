// 항목 하나의 worker, 열린 PR, 바꿀 상태를 정한다. 보드 동기화(board-sync.ts), 아침 정리(board-tidy.ts), 보드 조사(board-audit.ts)가 함께 부른다.
// 보드를 고치지 않는다. PR 상태는 부르는 쪽이 준 snapshot 으로만 묻고, 받은 PR 마다 한 번씩 칸에 적힌 순서로 부른다.
//
// 기다리는 단계: 열린 단계가 하나 이상이고 모두 기다리는 단계이며, 살아 있는 worker, 도는 클라우드 작업, 열린 PR 이 없는 doing 항목은 wait 로 바꾼다.
//     기다리는 단계는 셋이다.
//       사람 차례        [ask] 와, 시각도 사건도 아닌 [wait] 다([wait: 사용자], [wait: PR #N 머지], 조건 없는 [wait], 잘못된 날짜)
//       루프가 푸는 것    [wait: YYYY-MM-DD HH:MM](표시만 뗀다) 과 [wait: 사건 <이름>](단계를 끝낸다)
//       다른 PR 의 사건   이 항목의 것이 아닌 PR 의 꼬리표(#N merge 따위)가 붙었고 표시가 [auto] 가 아닌 줄
//     이 항목의 PR 은 pr, merged-pr, auto-undone 칸과 worker 줄에 적힌 번호, 그리고 열린 PR 가운데 항목이나 줄의 브랜치에서 올린 것이다. 제외한 PR 은 아니다.
//     그 PR 의 꼬리표, stages 의 단계, 줄 앞 [merge] 같은 표시는 진행 중인 자기 일이라 doing 에 둔다. 내리는 것도 올리는 것도 정하지 않는다.
//     board.auto_advance 가 false 이면 [ask] 를 표시 없는 줄로 본다. 설정을 읽지 못하면 상태를 바꾸지 않는다. 이번에 닫는 단계(closing)는 열린 단계에서 뺀다.
//     열린 PR 과 조회 실패는 받은 PR 을 모두 본다. 하나라도 열려 있으면 열린 PR 이고, 하나라도 조회에 실패하면 상태를 바꾸지 않는다.
//     열린 자기 PR 이 있으면 단계가 모두 다른 PR 을 기다려도 내리지 않는다. 그 PR 의 CI, 리뷰, 머지는 진행 중인 일이고,
//     draft 가 아닌 열린 PR 은 wait 를 doing 으로 올리는 조건이라 내리면 틱마다 번갈아 바뀐다.
//     클라우드 작업은 worker 줄이 없거나 바로 끝남으로 적히므로 그 기록(lib/cloud/records.ts)으로 본다. 기록이나 브랜치의 PR 을 읽지 못하면 내리지 않는다.
//     클라우드 작업은 내리는 것만 막고 올리지는 않는다. 보드를 나눠 쓰는 다른 저장소의 루프는 그 기록을 보지 못해, 올리면 두 루프가 번갈아 바꾼다.
//     wait 항목은 표시 없는 단계나 [auto] 가 열려 있거나, 살아 있는 worker 나 열린 PR 이 생기면 doing 으로 되돌린다.
//     첫 열린 단계(번호가 가장 작고, 끝나지 않았고, 이번에 닫히지 않는 단계)가 사람 차례이고 살아 있는 worker 가 없으면,
//     열린 PR 이 모두 draft 이거나 뒤 단계가 작업 단계(표시 없는 줄과 [auto])인 것만으로는 doing 으로 되돌리지 않는다.
//     draft 가 아닌 열린 PR 이 하나라도 있으면 doing 으로 되돌린다. doing 을 wait 로 내리는 조건은 draft 여도 그대로다.
//     이번에 wait 표시를 떼어(unmarked) 작업 단계가 된 줄이 있으면 첫 단계와 관계없이 되돌린다. 기다리던 일이 풀렸기 때문이다.
//     이번에 단계를 끝내(emptied) 열린 단계가 없어진 wait 항목도 되돌린다. doing 이어야 단계를 모두 끝낸 항목으로 닫힌다(board-sync.ts).
//     진행률이 없으면 doing 으로 바꾸지 않는다(board.ts 가 거절한다). doing 과 wait 가 아닌 항목은 바꾸지 않는다.
//     사건 단계만 열린 wait 항목은 doing 으로 올리지 않는다.
//     다른 저장소가 띄운 worker 줄이 있는 항목은 내리지 않는다. 저장소마다 자기 워크트리와 PR 만 알아서, 한쪽이 내리면 다른 쪽이 올려 틱마다 번갈아 바뀐다.
//     줄이 모두 다른 저장소의 것이면 그 저장소가 내릴 수 있으므로, worker 와 PR 로는 올리지 않고 두 저장소가 똑같이 읽는 단계 글로만 올린다.
//
// 동기화와 정리의 다른 점: 부르는 쪽이 인자(ActivityInput)로 정하고, worker 를 읽는 방법의 차이는 결과(WorkerActivity)의 이름으로 나뉜다.
//     skipPrs       동기화는 다른 저장소의 PR 과 되돌린 PR(stages 가 있거나 기능인 항목은 빼지 않는다)을, 정리는 이미 반영한 PR 과 되돌린 PR 을 뺀다
//     elsewhere     동기화만 준다. 정리는 다른 저장소의 worker 줄이 있는 항목을 처음부터 보지 않는다
//     ends, closing, unmarked 동기화만 준다. 정리는 동기화가 끝난 뒤의 보드를 봐서 이번에 끝낼 것이 없다
//     openPrs       동기화만 준다. 정리와 단계 명령은 열린 PR 목록을 읽지 않으므로, 그 목록이 있어야 정할 수 있는 항목은 그대로 둔다
//
// 보드 조사는 동기화와 같은 인자를 준다. 동기화가 먼저 반영할 것이 있는 항목은 상태를 정하지 않고 알리기만 한다(board-audit.ts).
//
// 단계 명령(board-edit.ts 의 step, add-step)은 commandStatus 로 같은 판정을 바로 한다. GitHub 를 부르지 않으므로 볼 PR 이 있는 항목은 다음 동기화에 맡긴다.

import { basename } from "node:path"
import { parseEventTag, stageTag } from "../../../../extensions/work-board/hooks/event-tags.js"
import { parseStepMark } from "../../../../extensions/work-board/hooks/step-marks.js"
import { autoAdvanceOf } from "../core/auto-advance.ts"
import { boardWorkerRows, workerRevivals, type WorkerRow } from "../core/board-workers.ts"
import { absorbedIds, isWorkerReportStep, reflectedPrs, type BoardItem, type BoardStep } from "../core/board.ts"
import { isFeatureItem } from "../core/feature-stages.ts"
import { isObject } from "../core/json.ts"
import { humanTurn } from "../core/step-ready.ts"
import { boardOwnership, itemsOfRepo, itemSteps, prNumbers } from "../lib/board/board.ts"
import { mergeWaitPr } from "../lib/board/board-ops.ts"
import { ignoredPrs } from "../lib/board/board-unmatched.ts"
import { eventNumbers, stagesOf } from "../lib/board/milestones.ts"
import { CloudRecordsError, cloudRecords, counted } from "../lib/cloud/records.ts"
import { ConfigError, loadConfig } from "../lib/config.ts"
import { registeredRuns } from "../lib/coordinator/loop.ts"
import { boardRepo } from "../lib/coordinator/main-guard.ts"
import { git } from "../lib/git.ts"
import { github } from "../lib/github/port.ts"
import { pyStr } from "../lib/py.ts"
import { isReviewItem, reviewOriginsByItem } from "../lib/review/review.ts"
import { workerRows, worktreePaths } from "../lib/worker/workers.ts"

export function prNumber(pr: unknown): string {
  return pyStr(pr || "")
    .split(",")[0]
    .replace(/\D/g, "")
}

// pr view 한 번의 상태와 draft. 조회에 실패하면 state 는 null 이다. draft 를 읽지 못하면 거짓이다
export type PrSnapshot = { state: string | null; draft: boolean }

function parsePrSnapshot(stdout: string): PrSnapshot {
  const text = stdout.trim()
  if (text === "OPEN" || text === "MERGED" || text === "CLOSED") return { state: text, draft: false }
  if (text.startsWith("{")) {
    try {
      const parsed: unknown = JSON.parse(text)
      if (isObject(parsed)) {
        const state = typeof parsed.state === "string" ? parsed.state : null
        return { state, draft: parsed.isDraft === true }
      }
    } catch {
      /* 글자 그대로의 상태와 같이 본다 */
    }
  }
  return { state: text, draft: false }
}

export function prSnapshot(pr: unknown, repo: string, cache = true): PrSnapshot {
  const num = prNumber(pr)
  if (!num) return { state: null, draft: false }
  const done = github().pulls.viewJson(num, "state,isDraft", { cwd: repo, killSignal: "SIGKILL", cache, lookup: cache ? "pr-state" : "pr-state-fresh" })
  // JSON 이 아닌 출력도 옛 판정처럼 글자 그대로 본다(parsePrSnapshot)
  if (done.ok) return parsePrSnapshot(JSON.stringify(done.value))
  return done.failure.kind === "parse" ? parsePrSnapshot(done.failure.stdout) : { state: null, draft: false }
}

// git 워크트리의 경로들. detached 도 담는다. 목록을 읽지 못하면 null 이다
function worktreeFolders(repo: string): string[] | null {
  const done = git(repo, ["worktree", "list", "--porcelain"])
  if (done.code !== 0) return null
  return done.stdout.split("\n").flatMap((line) => (line.startsWith("worktree ") ? [line.slice("worktree ".length)] : []))
}

// 항목들을 판정할 때 함께 보는 저장소의 사실. 동기화는 명령마다 한 번, 정리는 보드를 다시 읽을 때마다 읽는다
export type ActivityRepo = {
  // 워크트리 폴더 이름마다 연 브랜치. 이름이 같은 폴더가 둘이면 git 목록 순서로 모두 담는다. rebase 중이거나 detached 인 폴더는 빈 글이다
  branches: Map<string, string[]>
  // 워크트리가 연 브랜치 전부
  checkedOut: Set<string>
  // 이 저장소가 띄운 worker 줄이 있는 항목
  ownItems: Set<string>
  // 다른 저장소가 띄운 worker 줄인지
  foreign: (row: WorkerRow) => boolean
  // 항목의 worker 줄을 띄운 저장소. own 은 모두 이 저장소이거나 줄이 없다, mixed 는 다른 저장소의 줄이 섞였다, others 는 모두 다른 저장소다.
  // foreign 과 달리 워크트리 이름이 겹쳐도 dispatch 로 가린다. 띄우기 이력이 없거나 읽지 못하면 own 이다
  rowsOf: (item: Record<string, unknown>) => "own" | "mixed" | "others"
  // 워크트리가 사라졌는지. 목록이나 띄우기 이력을 읽지 못했거나, 이 저장소가 띄우지 않은 worker 거나, 그 워크트리의 dispatch 가 살아 있으면 사라졌다고 보지 않는다
  gone: (worktree: string) => boolean
  // 띄우기 이력을 읽지 못한 이유. 이때 gone 은 늘 거짓이다
  ownershipError: string | null
  // 이번에 Orca 에 물어 살아 있다고 받은 dispatch 와, 읽지 못한 이유
  live: { dispatches: string[]; errors: string[] }
  // null 이면 설정을 읽지 못해 상태를 바꾸지 않는다. 그 이유는 autoAdvanceError 다. 파일이 없으면 자동 진행은 켜져 있다
  autoAdvance: boolean | null
  autoAdvanceError: string | null
  // 이 저장소의 클라우드 작업이 도는 항목. null 이면 기록을 읽지 못해 wait 로 내리지 않는다. 그 이유는 cloudsError 다
  clouds: ReadonlySet<string> | null
  cloudsError: string | null
}

// Orca 에 살아 있는지 물을 때 쓰는 것. board 는 보드 파일이고, ends 와 revivals 는 루프가 이미 판정한 dispatch 라 다시 묻지 않는다.
// askLost 면 done 이 아닌 항목의 끊김 줄도 묻는다. 작업 중 줄은 항목 상태와 관계없이 폴더가 없어 보일 때 묻는다
export type LiveInput = {
  board?: string
  ends?: Record<string, "done" | "lost">
  revivals?: Record<string, string>
  askLost?: boolean
}

export function activityRepo(repo: string, items: Record<string, unknown>[], { board, ends = {}, revivals = {}, askLost = false }: LiveInput = {}): ActivityRepo {
  const paths = worktreePaths(repo)
  const folders = worktreeFolders(repo)
  const opened = new Map([...paths].map(([branch, path]) => [path, branch]))
  const branches = new Map<string, string[]>()
  for (const path of folders ?? []) branches.set(basename(path), [...(branches.get(basename(path)) ?? []), opened.get(path) ?? ""])
  const { ownItems, foreignWorktrees, unlaunched, dispatches, unread } = boardOwnership(repo, items)
  let autoAdvance: boolean | null = null
  let autoAdvanceError: string | null = null
  try {
    autoAdvance = autoAdvanceOf(loadConfig(repo))
  } catch (e) {
    if (!(e instanceof ConfigError)) throw e
    autoAdvanceError = e.message
  }
  let clouds: Set<string> | null = null
  let cloudsError: string | null = null
  try {
    clouds = new Set(cloudRecords(repo).flatMap((row) => (counted(row) && row.item !== null ? [row.item] : [])))
  } catch (e) {
    if (!(e instanceof CloudRecordsError)) throw e
    cloudsError = e.message
  }
  // 폴더로만 본 판정. Orca 의 살아 있음은 이보다 먼저다
  const folderGone = (worktree: string): boolean => unread === null && folders !== null && !branches.has(worktree) && !unlaunched.has(worktree)
  const rows = items.flatMap((item) => boardWorkerRows(item).map((row) => ({ row, closed: item.status === "done" })))
  const asked = rows.flatMap(({ row, closed }) => {
    if (!row.dispatch || Object.hasOwn(ends, row.dispatch) || Object.hasOwn(revivals, row.dispatch)) return []
    const doubted = row.status === "working" ? folderGone(row.worktree) : row.status === "lost" && askLost && !closed
    return doubted ? [row.dispatch] : []
  })
  const live = liveDispatches([repo, boardRepo(repo, board)], new Set(asked))
  const alive = new Set([...live.dispatches, ...Object.keys(revivals).filter((id) => revivals[id] === "working")])
  const liveWorktrees = new Set(rows.flatMap(({ row }) => (row.dispatch && alive.has(row.dispatch) ? [row.worktree] : [])))
  return {
    branches,
    checkedOut: new Set(paths.keys()),
    ownItems,
    foreign: (row) => foreignWorktrees.has(row.worktree),
    rowsOf: (item) => {
      if (dispatches.size === 0) return "own"
      const rows = boardWorkerRows(item)
      const theirs = rows.filter((row) => (row.dispatch ? !dispatches.has(row.dispatch) : foreignWorktrees.has(row.worktree)))
      return theirs.length === 0 ? "own" : theirs.length === rows.length ? "others" : "mixed"
    },
    gone: (worktree) => folderGone(worktree) && !liveWorktrees.has(worktree),
    ownershipError: unread,
    live,
    autoAdvance,
    autoAdvanceError,
    clouds,
    cloudsError,
  }
}

// 폴더 판단보다 먼저 보는 Orca 목록. asked 가운데 아직 열려 있고 끝났다고 판정하지 않는 dispatch 를 낸다(core/board-workers.ts 의 workerRevivals 가 working 으로 보는 것).
// 볼 Run 은 repos 에 등록된 상주 루프의 Run 이다. 등록이 없으면 부른 터미널에 묶인 Run 이고, Orca 터미널도 아니면 묻지 않는다.
// 읽지 못한 Run 은 errors 에 담는다. 그 Run 의 dispatch 는 살아 있는 것으로 보지 않아 폴더로 판단한다
export function liveDispatches(repos: string[], asked: ReadonlySet<string>): ActivityRepo["live"] {
  if (asked.size === 0) return { dispatches: [], errors: [] }
  const registered = [...new Set(repos.flatMap((repo) => registeredRuns(repo).map((entry) => entry.run)))]
  const runs = registered.length > 0 ? registered : process.env.ORCA_TERMINAL_HANDLE?.trim() ? [null] : []
  const errors: string[] = []
  const rows = runs.flatMap((run) => {
    const listed = workerRows(run, { timeoutMs: 30_000 }, { remember: "live" })
    if (listed.ok) return listed.rows
    errors.push(listed.error)
    return []
  })
  const states = workerRevivals(rows, new Set(), asked)
  return { dispatches: [...asked].filter((id) => states[id] === "working"), errors }
}

// 항목이나 worker 줄의 브랜치. worktree 의 워크트리가 지금 연 브랜치이고, 없으면 적힌 branch 다. 둘 다 없으면 빈 글이다.
// 이름이 같은 폴더가 둘이면 적힌 branch 를 쓴다. 다른 작업의 브랜치를 고르면 그 PR 이 항목에 연결된다. 적힌 것이 없으면 git 목록에서 뒤에 나온 브랜치다
export function currentBranch({ branches }: Pick<ActivityRepo, "branches">, { worktree, branch }: { worktree?: unknown; branch?: unknown }): string {
  const folders = branches.get(String(worktree)) ?? []
  const written = String(branch || "")
  if (written && folders.length > 1) return written
  return folders.filter(Boolean).at(-1) ?? written
}

export type WorkerInput = {
  // 이번에 끝나는 dispatch
  ends?: Record<string, "done" | "lost">
  // 셀 worker 줄. 주지 않으면 역할과 관계없이 모두 센다. 항목 닫기는 구현과 후속만 센다(lib/pr/last-pr.ts 의 holdsClose)
  counts?: (row: WorkerRow) => boolean
}

export type WorkerActivity = {
  // 작업 중으로 적힌 줄이 있다. 워크트리가 없어졌거나 이번에 끝나는 줄도 센다. 줄이 없는 옛 항목은 worktree 칸의 워크트리로 본다
  listed: boolean
  // 작업 중으로 적힌 줄 가운데 이번에 끝나지 않고 워크트리가 없어지지 않은 줄이 있다
  working: boolean
  // worktree 칸의 워크트리가 남아 있다
  folder: boolean
  // 대표 브랜치를 연 워크트리가 있다
  branch: boolean
  // 살아 있는 worker 가 있다. working 이거나, 줄이 없는 옛 항목의 folder 이거나, branch 다
  alive: boolean
}

type WorkerRepo = Pick<ActivityRepo, "branches" | "checkedOut" | "gone">

// 워크트리 목록을 읽지 못하면 남아 있는 것으로 본다(ActivityRepo 의 gone)
export function workerActivity(repo: WorkerRepo, item: Record<string, unknown>, { ends = {}, counts = () => true }: WorkerInput = {}): WorkerActivity {
  const rows = boardWorkerRows(item)
  const listed = rows.filter((row) => row.status === "working" && counts(row))
  const working = listed.some((row) => !(row.dispatch && Object.hasOwn(ends, row.dispatch)) && !repo.gone(row.worktree))
  const folder = typeof item.worktree === "string" && item.worktree !== "" && !repo.gone(item.worktree)
  const old = rows.length === 0 && folder
  const open = repo.checkedOut.has(currentBranch(repo, item))
  return { listed: listed.length > 0 || old, working, folder, branch: open, alive: working || old || open }
}

// 항목의 pr 칸에서 볼 PR 번호. 적힌 순서다
export function linkedPrs(item: Record<string, unknown>, skip: ReadonlySet<string>): string[] {
  return [...prNumbers(item.pr)].filter((pr) => !skip.has(pr))
}

// 이 항목의 것으로 적힌 PR. pr, merged-pr, auto-undone 칸과 worker 줄의 번호에서 제외한 PR 을 뺀다
export function ownPrs(item: Record<string, unknown>, ignored: ReadonlySet<string>): Set<string> {
  const found = [...prNumbers(item.pr), ...reflectedPrs(item), ...boardWorkerRows(item).flatMap((row) => [...prNumbers(row.pr)])]
  return new Set(found.filter((pr) => !ignored.has(pr)))
}

// 되돌려서 없는 것으로 보는 PR. stages 가 없고 기능도 아닌 항목의 pr 칸에 되돌린 PR 이 남아 있을 때다. 다시 반영하면 보드가 거절한다
export function undonePrs(item: Record<string, unknown>): Set<string> {
  return stagesOf(item) || isFeatureItem(item) ? new Set() : prNumbers(item["auto-undone"])
}

// `[wait: PR #N 머지]` 로 다른 항목의 PR 을 기다리는 단계와 그 PR(board-sync.ts 머리 주석의 다른 항목의 PR 머지 설명).
// 부르는 쪽이 이 저장소의 항목인지 먼저 본다. pr 칸의 PR 은 연결된 PR 의 머지 반영이 맡고, 되돌린 PR 은 다시 반영하지 않는다
export function waitedPrs(repo: Pick<ActivityRepo, "rowsOf">, item: Record<string, unknown>, ignored: ReadonlySet<string> = new Set(), steps = itemSteps(item)): { step: BoardStep; pr: string }[] {
  if (!JSON.stringify([item.details, item.next]).includes("[wait:")) return []
  if (repo.rowsOf(item) !== "own") return []
  const own = new Set([...linkedPrs(item, ignored), ...prNumbers(item["auto-undone"])])
  const events = eventNumbers(item)
  return steps.flatMap((step) => {
    const pr = step.done || events.has(step.number) || stageTag(step.text) !== null ? null : mergeWaitPr(step)
    return pr === null || own.has(pr) ? [] : [{ step, pr }]
  })
}

// 열린 단계의 종류. 사건 단계, 사람 차례, 루프가 끝내는 시각·사건 wait, 다른 PR 의 사건, 그 밖(표시 없는 줄과 [auto]).
// 자동 진행이 꺼지면 [ask] 도 표시 없는 줄이다(표시의 뜻은 orch board step --help).
type StepKind = "event" | "human" | "loop" | "other" | "work"
const WAITING: ReadonlySet<StepKind> = new Set(["human", "loop", "other"])

function stepKind(step: BoardStep, events: Set<number>, autoAdvance: boolean, own: ReadonlySet<string>): StepKind {
  if (events.has(step.number) || stageTag(step.text) !== null) return "event"
  const mark = parseStepMark(step.text)
  const name = mark?.mark ?? null
  const condition = mark?.condition ?? null
  const tag = parseEventTag(step.text)
  if (tag && (own.has(tag.pr) || name === "auto")) return "event"
  if (autoAdvance || name !== "ask") {
    if (humanTurn(name, condition)) return "human"
    if (name === "wait") return "loop"
  }
  return tag ? "other" : "work"
}

type StatusFacts = {
  status: string
  // 번호 순으로 본 열린 단계의 종류
  kinds: StepKind[]
  alive: boolean
  prOpen: boolean
  // 센 열린 PR 이 있고 모두 draft 일 때만 참이다. draft 를 읽지 못하면 거짓이다
  openDraft: boolean
  // 이번에 wait 표시를 떼어 작업 단계가 된 줄이 있다
  freed: boolean
  // 이번에 단계를 끝내 열린 단계가 없어졌다
  emptied: boolean
}

// 머리 주석의 「기다리는 단계」. doing 을 wait 로 내리는 조건과 wait 를 doing 으로 올리는 조건은 같은 사실에서 함께 맞지 않는다.
// 내리려면 작업 단계, worker, 열린 PR 이 모두 없어야 하고, 올리려면 그 가운데 하나가 있거나 열린 단계가 없어야 한다
function nextStatus({ status, kinds, alive, prOpen, openDraft, freed, emptied }: StatusFacts): "wait" | "doing" | null {
  if (status === "doing" && kinds.length > 0 && kinds.every((kind) => WAITING.has(kind)) && !alive && !prOpen) return "wait"
  if (status !== "wait") return null
  const keepWait = kinds[0] === "human" && !alive
  const prPromotes = prOpen && !(keepWait && openDraft)
  const workPromotes = kinds.includes("work") && (!keepWait || freed)
  if (alive || prPromotes || workPromotes || (emptied && kinds.length === 0)) return "doing"
  return null
}

export type ActivityInput = WorkerInput & {
  // pr 칸의 PR 가운데 묻지 않고 뺄 번호
  skipPrs: ReadonlySet<string>
  snapshot: (pr: string) => PrSnapshot
  // pr 칸에 남은 다른 저장소의 PR. 묻지 않고, draft 가 아닌 열린 PR 로 센다
  elsewhere?: string[]
  // 이번에 닫는 단계 번호
  closing?: ReadonlySet<number>
  // 이번에 wait 표시를 떼는 단계의 번호와 떼고 남는 글
  unmarked?: ReadonlyMap<number, string>
  // 이번에 단계를 끝냈다. 주지 않으면 closing 이 있는지로 본다
  emptied?: boolean
  // 항목에서 제외한 PR. 이 항목의 PR 로 보지 않는다
  ignored?: ReadonlySet<string>
  // 이 저장소의 열린 PR 목록. 항목에 적히지 않은 PR 의 꼬리표가 자기 브랜치의 PR 인지 볼 때만 부른다. 없거나 null 이면 모르는 것으로 본다
  openPrs?: () => { number: number; headRefName: string }[] | null
}

export type ItemActivity = {
  worker: WorkerActivity
  // skipPrs 를 뺀 PR 과 그 상태. state 가 null 이면 조회하지 못한 것이다
  prs: ({ pr: string } & PrSnapshot)[]
  // 머리 주석의 「기다리는 단계」 로 바꿀 상태. 바꾸지 않으면 null 이다
  status: "wait" | "doing" | null
}

export function itemActivity(repo: WorkerRepo & Pick<ActivityRepo, "autoAdvance" | "clouds" | "rowsOf">, item: Record<string, unknown>, input: ActivityInput): ItemActivity {
  const { skipPrs, snapshot, elsewhere = [], closing = new Set<number>(), unmarked = new Map<number, string>(), emptied = closing.size > 0, ignored = new Set<string>() } = input
  const { autoAdvance } = repo
  const worker = workerActivity(repo, item, input)
  const prs = linkedPrs(item, skipPrs).map((pr) => ({ pr, ...snapshot(pr) }))
  const result = { worker, prs, status: null }
  if (autoAdvance === null || prs.some(({ state }) => state === null)) return result
  const open = prs.filter(({ state }) => state === "OPEN")
  const steps = itemSteps(item)
  const events = eventNumbers(item)
  const own = ownPrs(item, ignored)
  const launched = repo.rowsOf(item)
  // 이 항목을 맡은 것은 다른 저장소뿐이다. 항목의 저장소가 적혀 있으면 그 저장소만 상태를 정하므로 해당하지 않는다
  const others = launched === "others" && !item["feature-repo"]
  const rows = steps
    .filter((step) => !step.done && !closing.has(step.number))
    .sort((a, b) => a.number - b.number)
    .map((step) => {
      const text = unmarked.get(step.number) ?? step.text
      // 두 저장소의 자동 진행 설정이 다를 수 있어, 다른 저장소의 항목은 [ask] 를 작업 단계로 보지 않는다
      return { freed: unmarked.has(step.number), text, kind: stepKind({ ...step, text }, events, autoAdvance || others, own) }
    })
  const next = nextStatus({
    status: String(item.status),
    kinds: rows.map(({ kind }) => kind),
    alive: worker.alive && !others,
    prOpen: !others && (open.length > 0 || elsewhere.length > 0),
    // 다른 저장소 PR 과 draft 를 못 읽은 PR 은 draft 가 아니다
    openDraft: elsewhere.length === 0 && open.length > 0 && open.every(({ draft }) => draft),
    freed: rows.some(({ freed, kind }) => freed && kind === "work"),
    emptied: emptied && steps.length > 0,
  })
  if (next === "wait") {
    if (launched !== "own" || repo.clouds === null || [String(item.id), ...absorbedIds(item)].some((id) => repo.clouds!.has(id))) return result
    // 꼬리표가 있는 항목에는 PR 이 저절로 이어지지 않는다. 자기 브랜치에서 올린 열린 PR 의 꼬리표면 자기 일이다
    const tags = new Set(rows.flatMap(({ text }) => parseEventTag(text)?.pr ?? []).filter((pr) => !own.has(pr) && !ignored.has(pr)))
    const heads = new Set([item, ...boardWorkerRows(item)].map((one) => currentBranch(repo, one)).filter(Boolean))
    if (tags.size > 0 && heads.size > 0) {
      const known = input.openPrs?.() ?? null
      if (known === null || known.some((pr) => tags.has(String(pr.number)) && heads.has(pr.headRefName))) return result
    }
  }
  // 단계도 진행률도 없는 항목은 board.ts 가 doing 을 거절한다. 동기화 전체를 실패로 끝내지 않으려고 건너뛴다.
  const progress = typeof item.progress === "string" && /^\d+\/[1-9]\d*$/.test(item.progress)
  return next === "doing" && steps.length === 0 && !progress ? result : { ...result, status: next }
}

// 이 저장소가 상태를 정하는 항목인지 보는 함수를 만든다. 다른 저장소의 항목, 리뷰와 검증, 보고를 기다리는 항목은 거짓이다
export function statusItems(repo: string, file: string, items: Record<string, unknown>[]): (item: Record<string, unknown>) => boolean {
  const local = new Set(itemsOfRepo(repo, file, items).map((item) => String(item.id)))
  const origins = reviewOriginsByItem(repo, items)
  return (item) =>
    local.has(String(item.id)) &&
    !isReviewItem(item, origins) &&
    !itemSteps(item).some((step) => !step.done && isWorkerReportStep(step.text)) &&
    !boardWorkerRows(item).some((row) => row["feature-report"] === "pending")
}

// 단계 명령이 쓴 항목의 상태를 바로 정하는 함수를 만든다. 저장소의 사실은 여기서 한 번 읽으므로, 만든 함수는 보드 잠금 안에서 불러도 된다.
// 동기화가 이 자리에서 상태를 정하지 않는 항목(다른 저장소의 항목, 리뷰·검증, 보고를 기다리는 항목)과 볼 PR 이 있는 항목은 null 이다.
// PR 상태는 조회 실패로 답하므로 itemActivity 가 그대로 둔다. closed 는 그 명령이 단계를 끝냈는지다
export function commandStatus(repo: string, file: string, items: Record<string, unknown>[]): (item: Record<string, unknown>, closed: boolean) => "wait" | "doing" | null {
  const activity = activityRepo(repo, items, { board: file })
  const settles = statusItems(repo, file, items)
  return (item, closed) => {
    if (!settles(item)) return null
    const ignored = ignoredPrs(repo, item as BoardItem)
    return itemActivity(activity, item, { skipPrs: ignored, ignored, snapshot: () => ({ state: null, draft: false }), emptied: closed }).status
  }
}
