// worker 띄우기와 루프가 함께 쓰는 보드 연동. 쓰기는 board.ts 에 맡긴다.
// 지시서에 `중간 과정:` 줄이 있으면 띄울 때 항목을 만들지 않고 그 PR 의 기존 항목에 한 줄만 남긴다.
// `보드 항목 id:` 로 정한 항목이 done 이면 doing 으로 다시 열고 지난 단계 뒤에 새 단계를 잇는다
// (이유는 docs/features/board/board-item-workers/design.md 의 「기존 항목에 붙이는 이유」).
// id 는 백틱 안의 글이나 공백 앞 첫 토큰이다(lib/spec/spec.ts 의 boardIdOf). 설명이 붙었는데 보드에 없는 id 면 항목을 만들지 않는다
// 새 단계는 지시서의 「할 일」 이 아니라 사용자 마일스톤 단계다(lib/board/milestones.ts). 기본은 「PR 머지」 한 줄이다.
// PR 없는 지시서(core/completion.ts 의 noPrInstruction)만 「할 일」 의 번호 줄을 단계로 쓴다(todoSteps)
// 이미 있는 항목의 제목은 바꾸지 않는다. 새 항목도 set --create-only 로 만들어 그 사이 생긴 같은 id 를 덮지 않는다

import { normalizeRef, urlFromLine } from "../../core/task-adapters.ts"
import type { TaskAdapter } from "../../core/task-adapters.ts"
import { taskAdapter } from "./task-adapters.ts"
import { INTERIM, absorbedIds, itemById, prNumbers, NOTE, detailText, detailLines, WORKER_REPORT_STEP } from "../../core/board.ts"
import { withoutCode } from "../../../../../modules/kit/code-fence.ts"
import { linesRev } from "../../../../../modules/work-board/item.ts"
import { hasPrRows, pickRow, prRowsOf, rowLabel, rowMerged } from "../../../../../modules/work-board/pr-rows.ts"
import { find, normalizeItem, stepsOf, type BoardOp, type Fields, type Item } from "../../../../../modules/work-board/ops.ts"
import { itemObject, readBoard as readStoreBoard } from "../../../../../modules/work-board/store.ts"
import type { BoardItem, BoardDetail, BoardStep } from "../../core/board.ts"
import { parseEventTag } from "../../../../../extensions/work-board/hooks/event-tags.js"
import { existsSync, readFileSync } from "node:fs"
import { basename } from "node:path"
import { mainCheckout } from "../git.ts"
import { featureStageText, type FeatureStage } from "../../core/feature-stages.ts"
import { boardSettings, DEFAULT_STEPS, DEFAULT_TASK_LINE, milestoneLines, specSteps, stagesOf, stagesText } from "./milestones.ts"
import type { MilestoneStep } from "./milestones.ts"
import { rawSection } from "../../core/config-zone.ts"
import { rulesFrom } from "../pr/last-pr.ts"
import { loadConfig } from "../config.ts"
import { boardOwner, boardPath, writeBoard } from "./board-file.ts"
import { ignoredPrs } from "./board-unmatched.ts"
import { findBoardItem, hasTask, type BoardQuery } from "../../core/board-find.ts"
import { boardIdOf, boardNewOf, boardNoneOf, branchesOf, featureFolderOf, featureSpecOf, featureStageLine, featureStagesOf, prRowOf, workerRoleOf, interimOf } from "../spec/spec.ts"
import { readSpecFrontmatter, specDiagnostics } from "../spec/spec-frontmatter.ts"
import { noPrInstruction } from "../spec/completion.ts"
import { boardWorkerRows } from "../../core/board-workers.ts"
import type { WorkerRole, WorkerRow } from "../../core/board-workers.ts"
import { reviewPrOfSpec, isReviewItem, reviewOriginsByItem } from "../review/review.ts"
import { addLinkedDispatches } from "./dispatch-links.ts"
import { launchHistory } from "../launch/launch-history.ts"
import { allLaunches } from "../launch/launched.ts"
import { github, jsonResult } from "../github/port.ts"
import { workerRows } from "../worker/workers.ts"
import { isLive } from "../worker/worker-state.ts"
import { workerEnds } from "../../core/board-workers.ts"
import { matchBoardItems } from "../../core/merge-readiness.ts"
import type { BoardMatch } from "../../core/merge-readiness.ts"
import { rethrowUnavailable } from "../folder-place.ts"
import { existsMoved } from "../folder-paths.ts"

// 보드 저장소의 읽기와 같은 정규화다(줄을 {text, done} 으로, 옛 형식은 안내와 함께 예외). 읽기 모델을 하나로 둔다(스펙 DECISION7)
export function readBoard(file: string): BoardItem[] {
  return readStoreBoard(file).items
}

function latest(items: BoardItem[]): BoardItem | undefined {
  return items.reduce<BoardItem | undefined>((newest, item) => (!newest || String(newest.stepAt ?? "").localeCompare(String(item.stepAt ?? "")) <= 0 ? item : newest), undefined)
}

function newestWorktreeItem(items: BoardItem[], worktree: string): BoardItem | undefined {
  return latest(items.filter((item) => item.worktree === worktree && !["done", "decide"].includes(String(item.status)) && typeof item.id === "string"))
}

// 지시서의 `보드 항목 id:` 가 가리키는 지금 항목의 id. 다른 항목에 합쳐진 옛 id 면 합친 항목의 id 다.
// 띄우기와 이어 맡기기는 이 값을 이슈, 맡음, 단계 기록에 쓴다. 보드를 읽지 못하거나 항목이 없으면 적힌 id 그대로다
export function specItemId(repo: string, text: string): string | null {
  const id = boardIdOf(text)?.id
  if (!id) return null
  try {
    const file = boardPath(repo)
    return existsMoved(file) ? String(itemById(readBoard(file), id)?.id ?? id) : id
  } catch (error) {
    rethrowUnavailable(error)
    return id
  }
}

// 새 항목 지시서를 시작하기 전에 registerBoard 에서 쓸 id 를 구한다. review 는 리뷰나 검증 지시서인가다
export function newBoardItemId(repo: string, worktree: string, name = "", review = false): string | null {
  const fallback = name || basename(worktree) || null
  try {
    const items = readBoard(boardPath(repo))
    return newestWorktreeItem(items, basename(worktree))?.id ?? (review && fallback ? freeItemId(items, fallback) : fallback)
  } catch (error) {
    rethrowUnavailable(error)
    return fallback
  }
}

// 보드에 없는 새 id. 이미 있는 이름(다른 항목에 합쳐진 id 포함)이면 뒤에 -r2, -r3 을 붙인다
function freeItemId(items: BoardItem[], wanted: string): string {
  let id = wanted
  for (let n = 2; itemById(items, id); n++) id = `${wanted}-r${n}`
  return id
}

export function artifactBoardId(repo: string, text: string, worktree: string, name = ""): string | null {
  const document = readSpecFrontmatter(text)
  if (document.format !== "frontmatter" || document.meta.board.none) return null
  const { id, new: fresh } = document.meta.board
  if (id) return specItemId(repo, text)
  const review = workerRoleOf(text) !== null || document.meta.pr !== undefined
  if (fresh) return newBoardItemId(repo, worktree, name, review)
  try {
    const file = boardPath(repo)
    const items = readBoard(file).filter((item) => item.status !== "decide")
    if (document.meta.pr === undefined) return null
    const pr = String(document.meta.pr)
    return latest(itemsWithPr(repo, file, items, pr))?.id ?? latest(itemsWithPr(repo, file, items, pr, "merged-pr"))?.id ?? null
  } catch (error) {
    rethrowUnavailable(error)
    return null
  }
}

