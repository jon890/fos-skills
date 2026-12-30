// 보드 동기화(board-sync.ts)가 항목의 PR 로 이번에 할 일을 고르는 규칙이다. 보드 조사(board-audit.ts)가 같은 규칙으로 동기화의 차례가 남았는지 본다.
// 보드를 고치지 않고 GitHub 를 부르지 않는다. PR 목록과 상태는 부르는 쪽이 준다. 규칙의 뜻은 board-sync.ts 머리 주석이 갖는다.
//
//   잇기      linkBase, rowTargets, baseTarget 이 PR 을 찾을 브랜치를, prToLink 가 그 브랜치의 PR 가운데 이을 것을 정한다
//   반영      prToReflect 가 연결된 PR 가운데 이번에 볼 하나를, followUpPrs 가 꼬리표를 다 끝낸 항목의 후속 PR 을 정한다
//   사건      tagReached 가 줄 끝 꼬리표의 사건이 일어났는지, openPrOps 가 열린 PR 이 끝낼 [pr] 단계를 정한다
//   차례      syncTurn 은 위 규칙을 모아 동기화가 어느 머지를 반영하는지(merge), 상태를 정하지 않고 넘어갈지(hold)를 낸다. 조사만 쓴다
import { blocksCodexPr } from "../lib/cloud/records.ts"
import { join } from "node:path"
import type { BoardOp } from "../../../../modules/work-board/ops.ts"
import { hasPrRows } from "../../../../modules/work-board/pr-rows.ts"
import { boardWorkerRows, type WorkerRow } from "../core/board-workers.ts"
import { absorbedIds, detailLines, mergeTagsComplete, NOTE, reflectedPrs, type BoardItem, type BoardStep } from "../core/board.ts"
import { isFeatureItem } from "../core/feature-stages.ts"
import { mergeStageHold } from "../core/merge-stage.ts"
import { itemSteps, prNumbers, taggedItemSteps } from "../lib/board/board.ts"
import { advanceOps, mergedOps } from "../lib/board/board-ops.ts"
import { eventReferences } from "../lib/board/board-unmatched.ts"
import { hasFeaturePr, rowUnpicked } from "../lib/board/feature-advance.ts"
import { eventKinds, hasPrGroup, prStages, stagesOf, type BoardSettings } from "../lib/board/milestones.ts"
import { isStageRow, otherJobPr } from "../lib/cloud/board.ts"
import type { CloudRecord } from "../lib/cloud/records.ts"
import { pathOf } from "../lib/paths.ts"
import { taskNumberOf, type LastPrRules } from "../lib/pr/last-pr.ts"
import { pidFileAlive } from "../lib/process.ts"
import { currentBranch, linkedPrs, type ActivityRepo } from "./board-activity.ts"

type LinkRepo = Pick<ActivityRepo, "branches" | "foreign">
// PR 을 찾을 자리. row 가 있으면 그 worker 줄에도 건다. keepBranch 면 항목의 branch 칸도 이 브랜치로 적는다
export type LinkTarget = { branch: string; row: WorkerRow | undefined; keepBranch: boolean }

// 항목 전체의 PR 을 찾을 줄과 브랜치. 단계 묶음이 없는 가장 최근 구현·후속 줄이고, 그런 줄이 없으면 대표 브랜치다.
// 묶음이 있는 줄이나 다른 저장소의 구현·후속 줄만 있으면 빈 글이다
export function linkBase(repo: LinkRepo, item: Record<string, unknown>): { row: WorkerRow | undefined; branch: string } {
  const rows = boardWorkerRows(item)
  const work = (row: WorkerRow): boolean => row.role === "follow" || row.role === "impl"
  const row = rows
    .filter((one) => !repo.foreign(one) && work(one) && !one.stages && !one["feature-steps"] && !one["feature-report"])
    .sort((a, b) => String(a.at ?? "").localeCompare(String(b.at ?? "")))
    .at(-1)
  if (row) return { row, branch: currentBranch(repo, row) }
  const taken = rows.some((one) => one.stages || one["feature-steps"] || one["feature-report"] || (work(one) && repo.foreign(one)))
  return { row, branch: taken ? "" : currentBranch(repo, item) }
}

