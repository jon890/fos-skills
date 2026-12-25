// 클라우드 작업의 보드 항목과 이슈를 연결한다. 작은 작업은 맥의 worker 와 달리 worker 줄은 만들지 않고 항목의 브랜치만 적는다.
// 설계: docs/features/orch/cloud-session-launch/design.md 의 「보낼 본문」, 「PR 찾기와 알림」.
// 보드와 이슈를 고치지 못해도 시작을 막지 않는다. 남은 이슈 key 는 루프가 다음 틱에 다시 연결한다.
//
// 기다리는 동안  대기 목록에 들어갈 때 항목을 찾거나 wait 상태로 만들고(raiseWaitItem), 그 일을 대기 항목의 waitBoard 에 적는다.
//   새 항목에는 단계를 넣지 않는다. 할 단계가 열려 있으면 보드 동기화가 doing 으로 바꿔 도는 일로 보인다. 단계는 시작할 때 넣는다.
//   클라우드에서 시작하면 cloudBoardItem 이, 맥에서 대신 뜨면 connectWaitItem 이 같은 항목을 잇는다. 세션 없이 끝나면 restWaitItem 이 다시 기다리는 상태로 돌린다.
//   시작하지 않고 대기 목록에서 빠지면 dropWaitItem 이 이번에 만든 그대로인 항목만 지우고, 있던 항목에는 이번에 적은 브랜치만 지운다.
//   되돌리는 두 함수는 이슈 잠금 안에서 lib/launch/launch-queue.ts 의 settleWaitBoards 만 부른다.
//
// 구현 단계  머지 반영은 worker 줄이 맡은 기능 단계(feature-steps)나 PR 줄(pr-row)로 끝낼 것을 찾는다. 그래서 시작할 때 그 배정만 담은 worker 줄을 하나 남기고(startStage), PR 을 찾으면 그 줄에 건다.
//   단계와 PR 줄은 보드 명령 worker-add 가 맥의 띄우기와 같은 규칙으로 고른다. 줄은 바로 끝난 것으로 적는다. 이 컴퓨터에 워크트리와 dispatch 가 없어 작업 중으로 두면 보드 동기화가 끊긴 worker 로 본다.
import { existsSync, readFileSync } from "node:fs"
import { find, sameItem, type BoardOp, type Item } from "../../../../../modules/work-board/ops.ts"
import { hasPrRows, prRowsOf, rowsOfPr } from "../../../../../modules/work-board/pr-rows.ts"
import type { PurePlan } from "../../../../../modules/work-board/store.ts"
import { boardPath } from "../board/board-file.ts"
import { defaultMilestones, defaultSteps, itemSteps, needsReopen, newBoardItemId, readBoard, reopened, specTitle, taskRefOf, untouchedDefaultSteps } from "../board/board.ts"
import { writeBoard } from "../board/board-file.ts"
import { linkPreparedIssue, readIssues, writeIssues } from "../board/issues.ts"
import { detailLines, detailText, itemById, prNumbers, reflectedPrs, type BoardItem, type BoardStep } from "../../core/board.ts"
import { boardWorkerRows } from "../../core/board-workers.ts"
import { featureStageText, type FeatureStage } from "../../core/feature-stages.ts"
import { issueKey } from "../../core/issue-text.ts"
import { isObject } from "../../core/json.ts"
import { milestoneLines, specSteps, stagesOf, stagesText } from "../../core/milestones.ts"
import { optionValue } from "../args.ts"
import { mainCheckout } from "../git.ts"
import { featureFolderOf, featureSpecOf, featureStagesOf } from "../spec/spec.ts"
import { readSpecFrontmatter, type SpecFrontmatter } from "../spec/spec-frontmatter.ts"
import { cloudStage, writtenPart } from "./gate.ts"
import { cloudRecords, latestJob, surePr, updateCloudRecord, type CloudRecord } from "./records.ts"