// 띄우기 이력으로 공유 보드의 항목 주인을 찾는다. worker 를 이어 띄우거나 다른 Run 으로 옮기면 새 dispatch 는 이력에 없어 바뀐 기록(dispatch-links.ts)과 띄우기 기록(launched-workers)을 함께 본다.
// 바뀐 기록을 남기기 전의 줄도 있으므로, 이력에 있는 워크트리 이름의 줄은 dispatch 를 몰라도 남의 것으로 단정하지 않는다. 워크트리 이름이 겹치면 남의 워크트리라고 단정하지 않는다.
// dispatches 는 이 저장소가 띄운 것으로 아는 dispatch 다. 이력을 읽지 못했으면 비어 있다
//
// unlaunched 는 이 저장소가 띄우지 않은 줄만 있는 워크트리다. 폴더가 없다는 이유로 줄을 끝내는 판정(board/board-activity.ts 의 gone)이 쓴다.
// foreignWorktrees 는 PR 번호와 항목을 가르는 데 쓰며, 이 저장소가 띄운 것이 하나도 없으면 비어 있다. unlaunched 는 그때도 채운다.
// 다만 그때는 끝남이 아닌 줄이 있는 워크트리만 담는다. 줄이 모두 끝났으면 지킬 줄이 없고, 대표 칸을 비우지 않으면 끝난 항목이 닫히지 않는다.
// 보드만 있고 worker 를 다른 저장소에 띄우면 이 저장소의 이력은 늘 비어 있어, 살아 있는 다른 저장소의 worker 를 끊김으로 적었다(2026-12-28).
// 이력이 빈 것과 읽지 못한 것은 다르다. 읽지 못하면 unread 에 이유를 담고 unlaunched 도 비운다. 그때 gone 은 아무 워크트리도 없어졌다고 하지 않는다
export function boardOwnership(
  repo: string,
  items: Record<string, unknown>[],
): { ownItems: Set<string>; foreignWorktrees: Set<string>; unlaunched: Set<string>; dispatches: ReadonlySet<string>; unread: string | null } {
  const ownItems = new Set<string>()
  const unlaunched = new Set<string>()
  const unended = new Set<string>()
  let dispatches: Set<string>
  const localWorktrees = new Set<string>()
  try {
    const history = launchHistory(repo)
    dispatches = new Set(history.map((row) => row.dispatch))
    for (const launch of allLaunches(repo)) dispatches.add(launch.dispatch)
    addLinkedDispatches(repo, dispatches)
    for (const row of history) localWorktrees.add(basename(row.worktree))
  } catch (e) {
    return { ownItems, foreignWorktrees: new Set(), unlaunched, dispatches: new Set(), unread: (e as Error).message }
  }
  for (const item of items) {
    for (const row of boardWorkerRows(item)) {
      if (row.dispatch && dispatches.has(row.dispatch)) ownItems.add(String(item.id))
      if (!row.dispatch || dispatches.has(row.dispatch)) localWorktrees.add(row.worktree)
      else {
        unlaunched.add(row.worktree)
        if (row.status !== "done") unended.add(row.worktree)
      }
    }
  }
  for (const worktree of localWorktrees) {
    unlaunched.delete(worktree)
    unended.delete(worktree)
  }
  if (dispatches.size === 0) return { ownItems, foreignWorktrees: new Set(), unlaunched: unended, dispatches, unread: null }
  return { ownItems, foreignWorktrees: unlaunched, unlaunched, dispatches, unread: null }
}

// 보드를 함께 쓰는 저장소 가운데 이 저장소의 항목만 남긴다. PR 번호는 저장소마다 따로 매겨져, 번호로 항목을 찾는 곳은 먼저 이 함수로 좁힌다.
//   feature-repo 칸이 있으면 그 저장소의 항목이다.
//   칸이 없으면 이 저장소가 띄운 worker 줄이 있는 항목과, 보드 파일이 이 저장소에 있을 때의 모든 항목이다. 저장소를 알 수 없는 항목은 보드가 있는 저장소의 것이다.
// 보드가 git 저장소 밖에 있으면 주인 저장소가 없어 칸이 없는 항목을 모두 남긴다.
// byRows 는 번호만 알고 PR 의 브랜치를 모르는 호출이 쓴다. 보드가 이 저장소에 있어도 다른 저장소가 띄운 줄만 있는 항목은 뺀다
export function itemsOfRepo<T extends Record<string, unknown>>(repo: string, file: string, items: T[], opts: { byRows?: boolean } = {}): T[] {
  const root = mainCheckout(repo)
  const owner = boardOwner(file)
  const guest = owner !== null && owner !== root
  const { ownItems, foreignWorktrees } = guest || opts.byRows ? boardOwnership(repo, items) : { ownItems: new Set<string>(), foreignWorktrees: new Set<string>() }
  const theirs = (item: T): boolean => {
    const rows = boardWorkerRows(item)
    return rows.length > 0 && rows.every((row) => foreignWorktrees.has(row.worktree))
  }
  return items.filter((item) => (item["feature-repo"] ? item["feature-repo"] === root : guest ? ownItems.has(String(item.id)) : !theirs(item)))
}

// 다른 저장소가 띄운 줄에만 걸린 PR 번호. 이 저장소의 같은 번호 PR 이 아니다
export function foreignPrs(item: Record<string, unknown>, foreign: (row: WorkerRow) => boolean): Set<string> {
  const rows = boardWorkerRows(item)
  const own = new Set(rows.filter((row) => !foreign(row)).flatMap((row) => [...prNumbers(row.pr)]))
  return new Set(
    rows
      .filter(foreign)
      .flatMap((row) => [...prNumbers(row.pr)])
      .filter((pr) => !own.has(pr)),
  )
}

// 그 칸에 이 저장소의 그 PR 이 든 항목
function itemsWithPr(repo: string, file: string, items: BoardItem[], pr: string, field: "pr" | "merged-pr" = "pr"): BoardItem[] {
  const { foreignWorktrees } = boardOwnership(repo, items)
  return itemsOfRepo(repo, file, items, { byRows: true }).filter((item) => prNumbers(item[field]).has(pr) && !foreignPrs(item, (row) => foreignWorktrees.has(row.worktree)).has(pr))
}

// 다른 저장소가 띄운 worker 줄과 그 줄에만 걸린 PR 번호를 뺀 사본. 한 항목을 여러 저장소가 나눠 쓸 때 남의 PR 번호로 찾지 않게 한다.
// 띄우기 이력에 없는 줄은 손으로 더한 이 저장소 줄일 수도 있다. 그래서 보드가 있는 저장소에서는 줄의 브랜치와 워크트리가 모두 이 PR 과 다를 때만 남의 줄로 본다
function withoutForeignRows(repo: string, file: string, items: BoardItem[], branch: string, worktree: string | null): BoardItem[] {
  const { foreignWorktrees } = boardOwnership(repo, items)
  if (foreignWorktrees.size === 0) return items
  const owner = boardOwner(file)
  const strict = owner !== null && owner !== mainCheckout(repo)
  return items.map((item) => {
    const rows = boardWorkerRows(item)
    const foreign = rows.filter((row) => foreignWorktrees.has(row.worktree) && (strict || (branch && row.branch && row.branch !== branch && row.worktree !== worktree)))
    if (foreign.length === 0) return item
    const kept = rows.filter((row) => !foreign.includes(row))
    const theirs = foreignPrs(item, (row) => foreign.includes(row))
    const copy: BoardItem = { ...item, workers: kept, pr: [...prNumbers(item.pr)].filter((pr) => !theirs.has(pr)).join(", ") }
    // 대표 칸이 남의 줄이면 브랜치 이름이 같아도 이 저장소의 PR 로 찾지 않는다
    if (foreign.some((row) => row.worktree === item.worktree)) Object.assign(copy, { worktree: "", branch: "" })
    return copy
  })
}

// 지시서 머리의 `중간 과정:` 줄은 lib/spec/spec.ts 의 interimOf 가 읽는다. spec-lint 도 같은 판정을 써서 그쪽에 둔다
export { interimOf }