// 단계 묶음이 있는 후속 줄은 줄의 브랜치로 자기 PR 을 잇는다. 이미 PR 이 있는 줄은 뺀다
export function rowTargets(repo: LinkRepo, item: Record<string, unknown>): LinkTarget[] {
  if (!stagesOf(item) && !isFeatureItem(item)) return []
  return boardWorkerRows(item)
    .filter((row) => !repo.foreign(row) && (row.stages || row["feature-steps"] || row["pr-row"]) && !row["feature-report"] && (row.role === "follow" || row.role === "impl") && !prNumbers(row.pr).size)
    .flatMap((row) => {
      const branch = currentBranch(repo, row)
      return branch ? [{ branch, row, keepBranch: false }] : []
    })
}

// 항목 전체의 PR 은 pr 칸에 묶음 없는 PR 이 하나도 없을 때 잇는다. rowTargets 로 이은 뒤의 항목으로 부른다
export function baseTarget(repo: LinkRepo, item: Record<string, unknown>, skipPrs: ReadonlySet<string>): LinkTarget | null {
  if (linkedPrs(item, skipPrs).some((one) => !hasPrGroup(item, one) && !hasFeaturePr(item, one))) return null
  const { row, branch } = linkBase(repo, item)
  return branch ? { branch, row, keepBranch: branch === currentBranch(repo, item) } : null
}

type LinkInput<P> = {
  // 그 브랜치에서 올린 열린 PR
  opened: P[]
  // 그 브랜치의 가장 최근 머지 PR. 열린 PR 이 없을 때만 부른다
  merged: () => P | undefined
  skipPrs: ReadonlySet<string>
  ignored: ReadonlySet<string>
  // 클라우드 작업의 기록. null 이면 읽지 못한 것이고 그 작업의 줄에는 잇지 않는다
  jobs: () => CloudRecord[] | null
  mayHaveCodexJobs?: () => boolean
}

// 그 자리에 이을 PR. 없으면 undefined 다.
// 목록이 낡으면 이미 반영했거나 되돌린 PR 도 열린 것으로 나온다. 그 PR 과 항목에서 제외한 PR 은 다시 잇지 않고, 더 옛 머지도 찾지 않는다.
// 항목 pr 칸에 이미 있는 번호라도 기능 단계를 맡은 줄과, PR 줄을 맡았는데 아직 이 PR 이 없는 worker 줄에는 걸어야 한다. 빠지면 머지돼도 그 단계나 줄이 끝나지 않는다
export function prToLink<P extends { number: number }>(
  item: Record<string, unknown>,
  { branch, row }: LinkTarget,
  { opened, merged, skipPrs, ignored, jobs, mayHaveCodexJobs }: LinkInput<P>,
): P | undefined {
  const reflected = reflectedPrs(item)
  const settled = (pr: P): boolean => reflected.has(String(pr.number)) || ignored.has(String(pr.number))
  const latest = opened.length === 0 ? merged() : undefined
  const found = opened.length > 0 ? opened.find((pr) => !settled(pr)) : latest && !settled(latest) ? latest : undefined
  if (!found) return undefined
  const number = String(found.number)
  const records = jobs()
  if (!records && mayHaveCodexJobs?.() !== false) return undefined
  if (records?.some((r) => blocksCodexPr(r, branch, found.number))) return undefined
  if (linkedPrs(item, skipPrs).includes(number) && !row?.["feature-steps"] && !(row?.["pr-row"] && !prNumbers(row.pr).has(number))) return undefined
  // 클라우드 작업의 줄이면 그 작업의 PR 이 아닌 것을 걸지 않는다
  if (row && isStageRow(row)) {
    if (!records || otherJobPr(records, [String(item.id), ...absorbedIds(item)], row, branch, found.number)) return undefined
  }
  return found
}

