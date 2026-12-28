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
//   4. 비슷한 작업일 수 있는 후보를 낸다. 코디네이터가 묶음을 propose 로 적으면 검사해 사용자에게 보일 글을 만들고,
//      pick 이 고른 묶음을 한 트랜잭션으로 합친다. 고르지 않은 묶음은 다시 제안하지 않는다
// 출력: `BOARD-TIDY <전> -> <후>`(끝나지 않은 항목 수), 바꾼 항목과 알리기만 할 것이 한 줄씩. 제안은 `BOARD-TIDY-PROPOSE <수>`, 후보는 `BOARD-TIDY-CANDIDATES <수>`,
//   합친 결과는 `BOARD-TIDY-PICK <수>`, 되돌리기는 `BOARD-TIDY-UNDO <되돌린 수>` 다.
import { createHash } from "node:crypto"
import { existsSync, readFileSync, realpathSync } from "node:fs"
import { resolve } from "node:path"
import { fileURLToPath } from "node:url"
import { parseArgs } from "node:util"
import { parseEventTag } from "../../../../extensions/work-board/hooks/event-tags.js"
import { parseStepMark } from "../../../../extensions/work-board/hooks/step-marks.js"
import { normalizeLine } from "../../../../modules/work-board/item.ts"
import { mergeBundle, mergeRequestBundle, mergeSamePr, mergeSameRequest } from "../../../../modules/work-board/merge-items.ts"
import { sameItem, stepsOf, type Item } from "../../../../modules/work-board/ops.ts"
import { readBoard } from "../../../../modules/work-board/store.ts"
import { isPending } from "../core/approvals.ts"
import { absorbedIds, detailText, prNumbers, reflectedPrs, type BoardDetail } from "../core/board.ts"
import { boardWorkerRows } from "../core/board-workers.ts"
import { candidates, declinedMerge, joinedStatus, keptDeclined, nextTidy, planBundle, type PrState, type TidyFacts, type TidyPlan } from "../core/board-tidy.ts"
import { DEFAULT_STEPS } from "../core/board-pr-stages.ts"
import { isFeatureItem } from "../core/feature-stages.ts"
import { boardItemId, openFollowups } from "../core/followups.ts"
import { isObject } from "../core/json.ts"
import { isClosed } from "../core/main-coordinator.ts"
import { expandArgs } from "../lib/args.ts"
import { peekFollowups } from "../lib/advance/followups.ts"
import { readApprovals } from "../lib/board/approvals.ts"
import { boardPath, writeBoard } from "../lib/board/board-file.ts"
import { noteChangedIssues, noteDeletingLocked, withIssueLock } from "../lib/board/issues.ts"
import { leftWork, mergePrSteps, waitsForItem } from "../lib/board/board-ops.ts"
import { defaultMilestones, hasEventTags, itemsOfRepo } from "../lib/board/board.ts"
import { peekFollowState } from "../lib/board/board-follow-state.ts"
import { followLinks, ignoredPrs, peekUnmatched } from "../lib/board/board-unmatched.ts"
import { prStages } from "../lib/board/milestones.ts"
import type { TidyGroup, TidyProposal, TidyState } from "../lib/board/board-tidy.schema.ts"
import { readTidy, withTidyLock, writeTidy } from "../lib/board/tidy-state.ts"
import { unfinishedClouds } from "../lib/cloud/records.ts"
import { ConfigError } from "../lib/config.ts"
import { boardRepo, guardWrite, MAIN_GUARD_OPTIONS } from "../lib/coordinator/main-guard.ts"
import { readRequestStrict, unstartedSeed } from "../lib/coordinator/requests.ts"
import { activeHandoff } from "../lib/distribution/handoff-records.ts"
import { boardHelp } from "../lib/help/board.ts"
import { unattended } from "../lib/machine/machine-config.ts"
import { holdsClose } from "../lib/pr/last-pr.ts"
import { nightDate } from "../lib/records/night-log.ts"
import { isReviewItem, reviewOriginsByItem } from "../lib/review/review.ts"
import { main as followMain } from "./board-follow.ts"
import { activityRepo, itemActivity, prSnapshot, workerActivity, type PrSnapshot } from "./board-activity.ts"
import { main as syncMain } from "./board-sync.ts"