// board.ts 가 하위 항목 앞에 붙이는 완료 표시. hooks/register.js 의 STEP 과 같은 표시다
const LEAD_MARK = /^\s*(?:✓|\[[xX ]\]|▶|◇)\s*/

// 띄운 worker 의 역할을 정하고 같은 항목에 줄로 붙인다. 설계의 「역할 정하기」와 「대표 칸」이 원본이다.
// 리뷰·검증은 같은 워크트리, 명시한 id, 대상 PR, head 브랜치 순으로 찾고 상태·단계를 바꾸지 않는다.
// 구현·후속은 중간 과정, id, 같은 워크트리·브랜치, 업무 번호 순이다. 새로 요청은 자동 찾기를 끈다.
// 기존 항목의 대표 칸은 worker-add 가 잠금 안에서 쓰고, 실패할 때만 set 으로 돌아간다.
// 앞 PR 이 열린 마일스톤 항목에 새 브랜치의 후속 worker 가 붙으면 머지 단계(단계 정의에 [pr] 이 있으면 PR·머지 두 단계)를 다음 번호로 더하고(step-add, 글 뒤에 `(<워크트리>)`),
// 그 번호를 후속 줄의 stages 로 적는다(worker-add --stages). 순서는 단계 더하기, worker-add, set 이다. 규칙은 core/milestones.ts 의 「PR 묶음」 이다.
// prRow 는 worker 줄이 붙은 PR 줄이다(PR 줄이 있는 기능 항목일 때). number 가 null 이면 표에서 빠진 줄이다
export type BoardAttach = { item: string; role: WorkerRole; attached: boolean; prRow?: { number: number | null; name: string } }

export function registerBoard(repo: string, spec: string, worktree: string, name: string, branch: string, dispatch = ""): BoardAttach | null {
  const remembered: { value?: BoardAttach } = {}
  for (let attempt = 0; ; attempt++) {
    try {
      return registerBoardOnce(repo, spec, worktree, name, branch, dispatch, remembered)
    } catch (e) {
      if (!(e instanceof StaleBoardWrite) || attempt > 0) throw e
    }
  }
}

class StaleBoardWrite extends Error {}

function targetItem(
  items: BoardItem[],
  opts: { repo: string; worktree: string; branch: string; explicit?: string; freshOnly: boolean; reviewPr: number | null; verify: boolean; ref: string | null },
): BoardItem | undefined {
  const same = latest(items.filter((item) => boardWorkerRows(item).some((row) => row.worktree === opts.worktree)))
  if (same || opts.freshOnly) return same
  const explicit = itemById(items, opts.explicit)
  if (explicit) return explicit
  const eligible = items.filter((item) => item.status !== "decide")
  const open = eligible.filter((item) => item.status !== "done")
  const byBranch = (branch: string) => (branch ? latest(open.filter((item) => item.branch === branch || boardWorkerRows(item).some((row) => row.branch === branch))) : undefined)
  if (opts.reviewPr) {
    const pr = String(opts.reviewPr)
    const file = boardPath(opts.repo)
    const linked = latest(itemsWithPr(opts.repo, file, eligible, pr)) ?? latest(itemsWithPr(opts.repo, file, eligible, pr, "merged-pr"))
    if (linked) return linked
    const head = jsonResult<{ headRefName?: string }>(github().pulls.viewJson(pr, "headRefName", { cwd: opts.repo }))
    return head.ok ? byBranch(head.data.headRefName ?? "") : undefined
  }
  if (opts.verify) return byBranch(opts.branch) ?? (opts.ref ? latest(open.filter((item) => item["task-ref"] === opts.ref)) : undefined)
  return undefined
}

