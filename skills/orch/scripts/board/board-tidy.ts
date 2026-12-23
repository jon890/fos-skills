#!/usr/bin/env node
// 하루 한 번 보드를 정리하고(orch board tidy), 그날 정리를 되돌린다(orch board tidy undo). 메인 코디네이터만 부른다.
// 설계: docs/features/board/board-morning-tidy/design.md. 무엇을 닫고 합칠지는 core/board-tidy.ts, 합친 값은 modules/work-board/merge-items.ts 가 정한다.
//
// 차례:
//   1. 오늘(한국 시간 06시부터) 이미 끝냈으면 저장한 결과를 다시 낸다. 앞 실행이 끊겼으면 보드를 보고 마저 적고 이어서 한다
//   2. 정리 전 항목 수를 적고 board-sync 와 board-follow 를 돌린다. 동기화가 실패하면 정리하지 않고 끝내, 다음에 다시 하게 한다
//   3. 보드를 읽고 PR, 요청, 승인 카드 상태를 모아 할 일 하나를 고른다. 전후 사본을 "쓰는 중" 으로 적고,
//      보드 잠금 안에서 승인 카드 같은 로컬 기록을 다시 보고, 항목이 사본과 같을 때만 바꾼 뒤 "끝남" 으로 적는다. 할 일이 없을 때까지 되풀이한다
//   외부 조회는 보드 잠금 밖에서 한다. 상태 파일 잠금은 처음부터 끝까지 쥔다.
// 출력: `BOARD-TIDY <전> -> <후>`(끝나지 않은 항목 수), 바꾼 항목과 알리기만 할 것이 한 줄씩. 되돌리기는 `BOARD-TIDY-UNDO <되돌린 수>` 다.
import { createHash } from "node:crypto"
import { existsSync, realpathSync } from "node:fs"
import { resolve } from "node:path"
import { fileURLToPath } from "node:url"
import { parseArgs } from "node:util"
import { parseStepMark } from "../../../../extensions/work-board/hooks/step-marks.js"
import { mergeSamePr, mergeSameRequest } from "../../../../modules/work-board/merge-items.ts"
import { sameItem, stepsOf, type Item } from "../../../../modules/work-board/ops.ts"
import { readBoard } from "../../../../modules/work-board/store.ts"
import { isPending } from "../core/approvals.ts"
import { autoAdvanceOf } from "../core/auto-advance.ts"
import { absorbedIds, detailText, prNumbers, reflectedPrs, type BoardDetail } from "../core/board.ts"
import { boardWorkerRows } from "../core/board-workers.ts"
import { declinedMerge, joinedStatus, keptDeclined, nextTidy, type PrState, type TidyFacts, type TidyPlan } from "../core/board-tidy.ts"
import { isFeatureItem } from "../core/feature-stages.ts"
import { boardItemId, openFollowups } from "../core/followups.ts"
import { isClosed } from "../core/main-coordinator.ts"
import { expandArgs } from "../lib/args.ts"
import { loadFollowups } from "../lib/advance/followups.ts"
import { readApprovals } from "../lib/board/approvals.ts"
import { boardPath, writeBoard } from "../lib/board/board-file.ts"
import { leftWork, mergePrSteps, waitsForItem } from "../lib/board/board-ops.ts"
import { boardOwnership, hasEventTags, itemsOfRepo } from "../lib/board/board.ts"
import { unmatchedRecords } from "../lib/board/board-unmatched.ts"
import { eventNumbers, prStages } from "../lib/board/milestones.ts"
import { readTidy, withTidyLock, writeTidy, type TidyGroup, type TidyState } from "../lib/board/tidy-state.ts"
import { ConfigError, loadConfig } from "../lib/config.ts"
import { boardRepo, guardWrite, MAIN_GUARD_OPTIONS } from "../lib/coordinator/main-guard.ts"
import { readRequestStrict, unstartedSeed } from "../lib/coordinator/requests.ts"
import { activeHandoff } from "../lib/distribution/handoff-records.ts"
import { boardHelp } from "../lib/help/board.ts"
import { nightDate } from "../lib/records/night-log.ts"
import { isReviewItem, reviewOriginsByItem } from "../lib/review/review.ts"
import { worktreePaths } from "../lib/worker/workers.ts"
import { main as followMain } from "./board-follow.ts"
import { humanStatus, main as syncMain, prSnapshot, workerAlive, worktreeNames } from "./board-sync.ts"

