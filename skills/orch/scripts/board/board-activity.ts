// 항목 하나의 worker, 열린 PR, 바꿀 상태를 정한다. 보드 동기화(board-sync.ts)와 아침 정리(board-tidy.ts)가 함께 부른다.
// 보드를 고치지 않는다. PR 상태는 부르는 쪽이 준 snapshot 으로만 묻고, 받은 PR 마다 한 번씩 칸에 적힌 순서로 부른다.
//
// 사람 차례: 열린 단계가 하나 이상이고 모두 사람 차례이며, 살아 있는 worker 와 열린 PR 이 없는 doing 항목은 wait 로 바꾼다.
//     사람 차례는 [ask] 와, 시각도 사건도 아닌 [wait] 다([wait: 사용자], [wait: 다른 저장소 회신], 조건 없는 [wait], 잘못된 날짜).
//     board.auto_advance 가 false 이면 [ask] 를 표시 없는 줄로 본다. 설정을 읽지 못하면 사람 차례로 상태를 바꾸지 않는다.
//     [wait: YYYY-MM-DD HH:MM] 과 [wait: 사건 <이름>] 은 루프가 끝내므로 사람 차례가 아니다. 이번에 닫는 단계(closing)는 열린 단계에서 뺀다.
//     열린 PR 과 조회 실패는 받은 PR 을 모두 본다. 하나라도 열려 있으면 열린 PR 이고, 하나라도 조회에 실패하면 상태를 바꾸지 않는다.
//     wait 항목은 표시 없는 단계나 [auto] 가 열려 있거나, 살아 있는 worker 나 열린 PR 이 생기면 doing 으로 되돌린다.
//     첫 열린 단계(번호가 가장 작고, 끝나지 않았고, 이번에 닫히지 않는 단계)가 사람 차례이고 살아 있는 worker 가 없으면,
//     열린 PR 이 모두 draft 이거나 뒤 단계가 작업 단계(표시 없는 줄과 [auto])인 것만으로는 doing 으로 되돌리지 않는다.
//     draft 가 아닌 열린 PR 이 하나라도 있으면 doing 으로 되돌린다. doing 을 wait 로 내리는 조건은 draft 여도 그대로다.
//     진행률이 없으면 doing 으로 바꾸지 않는다(board.ts 가 거절한다). doing 과 wait 가 아닌 항목은 바꾸지 않는다.
//     사건 단계만 열린 wait 항목은 doing 으로 올리지 않는다.
//
// 두 명령의 다른 점: 부르는 쪽이 인자(ActivityInput)로 정하고, worker 를 읽는 방법의 차이는 결과(WorkerActivity)의 이름으로 나뉜다.
//     skipPrs       동기화는 다른 저장소의 PR 과 되돌린 PR(stages 가 있거나 기능인 항목은 빼지 않는다)을, 정리는 이미 반영한 PR 과 되돌린 PR 을 뺀다
//     elsewhere     동기화만 준다. 정리는 다른 저장소의 worker 줄이 있는 항목을 처음부터 보지 않는다
//     ends, closing 동기화만 준다. 정리는 동기화가 끝난 뒤의 보드를 봐서 이번에 끝낼 것이 없다

import { basename } from "node:path"
import { parseEventTag, stageTag } from "../../../../extensions/work-board/hooks/event-tags.js"
import { parseStepMark } from "../../../../extensions/work-board/hooks/step-marks.js"
import { autoAdvanceOf } from "../core/auto-advance.ts"
import { boardWorkerRows, type WorkerRow } from "../core/board-workers.ts"
import type { BoardStep } from "../core/board.ts"
import { isObject } from "../core/json.ts"
import { humanTurn } from "../core/step-ready.ts"
import { boardOwnership, itemSteps, prNumbers } from "../lib/board/board.ts"
import { eventNumbers } from "../lib/board/milestones.ts"
import { ConfigError, loadConfig } from "../lib/config.ts"
import { git } from "../lib/git.ts"
import { github } from "../lib/github/port.ts"
import { pyStr } from "../lib/py.ts"
import { worktreePaths } from "../lib/worker/workers.ts"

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
  // 워크트리가 사라졌는지. 목록을 읽지 못했거나 다른 저장소의 worker 면 사라졌다고 보지 않는다
  gone: (worktree: string) => boolean
  // null 이면 설정을 읽지 못해 상태를 바꾸지 않는다. 그 이유는 autoAdvanceError 다. 파일이 없으면 자동 진행은 켜져 있다
  autoAdvance: boolean | null
  autoAdvanceError: string | null
}