function registerBoardOnce(repo: string, spec: string, worktree: string, name: string, branch: string, dispatch: string, remembered: { value?: BoardAttach }): BoardAttach | null {
  const file = boardPath(repo)
  if (!existsMoved(file)) {
    const config = loadConfig(repo)
    const named = [config.finish?.board && "finish.board", config.cleanup?.board && "cleanup.board", config.board && "board 절"].filter(Boolean)
    if (named.length > 0) throw new Error(`설정 파일에 ${named.join(", ")} 이 있지만 보드 파일이 없다: ${file}. {"items":[]} 로 만들면 다음부터 항목을 만든다`)
    return null
  }
  const text = readFileSync(spec, "utf8")
  const document = readSpecFrontmatter(text)
  if (document.format === "invalid") throw new Error(specDiagnostics(document, spec).join("\n"))
  // 지시서가 보드 항목 없이 띄운다고 적었다. 이유가 빈 줄은 spec-lint 가 띄우기 전에 막는다
  if (boardNoneOf(text)) return null
  const items = readBoard(file)
  const { task, adapter, ref } = taskRefOf(repo, text)
  const url = task ? urlFromLine(adapter, task.line) : null
  // 업무 칸 채우기. fill 은 업무 칸이 모두 빌 때만 채운다(board.ts set --fill)
  let taskFields: Fields = ref ? { "task-ref": ref, ...(url ? { task: url } : {}) } : {}
  if (ref && /\s/.test(ref)) {
    taskFields = {}
    process.stderr.write("보드: 업무 번호에 공백이 있어 업무 칸을 채우지 않는다\n")
  }
  const taskFill = Object.keys(taskFields).length > 0 ? true : undefined
  const heading = document.format === "frontmatter" ? document.title : text.match(/^#\s+(.+)$/m)?.[1].trim()
  // 중간 과정과 다시 열기는 기존 항목을 고쳐, 브랜치를 읽지 못했으면 항목의 branch 칸을 지우지 않게 넘기지 않는다
  const branchFields: Fields = branch ? { branch } : {}
  const freshOnly = boardNewOf(text)
  const reviewPr = reviewPrOfSpec(text)
  const reviewRole = workerRoleOf(text) ?? (reviewPr ? "review" : null)
  const wt = basename(worktree)
  const current = (item: BoardItem) => boardWorkerRows(item).find((row) => row.worktree === wt)
  const result = (item: BoardItem | undefined, id: string, role: WorkerRole): BoardAttach =>
    (remembered.value ??= { item: id, role: current(item ?? { id })?.role ?? role, attached: Boolean(item && !current(item) && item.worktree !== wt) })
  function keepArgs(item: BoardItem): { keepCurrent?: string; keepDispatch?: string } {
    if ("workers" in item || typeof item.worktree !== "string" || !item.worktree.trim()) return {}
    const role = isReviewItem(item, reviewOriginsByItem(repo, [item], dispatch)) ? "review" : "impl"
    const prior = launchHistory(repo)
      .filter((row) => row.dispatch !== dispatch && basename(row.worktree) === item.worktree)
      .sort((a, b) => a.at.localeCompare(b.at))
      .at(-1)
    // 이력의 존재는 살아 있다는 증거가 아니다. 워크트리와 해당 Run 의 현재 dispatch 를 함께 확인한다.
    const listed = prior?.run && existsSync(prior.worktree) ? workerRows(prior.run, undefined, { strict: true, requireShape: true }) : null
    const row = listed?.ok ? listed.rows.find((row) => row.dispatchId === prior!.dispatch) : undefined
    const working = (listed && !listed.ok) || (row && isLive(row) && !workerEnds([row], new Set(), new Set([prior!.dispatch]))[prior!.dispatch])
    return { keepCurrent: role, ...(working ? { keepDispatch: prior!.dispatch } : {}) }
  }
  // 보드 명령이 worker 줄을 PR 줄에 배정했으면 결과에 그 줄을 남긴다. 고를 근거가 없어 붙이지 않았으면 그 이유를 알린다
  function noteRow(stdout: string): void {
    try {
      const result = JSON.parse(stdout.trim().split("\n").at(-1) || "{}")
      const row = result["pr-row"]
      if (row && typeof row.name === "string" && remembered.value) remembered.value.prRow = { number: typeof row.number === "number" ? row.number : null, name: row.name }
      if (typeof result["pr-row-unpicked"] === "string") process.stderr.write(`BOARD-PR-ROW-UNPICKED ${result["pr-row-unpicked"]}\n`)
    } catch {
      /* 결과 JSON 이 없는 명령이다 */
    }
  }
  // 지시서의 `PR 줄:` 번호(board.pr_row)
  const prRow = prRowOf(text)
  // 지시서의 PR 줄에 이 worker 를 걸 수 없는 이유. 걸 수 있거나 번호가 없으면 null 이다. 머지된 줄은 그 PR 을 다시 보는 리뷰와 검증만 붙는다.
  // spec-lint 가 띄우기 전에 같은 것을 막으므로, 그 뒤에 보드가 바뀐 경우다
  function prRowProblem(item: BoardItem, role: WorkerRole, rowPr: string): string | null {
    if (prRow === null) return null
    if (!hasPrRows(item)) return "항목에 PR 줄이 없다"
    const pr = Number(rowPr || reviewPr) || undefined
    const picked = pickRow(item as Item, { number: prRow, pr })
    if (picked === null || typeof picked === "string") return picked
    return rowMerged(picked) && role !== "review" && role !== "verify" ? `PR 줄 ${rowLabel(picked) || picked.name} 은 이미 머지됐다` : null
  }
  function noteUnpicked(id: string, reason: string): void {
    process.stderr.write(`BOARD-PR-ROW-UNPICKED 지시서의 PR 줄 ${prRow} 에 붙이지 못했다: ${reason}. 맞는 줄이 있으면 orch board pr-row ${id} <번호> --assign ${wt} 로 붙인다\n`)
  }
  // rowPr 은 이 worker 가 이어서 다루는 PR 이다. 그 PR 이 걸린 PR 줄의 배정을 유지한다
  // stages 는 보드에 단계를 더할 수 있어(followStages) PR 줄을 걸 수 있는지 먼저 본 뒤에 부른다
  function add(item: BoardItem | undefined, id: string, role: WorkerRole, stagesFor: () => string = () => "", todo = "", rowPr = ""): boolean {
    const rowProblem = item ? prRowProblem(item, role, rowPr) : null
    if (rowProblem) noteUnpicked(id, rowProblem)
    const stages = stagesFor()
    const op: BoardOp = {
      kind: "worker-add",
      id,
      role,
      fields: { worktree: wt, ...branchFields, ...(reviewPr ? { pr: String(reviewPr) } : {}), ...(stages ? { stages } : {}) },
      ...(dispatch ? { dispatch } : {}),
      ...(todo ? { todoSteps: todo } : {}),
      ...(item ? keepArgs(item) : {}),
      ...(rowPr && hasPrRows(item) ? { rowPr } : {}),
    }
    const rowGiven = prRow !== null && hasPrRows(item) && rowProblem === null
    let done = writeBoard(file, [rowGiven ? { ...op, prRow: String(prRow) } : op])
    // 확인한 뒤 줄이 사라졌다. worker 는 이미 떴으므로 줄 없이라도 붙인다
    if (rowGiven && !done.result.ok && done.result.refusal.kind === "invalid") {
      const reason = done.result.refusal.message
      done = writeBoard(file, [op])
      if (done.code === 0) noteUnpicked(id, reason)
    }
    if (done.code === 0) {
      noteRow(done.stdout)
      return true
    }
    process.stderr.write(`보드: worker 줄을 쓰지 못했다: ${done.stderr.trim() || done.code}\n`)
    if (remembered.value) remembered.value.attached = false
    return false
  }
  if (reviewRole) {
    const target = targetItem(items, { repo, worktree: wt, branch, explicit: boardIdOf(text)?.id, freshOnly, reviewPr, verify: reviewRole === "verify", ref })
    if (target) {
      const r = result(target, target.id, reviewRole)
      // 리뷰·검증은 대표 칸이 같은 옛 항목에서도 줄 추가 여부로 출력한다.
      if (!current(target) && !remembered.value?.attached && target.worktree !== wt) r.attached = true
      if (!add(target, target.id, r.role)) r.attached = false
      return r
    }
  }
  const interim = interimOf(text)
  if (interim && !reviewRole) {
    // 결정 항목은 업무 항목이 아니라 중간 과정을 붙이지 않는다
    const open = items.filter((row) => !["done", "decide"].includes(String(row.status)) && typeof row.id === "string")
    let found = interim.pr ? itemsWithPr(repo, file, open, interim.pr) : []
    // CI 고침 worker 의 항목은 대개 pr 칸이 차 있어, pr 칸이 빈 항목만 보는 findBoardItems 를 쓰지 않는다
    if (found.length === 0) found = open.filter((row) => row.worktree === basename(worktree) || (branch && row.branch === branch))
    if (found.length !== 1) {
      const why =
        found.length === 0
          ? `PR ${interim.pr ?? "번호 없음"}, 브랜치 ${branch || "없음"}, 워크트리 ${basename(worktree)} 의 항목이 없다`
          : `항목이 둘 이상이다: ${found.map((row) => row.id).join(", ")}`
      throw new Error(`중간 과정 지시서의 보드 항목을 찾지 못해 만들지 않는다: ${why}`)
    }
    const kept = lines(found[0].details).filter((d) => !plain(d).startsWith(INTERIM))
    const r = result(found[0], found[0].id, "follow")
    const added = add(found[0], found[0].id, r.role, undefined, "", interim.pr ?? "")
    write(
      [
        {
          kind: "set",
          id: found[0].id,
          fields: { ...(added ? {} : { worktree: wt, ...branchFields }), ...taskFields },
          detail: detailLines([...kept, INTERIM + (heading || basename(spec))]),
          fill: taskFill,
        },
      ],
      found[0],
    )
    return r
  }
  const written = boardIdOf(text)
  // 합치기 전에 쓴 지시서의 id 는 그 id 를 흡수한 항목으로 읽는다
  const given = written && { ...written, id: itemById(items, written.id)?.id ?? written.id }
  const explicit = freshOnly ? undefined : given?.id
  // id 줄에 설명이 붙었는데 그 id 가 보드에 없으면 설명을 id 로 잘못 쓴 줄일 수 있어 새 항목을 만들지 않는다
  if (given?.note && !items.some((row) => row.id === given.id)) {
    throw new Error(`지시서의 \`보드 항목 id: ${given.id}\` 가 보드에 없고 뒤에 설명이 붙어 있어 항목을 만들지 않는다. id 만 적거나 설명을 다른 줄로 옮긴다`)
  }
  // 지시서가 id 를 정하지 않았으면 core/board-find.ts 의 findBoardItem 으로 붙일 항목을 고른다(같은 워크트리, 브랜치, 업무, 기능 폴더 순).
  // 충돌 후속 지시서로 같은 워크트리에 다시 띄운 worker 가 항목을 하나 더 만들지 않고, 한 업무나 기능의 다음 PR 이 한 항목에 모인다.
  // 찾지 못했거나 둘 이상이면 spec-lint 가 띄우기 전에 막고 --lint-ack 으로도 넘기지 못한다. 그래도 못 찾으면(보드 파일 밖에서 띄움 같은 것) 워크트리 이름으로 만든다.
  // `보드 항목: 새로` 도 같은 규칙이다. 같은 워크트리의 열린 항목이 없으면 --name, 그다음 워크트리 이름이 id 다
  const open = items.filter((row) => !["done", "decide"].includes(String(row.status)) && typeof row.id === "string")
  const findSame = () => {
    const found = findBoardItem(items, boardQuery(repo, text, wt, branch, { ref, task }))
    return "item" in found ? found.item : undefined
  }
  const same = explicit || reviewRole ? undefined : freshOnly ? newestWorktreeItem(open, wt) : findSame()
  const wanted = explicit || (same?.id as string | undefined) || name || basename(worktree)
  // 여기까지 온 리뷰와 검증은 붙일 대상을 찾지 못했다. 이름만 같은 다른 항목을 고치지 않게 새 id 로 만든다
  const id = reviewRole ? freeItemId(items, wanted) : wanted
  if (reviewRole && remembered.value?.item !== id) remembered.value = undefined
  const title = specTitle(text, { items, explicit, task, id })
  const item = items.find((row) => row.id === id)
  const r = result(item, id, reviewRole ?? (item ? "follow" : "impl"))
  const reportOnly = noPrInstruction(text)
  const featureStages = !reviewRole && featureSpecOf(text) !== null ? featureStagesOf(text) : null
  // 차수를 생략한 implementation 은 파서가 1/1 로 채운다. PR 줄이 둘 이상이면 그 1 은 줄을 고를 근거가 아니라 차수 없이 넘긴다.
  // 채운 값을 넘기면 동시에 띄운 구현 worker 가 모두 1번 줄에 붙는다. 줄이 하나면 1/1 이 그 줄이라 그대로 둔다
  const partUnknown = prRowsOf(item).length > 1 && !/(?:^|\s)implementation\s+\d+\/\d/.test(featureStageLine(text)?.text ?? "")
  const stageText = (stage: FeatureStage) => `기능 ${partUnknown && stage.name === "implementation" ? stage.name : featureStageText(stage)}`
  // 인계와 요청이 항목을 만들며 넣은 기본 단계를 아무도 손대지 않았으면, 지시서가 정하는 단계로 바꾼다
  const seeded = item && !reviewRole && item.status === "wait" && !item.pr && !item.feature && receivedFromElsewhere(item) ? untouchedDefaultSteps(repo, item) : null
  const withoutSeed = seeded ? lines(item!.details).filter((line) => !seeded.details.includes(detailText(line))) : []
  if (featureStages) {
    // 기능 지시서는 기능 단계 줄만 갖는다. 기본 「PR 머지」 가 남으면 뒤의 기능 단계 때문에 항목이 done 이 되지 못한다
    if (seeded) write([{ kind: "set", id, fields: { stages: "" }, detail: detailLines(withoutSeed) }], item)
    const root = mainCheckout(repo)
    const feature = featureFolderOf(text, root)
    // 업무 칸은 worker-add 가 번호와 주소가 모두 빌 때만 채운다(set 의 fill 과 같다)
    write([
      {
        kind: "worker-add",
        id,
        role: r.role,
        fields: { worktree: wt, title, ...branchFields, ...(feature ? { feature, "feature-repo": root } : {}), ...taskFields },
        ...(dispatch ? { dispatch } : {}),
        ...(reportOnly ? { featureReport: true } : {}),
        ...(item ? keepArgs(item) : {}),
        ...(featureStages.length ? { featureStages: featureStages.map(stageText) } : {}),
        // 지시서의 `PR 줄:` 번호. 없으면 보드 명령이 브랜치 이름의 -prN, 설계 PR 나눔 번호 순으로 고르고, 근거가 없으면 붙이지 않는다
        ...(prRow !== null && hasPrRows(item) ? { prRow: String(prRow) } : {}),
      },
    ])
    return r
  }
  // 지시서 절이 있으면 설정을 읽지 않는다. 기존 항목은 단계를 바꾸지 않아 다시 열 때만 단계를 만든다
  // PR 없는 일은 기본 단계를 붙이지 않고 「할 일」 의 번호 줄을 단계로 쓴다. 번호 줄이 없으면 보고 받기 한 줄이다.
  // worker_done 의 `steps=` 와 번호 없는 보고는 이 줄의 todo-steps 가 가리키는 단계만 끝낸다(board-sync.ts 의 --worker-steps)
  const milestones = (): MilestoneStep[] => {
    if (reportOnly) {
      const todo = todoSteps(text)
      return todo.length > 0 ? todo.map((line) => ({ kind: null, text: line })) : [{ kind: null, text: WORKER_REPORT_STEP }]
    }
    const given = specSteps(text)
    if (given) return given
    return defaultSteps(repo)
  }
  // 앞 PR 이 머지돼 단계가 모두 끝난 채 doing 으로 남은 항목에 새 브랜치의 worker 를 띄우면 그 PR 의 단계를 잇는다.
  // 같은 브랜치를 다시 띄우면(--resume-remote, 재시도) 더하지 않는다
  const reopen = !!item && needsReopen(item, explicit !== undefined, branch)
  const requestStart =
    Boolean(seeded) ||
    (item &&
      !reviewRole &&
      !reopen &&
      item.status === "wait" &&
      item["request-from"] &&
      !item.pr &&
      !item.stages &&
      !item.feature &&
      ![...lines(item.details), ...lines(item.next)].some((line) => /^\d+[.)]?\s/.test(plain(line))))
  // 다시 열면 새 단계는 지난 단계 번호 다음부터다. next 에만 단계가 있던 항목도 그 번호 다음부터 잇는다
  const reopenStart = item && reopen ? nextStepNumber(item) : 1
  // PR 없는 일의 「할 일」 번호 → 보드 단계 번호(worker 줄의 todo-steps). worker_done 의 steps= 를 이 짝으로 옮긴다.
  // 새 단계를 만들지 않는 기존 항목에 붙으면 짝이 없다(빈 문자열)
  const todoMap = (start: number): string => (reportOnly ? [...todoNumbered(text).keys()].map((n, i) => `${n}=${start + i}`).join(",") : "")
  const added = item && !reviewRole ? add(item, id, r.role, () => (!reopen && r.role === "follow" ? followStages(item) : ""), reopen || requestStart ? todoMap(reopenStart) : "") : false
  const representative: Fields = added ? {} : { worktree: wt, ...branchFields }
  if (item && reopen) {
    const { fields, detail } = reopened(item, milestones())
    write([{ kind: "set", id, status: "doing", fields: { ...representative, ...fields, ...taskFields }, detail, fill: taskFill }], item)
    return r
  }
  if (item && requestStart) {
    const fresh = milestoneLines(milestones())
    const stages = stagesText(fresh.stages)
    write(
      [
        {
          kind: "set",
          id,
          status: "doing",
          // 빈 stages 는 칸을 지운다. 미리 넣은 단계의 짝이 남으면 안 된다
          fields: { ...representative, ...(stages || seeded ? { stages } : {}), ...taskFields },
          detail: detailLines([...(seeded ? withoutSeed : lines(item.details)), ...fresh.details]),
          fill: taskFill,
        },
      ],
      item,
    )
    return r
  }
  // 이미 있는 끝나지 않은 항목은 제목과 단계를 그대로 두고 worker 의 워크트리와 브랜치만 바꾼다.
  // 이어 띄운 지시서(충돌 풀기, CI 고침)의 머리줄과 할 일이 마일스톤 제목과 단계를 덮지 않게 한다.
  // 단계도 progress 도 없는 항목을 doing 으로 두면 board.ts 가 거절해 status 도 그대로 둔다
  if (item) {
    const ready = stepsOf(item as Item).steps.length > 0 || /^\s*\d+\s*\/\s*\d+\s*$/.test(String(item.progress ?? ""))
    write([{ kind: "set", id, ...(ready ? { status: "doing" } : {}), fields: { ...representative, ...taskFields }, fill: taskFill }])
    return r
  }
  const fresh = milestoneLines(milestones())
  const stages = stagesText(fresh.stages)
  // 새 항목만 만든다. 읽은 뒤 같은 id 가 생겼으면 덮지 않고 다시 읽어 기존 항목 규칙으로 붙인다(제목을 지시서 머리줄로 바꾸지 않는다)
  write([
    {
      kind: "set",
      id,
      status: "doing",
      createOnly: true,
      fields: { title, worktree: basename(worktree), branch, ...(stages ? { stages } : {}), ...taskFields },
      ...(fresh.details.length ? { detail: [...fresh.details] } : {}),
      fill: taskFill,
    },
  ])
  add(undefined, id, r.role, undefined, todoMap(1))
  return r
  // 앞 PR 이 열려 있는 마일스톤 항목에 새 브랜치의 후속 줄이 붙을 때 더할 PR·머지 단계. 더한 번호를 `pr=N,merge=M` 로 돌려준다.
  // 앞 PR 이 아직 이어지지 않았거나 이미 머지됐으면, 같은 워크트리 재시도나 같은 브랜치이면, 단계 항목이 아니면 더하지 않는다(빈 문자열).
  // 합친 항목은 머지가 그 PR 의 단계만 끝내므로, 열린 PR 이 없거나 stages 가 없어도 더한다. stages 가 없으면 항목에 적고 빈 문자열을 돌려준다
  function followStages(item: BoardItem): string {
    if (reportOnly) return ""
    const merged = prNumbers(item["merged-pr"])
    const known = new Set([
      item.branch,
      ...boardWorkerRows(item)
        .filter((row) => row.role === "impl" || row.role === "follow")
        .map((row) => row.branch),
    ])
    const linked = [...prNumbers(item.pr)].some((pr) => !merged.has(pr))
    const own = stagesOf(item)
    const absorbed = absorbedIds(item).length > 0
    if (!branch || known.has(branch) || current(item) || (!absorbed && (!own || !linked))) return ""
    if (absorbed && !linked && own) {
      // 항목의 머지 단계가 열려 있고 그 단계를 쓸 다른 worker 가 없으면 이 worker 의 PR 이 그 단계를 쓴다
      const free = itemSteps(item).some((step) => step.number === own.merge && !step.done)
      const taken = boardWorkerRows(item).some((row) => (row.role === "impl" || row.role === "follow") && !row.stages && ![...prNumbers(row.pr)].some((pr) => merged.has(pr)))
      if (free && !taken) return ""
    }
    // stages 없이 열린 PR 이 있는 항목에 stages 를 적으면 그 PR 이 새 단계를 끝낸다
    if (!own && linked) return ""
    const defs = milestones()
    const numbers: number[] = []
    // 단계 정의에 [pr] 단계가 없으면(기본 「PR 머지」 한 줄) 머지 단계 하나만 더한다.
    // 항목이 옛 두 줄(stages 에 pr 이 있다)이면 그 꼴을 따라 PR·머지 두 줄을 더한다. 단계 정의에 [pr] 이 없으면 옛 글(PR, 머지)을 쓴다
    const legacy = stagesOf(item)?.pr !== undefined && !defs.some((step) => step.kind === "pr")
    const kinds = legacy || defs.some((step) => step.kind === "pr") ? (["pr", "merge"] as const) : (["merge"] as const)
    for (const kind of kinds) {
      const base = legacy ? LEGACY_STEP_TEXT[kind] : (defs.find((step) => step.kind === kind) ?? DEFAULT_STEPS.find((step) => step.kind === kind) ?? { text: LEGACY_STEP_TEXT[kind] }).text
      const done = writeBoard(file, [{ kind: "step-add", id, text: `${base} (${wt})` }])
      const number = done.result.ok ? Number(done.result.outcomes[0]?.value?.number) : NaN
      if (!Number.isInteger(number)) {
        process.stderr.write(`보드: 후속 worker 의 ${kind} 단계를 더하지 못해 단계 묶음 없이 붙인다: ${done.stderr.trim() || done.code}\n`)
        return ""
      }
      numbers.push(number)
    }
    const added = numbers.length === 2 ? `pr=${numbers[0]},merge=${numbers[1]}` : `merge=${numbers[0]}`
    if (own) return added
    // 줄의 stages 는 항목에 stages 가 있을 때만 읽힌다(board-sync.ts)
    write([{ kind: "set", id, fields: { stages: added } }])
    return ""
  }
  // read 를 주면 잠금 안의 그 항목 줄이 읽은 때와 같을 때만 쓴다. 달라졌거나 새로 만들 id 가 그 사이 생겼으면 처음부터 다시 읽는다
  function write(ops: BoardOp[], read?: BoardItem): void {
    const rev = read ? linesRev(read) : null
    const done = writeBoard(
      file,
      rev === null
        ? ops
        : (board) => {
            const now = find(board, String(read!.id))
            return now && linesRev(now) === rev ? ops : { refuse: { kind: "retry-later", message: `읽은 뒤 ${String(read!.id)} 의 줄이 바뀌어 저장하지 않았다. 다시 읽어 판정한다` } }
          },
    )
    if (!done.result.ok && ["retry-later", "exists"].includes(done.result.refusal.kind)) throw new StaleBoardWrite(done.stderr)
    if (done.code !== 0) throw new Error(done.stderr || `보드 명령 종료 코드 ${done.code}`)
    noteRow(done.stdout)
  }
}