type StateFor = (pr: string) => string | null
export type ReflectChoice = {
  // 마일스톤, 기능, 합친 항목이 번호 순으로 모두 보는 PR 과 그 상태. 그 밖의 항목은 비어 있고 num 하나만 본다
  numbers: string[]
  states: Map<string, string | null>
  // numbers 가운데 머지됐고 아직 반영하지 않은 PR
  pending: string[]
  num: string
  state: string | null
}

// 이번에 볼 PR 하나. 머지됐고 아직 반영하지 않은 가장 작은 번호, 없으면 이미 반영한 마지막 PR(배포 대기), 없으면 첫 PR 이다.
// 반영한 PR 이 여럿이면 merged-pr 칸에 마지막으로 적힌 것이다. 번호가 작은 앞 PR 의 배포로 닫지 않는다.
// 그 밖의 항목은 머지 없이 닫힌 PR 을 건너뛴 첫 PR 을 본다. 닫힌 PR 이 앞에 있어도 뒤 PR 의 상태를 놓치지 않는다.
// reflectable 은 pending 가운데 먼저 고를 PR 이다. 주지 않으면 모두다
export function prToReflect(item: Record<string, unknown>, own: readonly string[], stateFor: StateFor, reflectable: (pending: string[]) => string[] = (pending) => pending): ReflectChoice {
  const all = stagesOf(item) || isFeatureItem(item) || absorbedIds(item).length > 0
  const numbers = all ? [...own].sort((a, b) => Number(a) - Number(b)) : []
  const states = new Map(numbers.map((one) => [one, stateFor(one)] as const))
  if (numbers.length === 0) {
    const num = own.find((one) => stateFor(one) !== "CLOSED") ?? own[0] ?? ""
    return { numbers, states, pending: [], num, state: stateFor(num) }
  }
  const reflected = reflectedPrs(item)
  const merged = (one: string): boolean => states.get(one) === "MERGED"
  const pending = numbers.filter((one) => !reflected.has(one) && merged(one))
  const num =
    reflectable(pending)[0] ??
    pending[0] ??
    [...prNumbers(item["merged-pr"])].reverse().find((one) => numbers.includes(one) && merged(one)) ??
    numbers.find((one) => reflected.has(one) && merged(one)) ??
    numbers[0]
  return { numbers, states, pending, num, state: states.get(num) ?? null }
}

// 머지 꼬리표를 다 끝낸 항목이 꼬리표 없이 이은 후속 PR. isFollowUp 은 그런 PR 인지, pending 은 pr 칸에 남은 것이다. 볼 때가 아니면 null 이다
export function followUpPrs(item: Record<string, unknown>, skip: ReadonlySet<string>, ignored: ReadonlySet<string>): { pending: string[]; isFollowUp: (pr: string) => boolean } | null {
  // 제외한 PR 의 끝나지 않은 꼬리표는 후속 PR 의 반영을 붙잡지 않는다
  const references = eventReferences(taggedItemSteps(item)).filter((one) => one.done || !ignored.has(one.pr))
  if (isFeatureItem(item) || !mergeTagsComplete(references)) return null
  const reflected = reflectedPrs(item)
  const related = new Set(references.map((step) => step.pr))
  const isFollowUp = (pr: string): boolean => !skip.has(pr) && !reflected.has(pr) && !related.has(pr) && !ignored.has(pr)
  return { pending: [...prNumbers(item.pr)].filter(isFollowUp), isFollowUp }
}

// 줄 끝 꼬리표의 사건이 PR 상태만으로 일어났다고 볼 수 있는지. 머지 없이 닫힌 PR 은 pr 사건도 일어난 것이 아니다. deploy 는 배포까지 봐야 하고 release 는 board-release.ts 가 끝낸다
export function tagReached(event: string, state: string | null): boolean {
  return event === "pr" ? state === "OPEN" || state === "MERGED" : event === "merge" && state === "MERGED"
}

// 열린 PR 이 끝낼 [pr] 단계. 마일스톤 항목만 있다
export function openPrOps(id: string, item: Record<string, unknown>, steps: BoardStep[], pr: string, doneAfter: BoardSettings["doneAfter"] | null): BoardOp[] {
  const stages = prStages(item, pr)
  return stagesOf(item) && stages ? advanceOps(id, steps, stages, "pr", { last: false, doneAfter, kinds: eventKinds(item) }).ops : []
}