// 대기 항목이 보드에 한 일. status 는 그때의 상태, branch 는 있던 항목에 이번에 적은 브랜치, copy 는 이번에 만든 항목의 만든 직후 모습이다.
// saved 는 그 항목에 연결한, 띄우기가 준비한 이슈다. 대기 항목의 cloud 칸은 맥의 차례로 넘어가면 지워져 따로 둔다.
// asked 는 그때 지시서의 board 지정이고, begun 은 시작하면서 wait 를 doing 으로 바꿨다는 표시다. steps 면 기본 단계도 넣었다.
// 구현 단계의 시작은 여러 칸을 바꿔, 바뀐 칸의 앞뒤 값(from, to)과 배정을 담은 worker 줄의 이름(row)을 begun.stage 에 적는다. to 가 없으면 쓰기 전이거나 쓰다 끊긴 것이다.
// had 는 시작할 때 이미 있던 worker 줄의 이름과 pr 칸이다. 되돌릴 때 그 뒤에 붙은 것과 구분한다. 옛 기록에는 없다
export type WaitBoard = { item: string; status: string; branch?: string; copy?: Item; saved?: SavedIssue; asked?: string; begun?: { steps: boolean; stage?: StageStart } }
type StageStart = { row: string; from: Record<string, unknown>; to?: Record<string, unknown>; had?: { rows: string[]; pr: string } }
type SavedIssue = { key: string | null; issue: string | null }

const validHad = (value: unknown): boolean => isObject(value) && Array.isArray(value.rows) && value.rows.every((one) => typeof one === "string") && typeof value.pr === "string"
const validStage = (value: unknown): boolean =>
  value === undefined ||
  (isObject(value) && typeof value.row === "string" && isObject(value.from) && (value.to === undefined || isObject(value.to)) && (value.had === undefined || validHad(value.had)))
export const validWaitBoard = (value: unknown): boolean =>
  value === undefined ||
  (isObject(value) &&
    typeof value.item === "string" &&
    typeof value.status === "string" &&
    [value.branch, value.asked].every((one) => one === undefined || typeof one === "string") &&
    (value.begun === undefined || (isObject(value.begun) && typeof value.begun.steps === "boolean" && validStage(value.begun.stage))) &&
    (value.copy === undefined || (isObject(value.copy) && typeof value.copy.id === "string")) &&
    (value.saved === undefined || (isObject(value.saved) && [value.saved.key, value.saved.issue].every((one) => one === null || typeof one === "string"))))

const askedOf = (meta: SpecFrontmatter): string => JSON.stringify(meta.board)

// 기다리는 사이 지시서의 board 지정을 고쳤는지. 고쳤으면 올려 둔 항목을 되돌리고 다시 찾는다
export const boardMoved = (waited: WaitBoard | null | undefined, meta: SpecFrontmatter): boolean => waited?.asked !== undefined && waited.asked !== askedOf(meta)

type Target = { meta: SpecFrontmatter; text: string; branch: string; known: string | null; name: string }

function write(repo: string, op: Parameters<typeof writeBoard>[1]): string {
  const done = writeBoard(boardPath(repo), op)
  if (done.code !== 0) throw new Error(done.stderr.trim() || `보드 명령 종료 코드 ${done.code}`)
  return done.stdout
}

export function boardItemOf(repo: string, id: string | null): Record<string, unknown> | undefined {
  if (id === null || !existsSync(boardPath(repo))) return undefined
  return itemById(readBoard(boardPath(repo)), id) as Record<string, unknown> | undefined
}

// 기다리는 동안 만든 항목. 다른 항목에 합쳐졌으면 흡수한 항목이다. 지운 뒤 같은 id 로 다시 만든 것은 다른 일이라 만든 시각으로 가린다
export function madeItem(items: BoardItem[], waited: WaitBoard | null | undefined): BoardItem | undefined {
  if (!waited?.copy) return undefined
  const item = itemById(items, waited.item)
  return item?.id === waited.item && item.createdAt !== waited.copy.createdAt ? undefined : item
}

// 새 항목을 적은 지시서의 이름과 겹치는 다른 일의 보드 항목 id. 겹친 항목에 적으면 그 항목의 이슈, 맡음, 인계와 섞인다.
// 지시서와 브랜치가 같거나, 같은 브랜치의 지시서로 클라우드에서 돌았던 항목이면 같은 일이다. 뒤의 항목은 PR 을 찾으면서 브랜치가 실제 이름으로 바뀌었을 수 있다.
// 지금 시작하는 작업의 기록은 아직 터미널을 열지 않아(launchedAt 이 null) 근거로 쓰지 않는다
export function takenItem(repo: string, meta: SpecFrontmatter, name: string): string | null {
  if (!meta.board.new || !existsSync(boardPath(repo))) return null
  const id = newBoardItemId(repo, name, name)
  const item = readBoard(boardPath(repo)).find((row) => row.id === id)
  if (!item || item.branch === meta.branch || cloudRecords(repo).some((row) => row.launchedAt !== null && row.item === id && row.specBranch === meta.branch)) return null
  return String(id)
}