const USAGE = "사용법: orch board tidy [propose <파일> | pick <번호,...|none> | undo] [--repo <폴더>] [--board <파일>] [--run <Run>] [--not-main <이유>]"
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
// 기록은 읽지 못하면 던지고 파일을 고치지 않는 함수로 읽는다. 빈 값을 주거나 깨진 파일을 옮기는 함수를 쓰면 막을 기록이 없는 것으로 본다
// unread 는 읽지 못한 기록과 까닭이다. 닫기만 막힌 항목은 알림이 없어 정리 결과에 따로 낸다
// picked 는 사용자가 고른 묶음이다. 끝난 줄에만 남은 사건 꼬리표는 합칠 때 참고 글로 바꾸므로 막지 않는다
function heldReasons(repo: string, items: Item[]): { unread: string[]; held: (item: Item, picked?: boolean) => string | null } {
  const unread: string[] = []
  const read = <T>(name: string, work: () => T, empty: T): T => {
    try {
      return work()
    } catch (e) {
      unread.push(`${name}을 읽지 못했다: ${(e as Error).message}`)
      return empty
    }
  }
  const cards = new Set(
    read("승인 카드 기록", () => readApprovals(repo).entries, [])
      .filter(isPending)
      .map((entry) => entry.item),
  )
  const followups = new Set(read("배포 뒤 할 일 기록", () => openFollowups(peekFollowups(repo)), []).flatMap((one) => [boardItemId(one.pr), ...(one.board_item ? [one.board_item] : [])]))
  const unmatched = read("못 맞춘 머지 기록", () => peekUnmatched(repo), {})
  read("다른 세션 PR 연결 기록", () => peekFollowState(repo), null)
  const origins = read("띄우기 기록", () => reviewOriginsByItem(repo, items), new Map())
  // 클라우드 작업에는 worker 줄이 없어 작업 중인지 기록으로 본다
  const clouded = new Set(read("클라우드 작업 기록", () => unfinishedClouds(repo), []).map((row) => row.item))
  const held = (item: Item, picked = false): string | null => {
    if (unread.length) return unread[0]
    if ([item.id, ...absorbedIds(item)].some((id) => clouded.has(id))) return "클라우드에서 작업 중이다"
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
    const tagged = picked ? linesOf(item).some((line) => parseEventTag(detailText(line)) && !normalizeLine(line).done) : hasEventTags(item)
    return tagged ? "사건 꼬리표가 있다" : null
  }
  return { unread, held }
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
  const named = mergePrSteps(steps, pr, absorbedIds(item).length > 0)
  const prStep = isOpen(stages?.pr)
  const merge = isOpen(stages?.merge) ?? (named.length === 1 ? named[0] : undefined)
  if (merge === undefined || !open.every((step) => step.number === merge || step.number === prStep || named.includes(step.number))) return null
  return { pr, merge, ...(prStep === undefined ? {} : { prStep }) }
}

// 끝나지 않은 PR 하나의 열린 머지 단계. 묶을 때 그 단계를 합친 항목의 stages 로 옮긴다
function linkOf(item: Item, steps: TidyFacts["steps"], prs: TidyFacts["prs"]): TidyFacts["link"] {
  if (prs.length !== 1) return null
  const { pr } = prs[0]
  const isOpen = (number: number | undefined): number | undefined => (steps.some((step) => step.number === number && !step.done) ? number : undefined)
  const stages = prStages(item, pr)
  const named = mergePrSteps(steps, pr, absorbedIds(item).length > 0)
  const prStep = isOpen(stages?.pr)
  if (!stages && named.length > 1) return "unclear"
  const merge = stages ? isOpen(stages.merge) : named[0]
  return { pr, ...(merge === undefined ? {} : { merge }), ...(prStep === undefined ? {} : { prStep }) }
}

function waitsOf(steps: TidyFacts["steps"]): TidyFacts["waits"] {
  const open = steps.filter((step) => !step.done)
  return open.flatMap((step) => {
    const mark = parseStepMark(step.text)
    return mark?.mark === "wait" ? [{ first: step === open[0], words: (mark.condition ?? "").split(/[^\w.-]+/).filter(Boolean) }] : []
  })
}