const USAGE = "사용법: orch board tidy [undo] [--repo <폴더>] [--board <파일>] [--run <Run>] [--not-main <이유>]"
const OPTIONS = {
  ...MAIN_GUARD_OPTIONS,
  repo: { type: "string" },
  board: { type: "string" },
  run: { type: "string" },
  help: { type: "boolean", short: "h" },
} as const
const out = (line: string) => process.stdout.write(`${line}\n`)
const err = (line: string) => process.stderr.write(`${line}\n`)
const titled = (item: Item) => `${item.id} "${String(item.title ?? "")}"`
const unfinished = (items: Item[]) => items.filter((item) => item.status !== "done").length
const linesOf = (item: Item): BoardDetail[] => ["details", "next"].flatMap((key) => (Array.isArray(item[key]) ? (item[key] as BoardDetail[]) : []))

// 되돌린 닫기를 다시 하지 않으려고 남기는 내용 지문. 저장소가 찍는 stepAt 과 동기화가 비우는 worktree 는 뺀다
function fingerprint(item: Item): string {
  const { stepAt: _stepAt, worktree: _worktree, ...rest } = item
  return createHash("sha256")
    .update(JSON.stringify(Object.entries(rest).sort(([a], [b]) => (a < b ? -1 : 1))))
    .digest("hex")
}

// 항목을 통째로 바꾸면 안 되는 이유. 읽지 못한 기록이 있으면 그 까닭이 이유다
function heldReasons(repo: string, items: Item[]): (item: Item) => string | null {
  const every: string[] = []
  const read = <T>(name: string, work: () => T, empty: T): T => {
    try {
      return work()
    } catch (e) {
      every.push(`${name}을 읽지 못했다: ${(e as Error).message}`)
      return empty
    }
  }
  const cards = new Set(
    read("승인 카드 기록", () => readApprovals(repo).entries, [])
      .filter(isPending)
      .map((entry) => entry.item),
  )
  const followups = new Set(read("배포 뒤 할 일 기록", () => openFollowups(loadFollowups(repo)), []).flatMap((one) => [boardItemId(one.pr), ...(one.board_item ? [one.board_item] : [])]))
  const unmatched = read("못 맞춘 머지 기록", () => unmatchedRecords(repo), {})
  const origins = read("띄우기 기록", () => reviewOriginsByItem(repo, items), new Map())
  return (item) => {
    if (every.length) return every[0]
    if (isFeatureItem(item)) return "기능 폴더가 연결됐다"
    if (isReviewItem(item, origins)) return "리뷰 항목이다"
    if (item.claim || item.handoff) return "맡음이나 인계 표시가 있다"
    try {
      if (activeHandoff(repo, item.id, item.issue)) return "인계 중이다"
    } catch (e) {
      return `인계 기록을 읽지 못했다: ${(e as Error).message}`
    }
    if (cards.has(item.id)) return "끝나지 않은 승인 카드가 있다"
    if (followups.has(item.id)) return "배포 뒤 할 일이 있다"
    if (Object.keys(unmatched[item.id] ?? {}).length > 0) return "맞추지 못한 머지 기록이 있다"
    return hasEventTags(item) ? "사건 꼬리표가 있다" : null
  }
}