// 지시서의 항목을 찾는다. 없으면 만들 id 만 낸다
function targetOf(repo: string, items: BoardItem[], { meta, known, name }: Target): { item: BoardItem | undefined; id: string } {
  // 새 항목을 적은 지시서는 맥의 보드 등록과 같은 규칙(같은 이름의 워크트리, 띄우기의 이름)으로 찾는다. known 은 업무나 브랜치가 같은 다른 일이고, 흡수된 옛 id 도 다른 일이다
  const fresh = meta.board.new === true
  const asked = fresh ? (newBoardItemId(repo, name, name) ?? name) : (meta.board.id ?? known ?? name)
  // 기다리는 동안 다른 항목에 합쳐졌으면 흡수한 항목에 적는다
  const item = fresh ? items.find((row) => row.id === asked) : itemById(items, asked)
  return { item, id: String(item?.id ?? asked) }
}

const newTitle = (repo: string, items: BoardItem[], { meta, text }: Target, id: string): string => specTitle(text, { items, explicit: meta.board.id, task: taskRefOf(repo, text).task, id })

const hasSteps = (item: BoardItem): boolean => Boolean(item.progress) || itemSteps(item).length > 0
// 기다리는 동안 항목에 적은 브랜치
const wroteBranch = (waited: WaitBoard | null | undefined): unknown => waited?.copy?.branch ?? waited?.branch

const linesOf = (value: unknown) => (Array.isArray(value) ? value : [])

// 기다리던 항목은 누가 만들었든 시작하면 doing 으로 바꾸고, 단계가 없으면 기본 단계를 넣는다
function startFields(repo: string, item: BoardItem): Pick<Extract<BoardOp, { kind: "set" }>, "status" | "fields" | "detail"> {
  if (item.status !== "wait") return {}
  const seed = hasSteps(item) ? null : defaultMilestones(repo)
  return seed ? { status: "doing", fields: seed.stages ? { stages: seed.stages } : {}, detail: detailLines([...linesOf(item.details), ...seed.details]) } : { status: "doing" }
}

// 구현 단계의 배정을 담는 worker 줄의 이름. 지시서의 브랜치마다 하나라 다시 시작해도 같은 줄을 쓴다
const stageRow = (branch: string): string => `cloud-${branch.replaceAll("/", "-")}`
// 클라우드 작업의 worker 줄로 보이는지. 이름이 같은 꼴인 맥 워크트리의 줄에는 dispatch 가 있다
export const isStageRow = (row: { worktree: string; dispatch?: unknown }): boolean => row.worktree.startsWith("cloud-") && !row.dispatch

// 클라우드 작업의 worker 줄에 이 브랜치의 PR 을 걸면 안 되는지. 그 작업이 다른 번호를 추적하는 동안에는 브랜치가 같아도 걸지 않는다.
// 끝난 뒤에는 그 작업의 PR 이 다른 브랜치의 번호로 확인됐을 때만 막는다. 같은 브랜치의 PR 은 후속 PR 일 수 있다.
// 줄의 브랜치는 지시서의 이름 그대로라, 가리지 않으면 보드 동기화가 새 번호로 바꾼 줄에 옛 번호를 다시 건다
export function otherJobPr(records: CloudRecord[], items: string[], row: { worktree: string }, branch: string, pr: number): boolean {
  const job = latestJob(records, items, (one) => stageRow(one.specBranch) === row.worktree)
  return job !== undefined && job.pr !== null && job.pr !== pr && (job.state === "pr-open" || (surePr(job) && job.branch !== branch))
}

// pr 칸의 번호 목록. 숫자와 글로 적힌 같은 값을 같게 본다
const prText = (value: unknown): string => [...prNumbers(value)].join(", ")