// 그 PR 의 마무리(finish-pr)가 돌고 있는지. 돌면 머지를 반영하지 않고 마무리에 맡긴다
export function finishRunning(repo: string, pr: string): boolean {
  return pidFileAlive(join(pathOf("queue", repo), `finish-${pr}.pid`))
}

// 업무 번호로 마지막 PR 인지 판정할 수 있는지. 제목을 봐야 알면 maybe 다. 판정 규칙은 lib/pr/last-pr.ts 의 judgeLastPr 가 갖는다. rules 가 null 이면 규칙을 읽지 못한 것이다
function judgeable(rules: LastPrRules | null, pr: string, branch: string, taskRef: unknown): "yes" | "maybe" | "no" {
  if (!rules?.taskPattern || (rules.specsDir && !rules.specTaskPattern)) return "no"
  return taskNumberOf({ number: pr, title: "", branch, taskRef: typeof taskRef === "string" ? taskRef : null }, rules.taskPattern) ? "yes" : "maybe"
}

// 연결된 머지 하나를 동기화가 반영하는지. maybe 는 PR 의 제목이나 파일, 설계를 읽어야 아는 것이다
export type MergeTurn = {
  pr: string
  reflects: "yes" | "maybe" | "no"
  // 반영하지 않거나 모르는 까닭. unlinked 어느 PR 줄에도 걸리지 않았다, unpicked 걸 PR 줄의 근거가 없다, feature 기능 단계를 읽어야 한다,
  // unjudged 마지막 PR 인지 모른다, tagged 꼬리표가 있는 기능 항목인데 어느 worker 줄에도 걸리지 않았다,
  // blocked 앞 번호의 tagged 를 풀어야 차례가 온다, linking 동기화가 이번에 worker 줄에 연결한다
  why: "unlinked" | "unpicked" | "feature" | "unjudged" | "tagged" | "blocked" | "linking" | null
  // 이 머지가 끝낼 마일스톤 단계의 번호. unjudged 만 채운다
  steps: number[]
}
// merge 는 연결된 머지를 볼 차례다. settles 면 그 머지를 두고 상태를 정한다
export type SyncTurn = { kind: "merge"; merges: MergeTurn[]; settles: boolean } | { kind: "hold" } | null
type TurnInput = {
  skipPrs: ReadonlySet<string>
  ignored: ReadonlySet<string>
  stateFor: StateFor
  branchFor: (pr: string) => string
  // 다른 곳이 그 머지를 맡았는지(다른 저장소에 보낸 요청의 항목, 도는 마무리)
  held: (pr: string) => boolean
  rules: LastPrRules | null
  doneAfter: BoardSettings["doneAfter"] | null
  // 동기화가 이번에 기능 단계나 PR 줄을 맡은 worker 줄에 연결할 PR
  linking: ReadonlySet<string>
  // 동기화가 머지와 상관없이 먼저 끝낼 단계(일어난 사건의 꼬리표). 지난 시각 대기는 표시만 떼므로 여기 들지 않는다
  ending: ReadonlySet<number>
  steps?: BoardStep[]
}