// 요청 항목의 상태. 요청 기록은 받는 저장소에만 있다. 우리가 보낸 요청은 `받는 곳:` 줄의 저장소에서 읽는다
function requestOf(repo: string, item: Item): TidyFacts["request"] {
  const side = item["request-to"] ? "from" : item["request-from"] ? "to" : null
  if (!side) return null
  const number = Number(/-(\d+)$/.exec(item.id)?.[1])
  const receiver =
    side === "to"
      ? repo
      : linesOf(item)
          .map((line) => /^받는 곳: (\/.+)$/.exec(detailText(line))?.[1])
          .find(Boolean)
  let closed: boolean | null = null
  try {
    const record = receiver && Number.isSafeInteger(number) ? readRequestStrict(receiver, number) : null
    if (record && record.board[side] === item.id) closed = isClosed(record.state)
  } catch {
    closed = null
  }
  const unstarted = side === "from" ? unstartedSeed(repo, item) : null
  const rest = new Set(unstarted?.rest.map(detailText))
  const seed = unstarted
    ? linesOf(item)
        .map(detailText)
        .filter((text) => !rest.has(text))
    : null
  const own = stepsOf(item)
    .steps.filter((step) => !step.done && (waitsForItem(step.text, item.id) || seed?.includes(step.text)))
    .map((step) => step.number)
  return { side, closed, seed, own }
}

// 열린 단계가 모두 그 PR 의 머지로 끝나는가. 끝나면 머지 단계 번호다. 표시([wait], [auto], [ask])가 있거나 머지 단계를 하나로 정하지 못하면 null 이다
function prEnd(item: Item, steps: TidyFacts["steps"], prs: TidyFacts["prs"]): TidyFacts["end"] {
  const open = steps.filter((step) => !step.done)
  if (prs.length !== 1 || prs[0].state !== "OPEN" || open.length === 0 || open.some((step) => parseStepMark(step.text)?.mark)) return null
  const { pr } = prs[0]
  const isOpen = (number: number | undefined): number | undefined => (open.some((step) => step.number === number) ? number : undefined)
  const stages = prStages(item, pr)
  const named = mergePrSteps(steps, pr)
  const prStep = isOpen(stages?.pr)
  const merge = isOpen(stages?.merge) ?? (named.length === 1 ? named[0] : undefined)
  if (merge === undefined || !open.every((step) => step.number === merge || step.number === prStep || named.includes(step.number))) return null
  return { pr, merge, ...(prStep === undefined ? {} : { prStep }) }
}

// 첫 열린 단계가 [wait] 면 그 조건의 낱말
function firstWaitWords(steps: TidyFacts["steps"]): string[] {
  const mark = parseStepMark(steps.find((step) => !step.done)?.text ?? "")
  return mark?.mark === "wait" ? (mark.condition ?? "").split(/[^\w.-]+/).filter(Boolean) : []
}

type World = { items: Item[]; facts: TidyFacts[]; status: (item: Item) => Item }