// 구현 단계의 시작. 맡은 기능 단계나 PR 줄을 worker 줄에 남긴다(머리 주석의 「구현 단계」). 대표 워크트리와 이미 적힌 브랜치는 그대로 둔다
function startStage(
  repo: string,
  input: Target & { waited?: WaitBoard | null },
  stage: FeatureStage,
  place: { items: BoardItem[]; item?: BoardItem; id: string },
  log: (line: string) => void,
  note: (waited: WaitBoard) => void,
): string {
  const { meta, text, branch, waited } = input
  const { items, item, id } = place
  const row = stageRow(branch)
  const own = waited?.item === id ? waited : null
  const moved = Boolean(item?.branch) && item!.branch !== branch && item!.branch === wroteBranch(own)
  // 차수를 생략한 implementation 은 1/1 로 읽힌다. PR 줄이 여럿이면 그 1 로 줄을 고르지 않게 차수 없이 넘긴다(lib/board/board.ts 와 같다)
  const known = writtenPart(meta) !== null || prRowsOf(item).length <= 1
  // 기능 항목에 기본 「PR 머지」 가 남으면 항목이 끝나지 못한다
  const seed = item?.status === "wait" && !item.pr && !item.feature ? untouchedDefaultSteps(repo, item) : null
  const root = mainCheckout(repo)
  const feature = featureFolderOf(text, root)
  const ops: BoardOp[] = [
    ...(seed ? [{ kind: "set" as const, id, fields: { stages: "" }, detail: detailLines(linesOf(item!.details).filter((line) => !seed.details.includes(detailText(line)))) }] : []),
    {
      kind: "worker-add",
      id,
      role: item ? "follow" : "impl",
      fields: { worktree: row, title: newTitle(repo, items, input, id), branch, ...(feature ? { feature, "feature-repo": root } : {}) },
      featureStages: [`기능 ${known ? featureStageText(stage) : stage.name}`],
      ...(meta.board.pr_row !== undefined && hasPrRows(item) ? { prRow: String(meta.board.pr_row) } : {}),
    },
    { kind: "worker-end", id, result: "done", worktree: row },
    { kind: "set", id, fields: { worktree: typeof item?.worktree === "string" ? item.worktree : "", branch: item?.branch && !moved ? String(item.branch) : branch } },
  ]
  const had = {
    rows: boardWorkerRows(item ?? {})
      .map((one) => one.worktree)
      .filter((name) => name !== row),
    pr: prText(item?.pr),
  }
  const begin = (change: Omit<StageStart, "row" | "had">): void => {
    const { copy, branch: wrote, ...rest } = own ?? { item: id, status: String(item!.status) }
    note({
      ...rest,
      ...(copy ? { copy: { ...copy, ...(moved ? { branch } : {}) } } : {}),
      ...(wrote !== undefined ? { branch: moved ? branch : wrote } : {}),
      begun: { steps: false, stage: { row, had, ...change } },
    })
  }
  const before = item && (structuredClone(item) as Record<string, unknown>)
  if (before) begin({ from: { status: before.status } })
  const picked = write(repo, ops)
  if (before) {
    const after = itemById(readBoard(boardPath(repo)), id) as Record<string, unknown>
    const keys = [...new Set([...Object.keys(before), ...Object.keys(after)])].filter((key) => key !== "workers" && key !== "stepAt" && JSON.stringify(before[key]) !== JSON.stringify(after[key]))
    // 지시서를 고쳐 바뀐 브랜치는 되돌리지 않는다. 기다리는 동안에도 지금 브랜치를 적어 둔다
    const values = (from: Record<string, unknown>) => Object.fromEntries(keys.filter((key) => key !== "branch").map((key) => [key, from[key] ?? null]))
    begin({ from: values(before), to: values(after) })
  }
  const unpicked = /"pr-row-unpicked":("(?:[^"\\]|\\.)*")/.exec(picked)
  if (unpicked) log(`CLOUD-BOARD-ROW ${id} ${JSON.parse(unpicked[1])}`)
  return id
}