// 옛 기본 단계(PR, 머지 두 줄)의 글. 옛 두 줄 항목에 후속 묶음을 더할 때 쓴다
const LEGACY_STEP_TEXT = { pr: "PR", merge: "머지" } as const

// 지시서 「할 일」 절의 맨 앞 번호 줄 글. 들여 쓴 하위 줄과 예시 블록은 읽지 않는다. 굵게 표시와 코드 표시를 떼고
// 첫 문장만 80자 안으로 줄인다(보드 줄 규칙). 절이 없거나 번호 줄이 없으면 빈 목록이다
export function todoSteps(text: string): string[] {
  return [...todoNumbered(text).values()]
}

// 「할 일」 번호 → 보드 단계 글. todoSteps 와 같은 줄을 읽고, worker_done 의 steps= 번호를 단계 글로 옮길 때 쓴다
export function todoNumbered(text: string): Map<number, string> {
  const lines = withoutCode(text.split("\n"))
  const at = lines.findIndex((line) => /^##\s+할 일(?:\s.*)?$/.test(line))
  const steps = new Map<number, string>()
  if (at < 0) return steps
  for (const line of lines.slice(at + 1)) {
    if (/^#{1,2}\s/.test(line)) break
    const match = /^(\d+)[.)]\s+(.+)$/.exec(line)
    if (!match) continue
    const body = match[2]
    const plain = body
      .replaceAll("**", "")
      .replace(/`([^`]*)`/g, "$1")
      .trim()
    const sentence = plain.match(/^.+?[.!?](?=\s|$)/)?.[0] ?? plain
    if (!steps.has(Number(match[1]))) steps.set(Number(match[1]), sentence.length > 80 ? `${sentence.slice(0, 79)}…` : sentence)
  }
  return steps
}

// 번호 단계가 하나 이상이고 모두 끝났는가. 번호 없는 줄(남은 일, 자동 줄)은 보지 않는다
function allStagesDone(item: BoardItem): boolean {
  const steps = (Array.isArray(item.details) ? item.details : []).filter((d) => /^\d+[.)]\s/.test(detailText(d).replace(LEAD_MARK, "")))
  return steps.length > 0 && steps.every((d) => (typeof d === "string" ? /^\s*(?:✓|\[[xX]\])/.test(d) : d.done === true))
}

export type SpecTask = { number: string; title: string | null; line: string }

// 지시서의 업무 연결 줄(`두레이 업무: EXAMPLE-PROJECT/282 「제목」`)에서 읽은 업무 번호와 제목. 줄이 없으면 null 이다.
// pattern 은 board.task_line(lib/board/milestones.ts 의 boardSettings)이고 없으면 DEFAULT_TASK_LINE 이다.
// 이름 붙은 묶음 number 가 번호, title 이 제목이다. 제목 묶음이 없거나 비었으면 title 은 null 이다
export function taskOf(text: string, pattern: RegExp | null = null): SpecTask | null {
  const p = pattern ?? DEFAULT_TASK_LINE
  const match = new RegExp(p.source, p.flags.includes("d") ? p.flags : p.flags + "d").exec(text)
  const groups = match?.groups
  const number = groups?.number?.trim()
  if (!number) return null
  // ^\s* 가 앞 빈 줄을 먹어도 number 묶음이 든 실제 줄을 고른다.
  const at = match?.indices?.groups?.number?.[0] ?? 0
  const start = text.lastIndexOf("\n", at - 1) + 1
  const end = text.indexOf("\n", at)
  return { number, title: groups?.title?.trim() || null, line: text.slice(start, end < 0 ? undefined : end) }
}

export { hasTask }

// 지시서의 업무 연결 줄과 그 번호를 어댑터로 맞춘 task-ref. 설정을 읽지 못하면 맞추지 않은 번호를 그대로 ref 로 두고 stderr 에 알린다. 업무 줄이 없을 때만 ref 가 null 이다
export function taskRefOf(repo: string, text: string): { task: SpecTask | null; adapter: TaskAdapter | null; ref: string | null } {
  const task = taskOf(text, boardSettings(repo).taskLine)
  let adapter: TaskAdapter | null = null
  if (task) {
    try {
      adapter = taskAdapter(repo)
    } catch (e) {
      process.stderr.write(`보드: 설정 board.task 를 읽지 못해 업무 번호를 맞추지 않는다: ${(e as Error).message}\n`)
    }
  }
  return { task, adapter, ref: task ? normalizeRef(adapter, task.number) : null }
}

// 지시서로 붙일 항목을 찾을 질의(core/board-find.ts). spec-lint 의 `보드` 발견과 registerBoard 가 같은 값을 쓴다.
// 브랜치를 주지 않으면 지시서의 `브랜치:` 줄을 쓴다. 기능 폴더의 저장소는 주 checkout 실경로다
export function boardQuery(repo: string, text: string, worktree: string, branch?: string, known?: { ref: string | null; task: SpecTask | null }): BoardQuery {
  const { task, ref } = known ?? taskRefOf(repo, text)
  const root = mainCheckout(repo)
  const path = featureFolderOf(text, root)
  return { worktree, branch: branch ?? branchesOf(text)[0] ?? "", ref, taskNumber: task?.number ?? null, feature: path ? { path, repo: root } : null }
}

// `## 목표` 절의 첫 문장. 목록 기호와 굵게 표시는 뗀다. 절이 없거나 비었으면 null 이다
export function goalSentence(text: string): string | null {
  const body = text.match(/^##\s+목표[^\n]*\n([\s\S]*?)(?=^#{1,2}\s|$(?![\s\S]))/m)?.[1]
  const line = body
    ?.split("\n")
    .map((l) =>
      l
        .replace(/^\s*(?:[-*]|\d+[.)])\s+/, "")
        .replaceAll("**", "")
        .trim(),
    )
    .find(Boolean)
  if (!line) return null
  return line.match(/^.+?[.!?](?=\s|$)/)?.[0] ?? line
}

// 새 보드 항목의 제목. 아래 순서로 처음 있는 것이다. spec-lint 의 제목 경고와 templates/spec-work.md 의 제목 줄이 이 순서를 가리킨다
//   1. 지시서의 `# ` 제목 줄
//   2. `보드 항목 id:` 가 가리키는 기존 항목의 제목. 사용자가 정한 제목이라 업무 번호를 붙이지 않는다
//   3. 업무 연결 줄의 제목
//   4. `## 목표` 절의 첫 문장
//   5. 항목 id
export function specTitle(text: string, opts: { items: BoardItem[]; explicit?: string; task: SpecTask | null; id: string }): string {
  const spec = readSpecFrontmatter(text)
  const heading = spec.format === "frontmatter" ? spec.title : text.match(/^#\s+(.+)$/m)?.[1].trim()
  const existing = opts.explicit ? opts.items.find((row) => row.id === opts.explicit)?.title : undefined
  if (!heading && typeof existing === "string" && existing.trim()) return existing.trim()
  const title = heading || opts.task?.title || goalSentence(text) || opts.id
  return title
}

export type { BoardMatch } from "../../core/merge-readiness.ts"

// 머지한 PR 의 보드 항목. pr 칸에 그 PR 이 든 항목을 먼저 찾고, 없으면 아래 항목을 찾는다. 둘 다 done 항목과 merged-pr 에 이미 그 PR 이 든 항목은 뺀다.
// 이미 처리한 머지 PR 을 다시 연결하지 않기 위해서다.
//   - pr 칸이 비고 branch 가 PR 브랜치이거나 worktree 가 그 워크트리 이름인 항목
//   - worker 줄(구현·후속)의 브랜치나 워크트리가 같고 그 줄의 pr 이 빈 항목. 대표가 후속 줄로 바뀌어도 앞 줄의 PR 을 찾는다(PR 묶음, core/milestones.ts)
// 어느 쪽도 없거나 보드를 읽지 못하면 null 이다. 둘 이상이면 ids 에 모두 담는다
// PR 번호와 브랜치 이름은 저장소마다 겹치므로 repo(그 PR 의 저장소)의 항목과 줄만 본다(itemsOfRepo, withoutForeignRows)
export function findBoardItems(file: string, pr: string, branch: string, worktree: string | null, repo: string): BoardMatch | null {
  let items: BoardItem[]
  try {
    items = readBoard(file)
  } catch {
    return null
  }
  return matchBoardItems(withoutForeignRows(repo, file, itemsOfRepo(repo, file, items), branch, worktree), pr, branch, worktree)
}

// board.ts item 과 같은 꼴(저장소의 itemObject)의 항목. 보드를 읽지 못하거나 항목이 없으면 null 이다
export function boardItemObject(file: string, id: string): Record<string, unknown> | null {
  try {
    const item = readStoreBoard(file).items.find((row) => row.id === id)
    return item ? itemObject(item) : null
  } catch {
    return null
  }
}

const lines = (value: unknown): BoardDetail[] => (Array.isArray(value) ? value : value ? String(value).split("\n") : [])
// 옛 문자열 줄은 앞에 완료 표시(✓)가 붙어 있어 떼고 본다
const plain = (d: BoardDetail) => detailText(d).replace(LEAD_MARK, "")

// ---- 끝난 항목 다시 열기. 맥의 띄우기와 클라우드 시작(lib/cloud/board.ts)이 함께 쓴다 ----

// 지시서가 id 로 고른 끝난 항목이거나, 앞 PR 이 머지돼 단계가 모두 끝난 채 남은 항목에 새 브랜치로 이어 붙일 때 다시 연다
export function needsReopen(item: BoardItem, explicit: boolean, branch: string): boolean {
  const nextPr = item.status !== "done" && !!branch && item.branch !== branch && prNumbers(item["merged-pr"]).size > 0 && allStagesDone(item)
  return (explicit && item.status === "done") || nextPr
}

function nextStepNumber(item: BoardItem): number {
  return Math.max(0, ...[...lines(item.details), ...lines(item.next)].map(plain).map((text) => Number(/^(\d+)[.)]?\s/.exec(text)?.[1] ?? 0))) + 1
}

// 지난 단계를 끝난 줄로 남기고 새 단계를 그 번호 다음부터 붙인다.
// progress 칸에 옛 값(3/3)이 남아 있으면 단계 수보다 앞서 진행률이 100% 로 남아 지운다.
// 제목은 사용자가 정한 마일스톤이라 이어 띄운 지시서의 머리줄로 바꾸지 않는다
export function reopened(item: BoardItem, steps: MilestoneStep[]): { fields: Fields; detail: string[] } {
  const old = lines(item.details)
    .map(plain)
    .filter((text) => !text.startsWith(NOTE) && !text.startsWith(INTERIM))
    .map((text) => ({ text, done: true }))
  const added = milestoneLines(steps, nextStepNumber(item))
  const fields: Fields = { progress: "auto", stages: stagesText(added.stages) }
  const merged = [...prNumbers(item.pr)]
  if (merged.length) Object.assign(fields, { pr: "", "merged-pr": [...new Set([...merged, ...prNumbers(item["merged-pr"])])].join(", ") })
  return { fields, detail: detailLines([...old, ...added.details]) }
}

// 지시서에 `## 보드 단계` 가 없을 때의 단계. 띄우기, 인계, 요청이 같은 값을 쓴다
export function defaultSteps(repo: string): MilestoneStep[] {
  return boardSettings(repo).steps ?? [...DEFAULT_STEPS]
}

// 새 항목에 넣을 기본 단계 줄과 stages. 설정을 읽지 못하면 알리고 null 이다. 항목 만들기는 멈추지 않는다
export function defaultMilestones(repo: string): { details: string[]; stages: string } | null {
  try {
    const made = milestoneLines(defaultSteps(repo))
    return { details: made.details, stages: stagesText(made.stages) }
  } catch (e) {
    process.stderr.write(`보드: 기본 단계를 넣지 못했다: ${(e as Error).message}\n`)
    return null
  }
}

// 단계가 하나도 없는 항목(단계 줄, PR 줄, 진행률 모두 없음)에 기본 단계를 넣는다. 있으면 바꾸지 않는다
export function seedDefaultSteps(repo: string, file: string, id: string): void {
  const bare = (items: Record<string, unknown>[]) => {
    const item = items.find((row) => row.id === id)
    return !item || item.status === "done" || item.progress || prRowsOf(item).length > 0 || itemSteps(item).length > 0 ? null : item
  }
  if (!bare(readBoard(file) as Record<string, unknown>[])) return
  const seed = defaultMilestones(repo)
  if (!seed) return
  // 줄을 통째로 저장하므로, 읽은 뒤 다른 명령이 더한 줄이 지워지지 않게 잠금 안에서 받은 항목으로 다시 정한다
  const done = writeBoard(file, (fresh) => {
    const item = bare(fresh.items)
    if (!item) return []
    const had = Array.isArray(item.details)
      ? (item.details as BoardDetail[])
      : String(item.details || "")
          .split("\n")
          .filter(Boolean)
    return [{ kind: "set", id, fields: seed.stages ? { stages: seed.stages } : {}, detail: detailLines([...had, ...seed.details]) }]
  })
  if (done.code !== 0) process.stderr.write(`보드: 기본 단계를 넣지 못했다: ${done.stderr.trim()}\n`)
}

// 인계나 요청을 받아 만든 항목인가
function receivedFromElsewhere(item: BoardItem): boolean {
  if (item["request-from"]) return true
  return Array.isArray(item.details) && item.details.some((line) => /^(인계 받음\(|보낸 곳: )/.test(detailText(line)))
}

// 항목의 단계가 기본 단계 그대로이고 끝낸 것이 없으면 그 기본 단계를 돌려준다. 사람이 고치거나 더했거나 끝냈으면 null 이다
export function untouchedDefaultSteps(repo: string, item: BoardItem): { details: string[]; stages: string } | null {
  const seed = defaultMilestones(repo)
  if (!seed || (item.stages ?? "") !== seed.stages) return null
  const steps = itemSteps(item as Record<string, unknown>)
  const same = steps.length === seed.details.length && steps.every((step, i) => !step.done && step.text === seed.details[i])
  const extra = (Array.isArray(item.next) ? item.next : []).some((line) => /^\d+[.)]?\s/.test(detailText(line)))
  return same && !extra ? seed : null
}

// 항목의 단계 목록(저장소의 stepsOf). 보드를 읽지 못하거나 항목이 없으면 null 이다
export function boardSteps(id: string, file: string): BoardStep[] | null {
  try {
    const item = readStoreBoard(file).items.find((row) => row.id === id)
    return item ? stepsOf(item).steps : null
  } catch {
    return null
  }
}

// PR 제목의 업무 번호를 설정 규칙으로 읽고 어댑터의 번호 꼴로 맞춘다. 규칙이나 설정을 읽지 못하면 null 이다.
// extractTaskNumber 는 마지막 PR 판정의 기존 영문 번호 계약을 유지한다.
// 보드 번호는 한글 프로젝트도 받아야 하므로 별도로 검사한다(docs/features/board/board-task-link/design.md 의 DECISION5).
// 보드 연결 기능 때문에 마지막 PR 판정의 허용 문자를 넓히지 않는다.
export function prTaskRef(repo: string, title: string): string | null {
  try {
    const finish = rawSection(loadConfig(repo), "finish")
    const ref = rulesFrom(finish, repo).taskPattern?.exec(title)?.[1]
    return ref && /^[\p{L}\p{N}._/-]+$/u.test(ref) ? normalizeRef(taskAdapter(repo), ref) : null
  } catch {
    return null
  }
}

// pr 칸이 빈 항목을 브랜치로 찾아 그 PR 번호로 채운다. 채운 항목 id 를 내고, 찾지 못했거나 pr 칸에 이미 든 항목이거나
// 둘 이상이면 null 이다. 그 PR 을 제외한 항목(orch board ignore)도 채우지 않고 null 이다. 보드 명령이 실패하면 Error 다
// ref 를 주면 업무 번호도 빈 칸일 때만 함께 채운다. repo 는 그 PR 의 저장소다
export function linkBoardPr(repo: string, file: string, number: string, branch: string, ref?: string | null): string | null {
  const found = findBoardItems(file, number, branch, null, repo)
  if (!found || found.by !== "branch" || found.ids.length !== 1) return null
  const id = found.ids[0]
  if (ignoredPrs(repo, { id }).has(number)) return null
  const worktree = found.rows?.[id]
  // worker 줄로 찾았으면 줄의 pr 과 항목 pr 칸을 worker-link 하나로 함께 쓴다. 업무 번호 채우기도 같은 트랜잭션이라 둘 중 하나만 저장되지 않는다
  const ops: BoardOp[] =
    worktree === undefined
      ? [{ kind: "set", id, fields: { pr: number, ...(ref ? { "task-ref": ref } : {}) }, fill: ref ? true : undefined }]
      : [{ kind: "worker-link", id, worktree, pr: number }, ...(ref ? [{ kind: "set", id, fields: { "task-ref": ref }, fill: true } as BoardOp] : [])]
  const done = writeBoard(file, ops)
  if (done.code !== 0) throw new Error(done.stderr.trim() || `보드 명령 종료 코드 ${done.code}`)
  return id
}

// 항목의 단계 목록. board.ts steps 와 같은 판정(저장소의 stepsOf)을 프로세스 없이 부른다.
// orch 의 readBoard 는 줄을 정규화하지 않으므로 사본을 정규화해 넘긴다. 항목은 바꾸지 않는다
export function itemSteps(item: Record<string, unknown>): BoardStep[] {
  const copy = structuredClone(item) as Item
  normalizeItem(copy)
  return stepsOf(copy).steps
}

// 사건 꼬리표가 붙은 단계. 꼬리표 후보가 없는 항목은 단계를 세지 않는다
export function taggedItemSteps(item: Record<string, unknown>): BoardStep[] {
  return hasEventTags(item) ? itemSteps(item).filter((step) => parseEventTag(step.text)) : []
}

// 사건 꼬리표가 붙은 단계를 보드 파일에서 읽는다. 꼬리표 후보가 없는 항목은 읽지 않는다
export function taggedBoardSteps(id: string, file: string, item: Record<string, unknown>): BoardStep[] | null {
  if (!hasEventTags(item)) return []
  const steps = boardSteps(id, file)
  return steps === null ? null : steps.filter((step) => parseEventTag(step.text))
}

export function hasEventTags(item: Record<string, unknown>): boolean {
  const candidates = ["details", "next"].flatMap((key) => (Array.isArray(item[key]) ? (item[key] as BoardDetail[]) : String(item[key] || "").split("\n")))
  return candidates.some((line) => parseEventTag(detailText(line)))
}

export { INTERIM, prNumbers, NOTE, detailText, detailLines, noteLine, withNote, prSteps } from "../../core/board.ts"
export { linesRev }
export { GET_FIELDS, itemTitle } from "../../../../../modules/work-board/item.ts"
export type { BoardItem, BoardDetail, BoardStep } from "../../core/board.ts"