// 보드를 한 번 읽고 판정에 쓸 사실을 모은다. 외부 조회는 PR 상태뿐이고 같은 실행에서 한 번만 한다
function lookAt(repo: string, file: string, snapshots: Map<string, ReturnType<typeof prSnapshot>>): World {
  const { items } = readBoard(file)
  const names = worktreeNames(repo)
  const branches = new Set(worktreePaths(repo).keys())
  const { foreignWorktrees } = boardOwnership(repo, items)
  const gone = (worktree: string): boolean => names !== null && !names.has(worktree) && !foreignWorktrees.has(worktree)
  const aliveOf = (item: Item): boolean => workerAlive(item, boardWorkerRows(item), {}, gone, branches, typeof item.branch === "string" ? item.branch : "")
  const snapshot = (pr: string) => {
    if (!snapshots.has(pr)) snapshots.set(pr, prSnapshot(pr, repo))
    return snapshots.get(pr)!
  }
  const linked = (item: Item): string[] => {
    const reflected = reflectedPrs(item)
    return [...prNumbers(item.pr)].filter((pr) => !reflected.has(pr))
  }
  let autoAdvance: boolean | null = null
  try {
    autoAdvance = autoAdvanceOf(loadConfig(repo))
  } catch (e) {
    if (!(e instanceof ConfigError)) throw e
  }
  // 다른 저장소의 작업은 PR 번호가 같아도 이 저장소의 것이 아니라서 보지 않는다
  const foreign = (item: Item): boolean => boardWorkerRows(item).some((row) => foreignWorktrees.has(row.worktree))
  const targets = itemsOfRepo(repo, file, items).filter((item) => item.status !== "done" && !foreign(item))
  // 오래 걸리는 PR 조회를 먼저 끝내고 로컬 기록을 읽는다. 그 뒤에 생긴 기록은 쓰기 직전에 다시 본다
  for (const item of targets) linked(item).forEach(snapshot)
  const held = heldReasons(repo, items)
  const facts = targets.map((item): TidyFacts => {
    const { steps } = stepsOf(item)
    const request = requestOf(repo, item)
    const prs = linked(item).map((pr) => ({ pr, state: snapshot(pr).state as PrState }))
    const rows = boardWorkerRows(item)
    return {
      item,
      steps,
      prs,
      end: prEnd(item, steps, prs),
      firstWait: firstWaitWords(steps),
      working: rows.some((row) => row.status === "working") || (rows.length === 0 && typeof item.worktree === "string" && item.worktree !== "" && !gone(item.worktree)),
      alive: aliveOf(item) || (typeof item.worktree === "string" && item.worktree !== "" && !gone(item.worktree)),
      left: leftWork(item, { closing: request?.closed ? request.own : [] }),
      loose: leftWork(item, { closing: steps.map((step) => step.number), prs: [] }),
      held: held(item),
      request,
    }
  })
  // 동기화가 곧바로 상태를 바꾸면 되돌릴 수 없으므로 같은 판정(humanStatus)으로 상태를 정한다
  const status = (item: Item): Item => {
    if (item.status === "decide" || autoAdvance === null) return item
    const open = linked(item).filter((pr) => snapshot(pr).state === "OPEN")
    const draft = open.length > 0 && open.every((pr) => snapshot(pr).draft)
    const next = humanStatus(String(item.status), stepsOf(item).steps, new Set(), eventNumbers(item), aliveOf(item), open.length > 0, autoAdvance, draft)
    return next ? { ...item, status: next } : item
  }
  return { items, facts, status }
}

function closedItem(item: Item, request: TidyFacts["request"]): Item {
  const seed = request?.seed ?? []
  const own = new Set((request?.own ?? []).map((number) => stepsOf(item).steps.find((step) => step.number === number)?.text))
  const next = structuredClone(item)
  for (const key of ["details", "next"]) {
    if (!Array.isArray(next[key])) continue
    next[key] = (next[key] as { text: string; done: boolean }[]).filter((line) => !seed.includes(line.text)).map((line) => (own.has(line.text) ? { ...line, done: true } : line))
  }
  // 시작하지 않은 기본 단계는 빼고 닫는다. 남기면 끝난 항목에 끝나지 않은 단계가 보인다
  if (seed.length) delete next.stages
  delete next.worktree
  next.status = "done"
  return next
}

function groupOf(plan: TidyPlan, world: World): TidyGroup {
  const copy = (id: string) => {
    const at = world.items.findIndex((item) => item.id === id)
    return { item: world.items[at], at }
  }
  const factsOf = (id: string) => world.facts.find((facts) => facts.item.id === id)!
  if (plan.kind === "close") {
    const before = copy(plan.id)
    return { kind: "close", state: "writing", reason: plan.reason, before: [before], after: closedItem(before.item, factsOf(plan.id).request) }
  }
  const [keep, drop] = [copy(plan.keep), copy(plan.drop)]
  const merged =
    plan.kind === "same-pr"
      ? mergeSamePr(keep.item, drop.item, { keep: factsOf(plan.keep).end!, drop: factsOf(plan.drop).end! })
      : mergeSameRequest(keep.item, drop.item, factsOf(plan.keep).request!.seed!)
  const after = world.status({ ...merged, status: joinedStatus([keep.item.status, drop.item.status]) })
  return { kind: "merge", state: "writing", reason: plan.reason, before: [keep, drop], after }
}

// 앞 실행이 "쓰는 중" 에서 끊긴 묶음. 보드에 이미 썼으면 끝남으로 적고, 쓰지 않았으면 빼서 다시 판정하게 한다
function settle(state: TidyState, items: Item[]): void {
  state.groups = state.groups.flatMap((group) => {
    if (group.state !== "writing") return [group]
    const now = items.find((item) => item.id === group.after.id)
    const dropped = group.before.slice(1).map(({ item }) => item.id)
    const written = group.kind === "close" ? now?.status === "done" : dropped.every((id) => absorbedIds(now).includes(id))
    return written ? [{ ...group, state: "done" as const }] : []
  })
}