// 세션 없이 끝난 구현 단계의 시작을 거둔다. 그 뒤 다른 쪽이 고친 칸은 두고, 시작이 적은 값 그대로인 칸만 되돌린다
function restStage(repo: string, waited: WaitBoard, { row, from, to, had }: StageStart): void {
  write(repo, (board) => {
    const now = waited.copy ? (madeItem(board.items as BoardItem[], waited) as Item | undefined) : find(board, waited.item)
    if (!now) return []
    const mine = boardWorkerRows(now).find((one) => one.worktree === row)
    if (mine?.pr) return []
    const next = structuredClone(now) as Record<string, unknown>
    if (mine) {
      const left = (next.workers as { worktree?: unknown }[]).filter((one) => one.worktree !== row)
      if (left.length) next.workers = left
      else delete next.workers
    }
    // 시작한 뒤 붙은 worker 줄, 일하는 줄, 바뀐 PR 이 있으면 이제 그쪽이 도는 일이다. 클라우드 줄만 지운다.
    // had 가 없는 옛 기록은 시작 전부터 있던 것인지 몰라 남은 줄과 PR 을 모두 새것으로 본다
    const others = boardWorkerRows(next).some((one) => one.status === "working" || !had?.rows.includes(one.worktree))
    if (others || prText(next.pr) !== (had?.pr ?? "")) return mine ? [{ kind: "swap", from: [structuredClone(now)], to: [{ item: next as Item }] }] : []
    const same = (key: string) => (to ? JSON.stringify(now[key] ?? null) === JSON.stringify(to[key]) : key === "status" && now.status === "doing")
    for (const [key, value] of Object.entries(from)) {
      if (!same(key)) continue
      if (value === null) delete next[key]
      else next[key] = value
    }
    return [{ kind: "swap", from: [structuredClone(now)], to: [{ item: next as Item }] }]
  })
}

// 지시서의 보드 항목을 찾거나 만들고 브랜치를 적는다. 보드에 두지 않는 지시서이거나 보드가 없으면 null 이다.
// known 은 대기 항목이 띄울 때 찾아 둔 항목 id, name 은 띄우기의 --name 이다. 인계와 맡음 확인은 새 항목 지시서에서도 known 을 본다.
// waited 는 기다리는 동안 올려 둔 항목이다. 그 항목이 남아 있으면 다시 찾지 않고 그대로 쓴다.
// note 는 기다리던 항목을 바꾸기 직전에 부른다. 받은 값을 기록에 남겨야 세션 없이 끝났을 때 이번에 바꾼 것만 되돌린다
export function cloudBoardItem(repo: string, input: Target & { waited?: WaitBoard | null }, log: (line: string) => void, note: (waited: WaitBoard) => void = () => {}): string | null {
  const { meta, text, branch, name, waited } = input
  if (meta.board.none || !existsSync(boardPath(repo))) return null
  // 시작 전 확인 뒤에 같은 이름의 다른 항목이 생겼을 수 있다
  const items = readBoard(boardPath(repo))
  const kept = madeItem(items, waited)
  const taken = kept ? null : takenItem(repo, meta, name)
  if (taken) throw new Error(`새 항목의 이름이 이미 있는 보드 항목 ${taken} 와 겹친다`)
  const { item, id } = kept ? { item: kept, id: String(kept.id) } : targetOf(repo, items, input)
  const reopen = item !== undefined && needsReopen(item, meta.board.new === true || meta.board.id !== undefined, branch)
  const stage = cloudStage(meta)
  if (stage && (item?.status !== "done" || reopen)) return startStage(repo, input, stage, { items, item, id }, log, note)
  if (item && reopen) {
    const { fields, detail } = reopened(item, specSteps(text) ?? defaultSteps(repo))
    write(repo, [{ kind: "set", id, status: "doing", fields: { ...fields, branch }, detail }])
    return id
  }
  if (item) {
    if (item.status === "done") return id
    const { fields, ...begin } = startFields(repo, item)
    // 여러 PR 을 묶은 항목일 수 있어 이미 적힌 브랜치는 바꾸지 않는다. 기다리는 동안 적은 값 그대로면 지시서를 고친 것이라 지금 값으로 바꾼다
    const own = waited?.item === id ? waited : null
    const moved = Boolean(item.branch) && item.branch !== branch && item.branch === wroteBranch(own)
    if (item.branch && !begin.status && !moved) return id
    if (begin.status || moved) {
      const { copy, branch: wrote, ...rest } = own ?? { item: id, status: "wait" }
      note({
        ...rest,
        ...(copy ? { copy: { ...copy, ...(moved ? { branch } : {}) } } : {}),
        ...(wrote !== undefined ? { branch: moved ? branch : wrote } : {}),
        ...(begin.status ? { begun: { steps: begin.detail !== undefined } } : {}),
      })
    }
    try {
      write(repo, [{ kind: "set", id, ...begin, fields: { ...fields, ...(item.branch && !moved ? {} : { branch }) } }])
    } catch (error) {
      // 상태를 바꾸지 못하면 도는 일이 대기로 남는다. 부른 쪽이 다음 틱에 다시 하게 한다
      if (begin.status) throw error
      log(`CLOUD-BOARD-FAIL ${id} 브랜치를 적지 못했다: ${(error as Error).message}`)
    }
    return id
  }
  const seed = defaultMilestones(repo)
  const title = newTitle(repo, items, input, id)
  write(repo, [
    {
      kind: "set",
      id,
      status: "doing",
      createOnly: true,
      fields: { title, branch, ...(seed?.stages ? { stages: seed.stages } : {}) },
      ...(seed ? { detail: [...seed.details] } : {}),
    },
  ])
  return id
}