type World = { items: Item[]; facts: TidyFacts[]; unread: string[]; status: (item: Item) => Item }

// 보드를 한 번 읽고 판정에 쓸 사실을 모은다. 외부 조회는 PR 상태뿐이고 같은 실행에서 한 번만 한다
function lookAt(repo: string, file: string, snapshots: Map<string, PrSnapshot>): World {
  const { items } = readBoard(file)
  const activity = activityRepo(repo, items, { board: file })
  const snapshot = (pr: string) => {
    if (!snapshots.has(pr)) snapshots.set(pr, prSnapshot(pr, repo))
    return snapshots.get(pr)!
  }
  // 정리는 동기화가 끝난 뒤의 보드를 본다. 이미 반영한 PR 과 항목에서 제외한 PR 은 묻지 않는다(동기화와 다른 점은 board-activity.ts 머리 주석)
  const links = followLinks(repo)
  const activityOf = (item: Item) => {
    const ignored = ignoredPrs(repo, item, links)
    return itemActivity(activity, item, { skipPrs: new Set([...reflectedPrs(item), ...ignored]), ignored, snapshot })
  }
  // 다른 저장소의 작업은 PR 번호가 같아도 이 저장소의 것이 아니라서 보지 않는다
  const targets = itemsOfRepo(repo, file, items).filter((item) => item.status !== "done" && !boardWorkerRows(item).some(activity.foreign))
  // 오래 걸리는 PR 조회를 먼저 끝내고 로컬 기록을 읽는다. 그 뒤에 생긴 기록은 쓰기 직전에 다시 본다
  const seen = targets.map((item) => ({ item, ...activityOf(item) }))
  const { unread, held } = heldReasons(repo, items)
  const facts = seen.map(({ item, worker, prs: linked }): TidyFacts => {
    const { steps } = stepsOf(item)
    const request = requestOf(repo, item)
    const prs = linked.map(({ pr, state }) => ({ pr, state: state as PrState }))
    const link = linkOf(item, steps, prs)
    const closing = workerActivity(activity, item, { counts: holdsClose })
    return {
      item,
      steps,
      prs,
      ignored: [...ignoredPrs(repo, item, links)],
      end: prEnd(item, steps, prs),
      link,
      shared:
        link && link !== "unclear"
          ? (steps.find((step) => !step.done && ![link.merge, link.prStep].includes(step.number) && mergePrSteps([step], link.pr, absorbedIds(item).length > 0).length > 0)?.text ?? null)
          : null,
      waits: waitsOf(steps),
      working: worker.listed,
      holding: closing.listed,
      alive: closing.alive || closing.folder,
      left: leftWork(item, { closing: request?.closed ? request.own : [], prs: prs.map(({ pr }) => pr) }),
      loose: leftWork(item, { closing: steps.map((step) => step.number), prs: [] }),
      held: held(item),
      heldPicked: held(item, true),
      request,
    }
  })
  // 동기화가 곧바로 상태를 바꾸면 되돌릴 수 없으므로 같은 판정으로 상태를 정한다
  const status = (item: Item): Item => {
    // 어차피 바꾸지 않을 항목은 PR 을 묻지 않는다
    if (item.status === "decide" || activity.autoAdvance === null) return item
    const { status: next } = activityOf(item)
    return next ? { ...item, status: next } : item
  }
  return { items, facts, unread, status }
}