function report(state: TidyState): void {
  out(`BOARD-TIDY ${state.before} -> ${state.after}`)
  for (const line of state.synced) out(`  동기화: ${line}`)
  for (const group of state.groups) {
    const undone = group.state === "undone" ? " (되돌렸다)" : ""
    if (group.kind === "close") out(`  닫음: ${titled(group.after)}. ${group.reason}${undone}`)
    else
      out(
        `  합침: ${titled(group.after)} 에 ${group.before
          .slice(1)
          .map(({ item }) => titled(item))
          .join(", ")} 를 합쳤다. ${group.reason}${undone}`,
      )
  }
  for (const line of state.notices) out(`  확인: ${line}`)
  if (state.groups.some((group) => group.state === "done")) out("  되돌리기: orch board tidy undo")
}

function tidy(repo: string, file: string, run: string | undefined, notMain: string | undefined): number {
  const today = nightDate(new Date())
  let state = readTidy(repo)
  if (state.finished && state.date === today) {
    out("오늘은 이미 정리했다. 그때 결과를 다시 낸다")
    report(state)
    return 0
  }
  const start = readBoard(file).items
  if (state.date !== today) state = { ...state, date: today, finished: false, before: unfinished(start), after: 0, synced: [], notices: [], groups: [], declined: keptDeclined(start, state.declined) }
  else settle(state, start)
  writeTidy(repo, state)

  const common = ["--repo", repo, "--board", file, ...(notMain === undefined ? [] : ["--not-main", notMain])]
  const synced = syncMain(common)
  // 연결 확인은 GitHub 와 원격 git 을 함께 읽는다. 실패해도 이미 연결된 항목의 정리는 할 수 있다
  const followed = synced === 0 ? followMain([...common, ...(run ? ["--run", run] : [])]) : 0
  const old = new Map(start.map((item) => [item.id, item]))
  for (const item of readBoard(file).items) {
    const before = old.get(item.id)
    if (!before) state.synced.push(`${titled(item)} 새 항목`)
    else if (!sameItem(item, before)) state.synced.push(`${titled(item)} ${before.status === item.status ? "내용을 맞췄다" : `${String(before.status)} -> ${String(item.status)}`}`)
  }
  writeTidy(repo, state)
  if (synced !== 0) {
    err("board-tidy: 동기화가 실패해 정리하지 않았다. 고친 뒤 orch board tidy 를 다시 부른다")
    return 1
  }

  const snapshots = new Map<string, ReturnType<typeof prSnapshot>>()
  // 쓰기 직전에 다른 명령이 항목을 고쳤으면 보드를 다시 읽는다. 계속 바뀌는 보드에서 끝나지 않는 일을 막는다
  let retries = 3
  for (;;) {
    const world = lookAt(repo, file, snapshots)
    const skip = (plan: TidyPlan): boolean => {
      if (plan.kind !== "close") return declinedMerge(world.items, [plan.keep, plan.drop], state.declined)
      return state.reopened[plan.id] === fingerprint(world.items.find((item) => item.id === plan.id)!)
    }
    const { plan, notices } = nextTidy(world.facts, skip)
    if (!plan) {
      const ids = new Set(world.items.map((item) => item.id))
      state.reopened = Object.fromEntries(Object.entries(state.reopened).filter(([id]) => ids.has(id)))
      state.notices = [...(followed === 0 ? [] : ["다른 세션이 연 PR 의 연결을 확인하지 못했다. orch board follow 로 다시 본다"]), ...notices]
      state.after = unfinished(world.items)
      state.finished = true
      writeTidy(repo, state)
      report(state)
      return 0
    }
    const group = groupOf(plan, world)
    state.groups.push(group)
    writeTidy(repo, state)
    const wrote = writeBoard(file, (board) => {
      const held = heldReasons(repo, board.items)
      const changed = board.items.find((item) => group.before.some((one) => one.item.id === item.id) && held(item) !== null)
      if (changed) return { refuse: { kind: "stale", message: `${changed.id}: ${held(changed)}` } }
      return [{ kind: "swap", from: group.before.map(({ item }) => item), to: [{ item: group.after }] }]
    })
    if (wrote.result.ok) group.state = "done"
    else state.groups.pop()
    writeTidy(repo, state)
    if (!wrote.result.ok && (!["stale", "no-item"].includes(wrote.result.refusal.kind) || retries-- === 0)) {
      err(`board-tidy: 보드에 쓰지 못해 멈췄다. 다시 부르면 이어서 한다: ${wrote.stderr.trim()}`)
      return 1
    }
  }
}