export const raisable = (repo: string, { meta, name }: Pick<Target, "meta" | "name">): boolean => !meta.board.none && existsSync(boardPath(repo)) && !takenItem(repo, meta, name)

// 대기 목록에 들어간 작업의 항목을 찾거나 만든다. 만들 것이 없거나 이름이 다른 일과 겹치면 null 이다. 겹친 이유는 시작 확인이 대기 항목에 적는다.
// lib/launch/launch-queue.ts 의 raiseCloudWaits 가 대기 목록 잠금을 잡기 전에도 raisable 로 같은 것을 본다.
// 끝난 항목은 시작할 때 다시 연다. doing 항목에 브랜치를 적으면 worker 가 없는 도는 일로 알려지므로 그것도 시작할 때 적는다
export function raiseWaitItem(repo: string, input: Target, saved: SavedIssue): WaitBoard | null {
  if (!raisable(repo, input)) return null
  const items = readBoard(boardPath(repo))
  const { item, id } = targetOf(repo, items, input)
  const { branch } = input
  const asked = askedOf(input.meta)
  if (item) {
    const status = String(item.status)
    if (item.branch || status === "done" || status === "doing") return { item: id, status, asked }
    write(repo, [{ kind: "set", id, fields: { branch } }])
    return { item: id, status, branch, asked }
  }
  write(repo, [{ kind: "set", id, status: "wait", createOnly: true, fields: { title: newTitle(repo, items, input, id), branch } }])
  return { item: id, status: "wait", copy: find({ items: readBoard(boardPath(repo)) as Item[] }, id)!, saved, asked }
}

// 이슈를 준비한 작업이면 그 이슈와 맡음은 orch 가 연결한 것이라 비교에서 뺀다. 다른 이슈가 붙었으면 다른 내용이 더해진 것이다
function untouched(now: Item, copy: Item, issue: string | null): boolean {
  if (now.issue === undefined || issueKey(now.issue) !== issueKey(issue)) return sameItem(now, copy)
  const { issue: _issue, claim: _claim, ...rest } = now
  return sameItem(rest as Item, copy)
}

// 시작하지 않고 대기 목록에서 빠진 작업의 보드를 되돌린다. 이슈 잠금 안에서 부른다.
// 연결한 이슈를 먼저 띄우기가 준비한 상태로 돌리고 항목을 지운다. 연결된 채로 지우면 이슈 동기화가 항목이 없어졌다고 보고 이슈를 닫는다
export function dropWaitItem(repo: string, waited: WaitBoard): void {
  if (!existsSync(boardPath(repo))) return
  const { item: id, copy, branch } = waited
  const mine = (now: Item): boolean =>
    copy ? untouched(now, copy, waited.saved?.issue ?? null) : branch !== undefined && now.branch === branch && !now.pr && boardWorkerRows(now).length === 0 && now.status === waited.status
  const now = find({ items: readBoard(boardPath(repo)) as Item[] }, id)
  if (!now || !mine(now)) return
  if (copy) releaseIssue(repo, waited)
  const plan: PurePlan = (board) => {
    const last = find(board, id)
    if (!last || !mine(last)) return []
    return [copy ? { kind: "del", id } : { kind: "set", id, fields: { branch: "" } }]
  }
  write(repo, plan)
}