export function activityRepo(repo: string, items: Record<string, unknown>[]): ActivityRepo {
  const paths = worktreePaths(repo)
  const folders = worktreeFolders(repo)
  const opened = new Map([...paths].map(([branch, path]) => [path, branch]))
  const branches = new Map<string, string[]>()
  for (const path of folders ?? []) branches.set(basename(path), [...(branches.get(basename(path)) ?? []), opened.get(path) ?? ""])
  const { ownItems, foreignWorktrees } = boardOwnership(repo, items)
  let autoAdvance: boolean | null = null
  let autoAdvanceError: string | null = null
  try {
    autoAdvance = autoAdvanceOf(loadConfig(repo))
  } catch (e) {
    if (!(e instanceof ConfigError)) throw e
    autoAdvanceError = e.message
  }
  return {
    branches,
    checkedOut: new Set(paths.keys()),
    ownItems,
    foreign: (row) => foreignWorktrees.has(row.worktree),
    gone: (worktree) => folders !== null && !branches.has(worktree) && !foreignWorktrees.has(worktree),
    autoAdvance,
    autoAdvanceError,
  }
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

// 열린 단계의 종류. 사건 단계, 사람 차례, 루프가 끝내는 시각·사건 wait, 그 밖(표시 없는 줄과 [auto]).
// 자동 진행이 꺼지면 [ask] 도 표시 없는 줄이다(표시의 뜻은 orch board step --help).
function stepKind(step: BoardStep, events: Set<number>, autoAdvance: boolean): "event" | "human" | "loop" | "work" {
  if (events.has(step.number) || stageTag(step.text) !== null || parseEventTag(step.text) !== null) return "event"
  const mark = parseStepMark(step.text)
  const name = mark?.mark ?? null
  const condition = mark?.condition ?? null
  if (!autoAdvance && name === "ask") return "work"
  if (humanTurn(name, condition)) return "human"
  if (name === "wait") return "loop"
  return "work"
}

// doing 이고 열린 단계가 모두 사람 차례이며 worker 와 열린 PR 이 없으면 wait.
// wait 이고 worker, 열린 PR, 다시 열린 일이 있으면 doing. 그 밖은 null.
// openDraft 는 센 열린 PR 이 있고 모두 draft 일 때만 참이다. draft 를 읽지 못하면 거짓이다.
// 첫 열린 단계가 사람 차례이고 worker 가 없으면, draft 뿐인 열린 PR 과 뒤 작업 단계로는 doing 으로 올리지 않는다.
function humanStatus(
  status: string,
  steps: BoardStep[],
  closing: ReadonlySet<number>,
  events: Set<number>,
  alive: boolean,
  prOpen: boolean,
  autoAdvance: boolean,
  openDraft: boolean,
): "wait" | "doing" | null {
  const kinds = steps
    .filter((step) => !step.done && !closing.has(step.number))
    .sort((a, b) => a.number - b.number)
    .map((step) => stepKind(step, events, autoAdvance))
  if (status === "doing" && kinds.length > 0 && kinds.every((kind) => kind === "human") && !alive && !prOpen) return "wait"
  if (status !== "wait") return null
  const keepWait = kinds[0] === "human" && !alive
  const prPromotes = prOpen && !(keepWait && openDraft)
  const workPromotes = kinds.includes("work") && !keepWait
  if (alive || prPromotes || workPromotes) return "doing"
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
}

export type ItemActivity = {
  worker: WorkerActivity
  // skipPrs 를 뺀 PR 과 그 상태. state 가 null 이면 조회하지 못한 것이다
  prs: ({ pr: string } & PrSnapshot)[]
  // 머리 주석의 「사람 차례」 로 바꿀 상태. 바꾸지 않으면 null 이다
  status: "wait" | "doing" | null
}

export function itemActivity(repo: WorkerRepo & Pick<ActivityRepo, "autoAdvance">, item: Record<string, unknown>, input: ActivityInput): ItemActivity {
  const { skipPrs, snapshot, elsewhere = [], closing = new Set<number>() } = input
  const worker = workerActivity(repo, item, input)
  const prs = linkedPrs(item, skipPrs).map((pr) => ({ pr, ...snapshot(pr) }))
  const result = { worker, prs, status: null }
  if (repo.autoAdvance === null || prs.some(({ state }) => state === null)) return result
  const open = prs.filter(({ state }) => state === "OPEN")
  // 다른 저장소 PR 과 draft 를 못 읽은 PR 은 draft 가 아니다
  const openDraft = elsewhere.length === 0 && open.length > 0 && open.every(({ draft }) => draft)
  const steps = itemSteps(item)
  const next = humanStatus(String(item.status), steps, closing, eventNumbers(item), worker.alive, open.length > 0 || elsewhere.length > 0, repo.autoAdvance, openDraft)
  // 단계도 진행률도 없는 항목은 board.ts 가 doing 을 거절한다. 동기화 전체를 실패로 끝내지 않으려고 건너뛴다.
  const progress = typeof item.progress === "string" && /^\d+\/[1-9]\d*$/.test(item.progress)
  return next === "doing" && steps.length === 0 && !progress ? result : { ...result, status: next }
}