function undo(repo: string, file: string): number {
  const state = readTidy(repo)
  if (state.date !== nightDate(new Date())) {
    out("오늘 한 정리가 없어 되돌릴 것이 없다")
    return 0
  }
  settle(state, readBoard(file).items)
  let undone = 0
  const left: string[] = []
  // 뒤에 한 정리가 앞 정리의 결과를 바꿨을 수 있어 거꾸로 되돌린다
  for (const group of state.groups.filter((one) => one.state === "done").reverse()) {
    const { items } = readBoard(file)
    const back = group.before.every(({ item }) => {
      const now = items.find((one) => one.id === item.id)
      return now !== undefined && sameItem(now, item, true)
    })
    if (!back) {
      const wrote = writeBoard(file, [{ kind: "swap", from: [group.after], to: group.before, loose: true }])
      if (!wrote.result.ok) {
        const { kind, message } = wrote.result.refusal
        left.push(`${titled(group.after)}: ${kind === "stale" ? "정리한 뒤 진행이 있었다" : kind === "no-item" ? "항목이 보드에 없다" : message}`)
        continue
      }
    }
    group.state = "undone"
    if (group.kind === "merge") state.declined.push(group.before.flatMap(({ item }) => [item.id, ...absorbedIds(item)]))
    else state.reopened[group.after.id] = fingerprint(group.before[0].item)
    undone++
    writeTidy(repo, state)
  }
  state.after = unfinished(readBoard(file).items)
  writeTidy(repo, state)
  out(`BOARD-TIDY-UNDO ${undone}`)
  for (const line of left) out(`  그대로 둠: ${line}`)
  return left.length ? 1 : 0
}

export function main(argv: string[]): number {
  let parsed
  try {
    parsed = parseArgs({ args: expandArgs(argv, OPTIONS), options: OPTIONS, allowPositionals: true })
  } catch (e) {
    err(`${USAGE}\nboard-tidy: ${(e as Error).message}`)
    return 2
  }
  const { values, positionals } = parsed
  if (values.help) {
    out(boardHelp("tidy", []))
    return 0
  }
  if (positionals.length > 1 || (positionals.length === 1 && positionals[0] !== "undo")) {
    err(USAGE)
    return 2
  }
  let file: string
  try {
    file = boardPath(resolve(values.repo ?? "."), values.board)
  } catch (e) {
    if (!(e instanceof ConfigError)) throw e
    err(`board-tidy: ${e.message}`)
    return 2
  }
  // 보드를 함께 쓰는 저장소에서 불러도 보드가 있는 저장소의 정리 하나만 한다
  const repo = boardRepo(resolve(values.repo ?? "."), file)
  const guard = guardWrite(repo, "board tidy", values["not-main"])
  if (guard.code !== 0) return guard.code
  if (!existsSync(file)) {
    out("보드가 없어 건너뛴다")
    return 0
  }
  try {
    return withTidyLock(repo, () => (positionals[0] === "undo" ? undo(repo, file) : tidy(repo, file, values.run, values["not-main"])))
  } catch (e) {
    err(`board-tidy: ${(e as Error).message}`)
    return 1
  }
}

if (import.meta.main || (process.argv[1] && existsSync(process.argv[1]) && realpathSync(process.argv[1]) === fileURLToPath(import.meta.url))) {
  process.exitCode = main(process.argv.slice(2))
}