// 연결된 PR 을 보고 동기화가 이번에 할 일. hold 는 반영하지 않고 상태와 대기 표시도 정하지 않는다. null 이면 상태를 정한다.
// 이미 반영한 번호도 다시 반영할 수 있다. 마일스톤과 기능이 아닌 항목은 pr 칸에 남은 머지 PR 을 merged-pr 과 견주지 않는다
export function syncTurn(item: BoardItem, { skipPrs, ignored, stateFor, branchFor, held, rules, doneAfter, linking, ending, steps = itemSteps(item) }: TurnInput): SyncTurn {
  const feature = isFeatureItem(item)
  const tagged = taggedItemSteps(item).length > 0
  const sure = (pr: string): MergeTurn => ({ pr, reflects: "yes", why: null, steps: [] })
  if (!feature && tagged) {
    const prs = (followUpPrs(item, new Set(), ignored)?.pending ?? []).filter((pr) => stateFor(pr) === "MERGED" && !held(pr))
    return prs.length > 0 ? { kind: "merge", merges: prs.map(sure), settles: false } : null
  }
  const own = linkedPrs(item, skipPrs)
  const reflected = reflectedPrs(item)
  const unlinked = (pr: string): boolean => hasPrRows(item) && !hasFeaturePr(item, pr) && !linking.has(pr)
  // 바뀐 파일을 읽지 않으므로 걸린 단계와 어긋난 PR 도 여기 든다. 그래서 반영하지 않는다고 단정하지 않는다
  const unpicked = (pr: string): boolean => hasPrRows(item) && rowUnpicked(item, steps, pr) && mergeStageHold(item, steps, pr, () => null) === null
  const { numbers, states, pending, num, state } = prToReflect(item, own, stateFor, (prs) => prs.filter((pr) => !unlinked(pr) && !unpicked(pr)))
  if (numbers.length > 1 && [...states.values()].includes(null)) return { kind: "hold" }
  if (state !== "MERGED") return null
  if (held(num)) return { kind: "hold" }
  if (reflected.has(num)) {
    if (feature) return { kind: "hold" }
    if (stagesOf(item)) return null
  }
  const turnOf = (pr: string): MergeTurn => {
    if (linking.has(pr)) return { pr, reflects: "maybe", why: "linking", steps: [] }
    if (unlinked(pr)) return { pr, reflects: "no", why: "unlinked", steps: [] }
    if (unpicked(pr)) return { pr, reflects: "maybe", why: "unpicked", steps: [] }
    if (hasFeaturePr(item, pr)) return { pr, reflects: "maybe", why: "feature", steps: [] }
    const stages = prStages(item, pr)
    if (!stagesOf(item) || !stages) return tagged ? { pr, reflects: "no", why: "tagged", steps: [] } : sure(pr)
    // 다른 PR 이 남았거나 합친 항목이면 마지막 PR 인지 보지 않고 반영한다
    if (absorbedIds(item).length > 0 || own.some((one) => one !== pr && !reflected.has(one) && stateFor(one) !== "CLOSED")) return sure(pr)
    const known = judgeable(rules, pr, branchFor(pr), item["task-ref"])
    if (known === "yes") return sure(pr)
    // 판정하지 못한 머지는 모든 단계가 끝날 때만 반영한다(lib/pr/last-pr.ts 의 closeUnjudged). 배포와 worker 는 읽지 않으므로 끝날 수 있으면 maybe 다
    const opts = { doneAfter, note: null, kinds: eventKinds(item) }
    const closing = (reached: "merge" | "deploy", last: boolean) => {
      const left = last ? steps.map((step) => (ending.has(step.number) ? { ...step, done: true } : step)) : steps
      const got = mergedOps(item, left, stages, pr, reached, { ...opts, last })
      return { done: got.done, steps: got.ops.flatMap((op) => (op.kind === "step" ? [Number(op.number)] : [])) }
    }
    const most = closing("deploy", true)
    const noted = detailLines(item.details as Parameters<typeof detailLines>[0]).some((line) => line.replace(/^✓\s*/, "").startsWith(NOTE))
    const closes = rules !== null && !noted && most.done && steps.every((step) => step.done || ending.has(step.number) || most.steps.includes(step.number))
    return { pr, reflects: known === "maybe" || closes ? "maybe" : "no", why: "unjudged", steps: closing("merge", false).steps }
  }
  // 한 번에 가장 앞 번호의 머지 하나만 본다. 그 머지를 반영하지 못하면 뒤 머지의 차례가 오지 않는다
  const turns = (pending.length > 0 ? pending : [num]).map(turnOf)
  const stuck = turns.findIndex(({ why }) => why === "tagged")
  const merges = turns.map((turn, i): MergeTurn => (stuck >= 0 && i > stuck && turn.why !== "tagged" ? { pr: turn.pr, reflects: "no", why: "blocked", steps: [] } : turn))
  return { kind: "merge", merges, settles: stuck === 0 }
}