// 사실을 모은 뒤에 제외한 PR 이 바뀐 항목. 보드 밖의 기록이라 쓰기 직전 보드 잠금 안에서 다시 본다
function ignoreMoved(repo: string, world: World, ids: Set<string>): string | null {
  const links = followLinks(repo)
  const moved = world.facts.find(({ item, ignored }) => ids.has(item.id) && [...ignoredPrs(repo, item, links)].join() !== ignored.join())
  return moved ? `${moved.item.id}: 제외한 PR 이 바뀌었다` : null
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

const openSteps = (item: Item) => stepsOf(item).steps.filter((step) => !step.done)

const joined = (group: TidyGroup): string =>
  `${titled(group.after)} 에 ${group.before
    .slice(1)
    .map(({ item }) => titled(item))
    .join(", ")} 를 합쳤다`

// 앞 정리에서 이미 알린 한 번만 알릴 줄의 앞머리. 다음 날에도 견주려고 notices 에 남기고 결과에는 내지 않는다
const TOLD = "[알림] "

function report(state: TidyState): void {
  out(`BOARD-TIDY ${state.before} -> ${state.after}`)
  for (const line of state.synced) out(`  동기화: ${line}`)
  for (const group of state.groups) {
    const undone = group.state === "undone" ? " (되돌렸다)" : ""
    if (group.kind === "close") out(`  닫음: ${titled(group.after)}. ${group.reason}${undone}`)
    else out(`  합침: ${joined(group)}. ${group.reason}${undone}`)
  }
  for (const line of state.notices) if (!line.startsWith(TOLD)) out(`  확인: ${line}`)
  if (state.groups.some((group) => group.state === "done")) out("  되돌리기: orch board tidy undo")
}

function tidy(repo: string, file: string, run: string | undefined, notMain: string | undefined): number {
  const today = nightDate(new Date())
  let state = readTidy(repo)
  const start = readBoard(file).items
  if (state.finished && state.date === today) {
    settle(state, start)
    writeTidy(repo, state)
    out("오늘은 이미 정리했다. 그때 결과를 다시 낸다")
    report(state)
    suggest(repo, state, () => lookAt(repo, file, new Map()), false)
    return 0
  }
  // notices 는 정리를 마칠 때 바꾼다. 앞 정리가 알린 줄과 견준다
  if (state.date !== today)
    state = { ...state, date: today, finished: false, before: unfinished(start), after: 0, synced: [], groups: [], answered: false, declined: keptDeclined(start, state.declined) }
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

  const snapshots = new Map<string, PrSnapshot>()
  // 쓰기 직전에 다른 명령이 항목을 고쳤으면 보드를 다시 읽는다. 계속 바뀌는 보드에서 끝나지 않는 일을 막는다
  let retries = 3
  for (;;) {
    const world = lookAt(repo, file, snapshots)
    const skip = (plan: TidyPlan): boolean => {
      if (plan.kind !== "close") return declinedMerge(world.items, [plan.keep, plan.drop], state.declined)
      return state.reopened[plan.id] === fingerprint(world.items.find((item) => item.id === plan.id)!)
    }
    const { plan, notices, once } = nextTidy(world.facts, skip)
    if (!plan) {
      const ids = new Set(world.items.map((item) => item.id))
      state.reopened = Object.fromEntries(Object.entries(state.reopened).filter(([id]) => ids.has(id)))
      const told = new Set(state.notices.map((line) => (line.startsWith(TOLD) ? line.slice(TOLD.length) : line)))
      const lines = notices.map((line) => (once.includes(line) && told.has(line) ? `${TOLD}${line}` : line))
      state.notices = [
        ...(followed === 0 ? [] : ["다른 세션이 연 PR 의 연결을 확인하지 못했다. orch board follow 로 다시 본다"]),
        ...lines,
        ...world.unread.filter((why) => !lines.some((line) => line.includes(why))),
      ]
      state.after = unfinished(world.items)
      state.finished = true
      writeTidy(repo, state)
      report(state)
      suggest(repo, state, () => world, true)
      return 0
    }
    const group = groupOf(plan, world)
    state.groups.push(group)
    writeTidy(repo, state)
    const wrote = writeBoard(file, (board) => {
      const { held } = heldReasons(repo, board.items)
      const changed = board.items.find((item) => group.before.some((one) => one.item.id === item.id) && held(item) !== null)
      if (changed) return { refuse: { kind: "stale", message: `${changed.id}: ${held(changed)}` } }
      const moved = ignoreMoved(repo, world, new Set(group.before.map(({ item }) => item.id)))
      if (moved) return { refuse: { kind: "stale", message: moved } }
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

const named = (item: Item) => `"${String(item.title ?? item.id)}"(${item.id})`

// 묶음 하나를 합친 값. 보드에 쓰지 않는다. 제안을 보일 때와 고른 뒤 쓸 때 같은 함수로 만들어, 보인 결과와 쓴 결과가 갈리지 않게 한다
function bundle(repo: string, proposal: Pick<TidyProposal, "title" | "ids">, world: World): { before: TidyGroup["before"]; after: Item } | { problem: string } {
  const all: TidyFacts[] = []
  for (const id of proposal.ids) {
    const facts = world.facts.find(({ item }) => item.id === id)
    const item = world.items.find((one) => one.id === id)
    if (!item) return { problem: `${id}: 보드에 없다` }
    if (item.status === "done") return { problem: `${named(item)}: 이미 끝났다` }
    if (!facts) return { problem: `${named(item)}: 다른 저장소의 작업이다` }
    all.push(facts)
  }
  const plan = planBundle(all, named)
  if ("problem" in plan) return plan
  const { parts } = plan
  const link = parts.find((facts) => facts.link)?.link as Exclude<TidyFacts["link"], "unclear">
  let merged: Item
  // PR 의 머지로 끝나도 되는 단계. 요청 묶음은 기다리는 항목의 단계 번호를 그대로 옮긴다
  let merges: (number | undefined)[]
  if (plan.kind === "request") {
    merged = mergeRequestBundle(parts[0].item, parts[1].item, parts[0].request!.seed!, proposal.title)
    merges = [link?.merge, link?.prStep]
  } else {
    const made = mergeBundle(
      parts.map(({ item, link }) => ({ item, link: link as Exclude<typeof link, "unclear"> })),
      proposal.title,
      stepTexts(repo),
    )
    merged = made.item
    merges = made.merges
  }
  // 합치면서 머지로 끝낼 단계가 새로 생기면 다른 작업의 단계까지 닫히므로 합치지 않는다
  const extra = link ? stepsOf(merged).steps.find((step) => mergePrSteps([step], link.pr, true).length > 0 && !merges.includes(step.number)) : undefined
  if (extra) return { problem: `PR #${link!.pr} 머지로 함께 끝나는 단계가 있다: ${extra.text}` }
  const at = (item: Item) => world.items.findIndex((one) => one.id === item.id)
  return { before: parts.map(({ item }) => ({ item, at: at(item) })), after: world.status({ ...merged, status: joinedStatus(parts.map(({ item }) => item.status)) }) }
}

// 기본 사건 단계의 글(번호 없이). 설정을 읽지 못하면 코어의 기본값만 쓴다
function stepTexts(repo: string): Set<string> {
  const seed = defaultMilestones(repo)?.details ?? []
  return new Set([...seed.map((text) => text.replace(/^\d+[.)]?\s+/, "")), ...DEFAULT_STEPS.map((step) => step.text), "PR", "머지"])
}

function remaining(item: Item): string {
  const steps = openSteps(item)
  const waits = steps.flatMap((step) => {
    const mark = parseStepMark(step.text)
    return mark?.mark === "wait" ? [mark.condition ?? "답"] : []
  })
  const prs = [...prNumbers(item.pr)].map((pr) => `#${pr}`)
  return [
    `남은 단계 ${steps.length}개`,
    ...(prs.length ? [`연결된 PR ${prs.join(", ")}`] : []),
    ...(waits.length ? [`기다리는 것 ${waits.join(" / ")}`] : []),
    ...(item.status === "decide" ? ["정할 것이 남음"] : []),
  ].join(", ")
}

function showProposals(rows: { proposal: TidyProposal; made: { before: TidyGroup["before"]; after: Item } }[]): void {
  out(`BOARD-TIDY-PROPOSE ${rows.length}`)
  for (const { proposal, made } of rows) {
    out(`  ${proposal.number}. ${proposal.title}`)
    out(`     합칠 항목: ${made.before.map(({ item }) => named(item)).join(", ")}`)
    out(`     이유: ${proposal.reason}`)
    out(`     묶으면: 항목 ${made.before.length}개가 하나로 줄고, 각 작업은 그 항목의 단계로 남는다. ${remaining(made.after)}`)
  }
  out("  질문: 비슷한 작업을 한 항목으로 묶을까요? 묶을 것을 모두 골라 주세요. 고르지 않은 묶음은 그대로 두고 같은 묶음으로 다시 묻지 않아요.")
  out("  다음: 답을 받으면 orch board tidy pick <번호,...>, 하나도 고르지 않았으면 pick none 을 부른다. 답이 없으면 부르지 않는다. 다음 아침에 다시 나온다")
}

// 정리 결과 뒤에 답을 기다리는 제안이나 묶을 후보를 낸다. 사람 없는 원격 인스턴스는 물을 사람이 없어 내지 않는다.
// 그날 첫 정리에서는 앞날에 답하지 않은 제안과 후보를 함께 내, 새로 생긴 항목도 묶을 수 있게 한다
function suggest(repo: string, state: TidyState, look: () => World, first: boolean): void {
  if (unattended() || (state.answered && state.proposals.length === 0)) return
  const world = look()
  const rows = state.proposals.flatMap((proposal) => {
    const made = bundle(repo, proposal, world)
    if ("problem" in made) out(`  지금은 묶지 못하는 제안: ${proposal.number}. ${proposal.title}. ${made.problem}`)
    return "problem" in made ? [] : [{ proposal, made }]
  })
  if (rows.length) showProposals(rows)
  if (state.answered || (rows.length && !first)) return
  const { items, hints } = candidates(world.facts, (ids) => declinedMerge(world.items, ids, state.declined))
  if (!items.length) return
  out(`BOARD-TIDY-CANDIDATES ${items.length}`)
  for (const { item } of items) {
    const steps = openSteps(item).map((step) => step.text)
    out(`  ${named(item)} ${String(item.status)}${item.pr ? ` PR ${[...prNumbers(item.pr)].map((pr) => `#${pr}`).join(", ")}` : ""}`)
    if (steps.length) out(`     ${steps.slice(0, 3).join(" / ")}${steps.length > 3 ? ` / 외 ${steps.length - 3}개` : ""}`)
  }
  const find = (id: string) => items.find(({ item }) => item.id === id)!.item
  for (const { ids, reason } of hints) out(`  같은 일일 수 있음: ${ids.map((id) => named(find(id))).join(", ")}. ${reason}`)
  out('  다음: 비슷한 작업이 있으면 [{"title":"새 제목","items":["id","id"],"reason":"이유"}] 를 파일로 적어 orch board tidy propose <파일> 을 부른다. 없으면 넘어간다')
  if (rows.length) out("  propose 는 위 제안을 새 목록으로 바꾼다. 앞날의 제안도 함께 물으려면 목록에 다시 적는다")
}

const PROPOSE_MAX = 4

// 오늘 끝낸 정리의 상태. 정리하기 전이면 묶음을 다루지 않는다. 낡은 보드로 묻지 않으려는 것이다
function todayState(repo: string, file: string): TidyState | null {
  const state = readTidy(repo)
  if (!state.finished || state.date !== nightDate(new Date())) {
    err("board-tidy: 오늘 정리를 아직 하지 않았다. orch board tidy 를 먼저 부른다")
    return null
  }
  settle(state, readBoard(file).items)
  return state
}

function readProposals(path: string): { rows: Omit<TidyProposal, "number">[] } | { problems: string[] } {
  let parsed: unknown
  try {
    parsed = JSON.parse(readFileSync(resolve(path), "utf8"))
  } catch (e) {
    return { problems: [`제안 파일을 읽지 못했다: ${(e as Error).message}`] }
  }
  if (!Array.isArray(parsed) || parsed.length === 0) return { problems: ["제안 파일은 비지 않은 JSON 목록이어야 한다"] }
  const problems: string[] = []
  const used = new Map<string, number>()
  const rows = parsed.map((one, index) => {
    const row = isObject(one) ? one : {}
    const text = (key: string) => (typeof row[key] === "string" ? row[key].trim() : "")
    const ids = Array.isArray(row.items) ? row.items.filter((id): id is string => typeof id === "string") : []
    const at = `${index + 1}번째 묶음`
    if (!text("title") || !text("reason") || /[\r\n]/.test(text("title") + text("reason"))) problems.push(`${at}: title 과 reason 을 한 줄 글로 적는다`)
    if (ids.length < 2 || ids.length !== (row.items as unknown[]).length || new Set(ids).size !== ids.length) problems.push(`${at}: items 에 서로 다른 항목 id 를 둘 이상 적는다`)
    for (const id of new Set(ids)) {
      if (used.has(id)) problems.push(`${at}: ${id} 가 ${used.get(id)}번째 묶음에도 있다. 한 항목은 한 묶음에만 넣는다`)
      else used.set(id, index + 1)
    }
    return { title: text("title"), ids, reason: text("reason") }
  })
  return problems.length ? { problems } : { rows }
}

function propose(repo: string, file: string, path: string): number {
  if (unattended()) {
    err("board-tidy: 사람이 없는 원격 인스턴스는 묶음을 제안하지 않는다. 물을 사용자가 없다")
    return 1
  }
  const state = todayState(repo, file)
  if (!state) return 1
  const read = readProposals(path)
  if ("problems" in read) {
    for (const line of read.problems) err(`board-tidy: ${line}`)
    return 1
  }
  const world = lookAt(repo, file, new Map())
  const left: string[] = []
  const rows = read.rows.flatMap((row) => {
    const refused = declinedMerge(world.items, row.ids, state.declined) ? "전에 고르지 않았거나 되돌린 묶음이다" : null
    const made = refused ? { problem: refused } : bundle(repo, row, world)
    if (!("problem" in made)) return [{ row, made }]
    left.push(`${row.title}. ${made.problem}`)
    return []
  })
  rows.sort((a, b) => b.row.ids.length - a.row.ids.length)
  const shown = rows.slice(0, PROPOSE_MAX).map(({ row, made }, index) => ({ proposal: { number: index + 1, ...row }, made }))
  if (shown.length) {
    state.proposals = shown.map(({ proposal }) => proposal)
    state.answered = false
    writeTidy(repo, state)
    showProposals(shown)
  } else err("board-tidy: 제안할 수 있는 묶음이 없다. 앞서 보인 제안은 그대로 둔다")
  for (const line of left) out(`  제안에서 뺌: ${line}`)
  for (const { row } of rows.slice(PROPOSE_MAX)) out(`  이번에는 보이지 않음: ${row.title}. 한 번에 ${PROPOSE_MAX}개까지 묻는다. 거절한 것으로 보지 않는다`)
  return shown.length ? 0 : 1
}

// 이슈 잠금 안에서 부른다(main). 합쳐 없애는 항목의 이슈 기록을 쓴다
function pick(repo: string, file: string, answer: string): number {
  const state = todayState(repo, file)
  if (!state) return 1
  if (state.proposals.length === 0) {
    err("board-tidy: 답을 기다리는 제안이 없다. orch board tidy propose <파일> 로 먼저 제안한다")
    return 1
  }
  const numbers = answer === "none" ? [] : answer.split(",").map((one) => Number(one.trim() || NaN))
  const unknown = numbers.filter((number) => !state.proposals.some((proposal) => proposal.number === number))
  if (unknown.length) {
    err(`board-tidy: 없는 제안 번호가 있다. 지금 제안은 ${state.proposals.map((proposal) => proposal.number).join(", ")} 이다. 하나도 고르지 않았으면 none 을 준다`)
    return 2
  }
  const chosen = state.proposals.filter((proposal) => numbers.includes(proposal.number))
  const snapshots = new Map<string, PrSnapshot>()
  let left: string[] = []
  let groups: TidyGroup[] = []
  for (let retries = 3; ; retries--) {
    const world = lookAt(repo, file, snapshots)
    left = []
    groups = chosen.flatMap((proposal): TidyGroup[] => {
      const made = bundle(repo, proposal, world)
      if (!("problem" in made)) return [{ kind: "merge", state: "writing", reason: proposal.reason, ...made }]
      left.push(`${proposal.number}. ${proposal.title}. ${made.problem}`)
      return []
    })
    if (groups.length === 0) break
    state.groups.push(...groups)
    writeTidy(repo, state)
    // 틱 사이에 이슈 칸을 바꾼 항목이면 옛 이슈를 떼어 낸 것으로 남긴다. 남기지 않으면 합쳐져 없어진 뒤 옛 이슈가 닫힌다
    for (const group of groups) for (const { item } of group.before) if (item.id !== group.after.id) noteDeletingLocked(repo, item.id, item).forEach(err)
    // 고른 묶음을 한 번에 쓴다. 하나라도 거절되면 보드는 그대로다
    const wrote = writeBoard(file, (board) => {
      const { held } = heldReasons(repo, board.items)
      const ids = new Set(groups.flatMap((group) => group.before.map(({ item }) => item.id)))
      const changed = board.items.find((item) => ids.has(item.id) && held(item, true) !== null)
      if (changed) return { refuse: { kind: "stale", message: `${changed.id}: ${held(changed, true)}` } }
      const moved = ignoreMoved(repo, world, ids)
      if (moved) return { refuse: { kind: "stale", message: moved } }
      return groups.map((group) => ({ kind: "swap" as const, from: group.before.map(({ item }) => item), to: [{ item: group.after }] }))
    })
    if (wrote.result.ok) {
      for (const group of groups) group.state = "done"
      break
    }
    state.groups.splice(-groups.length)
    writeTidy(repo, state)
    if (!["stale", "no-item"].includes(wrote.result.refusal.kind) || retries === 0) {
      err(`board-tidy: 보드에 쓰지 못해 아무 묶음도 합치지 않았다. 제안은 그대로라 다시 고를 수 있다: ${wrote.stderr.trim()}`)
      return 1
    }
  }
  const { items } = readBoard(file)
  const refused = state.proposals.filter((proposal) => !chosen.includes(proposal))
  state.declined.push(...refused.map(({ ids }) => ids.flatMap((id) => [id, ...absorbedIds(items.find((item) => item.id === id))])))
  state.proposals = []
  state.answered = true
  state.after = unfinished(items)
  writeTidy(repo, state)
  out(`BOARD-TIDY-PICK ${groups.length}`)
  for (const group of groups) out(`  합침: ${group.before.map(({ item }) => named(item)).join(", ")} 를 ${named(group.after)} 하나로 합쳤다. ${remaining(group.after)}`)
  for (const line of left) out(`  합치지 않음: ${line}. 거절한 것으로 보지 않아 다음에 다시 제안할 수 있다`)
  for (const { title } of refused) out(`  그대로 둠: ${title}. 같은 묶음으로 다시 묻지 않는다`)
  out(`  끝나지 않은 항목 ${state.before} -> ${state.after}`)
  if (groups.length) out("  되돌리기: orch board tidy undo")
  return left.length ? 1 : 0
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

export async function main(argv: string[]): Promise<number> {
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
  const [verb, argument, ...extra] = positionals
  const takes = verb === "propose" || verb === "pick"
  if (extra.length || (verb !== undefined && verb !== "undo" && !takes) || takes !== (argument !== undefined)) {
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
    // 정리 잠금은 동기라 그 안에서 이슈 잠금을 기다릴 수 없다. 이슈 잠금을 먼저 잡는다
    if (verb === "pick") return await withIssueLock(repo, () => withTidyLock(repo, () => pick(repo, file, argument)))
    // 스스로 합치는 정리는 GitHub 조회가 길어 이슈 잠금을 쥐지 않고, 시작할 때 바뀐 이슈 칸만 남긴다
    if (verb === undefined) {
      try {
        for (const line of await noteChangedIssues(repo)) err(line)
      } catch (e) {
        err(`경고: 이슈 기록에 바뀐 이슈 칸을 남기지 못했다: ${(e as Error).message}`)
      }
    }
    return withTidyLock(repo, () => {
      if (verb === "undo") return undo(repo, file)
      return verb === "propose" ? propose(repo, file, argument) : tidy(repo, file, values.run, values["not-main"])
    })
  } catch (e) {
    err(`board-tidy: ${(e as Error).message}`)
    return 1
  }
}

if (import.meta.main || (process.argv[1] && existsSync(process.argv[1]) && realpathSync(process.argv[1]) === fileURLToPath(import.meta.url))) {
  process.exitCode = await main(process.argv.slice(2))
}