// 준비한 이름(key)으로 돌려놓아 같은 지시서를 다시 띄우면 그 이슈를 쓴다
function releaseIssue(repo: string, { item, saved }: WaitBoard): void {
  if (!saved?.issue) return
  const data = readIssues(repo)
  const record = data.items[item]
  if (!record || record.state !== "linked" || issueKey(record.issue) !== issueKey(saved.issue)) return
  Object.assign(record, { state: "prepared", linkedAt: null, missing: 0 })
  if (saved.key && saved.key !== item && !data.items[saved.key]) {
    delete data.items[item]
    data.items[saved.key] = Object.assign(record, { item: null })
  }
  writeIssues(repo, data)
}

// 클라우드에서 세션 없이 끝나 다시 기다리는 작업의 항목을 wait 로 돌린다. 이번 시작이 바꾼 것(begun)만 되돌린다
export function restWaitItem(repo: string, waited: WaitBoard): void {
  if (!waited.begun || !existsSync(boardPath(repo))) return
  if (waited.begun.stage) return restStage(repo, waited, waited.begun.stage)
  const items = readBoard(boardPath(repo))
  const now = waited.copy ? madeItem(items, waited) : itemById(items, waited.item)
  if (now?.status !== "doing" || now.pr || boardWorkerRows(now).length > 0) return
  const seed = waited.begun.steps ? untouchedDefaultSteps(repo, now) : null
  const detail = seed ? detailLines(linesOf(now.details).filter((line) => !seed.details.includes(detailText(line)))) : undefined
  write(repo, [{ kind: "set", id: String(now.id), status: "wait", ...(seed ? { fields: { stages: "" }, detail } : {}) }])
}

// 맥에서 대신 뜬 worker 를 기다리는 동안 만든 항목에 잇는다. 그 뒤의 보드 등록(registerBoard)이 같은 워크트리의 이 항목을 찾는다.
// 기능 단계 지시서는 보드 등록이 단계를 넣으므로 여기서 넣지 않는다
export function connectWaitItem(repo: string, waited: WaitBoard, worker: { text: string; worktree: string; branch: string; dispatch: string }): void {
  const item = existsSync(boardPath(repo)) ? madeItem(readBoard(boardPath(repo)), waited) : undefined
  if (!item || item.status === "done") return
  const id = String(item.id)
  const { text, worktree, dispatch } = worker
  // 워크트리의 브랜치를 읽지 못했으면 항목에 적어 둔 브랜치를 쓴다. 비우고 넘기면 보드 명령이 그 칸을 지운다
  const branch = worker.branch || String(item.branch ?? "")
  const ops: BoardOp[] = []
  if (item.branch && branch !== item.branch && item.branch === wroteBranch(waited)) ops.push({ kind: "set", id, fields: { branch } })
  if (!hasSteps(item) && !(featureSpecOf(text) !== null && featureStagesOf(text))) {
    const made = milestoneLines(specSteps(text) ?? defaultSteps(repo))
    const stages = stagesText(made.stages)
    ops.push({ kind: "set", id, fields: stages ? { stages } : {}, detail: detailLines([...linesOf(item.details), ...made.details]) })
  }
  ops.push({ kind: "worker-add", id, role: "impl", fields: { worktree, ...(branch ? { branch } : {}) }, dispatch })
  write(repo, ops)
}

// 본문에 넣을 이슈 주소. 기다리는 동안 루프나 사람이 바꿀 수 있어 보드의 이슈를 먼저 쓰고, 없으면 이슈 기록, 띄울 때 저장한 주소 차례다
export function cloudIssue(repo: string, item: string | null, saved: { key: string | null; issue: string | null }): string | null {
  const own = boardItemOf(repo, item)?.issue
  if (typeof own === "string" && own) return own
  const known = readIssues(repo).items
  return (saved.key && known[saved.key]?.issue) || (item && known[item]?.issue) || saved.issue
}

// 준비한 이슈를 보드 항목에 연결한다. 더 할 일이 남았으면 false 다
export async function linkCloudIssue(repo: string, item: string | null, key: string | null, log: (line: string) => void): Promise<boolean> {
  if (!key || !item) return true
  for (const line of await linkPreparedIssue(repo, item, key)) log(line)
  if (boardItemOf(repo, item)?.issue) return true
  return !readIssues(repo).items[key]?.issue
}

// 항목의 PR 칸에 그 번호가 있는지
export const listed = (item: Record<string, unknown> | undefined, pr: number): boolean => prNumbers(item?.pr).has(String(pr))

// 그 번호가 적힌 「PR 머지」 단계
export function mergeStepOf(item: Record<string, unknown>, pr: number): BoardStep | undefined {
  const merge = stagesOf(item)?.merge
  return itemSteps(item).find((one) => one.number === merge && new RegExp(`#${pr}(?![0-9A-Za-z])`).test(one.text))
}

// 번호를 바꿀 때 고칠 자리(PR 칸, worker 줄, PR 줄, 머지 단계)에 그 번호가 이미 있는지. 있으면 사람이 적었을 수 있어 자동으로 적은 번호로 보지 않는다.
// repo 는 PR 줄에 적힌 저장소다
export const prWritten = (item: Record<string, unknown>, repo: string, pr: number): boolean =>
  listed(item, pr) || boardWorkerRows(item).some((one) => one.pr === pr) || rowsOfPr(item as Item, repo, pr).length > 0 || mergeStepOf(item, pr) !== undefined

// PR 번호와 실제 브랜치를 보드 항목에 적는다. 이미 다른 PR 을 묶은 항목은 바꾸지 않는다. 할 일이 없거나 적었으면 true 다.
// 구현 단계는 시작할 때 남긴 worker 줄에 걸어 머지 반영이 맡은 단계나 PR 줄을 찾게 하고, 그 PR 을 항목의 PR 칸에 더한다
export function linkCloudPr(repo: string, item: string | null, pr: { number: number; branch: string; before: string }): boolean {
  const row = boardItemOf(repo, item)
  // 보드 동기화가 먼저 찾아 머지까지 반영한 PR 이나 되돌린 PR 을 다시 적으면 다음 PR 의 칸을 차지한다
  if (!row || row.status === "done" || reflectedPrs(row).has(String(pr.number))) return true
  const id = String(row.id)
  const branch = !row.branch || row.branch === pr.before ? { branch: pr.branch } : {}
  const own = boardWorkerRows(row).find((one) => one.worktree === stageRow(pr.before))
  if (own) {
    write(repo, [
      { kind: "worker-link", id, worktree: own.worktree, pr: String(pr.number), repo: mainCheckout(repo) },
      { kind: "set", id, fields: branch },
    ])
    return true
  }
  if (row.pr) return true
  write(repo, [{ kind: "set", id, fields: { pr: String(pr.number), ...branch } }])
  return true
}

// 기다리던 항목을 바꾼 사실을 기록이 든 대기 항목 사본에 적는다. 세션 없이 끝나면 그 사본이 대기 목록으로 돌아간다
export function noteWaitBoard(repo: string, id: string, waited: WaitBoard): void {
  updateCloudRecord(repo, id, (entry) => void Object.assign(entry.row, { waitBoard: waited }))
}

// 시작할 때 끝내지 못한 보드 일을 이어서 한다. 항목 만들기, 이슈 연결, PR 번호 적기 차례다. 끝난 것만 기록에 적고, 못 한 것은 다음 틱에 다시 한다
export async function settleCloudBoard(repo: string, row: CloudRecord, log: (line: string) => void): Promise<void> {
  let { item } = row
  if (row.itemPending) {
    const text = readFileSync(row.spec, "utf8")
    const spec = readSpecFrontmatter(text)
    if (spec.format !== "frontmatter") throw new Error(`지시서를 읽지 못해 보드 항목을 만들지 못했다: ${row.spec}`)
    item = cloudBoardItem(
      repo,
      { meta: spec.meta, text, branch: row.specBranch, known: row.row.item ?? null, name: optionValue(row.row.args, "--name") ?? row.id, waited: (row.row as { waitBoard?: WaitBoard }).waitBoard },
      log,
      (waited) => noteWaitBoard(repo, row.id, waited),
    )
    updateCloudRecord(repo, row.id, (entry) => {
      entry.item = item
      entry.itemPending = false
    })
  }
  if (row.issueKey !== null && (await linkCloudIssue(repo, item, row.issueKey, log))) updateCloudRecord(repo, row.id, (entry) => void (entry.issueKey = null))
  if (row.pr !== null && !row.prOnBoard && linkCloudPr(repo, item, { number: row.pr, branch: row.branch, before: row.specBranch })) {
    updateCloudRecord(repo, row.id, (entry) => void (entry.prOnBoard = true))
  }
}
