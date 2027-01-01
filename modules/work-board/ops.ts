// 보드 동작의 타입과 적용. 메모리의 보드에 동작 하나를 적용하고 결과 값, 경고 값, 거절 값을 돌려준다.
// 파일, 잠금, 출력을 모른다. 파일을 읽고 잠금 안에서 저장하는 일은 store.ts 가, 글과 종료 코드는 extensions/work-board/bin/board.ts 가 맡는다.
// 설계: docs/features/board/board-store/design.md 「인터페이스와 데이터」, ADR-044.
//
// 계약:
//   applyOp 는 거절해도 받은 메모리 보드를 되돌리지 않는다. 거절된 보드는 부른 쪽(저장소)이 버린다.
//   거절 종류(RefusalKind)는 호출부가 갈래를 나누는 닫힌 목록이다. message 는 사람에게 보이는 글일 뿐 계약이 아니다.
//   경고는 생긴 차례대로 warnings 에 담는다. 경고 뒤 거절하는 동작은 거절 결과에도 그때까지의 경고를 담는다.
//   지문(guard)은 CLI 만 채우고 각 동작 안에서 검사한다. 계획 함수로 앞당기면 머지된 PR 이나 없는 항목의 결과가 바뀐다(설계 DECISION7).
//   --pr-rows, --links, --facts 는 글이면 그 자리에서 JSON 으로 해석하고, 해석한 값이면 꼴만 본다.

import { createHash } from "node:crypto"
import { isDeepStrictEqual } from "node:util"
import { FIELDS, GET_FIELDS, LEAD_MARK, adoptsAskStage, stepSource, fieldText, itemTitle, linesRev, normalizeLine, normalizeLines, prRowsRev } from "./item.ts"
import {
  OPEN_ORDER,
  addRowPr,
  applyTable,
  detachRowPr,
  handLineRow,
  hasPrRows,
  hiddenStageLine,
  laterStage,
  mergeRowPr,
  moveRowPr,
  pickRow,
  prRowsOf,
  rowCore,
  rowLabel,
  rowMerged,
  rowText,
  rowsItemDone,
  rowsOfPr,
  rowsProgress,
  samePr,
  setWorkerRow,
  settleRows,
  stagePart,
  unpickedText,
  type MergedTablePr,
  type RowMove,
  type TableRow,
} from "./pr-rows.ts"
import { isBoardPriority } from "./priority.ts"
import type { AutoRecord, Board, DeclineMarker, Item, Line, Nested, PrRow, StepCheck, Worker } from "./board.schema.ts"
import { NOTE, absorbedIds, prNumbers, reflectedPrs } from "../../skills/orch/scripts/core/board.ts"
import { mergedList, prStages } from "../../skills/orch/scripts/core/milestones.ts"
import { withoutEvidence } from "../../skills/orch/scripts/core/evidence.ts"
import { onlyBasisChanged } from "../../skills/orch/scripts/core/wait-basis.ts"
import { boardWorkerRows } from "../../skills/orch/scripts/core/board-workers.ts"
import { featureStageLineHead, featureStageOfLine, nextStageLine, openFeatureStageLine, sameFeatureStage } from "../../skills/orch/scripts/core/feature-stages.ts"
import { STEP, parseEventTag, stageTag, withEventTag } from "./event-tags.ts"
import { withStepMark, parseStepMark } from "./step-marks.ts"
import { lineProblem, waitConditionProblem } from "./line-rules.ts"

export { stepSource, type Line }
// 보드 파일의 형식은 board.schema.ts 가 정한다. 이 파일의 이름으로 불러 쓰던 곳을 위해 다시 내보낸다
export { normalizeItem } from "./board.schema.ts"
export type { Board, Item, StepCheck } from "./board.schema.ts"

// === 동작, 결과, 거절, 경고의 꼴 ===
export type RefusalKind = "no-item" | "exists" | "condition" | "line-rule" | "needs-status" | "needs-progress" | "invalid" | "stale" | "retry-later" | "busy" | "lost" | "conflict"
export type WarningKind = "hand-line" | "progress-dropped" | "stage-text" | "missing-event" | "progress-ahead" | "stages-tag" | "backup"
// at 은 트랜잭션 안에서 거절되거나 경고를 낸 동작의 순번(0부터)이다
export type Refusal = { kind: RefusalKind; message: string; at?: number }
export type Warning = { kind: WarningKind; message: string; at?: number }
type Warn = (kind: WarningKind, message: string) => void
// PR 줄이 모두 머지된 항목을 닫을지에 대한 부른 쪽의 판정. PR 과 worker 의 지금 상태를 조회한 쪽이 준다. 없으면 항목의 칸만 보고 정한다(settleStatus)
export type Settle = "done" | "doing"

export type Field = (typeof FIELDS)[number]
export type Fields = Partial<Record<Field, string>>
// 자동 반영 표시(--auto, --auto-extend). 동작마다 직전 모습을 남기고 기록한다(설계 DECISION8)
export type AutoFlag = { kind: "merge" | "link" | "check" | string; pr: string; extend: boolean }
// 지문. rev 는 줄(linesRev), prRev 는 PR 줄(prRowsRev), design 은 적용한 설계 커밋이다
export type Guard = { rev?: string; prRev?: string; design?: string }
type Common = { id: string; auto?: AutoFlag }
// 번호는 CLI 가 준 글도 받는다. 지금처럼 동작 안에서 숫자 꼴을 검사해 거절한다
type Num = number | string

export type BoardOp =
  | (Common & {
      kind: "set"
      status?: string
      fields?: Fields
      priority?: string
      detail?: string[]
      next?: string[]
      exact?: boolean
      createOnly?: boolean
      fill?: boolean
      ifTaskRef?: string
      guard?: Pick<Guard, "rev">
    })
  | (Common & { kind: "detail-edit"; number: Num; text: string })
  | (Common & { kind: "detail-add"; text: string })
  | (Common & { kind: "step"; number: Num; undo?: boolean; exact?: boolean })
  | (Common & { kind: "mark"; number: Num; undo?: boolean })
  | (Common & {
      kind: "approval-decline"
      approvalId: string
      version: number
      closedAt: string
      itemFingerprint: string
      step: number | null
      stepText: string | null
      closeItem: boolean
      retainMs: number
    })
  | (Common & { kind: "del"; exact?: boolean; ifHandoff?: string })
  | { kind: "del-done"; id?: string; all?: boolean; except?: string[]; auto?: undefined }
  // 항목을 통째로 바꾼다. 보드의 항목이 from 의 사본과 같을 때만 to 로 바꾸고, to 에 없는 from 의 항목은 지운다. at 은 없던 항목을 넣을 자리다.
  // stepAt 은 비교하지 않는다. loose 면 동기화가 비운 worktree 도 같은 것으로 본다(orch board tidy 의 합치기, 닫기, 되돌리기)
  | { kind: "swap"; from: Item[]; to: { item: Item; at?: number }[]; loose?: boolean; id?: undefined; auto?: undefined }
  | { kind: "clear-done"; id?: string; all?: boolean; except?: string[]; auto?: undefined }
  | (Common & { kind: "step-edit"; number: Num; text: string; event?: string })
  | (Common & { kind: "step-add"; text: string; event?: string })
  | (Common & { kind: "step-mark"; number: Num; mark: "auto" | "ask" | "wait" | "plain"; condition?: string })
  | (Common & { kind: "undo" })
  | (Common & { kind: "step-check"; number: Num; clear?: boolean; run?: string; expect?: string; pr?: string })
  | (Common & {
      kind: "worker-add"
      role: string
      fields: Fields & { worktree: string }
      dispatch?: string
      keepCurrent?: string
      keepDispatch?: string
      featureSteps?: string
      todoSteps?: string
      featureStages?: string[]
      featureReport?: boolean
      prRow?: string
      rowPr?: string
      repo?: string
    })
  | (Common & { kind: "worker-end"; result: "done" | "lost"; dispatch?: string; worktree?: string; clear?: boolean })
  | (Common & { kind: "worker-set"; worktree: string; pr?: string })
  | (Common & { kind: "worker-link"; worktree: string; pr: string; repo?: string })
  | (Common & {
      kind: "feature-advance"
      status: "doing" | "done" | string
      done: string
      pr?: string
      report?: string
      add?: string
      final?: boolean
      feature?: string
      featureRepo?: string
      prRows?: unknown
      design?: string
      prRow?: string
      repo?: string
      settle?: Settle
      guard: Pick<Guard, "rev" | "prRev">
    })
  | (Common & { kind: "pr-rows-apply"; prRows: unknown; design: string; pr?: string; links?: unknown; guard?: Pick<Guard, "design"> })
  | (Common & { kind: "pr-row"; number?: Num; rowId?: string; progress?: string; wait?: string; assign?: string; drop?: boolean; detach?: string; move?: string; merged?: boolean; repo?: string })
  | (Common & { kind: "pr-row-sync"; facts: unknown })
  // row 를 주면 어느 줄에도 없던 PR 을 그 번호의 빈 줄에 걸고 머지한다(lib/board/feature-advance.ts 의 stageRowMerge)
  | (Common & { kind: "pr-row-merge"; pr: string; repo?: string; row?: number; settle?: Settle; guard?: Pick<Guard, "prRev"> })

// 결과 JSON 과 같은 자료다. CLI 는 이 값을 JSON 한 줄로 낸다
export type OpValue = Record<string, unknown>
export type OpResult = { ok: true; changed: boolean; value?: OpValue; warnings: Warning[] } | { ok: false; refusal: Refusal; warnings: Warning[] }

class Unchanged {
  readonly value: OpValue
  constructor(value: OpValue) {
    this.value = value
  }
}

// 명령 갈래 본문이 읽는 안쪽 꼴. 옛 CLI 인자 꼴(cmd, 두째 자리 status, 셋째 자리 text)을 그대로 두어
// 옮긴 본문의 검사 순서와 글이 지금과 같게 한다. 바깥에는 BoardOp 만 보인다
type A = {
  cmd: string
  id?: string
  status?: string
  text?: string
  undo: boolean
  exact: boolean
  all: boolean
  except?: string[]
  fill?: boolean
  ifTaskRef?: string
  featureSteps?: string
  todoSteps?: string
  featureStages?: string[]
  advanceDone?: string
  advanceAdd?: string
  advanceFinal?: boolean
  report?: string
  featureReport?: boolean
  ifRev?: string
  ifHandoff?: string
  createOnly?: boolean
  event?: string
  condition?: string
  dispatch?: string
  keepCurrent?: string
  keepDispatch?: string
  clear?: boolean
  run?: string
  expect?: string
  prRows?: unknown
  design?: string
  links?: unknown
  ifDesign?: string
  ifPrRev?: string
  facts?: unknown
  prRow?: string
  rowPr?: string
  repo?: string
  settle?: Settle
  rowId?: string
  wait?: string
  assign?: string
  drop?: boolean
  detach?: string
  move?: string
  merged?: boolean
  fields: Fields
  priority?: string
  detail?: string[]
  next?: string[]
}

const str = (value: Num | undefined): string | undefined => (value === undefined ? undefined : String(value))

function argsOf(op: BoardOp): A {
  const base: A = { cmd: op.kind, id: op.id, undo: false, exact: false, all: false, fields: {} }
  switch (op.kind) {
    case "set":
      return {
        ...base,
        status: op.status,
        fields: { ...op.fields },
        priority: op.priority,
        detail: op.detail,
        next: op.next,
        exact: op.exact ?? false,
        createOnly: op.createOnly,
        fill: op.fill,
        ifTaskRef: op.ifTaskRef,
        ifRev: op.guard?.rev,
      }
    case "detail-edit":
    case "step-edit":
      return { ...base, status: str(op.number), text: op.text, event: op.kind === "step-edit" ? op.event : undefined }
    case "detail-add":
      return { ...base, status: op.text }
    case "step-add":
      return { ...base, status: op.text, event: op.event }
    case "step":
      return { ...base, status: str(op.number), undo: op.undo ?? false, exact: op.exact ?? false }
    case "mark":
      return { ...base, status: str(op.number), undo: op.undo ?? false }
    case "del":
      return { ...base, exact: op.exact ?? false, ifHandoff: op.ifHandoff }
    case "del-done":
      return { ...base, all: op.all ?? false, except: op.except }
    case "clear-done":
      return { ...base, all: op.all ?? false, except: op.except }
    case "step-mark":
      return { ...base, status: str(op.number), text: op.mark, condition: op.condition }
    case "undo":
    case "approval-decline":
    case "swap":
      return base
    case "step-check":
      return { ...base, status: str(op.number), clear: op.clear, run: op.run, expect: op.expect, fields: op.pr === undefined ? {} : { pr: op.pr } }
    case "worker-add":
      return {
        ...base,
        status: op.role,
        fields: { ...op.fields },
        dispatch: op.dispatch,
        keepCurrent: op.keepCurrent,
        keepDispatch: op.keepDispatch,
        featureSteps: op.featureSteps,
        todoSteps: op.todoSteps,
        featureStages: op.featureStages,
        featureReport: op.featureReport,
        prRow: op.prRow,
        rowPr: op.rowPr,
        repo: op.repo,
      }
    case "worker-end":
      return { ...base, status: op.result, dispatch: op.dispatch, fields: op.worktree === undefined ? {} : { worktree: op.worktree }, clear: op.clear }
    case "worker-set":
      return { ...base, fields: { worktree: op.worktree, ...(op.pr === undefined ? {} : { pr: op.pr }) } }
    case "worker-link":
      return { ...base, fields: { worktree: op.worktree, pr: op.pr }, repo: op.repo }
    case "feature-advance":
      return {
        ...base,
        status: op.status,
        advanceDone: op.done,
        advanceAdd: op.add,
        advanceFinal: op.final,
        report: op.report,
        ifRev: op.guard.rev,
        ifPrRev: op.guard.prRev,
        prRows: op.prRows,
        design: op.design,
        prRow: op.prRow,
        repo: op.repo,
        settle: op.settle,
        fields: {
          ...(op.pr === undefined ? {} : { pr: op.pr }),
          ...(op.feature === undefined ? {} : { feature: op.feature }),
          ...(op.featureRepo === undefined ? {} : { "feature-repo": op.featureRepo }),
        },
      }
    case "pr-rows-apply":
      return { ...base, prRows: op.prRows, design: op.design, links: op.links, ifDesign: op.guard?.design, fields: op.pr === undefined ? {} : { pr: op.pr } }
    case "pr-row":
      return {
        ...base,
        status: str(op.number),
        rowId: op.rowId,
        wait: op.wait,
        assign: op.assign,
        drop: op.drop ?? false,
        detach: op.detach,
        move: op.move,
        merged: op.merged,
        repo: op.repo,
        fields: op.progress === undefined ? {} : { progress: op.progress },
      }
    case "pr-row-sync":
      return { ...base, facts: op.facts }
    case "pr-row-merge":
      return { ...base, fields: { pr: op.pr }, repo: op.repo, prRow: str(op.row), settle: op.settle, ifPrRev: op.guard?.prRev }
  }
}

// 메모리 보드에 동작 하나를 적용한다. 거절해도 보드를 되돌리지 않는다(머리 주석의 계약).
// 예상하지 못한 예외는 그대로 던진다. now 는 만든 시각(createdAt), 확인을 붙인 시각, worker 줄의 시각에 쓴다
export function applyOp(op: BoardOp, board: Board, now: Date = new Date()): OpResult {
  const problem = fieldFormatProblem(op)
  if (problem) return { ok: false, refusal: { kind: "invalid", message: problem }, warnings: [] }
  const warnings: Warning[] = []
  const warn: Warn = (kind, message) => {
    warnings.push({ kind, message })
  }
  try {
    const result = op.kind === "approval-decline" ? applyApprovalDecline(op, board, now) : op.kind === "swap" ? applySwap(op, board) : apply(argsOf(op), board, warn, now)
    if (result instanceof Unchanged) return { ok: true, changed: false, value: result.value, warnings }
    if (typeof result === "boolean") return { ok: true, changed: result, warnings }
    return { ok: true, changed: true, value: result, warnings }
  } catch (error) {
    if (!(error instanceof Refused)) throw error
    return { ok: false, refusal: { kind: error.kind, message: error.message }, warnings }
  }
}

// set, worker-add 의 진행률(progress)과 사건 단계(stages) 칸 꼴. CLI 를 거치지 않는 호출자(orch)도 같은 글로 거절받는다.
// board.ts 가 동작을 만들기 전에 같은 글로 먼저 본다. pr-row 의 progress 는 줄 진행이라 보지 않는다
function fieldFormatProblem(op: BoardOp): string | null {
  if (op.kind !== "set" && op.kind !== "worker-add") return null
  const progress = op.fields?.progress
  if (progress !== undefined && progress !== "" && progress !== "auto" && !PROGRESS.test(progress)) return `--progress 는 끝낸단계/전체단계 (예: 2/5) 나 auto 다: ${progress}`
  const stages = op.fields?.stages
  if (stages !== undefined && stages !== "" && !STAGES.test(stages)) return `--stages 는 사건=단계번호를 쉼표로 이은 값이다(예: pr=1,merge=2). 사건은 pr, merge, deploy, release 다: ${stages}`
  return null
}

// 저장 앞에 사본(<보드 파일>.bak)을 남기는 동작인가. 줄을 통째로 바꾸는 set 과 항목이나 단계를 지우는 동작이다
export function backsUp(op: BoardOp, value: OpValue | undefined): boolean {
  return op.kind === "swap" || (op.kind === "set" && (op.detail !== undefined || op.next !== undefined)) || (value !== undefined && ("deleted" in value || "cleared" in value))
}

// 되돌린 PR 로 다시 자동 반영하려는 동작이면 그 거절을 돌려준다. 대상 항목이 없으면 동작 적용이 「항목이 없다」 를 낸다
export function autoRefusal(op: BoardOp, board: Board): Refusal | null {
  const target = op.id === undefined ? undefined : find(board, op.id)
  if (op.auto && target && ["merge", "link"].includes(op.auto.kind) && undonePrs(target).includes(op.auto.pr)) {
    return { kind: "invalid", message: `PR ${op.auto.pr} 는 ${op.id} 에서 되돌린 PR 이라 다시 반영하지 않는다` }
  }
  return null
}

// === 읽기 전용 조회 ===
export type Step = { number: number; done: boolean; text: string }

// 진행률을 세는 단계 줄(steps)과 세지 않는 줄(outside, mark 번호와 줄). orch 는 steps 로 단계를 판정한다
export function stepsOf(item: Item): { steps: Step[]; outside: { mark: number; line: Line }[] } {
  const [source, lines] = stepSource(item)
  const steps = lines.flatMap((line) => {
    const step = hiddenStageLine(item, line.text, line.done) ? null : parseStep(line)
    return step ? [{ number: step[0], done: step[1], text: line.text }] : []
  })
  // 단계를 세는 쪽의 참고 줄과 다른 쪽의 모든 줄이다. mark 로 끝낼 수 있게 그 번호를 함께 준다
  const outside = allLines(item).flatMap((line, index) => {
    const counted = source !== null && (item[source] as Line[]).includes(line) && parseStep(line) !== null && !hiddenStageLine(item, line.text, line.done)
    return counted ? [] : [{ mark: index + 1, line }]
  })
  return { steps, outside }
}

// 번호 단계로 세지 않는 next 줄 가운데 끝나지 않은 것이 있는가. 단계만 세면 빠지는 할 일이다
export function hasOpenNext(item: Record<string, unknown>): boolean {
  const [source] = stepSource(item)
  return normalizeLines(item.next || []).some((line) => !line.done && line.text.trim() !== "" && (source !== "next" || parseStep(line) === null))
}

// 항목에 남은 일. 없으면 null 이고 닫아도 된다. 합친 항목(absorbed 칸)을 닫는 모든 경로와 아침 정리가 이것 하나로 정한다.
// 이번에 끝낼 단계는 closing 으로 뺀다. prs 는 남은 PR, working 은 작업 중인 구현이나 후속 worker 가 있는지다. 주지 않으면 항목의 칸만 보고 정한다.
// 리뷰와 검증 worker 는 닫기를 붙잡지 않는다(docs/features/board/board-item-workers/spec.md 의 DECISION15)
export function leftWork(item: Item, opts: { closing?: Iterable<number>; prs?: string[]; working?: boolean } = {}): string | null {
  const closing = new Set(opts.closing)
  const { steps, outside } = stepsOf(item)
  const reflected = reflectedPrs(item)
  if (item.status === "decide") return "정할 것이 남았다"
  if (steps.some((step) => !step.done && !closing.has(step.number))) return "끝나지 않은 단계가 있다"
  if (outside.some(({ line }) => line.text.startsWith(NOTE))) return "남은 일 줄이 있다"
  if (hasOpenNext(item)) return "번호 단계 밖의 다음 할 일이 있다"
  if ((opts.prs ?? [...prNumbers(item.pr)].filter((pr) => !reflected.has(pr))).length > 0) return "반영하지 않은 PR 이 있다"
  return (opts.working ?? boardWorkerRows(item).some((row) => row.status === "working" && (row.role === "impl" || row.role === "follow"))) ? "worker 가 작업 중이다" : null
}

export function itemFingerprint(item: Item): string {
  return createHash("sha256").update(JSON.stringify(item)).digest("hex")
}

export function uniqueStep(item: Item, number: number | null): Step | null {
  if (number === null) return null
  const matches = stepSource(item)[1].filter((line) => parseStep(line)?.[0] === number)
  if (matches.length !== 1) return null
  return { number, done: matches[0].done, text: matches[0].text }
}

type ApprovalDeclineOp = Extract<BoardOp, { kind: "approval-decline" }>

function retainedDeclines(item: Item, now: Date, retainMs: number): DeclineMarker[] {
  const rows = item["approval-decline-handled"]
  if (!Array.isArray(rows)) return []
  return rows.filter((row) => row && typeof row.id === "string" && Number.isSafeInteger(row.version) && typeof row.closedAt === "string" && now.getTime() - Date.parse(row.closedAt) <= retainMs)
}

export function hasHandledDecline(item: Item, op: ApprovalDeclineOp, now: Date): boolean {
  return retainedDeclines(item, now, op.retainMs).some((row) => row.id === op.approvalId && row.version === op.version)
}

export function declineClosesItem(item: Item, op: ApprovalDeclineOp): boolean {
  if (op.closeItem) return true
  if (item.status !== "decide" || op.step === null) return false
  const remaining = allLines(item).filter((line) => !line.done)
  const [source] = stepSource(item)
  return remaining.length === 1 && source !== null && (item[source] as Line[]).includes(remaining[0]) && parseStep(remaining[0])?.[0] === op.step
}

function applyApprovalDecline(op: ApprovalDeclineOp, board: Board, now: Date): boolean {
  const item = find(board, op.id)
  if (!item) throw noItem(op.id)
  if (hasHandledDecline(item, op, now)) return false
  const age = now.getTime() - Date.parse(op.closedAt)
  if (!Number.isFinite(age) || age > op.retainMs) throw new Refused("거절 기록의 보관 기간이 지났어요", "condition")
  if (itemFingerprint(item) !== op.itemFingerprint) throw new Refused("보드 항목이 바뀌었어요. 연결을 다시 확인하세요", "stale")
  if (item.status === "done") throw new Refused("이미 끝난 보드 항목이에요", "condition")

  const closes = declineClosesItem(item, op)
  if (op.step !== null) {
    const { source, lines, index } = findStep(item, item.id, op.step)
    const line = lines[index]
    if (line.done || line.text !== op.stepText) throw new Refused("단계가 끝났거나 원문이 바뀌었어요. 연결을 다시 확인하세요", "stale")
    const mark = parseStepMark(line.text)
    if (
      parseEventTag(line.text) ||
      stageTag(line.text) ||
      featureStageOfLine(line.text) ||
      hiddenStageLine(item, line.text, line.done) ||
      stageNumbers(item).includes(op.step) ||
      mark?.mark === "auto" ||
      mark?.mark === "wait" ||
      checksOf(item).some((check) => check.step === op.step)
    ) {
      throw new Refused("자동으로 끝나는 단계예요. 게시 대기만 마무리할 수 있어요", "condition")
    }
    line.done = true
    item[source] = lines
  }
  if (closes) {
    const progress = progressOf(item)
    const workers = workerRowsOf(item)
    const untrackedWorktree = item.worktree && !workers.some((row) => row.worktree === item.worktree)
    if (
      stepSource(item)[1].some((line) => !line.done && parseStep(line)) ||
      (progress && progress[0] < progress[1]) ||
      item.pr ||
      prRowsOf(item).some((row) => !rowMerged(row)) ||
      untrackedWorktree ||
      workers.some((row) => row.status === "working")
    ) {
      throw new Refused("요청에 남은 단계, 작업 또는 PR이 있어요. 확인한 범위만 마무리하세요", "condition")
    }
    item.status = "done"
  }
  item["approval-decline-handled"] = [...retainedDeclines(item, now, op.retainMs), { id: op.approvalId, version: op.version, closedAt: op.closedAt }]
  return true
}

// 사본과 지금 항목이 같은가. 되돌리기가 "정리한 뒤 진행이 있었는가" 를 볼 때도 쓴다
export function sameItem(now: Item, copy: Item, loose = false): boolean {
  const plain = (item: Item): Item => {
    const { stepAt: _stepAt, completedAt: _completedAt, completedEditAt: _completedEditAt, completionEstimated: _completionEstimated, ...rest } = item
    return JSON.parse(JSON.stringify(rest)) as Item
  }
  const [left, right] = [plain(now), plain(copy)]
  if (loose && !left.worktree) for (const item of [left, right]) delete item.worktree
  return isDeepStrictEqual(left, right)
}

function applySwap(op: Extract<BoardOp, { kind: "swap" }>, board: Board): OpValue {
  const current = op.from.map((copy) => {
    const item = find(board, copy.id)
    if (!item) throw noItem(copy.id)
    if (!sameItem(item, copy, op.loose)) throw new Refused(`사본을 만든 뒤 항목이 바뀌었다: ${copy.id}`, "stale")
    return item
  })
  for (const { item } of op.to) if (!current.some((one) => one.id === item.id) && find(board, item.id)) throw new Refused(`같은 id 의 항목이 새로 생겼다: ${item.id}`, "exists")
  const kept = new Set(op.to.map(({ item }) => item.id))
  board.items = board.items.filter((item) => !current.includes(item) || kept.has(item.id))
  for (const { item, at } of [...op.to].sort((a, b) => (a.at ?? 0) - (b.at ?? 0))) {
    const value = structuredClone(item)
    const old = find(board, item.id)
    if (!old) {
      board.items.splice(Math.min(at ?? board.items.length, board.items.length), 0, value)
      continue
    }
    // 같은 객체를 고쳐 저장소가 단계가 바뀐 때만 stepAt 을 새로 찍게 한다
    for (const key of Object.keys(old)) delete old[key]
    Object.assign(old, value)
  }
  return { swapped: [...kept], removed: op.from.map((item) => item.id).filter((id) => !kept.has(id)) }
}

export type GetField = (typeof GET_FIELDS)[number]

// get 의 자료. 단계 줄이 없으면 거절이다. 값이 null 이면 CLI 는 결과를 낸 뒤 종료 코드 4 다
export function fieldOf(item: Item, field: GetField, step?: number): { ok: true; value: unknown; number?: number } | { ok: false; refusal: Refusal } {
  let found: ReturnType<typeof findStep> | null = null
  if (field === "step") {
    try {
      found = findStep(item, item.id, step!)
    } catch (error) {
      if (!(error instanceof Refused)) throw error
      return { ok: false, refusal: { kind: error.kind, message: error.message } }
    }
  }
  const fieldValue = field === "priority" && !isBoardPriority(item.priority) ? null : item[field]
  const value = found ? found.lines[found.index].text : field === "title" ? itemTitle(item) : field === "progress" ? (progressOf(item)?.join("/") ?? null) : fieldText(fieldValue)
  return found ? { ok: true, value, number: step } : { ok: true, value }
}

export const STATUSES = ["decide", "doing", "wait", "done"]
export const PROGRESS = /^\s*(\d+)\s*\/\s*(\d+)\s*$/
// stages 칸의 값. 사건과 단계 번호의 짝을 쉼표로 잇는다
export const STAGES = /^\s*(?:pr|merge|deploy|release)=\d+(?:\s*,\s*(?:pr|merge|deploy|release)=\d+)*\s*$/
// worker 줄의 stages 값. 후속 묶음은 머지 단계 하나(기본 「PR 머지」 한 줄)나 옛 PR·머지 두 단계를 갖는다
export const ROW_STAGES = /^\s*(?:pr=\d+\s*,\s*)?merge=\d+\s*$/
// PR 번호를 담는 칸. 「#555」 와 「555」 를 같은 값으로 저장한다(prValue)
const PR_FIELDS: ReadonlySet<string> = new Set(["pr", "merged-pr"])
// 번호 하나와 구분자만 든 값. 「#492, #495」 「492/495」 를 받는다
export const PR_LIST = /^\s*#?\d+(?:\s*[,/ ]\s*#?\d+)*\s*$/
// 보드 항목의 이슈 링크(issue 칸). 두 맥 협업의 맡음 판정이 이 이슈를 읽는다(skills/orch/scripts/lib/distribution/claims.ts)
const ISSUE_URL = /^https:\/\/github\.com\/[\w.-]+\/[\w.-]+\/issues\/[1-9]\d*$/

// 자동 반영 기록이 보는 칸. 줄은 단계 번호로, 단계가 아닌 줄은 한 덩어리로 따로 본다
const AUTO_FIELDS = ["status", "pr", "merged-pr", "progress", "worktree", "feature", "feature-repo", "feature-final-pr", "feature-final-report", "pr-rows-design"]
const AUTO_EXTEND_MS = 60 * 60 * 1000

const MISSING_PROGRESS = (id: string) => `doing 항목에는 진행률이 필요하다: ${id}
  단계 줄을 적는다: --next '1. 구현' --next '2. 리뷰 반영' --next '3. 머지' (끝낸 단계는 앞에 ✓ 나 [x])
  단계로 나타낼 수 없으면 --progress 끝낸단계/전체단계 (예: --progress 2/5) 를 준다`

class Refused extends Error {
  readonly kind: RefusalKind
  constructor(message: string, kind: RefusalKind = "invalid") {
    super(message)
    this.kind = kind
  }
}

const noItem = (id: string) => new Refused(`항목이 없다: ${id}`, "no-item")

// 줄 규칙(hooks/line-rules.js)을 어기면 거절한다. set --detail, --next 는 스크립트의 통째 저장 경로라 검사하지 않는다
function refuseLine(text: string): void {
  const problem = lineProblem(text)
  if (problem) throw new Refused(problem, "line-rule")
}

// 글 한 줄을 Line 으로 바꾼다. 앞 표시가 없으면 같은 글의 옛 줄(old)에서 끝냄 표시를 이어받는다.
// 같은 글이 여럿이면 앞에서부터 하나씩 쓴다
function inheritLines(texts: string[], old: Line[] | undefined): Line[] {
  const pool = [...(old ?? [])]
  return texts.map((raw) => {
    const line = normalizeLine(raw)
    // 앞 표시가 있어도 같은 글의 옛 줄 하나를 쓴 것으로 치워, 뒤의 같은 글 줄이 그 옛 상태를 잇지 않게 한다
    const at = pool.findIndex((row) => row.text === line.text)
    const taken = at >= 0 ? pool.splice(at, 1)[0] : undefined
    if (!LEAD_MARK.test(raw) && taken) line.done = taken.done
    return line
  })
}

// 단계 줄이면 [번호, 끝냈는지] 를, 아니면 null 을 돌려준다.
export function parseStep(line: unknown): [number, boolean] | null {
  const row = normalizeLine(line)
  const m = STEP.exec(row.text)
  return m ? [Number(m[2]), row.done] : null
}

function refuseStepNumber(number: number | undefined, max: number): void {
  if (number !== undefined && number - max > 10) {
    throw new Refused(`${number} 번으로 시작하는 글은 현재 최대 단계 번호 ${max} 보다 10 넘게 크다. 업무 번호라면 「업무 ${number} …」처럼 쓴다. 단계 글을 바꿀 때는 기존 단계 번호 뒤에 붙인다`)
  }
}

// 하위 항목에 단계가 있으면 그것을, 없으면 next 의 줄을 쓴다.
// [끝낸 단계, 전체 단계]. progress 가 N/M 이면 그 값을, 아니면 단계 줄을 센다. 없으면 null
export function progressOf(item: Item): [number, number] | null {
  const m = PROGRESS.exec(String(item.progress || ""))
  if (m && Number(m[2]) > 0) return [Math.min(Number(m[1]), Number(m[2])), Number(m[2])]
  const steps = countedSteps(item)
  // PR 줄이 있으면 머지된 줄 수와 전체 줄 수를 더한다. 묶어 보이는 줄도 PR 수만큼 센다
  const [merged, rows] = rowsProgress(item)
  const total = steps.length + rows
  return total > 0 ? [steps.filter((step) => step[1]).length + merged, total] : null
}

// 진행률을 세는 단계 줄의 [번호, 끝냈는지]. PR 줄이 생긴 항목은 구현 이후 자동 단계 줄을 뺀다
function countedSteps(item: Item): [number, boolean][] {
  return stepSource(item)[1]
    .filter((line) => !hiddenStageLine(item, line.text, line.done))
    .map(parseStep)
    .filter((step): step is [number, boolean] => step !== null)
}

function openStepCount(item: Item): number {
  return countedSteps(item).filter((step) => !step[1]).length
}

// === PR 줄(머리 주석의 「PR 줄」) ===
const briefRow = (row: PrRow) => ({ id: row.id, number: row.number, name: row.name, prs: row.prs.map((pr) => pr.number) })

function parseTable(raw: unknown): TableRow[] {
  let value: unknown = raw
  if (typeof raw === "string")
    try {
      value = JSON.parse(raw)
    } catch {
      throw new Refused("--pr-rows 는 JSON 목록이다")
    }
  const ok = (row: unknown): row is TableRow =>
    row !== null &&
    typeof row === "object" &&
    Number.isInteger((row as TableRow).number) &&
    typeof (row as TableRow).name === "string" &&
    (row as TableRow).name.trim() !== "" &&
    Array.isArray((row as TableRow).requirements) &&
    Array.isArray((row as TableRow).predecessors)
  if (!Array.isArray(value) || value.length === 0 || !value.every(ok)) throw new Refused("--pr-rows 는 { number, name, requirements, predecessors } 의 비지 않은 목록이다")
  if (new Set(value.map((row) => row.name.trim())).size !== value.length) throw new Refused("--pr-rows 의 이름이 중복됐다")
  return value
}

type RowLink = { number: number; pr: number; merged: boolean }

// 쓰기 전에 검사한다. 경로 같은 다른 칸은 줄에 남기지 않는다
function parseLinks(raw: unknown): RowLink[] {
  let value: unknown = raw
  if (typeof raw === "string")
    try {
      value = JSON.parse(raw)
    } catch {
      throw new Refused("--links 는 JSON 목록이다")
    }
  const ok = (link: unknown): link is RowLink => {
    if (link === null || typeof link !== "object") return false
    const row = link as RowLink
    return Number.isInteger(row.number) && row.number >= 1 && Number.isInteger(row.pr) && row.pr >= 1 && typeof row.merged === "boolean"
  }
  if (!Array.isArray(value) || !value.every(ok)) throw new Refused("--links 는 { number, pr, merged } 목록이다")
  return value.map((link) => ({ number: link.number, pr: link.pr, merged: link.merged }))
}

// 표에 있는 줄에만 PR 을 건다. 바뀌었으면 줄 상태와 항목 상태를 다시 맞추고 true
function applyLinks(item: Item, links: RowLink[]): boolean {
  const rows = prRowsOf(item)
  let changed = false
  for (const link of links) {
    const row = rows.find((one) => one.number === link.number)
    if (!row) continue
    if (addRowPr(row, "", link.pr)) changed = true
    const pr = row.prs.find((one) => samePr(one, "", link.pr))
    if (link.merged && pr && pr.merged !== true) {
      pr.merged = true
      changed = true
    }
  }
  if (!changed) return false
  settleRows(item)
  settleStatus(item)
  return true
}

// 표를 적용하고 항목 상태를 맞춘다. 줄이 모두 머지됐고 남은 단계가 없을 때만 done 이다
function applyDesign(item: Item, raw: unknown, commit: string, mergedPr?: MergedTablePr, settle?: Settle) {
  const table = parseTable(raw)
  if (mergedPr && (hasPrRows(item) || !table.some((row) => row.number === mergedPr.row))) {
    throw new Refused(`처음 만드는 PR 줄 ${mergedPr.row} 에만 설계 PR 을 걸 수 있다`)
  }
  const applied = applyTable(item, table, commit, mergedPr)
  settleStatus(item, settle)
  return { "pr-rows": { created: applied.created.map(briefRow), kept: applied.kept.map(briefRow), removed: applied.removed.map(briefRow), unassigned: applied.unassigned } }
}

// pr-row --detach, --move. 줄의 PR 을 떼거나 이 줄로 옮기고, 그 PR 을 맡은 worker 줄의 배정도 함께 옮긴다.
// 어느 줄에도 없던 PR 을 옮기면 항목의 merged-pr 에 있을 때 머지로 적는다.
// --merged 면 merged-pr 에 없어도 머지로 걸고 항목의 pr 칸에서 merged-pr 로 옮긴다. 머지 반영을 놓친 PR 을 바로잡는 경로다.
// 머지로 옮겨 모든 줄이 끝나면 기능의 마지막 PR(feature-final-pr)도 적는다
function fixRowPr(item: Item, id: string, row: PrRow, a: A) {
  const repo = a.repo ?? ""
  const number = Number(a.detach ?? a.move)
  const owners = (rowIds: string[]) =>
    workerRowsOf(item).filter((worker) => typeof worker["pr-row"] === "string" && rowIds.includes(worker["pr-row"] as string) && [...prNumbers(worker.pr)].join() === String(number))
  if (a.detach !== undefined) {
    const workers = owners([row.id])
    if (!detachRowPr(row, repo, number)) throw new Refused(`PR #${number} 는 이 줄에 걸려 있지 않다: ${id} ${rowLabel(row) || row.name}`)
    for (const worker of workers) setWorkerRow(worker, { via: "release", lost: false })
    settleRows(item)
    settleStatus(item)
    return { "pr-row": { ...briefRow(row), text: rowText(row), detached: number, status: item.status } }
  }
  const known = mergedPrs(item).has(String(number))
  const merged = a.merged === true || known
  const ended = rowsItemDone(item, openStepCount(item))
  const fromIds = rowsOfPr(item, repo, number)
    .filter((one) => one !== row)
    .map((one) => one.id)
  const workers = owners(fromIds)
  const { from, changed } = moveRowPr(item, row, repo, number, merged)
  if (!changed) throw new Refused(`PR #${number} 는 이미 이 줄에만 걸려 있다: ${id} ${rowLabel(row) || row.name}`)
  for (const worker of workers) setWorkerRow(worker, { via: "restore", rowId: row.id })
  if (a.merged && !known) movePrToMerged(item, String(number))
  settleRows(item)
  // pr-row-merge 처럼 모든 줄을 끝낸 PR 을 기능의 마지막 PR 로 적는다. 빠지면 마무리를 다시 실행해도 업무가 완료되지 않는다.
  // 이미 끝난 항목에 더하거나 이미 반영한 PR 을 줄 사이에서 옮긴 것이면 적혀 있던 마지막 PR 을 바꾸지 않는다
  if (merged && rowsItemDone(item, openStepCount(item)) && (item["feature-final-pr"] === undefined || (!known && !ended))) item["feature-final-pr"] = prValue(String(number))
  settleStatus(item)
  return { "pr-row": { ...briefRow(row), text: rowText(row), moved: number, from: from.map(briefRow), status: item.status } }
}

// 합친 항목은 PR 줄이 모두 머지돼도 다른 작업의 할 일이 남을 수 있어 leftWork 도 본다. 남아 doing 으로 둔 항목은 board-sync 가 나중에 닫는다
function settleStatus(item: Item, settle: Settle = absorbedIds(item).length > 0 && leftWork(item) !== null ? "doing" : "done"): void {
  if (!hasPrRows(item) || item.status === "decide") return
  if (settle === "done" && rowsItemDone(item, openStepCount(item))) {
    item.status = "done"
    delete item.worktree
  } else item.status = "doing"
}

// 일반 줄에 PR 줄의 진행을 적었으면 PR 줄의 진행 문구로 적는 명령을 알린다(REQ9). 줄은 그대로 저장한다.
// 머지된 줄은 pr-row 가 진행 문구를 거절하므로 명령 없이 이유만 알린다
function warnHandLine(item: Item, id: string, text: string, warn: Warn): boolean {
  const row = handLineRow(item, text.replace(LEAD_MARK, ""))
  if (!row) return false
  const target = row.number === null ? `--row-id ${row.id}` : String(row.number)
  warn(
    "hand-line",
    `${id} 의 일반 줄에 PR 줄(${[rowLabel(row), row.name].filter(Boolean).join(" ")})의 진행을 적었다. ${rowMerged(row) ? "이미 머지된 PR 줄이라 진행을 더 적지 않아도 된다" : `진행은 PR 줄의 진행 문구에 적는다: orch board pr-row ${id} ${target} --progress "<문구>"`}`,
  )
  return true
}

function mergedPrs(item: Item): Set<string> {
  return prNumbers(item["merged-pr"])
}

// pr 칸을 다시 쓸 때 남길 번호. 쉼표나 # 앞에서 나눈 조각마다 읽고, prNumbers 가 하나도 읽지 못한 「492번」, 「PR492」 같은 조각은 글자가 붙은 번호도 읽는다.
// 다시 쓰면서 사람이 적은 PR 을 지우지 않기 위해서다. 「#492 (2차)」 의 2 는 설명이라 남기지 않는다
function keptPrs(value: unknown): string[] {
  const parts = String(value ?? "").split(/,|\s+(?=#)/)
  return [
    ...new Set(
      parts.flatMap((part) => {
        const numbers = [...prNumbers(part)]
        return numbers.length > 0 ? numbers : [...part.matchAll(/(?<![A-Za-z0-9_])(?:PR)?(\d+)(?![A-Za-z0-9_])/gi)].map((match) => match[1])
      }),
    ),
  ]
}

// 머지한 PR 을 pr 칸에서 빼고 merged-pr 에 더한다
function movePrToMerged(item: Item, pr: string): void {
  const remaining = keptPrs(item.pr).filter((number) => number !== pr)
  if (remaining.length) item.pr = prValue(remaining.join(", "))
  else delete item.pr
  item["merged-pr"] = prValue([...mergedPrs(item), pr].join(", "))
}

// Python 의 round 다. 딱 반인 값은 짝수 쪽으로 간다(12.5 → 12). Math.round 는 13 이라 옛 출력과 달라진다
function pyRound(value: number): number {
  const floor = Math.floor(value)
  const diff = value - floor
  if (diff > 0.5) return floor + 1
  if (diff < 0.5) return floor
  return floor % 2 === 0 ? floor : floor + 1
}

export function progressText(item: Item): string {
  const progress = progressOf(item)
  if (progress === null) return "진행률 없음"
  const [done, total] = progress
  return `${done}/${total} (${pyRound((done * 100) / total)}%)`
}

// details 다음 next 순서의 모든 줄. 번호 없는 참고 줄도 들고, mark 번호는 이 순서의 1부터다.
// text 가 비었거나 공백뿐인 줄은 뺀다. 창(register.js 의 decideCount)도 그 줄을 세지 않아 결정 필요 수와 mark 번호가 같은 줄을 가리킨다
// 줄 객체는 item 에 든 것 그대로라 done 을 바꾸면 항목이 바뀐다. main 이 normalizeItem 으로 목록을 Line[] 로 바꿔 둔다
export function allLines(item: Item): Line[] {
  return ["details", "next"].flatMap((key) => (Array.isArray(item[key]) ? (item[key] as Line[]) : [])).filter((line) => line.text.trim())
}

// list 와 steps 의 stderr 가 내는 줄 꼴. 「    3 ✓ 본문」 이나 「    3   본문」 이다
export function lineText(number: number, line: Line): string {
  return `    ${number} ${line.done ? "✓" : " "} ${line.text}\n`
}

// stepAt 을 바꿀지 정하는 값. normalizeItem 뒤에 부르므로 줄은 {text, done} 객체다
export function stepKey(item: Item): string {
  return JSON.stringify([item.status ?? null, item.details ?? null, item.next ?? null])
}

// 줄이 하나 이상 있고 모두 끝난 decide 항목을 done 으로 바꾼다. 결정 필요 수에서 그 항목을 빼기 위해서다.
// 합친 항목(absorbed 칸)은 다른 작업의 줄이 섞여 있어, 줄이 모두 끝나도 정할 것이 끝났다고 보지 않는다
// 머지되지 않은 PR 줄이 남았으면 정할 것만 끝난 것이라 doing 으로 둔다. done 이면 그 PR 의 머지가 반영되지 않는다
function closeDecided(item: Item): void {
  if (Array.isArray(item.absorbed) && item.absorbed.length > 0) return
  const lines = allLines(item)
  if (item.status === "decide" && lines.length > 0 && lines.every((line) => line.done)) {
    item.status = prRowsOf(item).every(rowMerged) ? "done" : "doing"
    // decide 의 progress 는 고를 안을 적은 글이나 PR 줄을 세지 않은 값이다
    if (item.status === "doing") delete item.progress
  }
}

// datetime.now().astimezone().isoformat(timespec='seconds') 의 꼴(2026-10-24T15:00:00+09:00)
export function localIso(now: Date): string {
  const pad = (n: number) => String(n).padStart(2, "0")
  const offset = -now.getTimezoneOffset()
  const sign = offset >= 0 ? "+" : "-"
  const abs = Math.abs(offset)
  return (
    `${now.getFullYear()}-${pad(now.getMonth() + 1)}-${pad(now.getDate())}` +
    `T${pad(now.getHours())}:${pad(now.getMinutes())}:${pad(now.getSeconds())}` +
    `${sign}${pad(Math.floor(abs / 60))}:${pad(abs % 60)}`
  )
}

// pr 칸과 merged-pr 칸의 저장 값. PR 번호 하나면 숫자, 여럿이면 「492, 495」 문자열이다. PR 번호만 든 값이 아니면 그대로 둔다
function prValue(value: string): string | number {
  if (!PR_LIST.test(value)) return value
  const numbers = value.match(/\d+/g) as string[]
  return numbers.length === 1 ? Number(numbers[0]) : numbers.join(", ")
}

// === 라 문자열 id 만 맞는다
export function find(board: Board, id: string): Item | undefined {
  return board.items.find((item) => item.id === id)
}

function linesOf(item: Item) {
  const [source] = stepSource(item)
  const checks = checksOf(item)
  return ["details", "next"].flatMap((key) =>
    ((item[key] ?? []) as Line[])
      .filter((line) => line.text.trim())
      .map((line) => {
        const number = key === source ? (parseStep(line)?.[0] ?? null) : null
        const check = number === null ? undefined : checks.find((one) => one.step === number)
        return { number, done: line.done, text: line.text, in: key, ...(check ? { check } : {}) }
      }),
  )
}

// === 배포 뒤 확인(머리 주석의 「배포 뒤 확인」) ===
export function checksOf(item: Item): StepCheck[] {
  if (!Array.isArray(item.checks)) return []
  return item.checks.filter(
    (one): one is StepCheck =>
      one !== null && typeof one === "object" && Number.isInteger((one as StepCheck).step) && typeof (one as StepCheck).run === "string" && typeof (one as StepCheck).expect === "string",
  )
}

function setChecks(item: Item, checks: StepCheck[]): void {
  if (checks.length) item.checks = [...checks].sort((a, b) => a.step - b.step)
  else delete item.checks
}

// list 의 단계 줄 끝 표시
export function checkMark(check: StepCheck): string {
  return `  [확인: ${check.run} → ${check.expect}]`
}

export function itemObject(item: Item) {
  const result: Record<string, unknown> = {}
  for (const key of [
    "id",
    "title",
    "status",
    "owner",
    "pr",
    "merged-pr",
    "branch",
    "worktree",
    "task",
    "task-ref",
    "stages",
    "feature",
    "feature-repo",
    "request-from",
    "request-to",
    "issue",
    "claim",
    "handoff",
    "done-reason",
    "absorbed",
    "feature-final-pr",
    "feature-final-report",
    "createdAt",
    "stepAt",
    "workers",
    "checks",
  ]) {
    if (key in item) result[key] = item[key]
  }
  if (isBoardPriority(item.priority)) result.priority = item.priority
  return { ...result, progress: progressOf(item), lines: linesOf(item), ...rowFields(item) }
}

// PR 줄이 있는 항목의 줄, 적용한 설계 커밋, 지문
function rowFields(item: Item) {
  return hasPrRows(item) ? { "pr-rows": prRowsOf(item), "pr-rows-design": item["pr-rows-design"] ?? null, "pr-rev": prRowsRev(item) } : {}
}

export function itemView(item: Item, was: unknown, number?: number) {
  return {
    id: item.id,
    status: typeof item.status === "string" ? item.status : null,
    was: typeof was === "string" ? was : null,
    progress: progressOf(item),
    rev: linesRev(item),
    ...(isBoardPriority(item.priority) ? { priority: item.priority } : {}),
    ...(number === undefined ? {} : { number }),
    lines: linesOf(item),
    ...rowFields(item),
  }
}

function findStep(item: Item, id: string, number: number): { source: string; lines: Line[]; index: number } {
  const [source, lines] = stepSource(item)
  const numbers = lines.flatMap((line) => {
    const step = parseStep(line)
    return step ? [step[0]] : []
  })
  const indices = lines.flatMap((line, index) => (parseStep(line)?.[0] === number ? [index] : []))
  if (!indices.length || source === null) throw new Refused(`${number} 번 단계가 없다. 있는 번호: ${numbers.join(" ") || "없음"}`)
  if (indices.length > 1) throw new Refused(`${number} 번 단계 줄이 둘 이상이다: ${id}`)
  return { source, lines, index: indices[0] }
}

// stages 칸(「pr=1,merge=2」)이 가리키는 단계 번호들. 칸 값이 규칙 밖이면 비어 있다
// worker 줄의 stages(후속 묶음의 PR·머지 단계)도 같은 사건 단계라 합친다. orch 의 eventNumbers 와 같은 규칙이다
function stageNumbers(item: Item): number[] {
  const values = [item.stages, ...(Array.isArray(item.workers) ? item.workers.map((row) => (row !== null && typeof row === "object" ? (row as Record<string, unknown>).stages : undefined)) : [])]
  return values.flatMap((value) => (typeof value === "string" && STAGES.test(value) ? (value.match(/=(\d+)/g) ?? []).map((part) => Number(part.slice(1))) : []))
}

// 진행률을 세는 쪽의 단계 줄 수
function stepCount(item: Item): number {
  return stepSource(item)[1].filter((line) => parseStep(line) !== null).length
}

// progress 의 전체 값(N/M 의 M)보다 단계 줄이 많으면 progress 를 지워 단계 줄로 세게 한다. 지웠으면 true
function dropStaleProgress(item: Item, id: string, warn: Warn): boolean {
  const m = PROGRESS.exec(String(item.progress || ""))
  const count = stepCount(item)
  if (!m || Number(m[2]) <= 0 || count <= Number(m[2])) return false
  warn("progress-dropped", `${id} 의 단계 줄이 ${count}개로 progress 의 전체 값 ${m[2]} 보다 많아 progress ${m[0].trim()} 를 지우고 단계 줄로 센다`)
  delete item.progress
  return true
}

// stages 가 가리키는 단계 번호 → 줄 글. 글이 바뀌었는지 비교하려고 쓴다
function stageTexts(item: Item): Map<number, string> {
  const wanted = new Set(stageNumbers(item))
  const found = new Map<number, string>()
  for (const line of stepSource(item)[1]) {
    const step = parseStep(line)
    if (step && wanted.has(step[0]) && !found.has(step[0])) found.set(step[0], line.text)
  }
  return found
}

function warnStageTextChanged(item: Item, id: string, before: Map<number, string>, warn: Warn): void {
  const after = stageTexts(item)
  for (const [number, text] of before) {
    if (after.get(number) !== text) {
      warn("stage-text", `${id} 의 ${number} 번 줄은 stages 가 가리키는 사건 단계인데 글이 바뀌었다. orch 는 이 번호로 단계를 끝내므로 글을 바꿔도 stages 의 번호가 맞는지 확인한다`)
    }
  }
}

// 글에 PR 번호(#N)와 머지·배포·릴리스 낱말이 있는데 사건을 정하지 않았으면 자동으로 끝나지 않는다고 알린다
// 「나머지」 처럼 다른 낱말의 일부는 빼고, 「재배포」 와 조사·활용형은 받는다
const MERGE_WORDS = /(?<![가-힣])(?:재)?(?:머지|배포|릴리[스즈])|(?<![A-Za-z])(?:merge|deploy|release)/i

function warnMissingEvent(item: Item, id: string, number: number, text: string, warn: Warn): void {
  if (parseEventTag(text) || stageTag(text) || stageNumbers(item).includes(number)) return
  const body = text.replace(/\((?:스펙|계획|앞 사건)\s*:[^()]*\)/g, "")
  // 뒤에 영문자가 이어진 메시지 id(`#49dfc2f9`)는 PR 번호가 아니다
  const pr = /#([1-9]\d*)(?![A-Za-z0-9])/.exec(body)
  if (!pr || !MERGE_WORDS.test(body)) return
  warn(
    "missing-event",
    `${id} 의 ${number} 번 단계 글에 #${pr[1]} 와 머지·배포·릴리스 낱말이 있지만 사건 꼬리표가 없다. 끝낼 사건을 지정하려면 orch board 에서는 --on "${pr[1]} merge", board.ts 에서는 --event "${pr[1]} merge" 를 쓴다(사건은 pr, merge, deploy, release)`,
  )
}

export type ClearStepChange = { from: number; to: number; was: string; now: string }
export type ClearResult = { id: string; removed: number; progress: [number, number] | null; renumbered: ClearStepChange[]; mergedPrs?: string[]; undoDropped?: true }
export type ClearWaitChange = { id: string; step: ClearStepChange; removed?: { item: string; number: number } }
type ClearNumbers = { remaining: Map<number, number>; removed: Set<number> }
export type ClearDoneResult = { cleared: ClearResult[]; skipped: { id: string; reason: string }[]; waits?: ClearWaitChange[] }
const NOTHING_DONE = "끝난 단계가 없다"

// 끝난 단계를 지울 수 있는 항목인가. 명시 progress 가 있으면 그 값으로, 없으면 단계 줄로 본다
function clearable(item: Item): boolean {
  const progress = progressOf(item)
  return progress !== null && progress[0] > 0 && progress[0] < progress[1]
}

// 「pr=1,merge=2」 의 번호를 새 번호로 바꾼다. 지운 단계를 가리키던 짝은 뺀다. 남은 짝이 없으면 null
function remapStages(value: unknown, numbers: Map<number, number>): string | null {
  if (typeof value !== "string" || !STAGES.test(value)) return null
  const pairs = value.split(",").flatMap((part) => {
    const [kind, number] = part.trim().split("=")
    const to = numbers.get(Number(number))
    return to === undefined ? [] : [`${kind}=${to}`]
  })
  return pairs.length ? pairs.join(",") : null
}

function remapClearUndo(item: Item, numbers: Map<number, number>, removed: boolean): boolean {
  const undo = autoRecord(item)
  if (!undo?.after?.lines || !undo.before?.lines) return false
  const remap = (lines: Nested["lines"]): Nested["lines"] | null => {
    const next: Nested["lines"] = {}
    for (const [key, line] of Object.entries(lines)) {
      if (key.startsWith("rest:")) {
        if (removed) return null
        next[key] = line
        continue
      }
      const to = numbers.get(Number(key))
      if (to === undefined) return null
      const text = (line as Partial<Line> | null)?.text
      next[to] = typeof text === "string" ? { ...(line as Line), text: text.replace(/^(\s*)\d+/, `$1${to}`) } : line
    }
    return next
  }
  const before = remap(undo.before.lines)
  const after = remap(undo.after.lines)
  if (!before || !after) {
    delete item["auto-undo"]
    return true
  }
  item["auto-undo"] = { ...undo, before: { ...undo.before, lines: before }, after: { ...undo.after, lines: after } }
  return false
}

// 지울 완료 줄이 갖고 있던 머지 근거를 merged-pr 에 남긴다. 배포나 릴리스만 가리키는 줄,
// 글의 근거 괄호에 나온 PR, 여러 PR 중 어느 것인지 모르는 마일스톤은 옮기지 않는다.
function compactedMergePrs(item: Item, steps: Step[]): string[] {
  const groups = new Set([...prNumbers(item.pr), ...boardWorkerRows(item).flatMap((row) => [...prNumbers(row.pr)])])
  const known = prNumbers(item["merged-pr"])
  const undone = prNumbers(item["auto-undone"])
  const prs = new Set<string>()
  for (const step of steps.filter((one) => one.done)) {
    const tag = parseEventTag(step.text)
    if (tag) {
      if (tag.event === "merge") prs.add(tag.pr)
      continue
    }
    const explicit = [...withoutEvidence(step.text).matchAll(/#([1-9]\d*)(?![0-9A-Za-z])/g)].map((match) => match[1])
    const candidates = [...groups].filter((pr) => prStages(item, pr)?.merge === step.number)
    if (stageTag(step.text) === "merge" || candidates.length) {
      const linked = explicit.length ? explicit.filter((pr) => candidates.includes(pr)) : candidates
      if (linked.length === 1) prs.add(linked[0])
    } else {
      for (const pr of explicit) if (known.has(pr)) prs.add(pr)
    }
  }
  return [...prs].filter((pr) => !undone.has(pr))
}

// 항목 하나의 끝난 단계를 지우고 남은 단계를 1번부터 다시 매긴다. 건너뛰면 그 이유를 돌려준다
function clearDone(item: Item, mappings: Map<string, ClearNumbers>): ClearResult | string {
  if (item.status === "done") return "done 항목이다. 항목을 지우려면 del 을 쓴다"
  if (hasPrRows(item)) return "PR 줄이 있는 항목은 끝난 단계를 지우지 않는다"
  const progress = progressOf(item)
  if (progress === null || progress[0] === 0) return NOTHING_DONE
  if (progress[0] >= progress[1]) return "모든 단계가 끝난 항목이라 끝난 항목 표시를 그대로 둔다. 항목을 지우려면 del 을 쓴다"
  const [source, lines] = stepSource(item)
  const steps = lines.flatMap((line) => {
    const step = parseStep(line)
    return step ? [step] : []
  })
  if (new Set(steps.map((step) => step[0])).size !== steps.length) return "같은 번호 단계가 둘 이상이라 새 번호를 정하지 못한다"
  const numbers = new Map<number, number>()
  const removedNumbers = new Set<number>()
  const renumbered: ClearResult["renumbered"] = []
  const mergedPrs = compactedMergePrs(item, stepsOf(item).steps)
  let removed = 0
  let undoDropped = false
  if (source !== null) {
    const kept: Line[] = []
    for (const line of lines) {
      const step = parseStep(line)
      if (step && line.done) {
        removedNumbers.add(step[0])
        removed++
        continue
      }
      if (step) {
        const to = numbers.size + 1
        numbers.set(step[0], to)
        const now = line.text.replace(/^(\s*)\d+/, `$1${to}`)
        if (now !== line.text) renumbered.push({ from: step[0], to, was: line.text, now })
        kept.push({ text: now, done: false })
      } else kept.push(line)
    }
    mappings.set(item.id, { remaining: numbers, removed: removedNumbers })
    for (const pr of mergedPrs) item["merged-pr"] = mergedList(item["merged-pr"], pr)
    // 지운 줄까지 필요한 되돌리기 기록은 사본에 남긴다.
    undoDropped = remapClearUndo(item, numbers, removedNumbers.size > 0)
    item[source] = kept
    if ("checks" in item)
      setChecks(
        item,
        checksOf(item).flatMap((one) => {
          const to = numbers.get(one.step)
          return to === undefined ? [] : [{ ...one, step: to }]
        }),
      )
    if ("stages" in item) {
      const stages = remapStages(item.stages, numbers)
      if (stages === null) delete item.stages
      else item.stages = stages
    }
    for (const row of Array.isArray(item.workers) ? (item.workers as Record<string, unknown>[]) : []) {
      if (row === null || typeof row !== "object") continue
      if (typeof row["feature-steps"] === "string") {
        const kept = row["feature-steps"].split(",").flatMap((number) => numbers.get(Number(number)) ?? [])
        if (kept.length > 0) row["feature-steps"] = kept.join(",")
        else delete row["feature-steps"]
      }
      if (typeof row["todo-steps"] === "string") {
        const kept = row["todo-steps"].split(",").flatMap((pair) => {
          const [todo, step] = pair.split("=").map(Number)
          const to = numbers.get(step)
          return to === undefined ? [] : [`${todo}=${to}`]
        })
        if (kept.length > 0) row["todo-steps"] = kept.join(",")
        else delete row["todo-steps"]
      }
      if (!("stages" in row)) continue
      const stages = remapStages(row.stages, numbers)
      // 후속 줄의 stages 는 merge 단계가 있어야 자기 PR 의 머지를 끝낸다. merge 가 빠지면 줄 stages 를 지운다
      if (stages === null || !/merge=/.test(stages)) delete row.stages
      else row.stages = stages
    }
  }
  const explicit = PROGRESS.exec(String(item.progress || ""))
  if (explicit && Number(explicit[2]) > 0) {
    const left = progress[1] - progress[0]
    item.progress = `0/${left}`
    // 명시 진행률이 앞서므로 지운 수도 그 값의 끝낸 수로 알린다
    removed = progress[0]
  }
  return { id: item.id, removed, progress: progressOf(item), renumbered, ...(mergedPrs.length ? { mergedPrs } : {}), ...(undoDropped ? { undoDropped: true } : {}) }
}

// 번호만 있는 조건은 같은 항목, 앞에 항목 id 가 있으면 그 항목의 옛 번호다.
// 참조 대상이 지워진 조건은 사람이 확인할 때까지 대기로 남기되 새 번호의 단계로 해석되지 않게 한다.
function waitReferenceChange(text: string, id: string, mappings: Map<string, ClearNumbers>) {
  const mark = parseStepMark(text)
  if (mark?.mark !== "wait") return null
  const match = /^(?:(\S+)\s+)?([1-9]\d*)(\s*번(?:\s+.+)?)$/.exec(mark.condition ?? "")
  if (!match) return null
  const [, ref, n, suffix] = match
  const item = ref ?? id
  const map = mappings.get(item)
  const number = Number(n)
  const to = map?.remaining.get(number)
  const removed = map?.removed.has(number) ? { item, number } : undefined
  if (!removed && (to === undefined || to === number)) return null
  const condition = removed ? `정리된 단계 ${item} ${n}${suffix}` : `${ref ? ref + " " : ""}${to}${suffix}`
  const now = withStepMark(text, "wait", condition)
  return now === null ? null : { now, removed, number: mark.number }
}

function remapWaits(board: Board, mappings: Map<string, ClearNumbers>, cleared: ClearResult[]): ClearWaitChange[] {
  const waits: ClearWaitChange[] = []
  const changed = new Map(cleared.map((row) => [row.id, new Map(row.renumbered.map((step) => [step.to, step]))]))
  for (const item of board.items) {
    if (item.status === "done") continue
    const [source, lines] = stepSource(item)
    if (source === null) continue
    for (const line of lines) {
      const change = line.done ? null : waitReferenceChange(line.text, item.id, mappings)
      if (!change) continue
      const { now, removed, number } = change
      const moved = changed.get(item.id)?.get(number)
      const step = { from: moved?.from ?? number, to: number, was: moved?.was ?? line.text, now }
      waits.push({ id: item.id, step, ...(removed ? { removed } : {}) })
      if (moved) moved.now = now
      const check = checksOf(item).find((one) => one.step === number)
      if (check?.body === line.text.replace(/^\s*\d+[.)]?\s*/, "")) {
        setChecks(
          item,
          checksOf(item).map((one) => (one.step === number ? { ...one, body: now.replace(/^\s*\d+[.)]?\s*/, "") } : one)),
        )
      }
      line.text = now
    }
    item[source] = lines
    const undo = autoRecord(item)
    for (const saved of [undo?.before?.lines, undo?.after?.lines]) {
      for (const [key, line] of Object.entries(saved ?? {})) {
        const text = (line as Partial<Line> | null)?.text
        const change = typeof text === "string" ? waitReferenceChange(text, item.id, mappings) : null
        if (saved && change) saved[key] = { ...(line as Line), text: change.now }
      }
    }
  }
  return waits
}

// === 자동 반영 기록(머리 주석의 「자동 반영 기록」) ===
// 메모리에서는 줄과 칸을 한 평면의 열쇠로 다룬다. line:<번호>, rest, 칸 이름, feature-report@<워크트리>
export type Snap = Record<string, unknown>
// 기록에 담는 PR 줄의 고정 값(rowCore)
type RowCore = ReturnType<typeof rowCore> & { prs: { repo: string; number: number; merged: boolean }[] }

function workerRowsOf(item: Item): Record<string, unknown>[] {
  return (Array.isArray(item.workers) ? item.workers : []).filter((row): row is Record<string, unknown> => row !== null && typeof row === "object")
}

// 줄은 단계 번호로 열쇠를 삼고 원래 칸(in: details|next)을 함께 남긴다. 단계 줄이 아닌 줄은 칸마다 rest:<칸> 한 덩어리로 자리(at)와 함께 남긴다
export function snapshot(item: Item): Snap {
  const snap: Snap = {}
  const [source] = stepSource(item)
  for (const key of ["details", "next"]) {
    const rest: { text: string; done: boolean; at: number }[] = []
    normalizeLines(item[key] || []).forEach((line, at) => {
      const step = key === source ? parseStep(line) : null
      if (!step) rest.push({ text: line.text, done: line.done, at })
      else if (!(`line:${step[0]}` in snap)) snap[`line:${step[0]}`] = { text: line.text, done: line.done, in: key }
    })
    snap[`rest:${key}`] = rest
  }
  for (const key of AUTO_FIELDS) snap[key] = item[key] ?? null
  for (const row of workerRowsOf(item)) {
    if (typeof row.worktree !== "string") continue
    snap[`feature-report@${row.worktree}`] = row["feature-report"] ?? null
    snap[`pr-row@${row.worktree}`] = row["pr-row"] ?? null
  }
  // PR 줄은 고정 값만 본다. 자동 상태는 되돌린 뒤 다시 계산하므로 틱마다 바뀌어도 되돌리기를 막지 않는다
  const rows = prRowsOf(item)
  snap["pr-rows-order"] = rows.length ? rows.map((row) => row.id) : null
  for (const row of rows) snap[`pr-row:${row.id}`] = rowCore(row)
  return snap
}

const sameValue = (a: unknown, b: unknown): boolean => JSON.stringify(a ?? null) === JSON.stringify(b ?? null)

function nested(flat: Snap): Nested {
  const out: Nested = { lines: {}, fields: {} }
  for (const [key, value] of Object.entries(flat)) {
    if (key.startsWith("line:")) out.lines[key.slice(5)] = value
    else if (key.startsWith("rest:")) out.lines[key] = value
    else out.fields[key] = value
  }
  return out
}

function flat(value: unknown): Snap {
  const out: Snap = {}
  const record = (value ?? {}) as Partial<Nested>
  for (const [key, line] of Object.entries(record.lines ?? {})) out[key.startsWith("rest:") ? key : `line:${key}`] = line
  for (const [key, field] of Object.entries(record.fields ?? {})) out[key] = field
  return out
}

function autoRecord(item: Item): AutoRecord | null {
  const value = item["auto-undo"]
  return value !== null && typeof value === "object" && !Array.isArray(value) ? (value as AutoRecord) : null
}

export function undonePrs(item: Item): string[] {
  return Array.isArray(item["auto-undone"]) ? item["auto-undone"].map(String) : [...prNumbers(item["auto-undone"])]
}

// 명령 직전 값(pre)과 지금 값을 비교해 기록을 만들거나 늘린다
export function recordAuto(item: Item, pre: Snap, flag: AutoFlag, now: Date): void {
  const post = snapshot(item)
  const changed = [...new Set([...Object.keys(pre), ...Object.keys(post)])].filter((key) => !sameValue(pre[key], post[key]))
  const old = autoRecord(item)
  const matches = old !== null && old.kind === flag.kind && String(old.pr) === flag.pr
  let before = matches ? flat(old.before) : {}
  let after = matches ? flat(old.after) : {}
  if (flag.extend) {
    if (!matches || !changed.length || now.getTime() - Date.parse(old.at) > AUTO_EXTEND_MS) return
    if (!Object.keys(after).every((key) => sameValue(pre[key], after[key]))) return
  } else if (!changed.length) return
  if (!matches) {
    before = {}
    after = {}
  }
  for (const key of changed) {
    if (!(key in before)) before[key] = pre[key] ?? null
    after[key] = post[key] ?? null
  }
  for (const key of Object.keys(after))
    if (sameValue(before[key], after[key])) {
      delete before[key]
      delete after[key]
    }
  // 바꾼 값이 모두 원래대로 돌아왔으면 되돌릴 것이 없어 기록을 지운다
  if (!Object.keys(after).length) {
    if (matches) delete item["auto-undo"]
    return
  }
  item["auto-undo"] = { kind: flag.kind, pr: flag.pr, at: matches ? old.at : localIso(now), before: nested(before), after: nested(after), ...(matches && old.rowsFixed ? { rowsFixed: true } : {}) }
}

// 줄을 고쳐 항목이 끝날 때 상태와 함께 바뀌는 칸
const ROW_FIX_FIELDS = ["worktree", "feature-final-pr"]

// 두 줄이 PR 과 진행 문구 말고는 같은가. 순번, 이름처럼 표가 정하는 값을 본다
const sameTableRow = (a: RowCore, b: RowCore): boolean => sameValue({ ...a, prs: 0, progress: 0, "wait-note": 0 }, { ...b, prs: 0, progress: 0, "wait-note": 0 })

// 머지한 PR 을 줄에서 빼면 그 줄의 기록에는 그때 지워진 진행 문구만 남는다. 그 줄이 뒤에 또 바뀌었으면 되돌리기를 거절하지 않고,
// 지금 줄을 두고 새로 적지 않은 문구만 돌리게 기록을 지금 줄에 맞춘다
function followText(before: Snap, after: Snap, now: Snap): void {
  for (const key of Object.keys(after)) {
    if (!key.startsWith("pr-row:") || sameValue(now[key], after[key])) continue
    const [was, then, row] = [before[key], after[key], now[key]] as (RowCore | null | undefined)[]
    if (!was || !then || !sameTableRow(was, then) || !sameValue(was.prs, then.prs)) continue
    delete before[key]
    delete after[key]
    if (!row) continue
    // 뒤 값이 빈 칸만 반영이 지운 문구다. 사람이 적었다가 지운 문구는 돌리지 않는다
    const text = (field: "progress" | "wait-note") => row[field] ?? (then[field] === null ? was[field] : null)
    before[key] = { ...row, progress: text("progress"), "wait-note": text("wait-note") }
    after[key] = row
  }
}

// 자동 반영 뒤에 줄을 고쳤으면(pr-row --detach, --move) 그 반영 때문에 함께 바뀐 값을 기록에 더한다. 빠지면 되돌린 뒤에도 머지 표시와 마지막 PR 이 남는다.
// 줄을 고친 일 자체와 반영 전에 적힌 마지막 PR 은 되돌리지 않는다. 항목 상태는 되돌릴 때 줄을 보고 정한다. pre 는 줄을 고치기 직전 모습, moved 는 줄에 건 PR 이다
function recordRowFix(item: Item, pre: Snap, moved?: string): void {
  const record = autoRecord(item)
  if (!record) return
  const [before, after, post] = [flat(record.before), flat(record.after), snapshot(item)]
  followText(before, after, pre)
  // 이 반영이 머지로 적은 PR 을 줄에 걸면 그 줄의 머지 표시도 반영에서 나온 것이다. 되돌리면 PR 은 그 줄에 남고 표시만 빠지게 적는다
  if (record.kind === "merge" && "merged-pr" in before && !mergedPrs({ id: item.id, "merged-pr": before["merged-pr"] }).has(record.pr)) {
    const pr = Number(record.pr)
    const marked = (snap: Snap) => Object.keys(snap).filter((key) => key.startsWith("pr-row:") && (snap[key] as RowCore).prs.some((one) => one.number === pr && one.merged))
    const unmarked = (row: RowCore) => row.prs.map((one) => (one.number === pr ? { ...one, merged: false } : one))
    // 기록이 이 PR 의 머지 표시와 그때 지워진 진행 문구만 담은 줄인가. 순번처럼 표가 정하는 값은 뒤에 바뀌어도 된다.
    // 반영이 만들었거나 PR 까지 건 줄은 아니다. 그런 줄을 고쳤으면 전처럼 되돌리기가 거절한다
    const own = (key: string) => {
      const [was, now, seen] = [before[key], after[key], pre[key]] as (RowCore | null)[]
      if (!was || !now || !seen) return false
      const texts = (row: RowCore) => [row.prs, row.progress, row["wait-note"]]
      return sameTableRow(was, now) && sameValue(was.prs, unmarked(now)) && sameValue(texts(seen), texts(now))
    }
    const [old, marks] = [marked(pre), marked(post)]
    // 줄을 다시 고칠 때마다 새로 적는다. 반영 전부터 있던 표시는 기록에 없으므로 그대로 둔다
    if (old.every(own) && marks.every((key) => !(key in before) || own(key)))
      for (const key of new Set([...old, ...marks])) {
        const [was, now] = [before[key] ?? pre[key], post[key]] as RowCore[]
        before[key] = { ...now, prs: unmarked(now), progress: was.progress, "wait-note": was["wait-note"] }
        after[key] = now
        if (!sameValue(before[key], now)) continue
        delete before[key]
        delete after[key]
      }
  }
  followText(before, after, post)
  const without = structuredClone(item)
  restoreAuto(without, before)
  if (!rowsItemDone(without, openStepCount(without))) {
    for (const key of ROW_FIX_FIELDS) {
      if (sameValue(pre[key], post[key]) || (key in after && !sameValue(pre[key], after[key]))) continue
      if (!(key in before)) before[key] = pre[key]
      after[key] = post[key]
    }
  } else if (moved !== undefined && before["feature-final-pr"] === null) {
    // 반영이 없었어도 끝났을 항목이면 줄을 고친 일이 끝낸 것이라 위 칸을 더하지 않는다.
    // 이미 마지막 PR 이 적혀 있으면 fixRowPr 가 줄을 다시 끝낸 PR 을 적지 않으므로, 되돌릴 때 그 PR 이 남게 앞 값으로 적는다
    before["feature-final-pr"] = prValue(moved)
  }
  item["auto-undo"] = { ...record, before: nested(before), after: nested(after), rowsFixed: true }
}

// 사람이 줄의 문구 칸을 썼으면(pr-row --progress, --wait) 반영이 지운 옛 문구를 기록에서 비운다. 그 칸을 다시 비웠을 때 되돌리기가 옛 문구를 살리지 않는다.
// 반영이 지우지 않은 칸과 뒤 값은 그대로 두어, 거절하는 조건은 바뀌지 않는다
function forgetText(item: Item, row: PrRow, fields: ("progress" | "wait-note")[]): void {
  const record = autoRecord(item)
  const key = `pr-row:${row.id}`
  const [was, then] = [record?.before.fields[key], record?.after.fields[key]] as (RowCore | null | undefined)[]
  if (!record || !was || !then) return
  const cleared = fields.filter((field) => then[field] === null)
  const next = { ...was, ...Object.fromEntries(cleared.map((field) => [field, null])) }
  item["auto-undo"] = { ...record, before: { ...record.before, fields: { ...record.before.fields, [key]: next } } }
}

function autoLabel(key: string): string {
  return key.startsWith("line:") ? `${key.slice(5)} 번 줄` : key.startsWith("rest:") ? `${key.slice(5)} 의 단계가 아닌 줄` : `${key} 칸`
}

// 기록의 before 로 줄과 칸을 돌린다
function restoreAuto(item: Item, before: Snap): void {
  for (const [key, value] of Object.entries(before)) {
    if (AUTO_FIELDS.includes(key)) {
      if (value === null) delete item[key]
      else item[key] = value
    } else if (key.startsWith("feature-report@")) {
      const row = workerRowsOf(item).find((one) => one.worktree === key.slice("feature-report@".length))
      if (row && value === null) delete row["feature-report"]
      else if (row) row["feature-report"] = value
    } else if (key.startsWith("pr-row@")) {
      const row = workerRowsOf(item).find((one) => one.worktree === key.slice("pr-row@".length))
      if (row) setWorkerRow(row, { via: "restore", rowId: value === null ? null : String(value) })
    }
  }
  restoreRows(item, before)
  const lineKeys = Object.keys(before).filter((key) => key.startsWith("line:"))
  const restKeys = Object.keys(before).filter((key) => key.startsWith("rest:"))
  if (!lineKeys.length && !restKeys.length) return
  const lists: Record<string, Line[]> = { details: normalizeLines(item.details || []), next: normalizeLines(item.next || []) }
  const [source] = stepSource(item)
  for (const key of lineKeys) {
    const number = Number(key.slice(5))
    const value = before[key] as (Line & { in?: string }) | null
    const at = source ? lists[source].findIndex((line) => parseStep(line)?.[0] === number) : -1
    if (at >= 0) lists[source!].splice(at, 1)
    if (value === null) continue
    // 원래 칸으로 돌린다. 같은 칸에 있었으면 그 자리에, 아니면 끝에 넣는다
    const home = value.in === "next" || value.in === "details" ? value.in : (source ?? "details")
    const line = { text: value.text, done: value.done }
    if (at >= 0 && home === source) lists[home].splice(at, 0, line)
    else lists[home].push(line)
  }
  const [restored] = stepSource(lists)
  for (const key of restKeys) {
    const name = key.slice(5)
    if (!(name in lists)) continue
    const kept = lists[name].filter((line) => name === restored && parseStep(line) !== null)
    for (const line of [...(before[key] as { text: string; done: boolean; at: number }[])].sort((a, b) => a.at - b.at)) {
      kept.splice(Math.min(line.at, kept.length), 0, { text: line.text, done: line.done })
    }
    lists[name] = kept
  }
  for (const name of ["details", "next"]) {
    if (lists[name].length) item[name] = lists[name]
    else delete item[name]
  }
}

// 기록의 before 로 PR 줄을 돌린다. 줄마다 고정 값을 돌리고 순서를 맞춘 뒤 자동 상태를 다시 계산한다
function restoreRows(item: Item, before: Snap): void {
  const keys = Object.keys(before).filter((key) => key.startsWith("pr-row:"))
  if (!keys.length && !("pr-rows-order" in before)) return
  const current = new Map(prRowsOf(item).map((row) => [row.id, row]))
  for (const key of keys) {
    const id = key.slice("pr-row:".length)
    const value = before[key] as ReturnType<typeof rowCore> | null
    if (value === null) {
      current.delete(id)
      continue
    }
    const row: PrRow = {
      ...(current.get(id) ?? { status: "" }),
      id,
      number: value.number as number | null,
      name: String(value.name),
      requirements: value.requirements as string[],
      after: value.after as string[],
      prs: (value.prs as { repo: string; number: number; merged: boolean }[]).map((pr) => ({ repo: pr.repo, number: pr.number, ...(pr.merged ? { merged: true } : {}) })),
    }
    if (value.was === null) delete row.was
    else row.was = value.was as number
    if (value.progress === null) delete row.progress
    else row.progress = value.progress as PrRow["progress"]
    if (value["wait-note"] === null) delete row["wait-note"]
    else row["wait-note"] = String(value["wait-note"])
    current.set(id, row)
  }
  const order = "pr-rows-order" in before ? ((before["pr-rows-order"] as string[] | null) ?? []) : [...current.keys()]
  const rows = [...order.flatMap((id) => current.get(id) ?? []), ...[...current.values()].filter((row) => !order.includes(row.id))]
  if (rows.length) item["pr-rows"] = rows
  else delete item["pr-rows"]
  // 반영 뒤 지워지는 줄에 배정된 워커가 있으면 배정을 풀고 표시를 남긴다. 없는 줄을 가리키는 배정이 남으면 그 워커의 PR 을 줄에 걸지 못한다
  const left = new Set(rows.map((row) => row.id))
  for (const worker of workerRowsOf(item)) {
    if (typeof worker["pr-row"] !== "string" || left.has(worker["pr-row"])) continue
    setWorkerRow(worker, { via: "release", lost: true })
  }
  settleRows(item)
}

// 명령 갈래의 본문은 옛 인자 꼴(A)을 읽는다. 기존 쓰기는 true, 바뀐 것이 없으면 false, 결과를 내는 쓰기는 결과 값이다.
// 거절은 Refused 를 던진다. 거절해도 받은 보드를 되돌리지 않는다
function apply(a: A, board: Board, warn: Warn, now: Date): boolean | OpValue | Unchanged {
  if (a.cmd === "del-done" && a.all) {
    const removed = board.items.filter((item) => item.status === "done" && !(a.except ?? []).includes(item.id))
    if (!removed.length) return new Unchanged({ deleted: [] })
    board.items = board.items.filter((item) => !removed.includes(item))
    return { deleted: removed.map((item) => item.id) }
  }
  if (a.cmd === "clear-done") {
    let targets: Item[]
    if (a.all) targets = board.items.filter((item) => item.status !== "done" && !(a.except ?? []).includes(item.id))
    else {
      const item = find(board, a.id ?? "")
      if (!item) throw noItem(a.id ?? "")
      targets = [item]
    }
    const cleared: ClearResult[] = []
    const skipped: ClearDoneResult["skipped"] = []
    const mappings = new Map<string, ClearNumbers>()
    for (const item of targets) {
      const result = clearDone(item, mappings)
      if (typeof result !== "string") cleared.push(result)
      // 묶음은 끝난 단계가 있는데 건너뛴 항목만 알린다. 지울 것이 없는 항목까지 알리면 출력이 보드 전체가 된다
      else if (!a.all || result !== NOTHING_DONE) skipped.push({ id: item.id, reason: result })
    }
    if (a.all)
      for (const id of a.except ?? []) {
        const item = find(board, id)
        if (item && item.status !== "done" && clearable(item)) skipped.push({ id, reason: "열린 단계 승인이 있다" })
      }
    if (!cleared.length) return new Unchanged({ cleared, skipped })
    const waits = remapWaits(board, mappings, cleared)
    return { cleared, skipped, ...(waits.length ? { waits } : {}) } satisfies ClearDoneResult
  }
  if (!a.id) throw new Refused("id 가 필요하다")
  const id = a.id
  if (a.cmd === "undo") {
    const item = find(board, id)
    if (!item) throw noItem(id)
    const record = autoRecord(item)
    if (!record) throw new Refused(`되돌릴 자동 반영이 없다: ${id}`)
    const now = snapshot(item)
    const after = flat(record.after)
    const before = flat(record.before)
    followText(before, after, now)
    // 줄을 고친 기록에 상태가 없으면 이 칸들은 줄을 고쳐 항목을 끝낼 때 바뀐 것이다. 뒤에 바뀌었으면 거절하지 않고 지금 값을 두고, 둔 칸을 결과에 적는다
    const kept: string[] = []
    if (record.rowsFixed && !("status" in after))
      for (const key of ROW_FIX_FIELDS) {
        // 반영이 직접 지운 마지막 PR 은 앞 값을 잃지 않게 전처럼 거절한다
        if (sameValue(now[key], after[key]) || (key === "feature-final-pr" && after[key] === null)) continue
        if (key in after && !sameValue(now[key], before[key])) kept.push(key)
        delete before[key]
        delete after[key]
      }
    const moved = Object.keys(after).filter((key) => !sameValue(now[key], after[key]))
    if (moved.length) throw new Refused(`반영 뒤 바뀐 것이 있어 되돌리지 않는다: ${moved.map(autoLabel).join(", ")}`)
    const pr = String(record.pr)
    const current = keptPrs(item.pr)
    const closed = item.status === "done" && rowsItemDone(item, openStepCount(item))
    restoreAuto(item, before)
    if (closed && hasPrRows(item)) {
      if (!rowsItemDone(item, openStepCount(item))) {
        // 상태가 기록에 없으면 반영 뒤 줄을 고쳐 끝난 항목이다. 줄이나 단계가 다시 열렸으면 doing 이다
        if (!("status" in before)) item.status = "doing"
      } else if (record.rowsFixed && before.status !== "decide" && absorbedIds(item).length === 0) {
        // 줄을 고쳐 이 반영이 없었어도 끝났을 항목이 됐으면 다시 열지 않는다. 줄을 고치지 않았으면 기록대로 돌린다.
        // decide 항목은 PR 줄이 모두 머지된 것만으로 끝나지 않으므로(settleStatus) 줄을 고쳤어도 기록대로 decide 로 돌린다
        item.status = "done"
        if ("worktree" in before) delete item.worktree
      }
    }
    if (record.kind === "merge" || record.kind === "link") {
      item["auto-undone"] = [...new Set([...undonePrs(item), pr])]
      // 반영 전의 PR 에 그 뒤로 이은 PR 을 더하고 되돌리는 PR 만 뺀다
      const remaining = [...new Set([...keptPrs(item.pr), ...current])].filter((number) => number !== pr)
      if (remaining.length) item.pr = prValue(remaining.join(", "))
      else delete item.pr
    }
    if (record.kind === "check") {
      // 다시 연 단계의 확인을 지운다. 코디네이터가 다시 붙일 때까지 루프가 돌리지 않는다
      const reopened = new Set(
        Object.keys(record.after?.lines ?? {})
          .filter((key) => /^\d+$/.test(key))
          .map(Number),
      )
      setChecks(
        item,
        checksOf(item).filter((one) => !reopened.has(one.step)),
      )
    }
    delete item["auto-undo"]
    return { undone: { id, kind: record.kind, pr, ...(kept.length ? { kept } : {}) } }
  }
  if (a.cmd === "step-check") {
    const item = find(board, id)
    if (!item) throw noItem(id)
    const number = Number(a.status)
    const rest = checksOf(item).filter((one) => one.step !== number)
    if (a.clear) {
      if (rest.length === checksOf(item).length) throw new Refused(`${number} 번 단계에 붙은 확인이 없다: ${id}`)
      setChecks(item, rest)
      return { check: { id, step: number, cleared: true } }
    }
    // CLI 는 인자 해석이 먼저 막는다. 동작 값을 바로 넘기는 호출부도 예외 대신 거절을 받게 같은 조건을 본다
    if (!a.run?.trim() || !a.expect || !/^#?[1-9]\d*$/.test(a.fields.pr ?? ""))
      throw new Refused("step-check 에는 id, 단계 번호와 --run, --expect, --pr(PR 번호 하나)가 필요하다. 떼려면 --clear 만 준다")
    const { lines, index } = findStep(item, id, number)
    if (lines[index].done) throw new Refused(`${number} 번 단계는 이미 끝났다. 끝난 단계에는 확인을 붙이지 않는다: ${id}`)
    // 사건 단계는 보드 맞추기가 사건(머지, 배포, 릴리스)으로 끝내므로 확인이 돌기 전에 닫힌다. 일반 단계에만 붙인다
    if (parseEventTag(lines[index].text) || stageTag(lines[index].text) || stageNumbers(item).includes(number)) {
      throw new Refused(`${number} 번 단계는 사건 단계라 사건이 끝낸다. 확인은 배포 뒤 확인 같은 일반 단계에 붙인다: ${id}`)
    }
    const body = lines[index].text.replace(/^\s*\d+[.)]?\s*/, "")
    const check: StepCheck = { step: number, run: a.run!.trim(), expect: a.expect!, pr: a.fields.pr!.replace("#", ""), attachedAt: now.toISOString(), body }
    setChecks(item, [...rest, check])
    return { check: { id, ...check } }
  }
  if (a.cmd === "feature-advance") {
    const item = find(board, id)
    if (!item) throw noItem(id)
    const pr = a.fields.pr
    const reporters = (Array.isArray(item.workers) ? item.workers : []) as Record<string, unknown>[]
    const reporter = a.report ? reporters.find((row) => row.dispatch === a.report && row["feature-report"]) : undefined
    if (a.report && (!reporter || reporter.status !== "done")) throw new Refused(`완료 보고를 받은 worker 줄이 없다: ${id}`)
    const merged = mergedPrs(item)
    if ((pr && (merged.has(pr) || undonePrs(item).includes(pr))) || reporter?.["feature-report"] === "done") return false
    // CLI 는 --if-rev 를 반드시 받는다. orch 는 계획 함수가 잠금 안에서 다시 계산하거나 줄을 비교하므로 지문 없이 부른다(설계 DECISION7)
    if (a.ifRev !== undefined && linesRev(item) !== a.ifRev) throw new Refused(`읽은 뒤 ${id} 의 줄이 바뀌어 저장하지 않았다. 다시 읽어 판정한다`, "stale")
    if (a.ifPrRev !== undefined && prRowsRev(item) !== a.ifPrRev) throw new Refused(`읽은 뒤 ${id} 의 PR 줄이 바뀌어 저장하지 않았다. 다시 읽어 판정한다`, "stale")
    const [source, lines] = stepSource(item)
    if (!source) throw new Refused(`기능 단계가 없다: ${id}`)
    const done = new Set(a.advanceDone!.split(",").filter(Boolean).map(Number))
    for (const line of lines) {
      const number = parseStep(line)?.[0]
      if (number !== undefined && done.delete(number)) line.done = true
    }
    if (done.size) throw new Refused(`끝낼 단계가 없다: ${id}`)
    // 더할 단계를 이미 맡은 열린 줄(미리 적은 `기능 implementation 2/4` 등)이 있으면 더하지 않고 그 줄을 다음 단계로 둔다
    // PR 줄이 있는 항목은 구현 이후를 PR 줄로 진행하므로 다음 구현 단계 줄을 더하지 않는다
    const add = hasPrRows(item) && a.advanceAdd && laterStage(a.advanceAdd.replace(/^\[(?:auto|ask)\] /, "")) ? undefined : a.advanceAdd
    const addStage = add ? featureStageOfLine(`1. ${add}`) : undefined
    if (add && !(addStage && openFeatureStageLine(lines, addStage))) {
      refuseLine(add)
      const number = Math.max(0, ...lines.map((line) => parseStep(line)?.[0] ?? 0)) + 1
      lines.push({ text: `${number}. ${add}`, done: false })
    }
    item[source] = lines
    // 합친 항목의 정할 것은 다른 작업의 것일 수 있다. 단계를 끝내도 decide 와 고를 안을 적은 progress 를 둔다
    if (item.status !== "decide" || absorbedIds(item).length === 0) {
      delete item.progress
      item.status = a.status
      if (a.status === "done") delete item.worktree
    }
    if (pr) {
      const remaining = keptPrs(item.pr).filter((number) => number !== pr)
      if (remaining.length) item.pr = prValue(remaining.join(", "))
      else delete item.pr
      item["merged-pr"] = prValue([...merged, pr].join(", "))
      if (a.advanceFinal) item["feature-final-pr"] = prValue(pr)
    } else if (reporter) {
      reporter["feature-report"] = "done"
      if (a.advanceFinal) item["feature-final-report"] = a.report
    }
    if (!item.feature && a.fields.feature && a.fields["feature-repo"]) {
      item.feature = a.fields.feature
      item["feature-repo"] = a.fields["feature-repo"]
    }
    // 설계 단계 완료와 표의 PR 줄 생성을 같은 저장에 담는다. 줄이 있는 항목의 상태는 줄과 남은 단계로 정한다
    const mergedPr = a.prRow === undefined ? undefined : { row: Number(a.prRow), repo: a.repo!, number: Number(pr) }
    const applied = a.prRows !== undefined ? applyDesign(item, a.prRows, a.design!, mergedPr, a.settle) : null
    if (hasPrRows(item)) {
      settleStatus(item, a.settle)
      // 합친 항목은 다른 할 일 때문에 열어 두어도 이 기능의 마지막 단계는 끝났다
      if (!rowsItemDone(item, openStepCount(item))) {
        delete item["feature-final-pr"]
        delete item["feature-final-report"]
      }
    }
    return applied ?? true
  }
  if (a.cmd === "pr-rows-apply") {
    const item = find(board, id)
    if (!item) throw noItem(id)
    // 틀린 --links 는 표를 쓰기 전에 거절한다
    const links = a.links === undefined ? null : parseLinks(a.links)
    const pr = a.fields.pr
    // 같은 커밋은 표를 다시 쓰지 않는다. --links 가 있으면 그 줄의 PR 과 머지만 적는다
    if (item["pr-rows-design"] === a.design || (pr && undonePrs(item).includes(pr))) {
      if (!links?.length || !applyLinks(item, links)) return false
      return { "pr-rows": { linked: true } }
    }
    if (a.ifDesign !== undefined && String(item["pr-rows-design"] ?? "") !== a.ifDesign) throw new Refused(`읽은 뒤 ${id} 의 설계 반영이 바뀌어 저장하지 않았다. 다시 읽어 판정한다`, "stale")
    const applied = applyDesign(item, a.prRows!, a.design!)
    if (pr && !mergedPrs(item).has(pr)) movePrToMerged(item, pr)
    // 손으로 적은 진행률은 새 줄을 세지 않은 값이다. decide 항목의 progress 는 고를 안을 적은 글이다
    if (item.status !== "decide") delete item.progress
    if (links?.length && applyLinks(item, links)) return { "pr-rows": { ...(applied["pr-rows"] as Record<string, unknown>), linked: true } }
    return applied
  }
  if (a.cmd === "pr-row-merge") {
    const item = find(board, id)
    if (!item) throw noItem(id)
    const pr = a.fields.pr!
    if (mergedPrs(item).has(pr) || undonePrs(item).includes(pr)) return false
    if (a.ifPrRev !== undefined && prRowsRev(item) !== a.ifPrRev) throw new Refused(`읽은 뒤 ${id} 의 PR 줄이 바뀌어 저장하지 않았다. 다시 읽어 판정한다`, "stale")
    if (a.prRow !== undefined && rowsOfPr(item, a.repo ?? "", Number(pr)).length === 0) {
      const target = prRowsOf(item).find((row) => row.number === Number(a.prRow))
      if (!target || target.prs.length > 0) throw new Refused(`PR #${pr} 를 걸 빈 PR 줄 ${a.prRow} 이 없다: ${id}`)
      addRowPr(target, a.repo ?? "", Number(pr))
    }
    const rows = mergeRowPr(item, a.repo ?? "", Number(pr))
    if (!rows.length) throw new Refused(`PR #${pr} 가 걸린 PR 줄이 없다: ${id}`)
    movePrToMerged(item, pr)
    // decide 항목의 progress 는 고를 안을 적은 글이다
    if (item.status !== "decide") delete item.progress
    settleStatus(item, a.settle)
    // 항목을 열어 두어도 적는다. 마무리를 다시 실행할 때 기능의 마지막 PR 인지 이 칸으로 안다
    if (rowsItemDone(item, openStepCount(item))) item["feature-final-pr"] = prValue(pr)
    return { "pr-row": { merged: rows.filter(rowMerged).map(briefRow), status: item.status } }
  }
  if (a.cmd === "pr-row-sync") {
    const item = find(board, id)
    if (!item) throw noItem(id)
    let facts: unknown = a.facts
    if (typeof a.facts === "string")
      try {
        facts = JSON.parse(a.facts)
      } catch {
        throw new Refused("--facts 는 JSON 객체다")
      }
    if (facts === null || typeof facts !== "object" || Array.isArray(facts)) throw new Refused("--facts 는 JSON 객체다")
    const before = JSON.stringify(item["pr-rows"] ?? null)
    for (const row of prRowsOf(item)) {
      const fact = (facts as Record<string, unknown>)[row.id]
      if (fact === null || typeof fact !== "object") continue
      const { open, decision } = fact as { open?: { status?: unknown; wait?: unknown } | null; decision?: unknown }
      if (open === null) delete row.open
      else if (open !== undefined) {
        const wait = typeof open.wait === "string" ? open.wait.trim() : ""
        // 빈 상태는 열린 PR 없이 해결할 이유만 있을 때다(머지 없이 닫힌 PR)
        if (!OPEN_ORDER.includes(String(open.status)) && !(open.status === "" && wait)) throw new Refused(`--facts 의 open.status 는 ${OPEN_ORDER.join(", ")} 중 하나다: ${String(open.status)}`)
        row.open = { status: String(open.status), ...(wait ? { wait } : {}) }
      }
      if (decision === true) row.decision = true
      else if (decision === false) delete row.decision
    }
    settleRows(item)
    return JSON.stringify(item["pr-rows"] ?? null) !== before
  }
  if (a.cmd === "pr-row") {
    const item = find(board, id)
    if (!item) throw noItem(id)
    if (!hasPrRows(item)) throw new Refused(`PR 줄이 없는 항목이다: ${id}. PR 줄은 PR 나눔 표가 있는 설계 PR 이 머지될 때 생긴다`)
    const row = pickRow(item, a.rowId !== undefined ? { rowId: a.rowId } : { number: Number(a.status) })
    if (typeof row === "string" || row === null) throw new Refused(row ?? `PR 줄을 고르지 못했다: ${id}`)
    // 잘못 붙은 PR 을 떼거나 옮기는 일은 머지로 표시된 줄에도 한다. 잘못 붙은 머지 PR 이 줄을 머지됨으로 만든 경우를 바로잡는다
    if (a.detach !== undefined || a.move !== undefined) {
      const pre = snapshot(item)
      const fixed = fixRowPr(item, id, row, a)
      recordRowFix(item, pre, a.move)
      return fixed
    }
    if (rowMerged(row)) throw new Refused(`머지된 PR 줄은 고치지 않는다: ${id} ${rowLabel(row) || row.name}. 잘못 붙은 PR 은 --detach 나 --move 로 고친다`)
    if (a.drop) {
      // 표에서 빠진 줄의 PR 을 머지 없이 닫은 뒤 코디네이터가 그 줄을 치운다. 남겨 두면 그 줄이 항목 완료를 계속 막는다
      if (row.number !== null) throw new Refused(`PR 나눔 표에 있는 줄은 치우지 않는다: ${id} ${rowLabel(row)}. 설계의 표에서 먼저 뺀다`)
      if (row.prs.some((pr) => pr.merged === true)) throw new Refused(`머지된 PR 이 걸린 줄은 치우지 않는다: ${id} ${row.name}`)
      const text = rowText(row)
      item["pr-rows"] = prRowsOf(item).filter((one) => one.id !== row.id)
      for (const worker of workerRowsOf(item)) {
        if (worker["pr-row"] === row.id) setWorkerRow(worker, { via: "release", lost: true })
      }
      settleRows(item)
      return { "pr-row": { ...briefRow(row), text, dropped: true } }
    }
    const text = (value: string, label: string): string => {
      const trimmed = value.trim()
      if (/[\r\n]/.test(trimmed)) throw new Refused(`${label} 은 한 줄로 적는다`)
      return trimmed
    }
    if (a.fields.progress !== undefined) {
      const progress = text(a.fields.progress, "진행 문구")
      // 적을 때의 자동 상태를 함께 넣어 둔다. 뒤에 상태가 달라지면 화면이 지금 상태를 괄호로 붙인다
      if (progress) row.progress = { text: progress, status: row.status }
      else delete row.progress
    }
    if (a.wait !== undefined) {
      const wait = text(a.wait, "기다림")
      if (wait) row["wait-note"] = wait
      else delete row["wait-note"]
    }
    forgetText(item, row, [...(a.fields.progress !== undefined ? (["progress"] as const) : []), ...(a.wait !== undefined ? (["wait-note"] as const) : [])])
    if (a.assign !== undefined) {
      const worker = workerRowsOf(item).find((one) => one.worktree === a.assign)
      if (!worker) throw new Refused(`worker 줄이 없다: ${id} ${a.assign}`)
      setWorkerRow(worker, { via: "assign", row, repo: a.repo ?? "", merged: [...mergedPrs(item)] })
    }
    settleRows(item)
    return { "pr-row": { ...briefRow(row), text: rowText(row) } }
  }
  if (a.cmd === "worker-link") {
    const item = find(board, id)
    if (!item) throw noItem(id)
    const rows = (Array.isArray(item.workers) ? item.workers : []) as Array<Record<string, unknown>>
    const row = rows.find((one) => one !== null && typeof one === "object" && one.worktree === a.fields.worktree)
    if (!row) throw new Refused(`worker 줄이 없다: ${id} ${a.fields.worktree}`)
    const number = (a.fields.pr as string).match(/\d+/)![0]
    const list = [...new Set([...keptPrs(item.pr), number])].join(", ")
    const next = prValue(number)
    const nextItem = prValue(list)
    // 배정된 PR 줄에도 실제 PR 을 더한다. 워커를 끝내거나 바꿔도 줄의 PR 은 남는다
    const prRow = prRowsOf(item).find((one) => one.id === row["pr-row"])
    const added = prRow ? addRowPr(prRow, a.repo ?? "", Number(number)) : false
    if (row.pr === next && item.pr === nextItem && !added) return false
    row.pr = next
    item.pr = nextItem
    if (added) settleRows(item)
    return true
  }
  if (a.cmd === "worker-set") {
    const item = find(board, id)
    if (!item) throw noItem(id)
    const rows = (Array.isArray(item.workers) ? item.workers : []) as Array<Record<string, unknown>>
    const row = rows.find((one) => one !== null && typeof one === "object" && one.worktree === a.fields.worktree)
    if (!row || a.fields.pr === undefined) return false
    const next = a.fields.pr === "" ? null : prValue(a.fields.pr)
    if (row.pr === next) return false
    row.pr = next
    return true
  }
  if (a.cmd === "worker-add" || a.cmd === "worker-end") {
    let item = find(board, id)
    if (!item && a.featureStages && a.fields.title) {
      item = { id, title: a.fields.title, createdAt: localIso(now) }
      board.items.push(item)
    }
    if (!item) throw noItem(id)
    const stamp = localIso(now)
    const rows = (Array.isArray(item.workers) ? item.workers : []) as Worker[]
    const work = (row: Worker) => ["impl", "follow"].includes(row.role)
    let assigned: PrRow | undefined
    let move: RowMove | undefined
    // 줄을 고를 근거가 없어 붙이지 않았을 때 알릴 글
    let unpicked: string | undefined
    if (a.cmd === "worker-add") {
      if (!("workers" in item) && a.keepCurrent && typeof item.worktree === "string" && item.worktree.trim()) {
        const working = Boolean(item.worktree && a.keepDispatch)
        // 줄의 pr 은 번호 하나다. 항목에 PR 이 여럿이면 어느 것이 이 worker 의 것인지 몰라 비운다. 항목의 pr 칸은 그대로다
        const prs = keptPrs(item.pr)
        rows.push({
          role: a.keepCurrent,
          dispatch: a.keepDispatch ?? null,
          worktree: String(item.worktree ?? ""),
          branch: typeof item.branch === "string" ? item.branch : null,
          pr: prs.length === 1 ? prValue(prs[0]) : null,
          status: working ? "working" : "done",
          at: stamp,
          endedAt: working ? null : stamp,
        })
      }
      let row = rows.find((row) => row.worktree === a.fields.worktree)
      if (!row) {
        row = { role: a.status!, dispatch: null, worktree: a.fields.worktree!, branch: null, pr: null, status: "working", at: stamp, endedAt: null }
        rows.push(row)
      }
      const sameLostDispatch = row.status === "lost" && a.dispatch === row.dispatch
      const changedBranch = Boolean(row.branch && a.fields.branch && row.branch !== a.fields.branch)
      if (a.dispatch !== undefined) row.dispatch = a.dispatch
      if (a.fields.branch !== undefined) row.branch = a.fields.branch
      if (a.fields.stages !== undefined) row.stages = a.fields.stages.replace(/\s+/g, "")
      if (a.featureStages) {
        const featureRepo = item["feature-repo"]
        if (item.feature && a.fields.feature && (item.feature !== a.fields.feature || (featureRepo && featureRepo !== a.fields["feature-repo"]))) {
          throw new Refused(`보드 항목에 다른 기능이 연결돼 있다: ${id}`)
        }
        if ((!item.feature || !featureRepo) && a.fields.feature && a.fields["feature-repo"]) {
          item.feature = a.fields.feature
          item["feature-repo"] = a.fields["feature-repo"]
        }
        // 업무 번호와 주소는 둘 다 비었을 때만 채운다(set 의 fill 과 같다). 따로 채우면 서로 다른 업무를 가리킬 수 있다
        if (!item.task && !item["task-ref"]) for (const key of ["task", "task-ref"] as const) if (a.fields[key]) item[key] = a.fields[key]
        // PR 줄이 있는 항목의 구현 이후 단계는 단계 줄을 만들지 않고 PR 줄에 배정한다.
        // 단 PR 줄이 모두 머지된 뒤의 기능 전체 verify, docs-consolidate 는 PR 줄 없이 단계 줄을 이어받는다(board-feature-pr-rows 스펙 DECISION10)
        const afterRows = hasPrRows(item) && prRowsOf(item).every(rowMerged) && a.featureStages.every((stage) => /^기능 (?:verify|docs-consolidate)(?:\s|$)/.test(stage))
        const toRow = hasPrRows(item) && !afterRows && a.featureStages.every(laterStage)
        if (hasPrRows(item) && !toRow && !afterRows && a.featureStages.some(laterStage)) throw new Refused(`PR 줄이 있는 항목은 설계 단계와 구현 이후 단계를 한 worker 에 함께 맡기지 않는다: ${id}`)
        if (toRow) {
          // --row-pr 이 없으면 worker 의 PR(--pr 의 번호 하나)이 이미 걸린 줄을 찾는다. 배정과 실제 PR 연결이 다른 줄을 가리키지 않게 한다
          const ownPr = /^#?[1-9]\d*$/.test(String(a.fields.pr ?? "").trim()) ? Number(String(a.fields.pr).replace("#", "")) : undefined
          // 지시서 pr_row, PR, 이미 맡은 줄, 브랜치 이름의 -prN, 설계 PR 나눔 번호 순이다. 근거가 없으면 가장 앞 줄로 추측하지 않는다
          const picked = pickRow(item, {
            number: a.prRow === undefined ? undefined : Number(a.prRow),
            pr: a.rowPr === undefined ? ownPr : Number(a.rowPr),
            repo: a.repo,
            keep: changedBranch ? undefined : row["pr-row"],
            branch: a.fields.branch ?? row.branch,
            part: stagePart(a.featureStages),
          })
          if (typeof picked === "string") throw new Refused(`${picked}: ${id}`)
          if (picked === null) {
            // worker 줄은 남기고 줄에는 붙이지 않는다. 코디네이터가 pr-row --assign 으로 붙인다.
            // 이번에 PR 을 주지 않았고 브랜치가 바뀌었거나 옛 줄에 배정돼 있었으면 앞 작업의 PR 을 지운다. 남으면 --assign 이 그 PR 을 새 줄에 건다
            if (a.fields.pr === undefined && (changedBranch || row["pr-row"])) row.pr = null
            if (row["pr-row"]) setWorkerRow(row, { via: "release", lost: false })
            // 끝난 단계 연결과 보고 표시도 지운다. 배정 경로(setWorkerRow 의 stage)와 같다
            delete row["feature-steps"]
            delete row["feature-report"]
            unpicked = unpickedText(id, row.worktree)
          } else {
            if (rowMerged(picked)) throw new Refused(`PR 줄 ${rowLabel(picked) || picked.name} 은 이미 머지됐다: ${id}`)
            // 배정과 옛 값 정리는 이번에 준 PR 을 적은 뒤 setWorkerRow 가 한다
            assigned = picked
            move = { via: "stage", row: picked, repo: a.repo ?? "", changedBranch, givenPr: a.fields.pr !== undefined }
          }
          item.status = "doing"
          delete item["feature-final-pr"]
          delete item["feature-final-report"]
        } else if (row["pr-row"]) {
          // 단계 줄로 일하는 worker(재설계 등)로 바뀌면 옛 PR 줄 배정을 푼다. 남으면 이 worker 의 PR 이 옛 줄에 걸린다
          setWorkerRow(row, { via: "release", lost: false })
        }
        const [source, lines] = stepSource(item)
        const byNumber = new Map(lines.map((line) => [parseStep(line)?.[0], line]))
        const previous = (row["feature-steps"]?.split(",") ?? []).map((number) => {
          const line = byNumber.get(Number(number))
          return line && featureStageLineHead(line.text).replace(STEP, "").trim()
        })
        const reflected = mergedPrs(item).has(String(row.pr))
        const changedStages = previous.length !== a.featureStages.length || previous.some((stage, i) => stage !== a.featureStages![i])
        if (!toRow && (!row["feature-steps"] || changedBranch || ((reflected || row["feature-report"] === "done") && changedStages))) {
          row.pr = null
          if (a.featureReport) row["feature-report"] = "pending"
          else delete row["feature-report"]
          const target = source ?? "details"
          let steps = source ? lines : normalizeLines(item[target] ?? [])
          let max = Math.max(0, ...steps.map((line) => parseStep(line)?.[0] ?? 0))
          const assigned = new Set<number>()
          const head = (line: Line) => featureStageLineHead(line.text).replace(STEP, "").trim()
          const wanted = a.featureStages.map((stage) => featureStageOfLine(`1. ${stage}`))
          // 같은 단계를 맡은 열린 줄. 진행 표시([auto], [wait])와 구현 전체 수가 달라도 같은 단계면 그 줄을 쓴다(core/feature-stages.ts 의 sameFeatureStage).
          // 다음 단계 줄(nextStageLine)은 아래 이어받기가 표시를 떼고 맡는다. 코디네이터가 먼저 적은 줄 옆에 같은 단계 줄을 하나 더 만들던 일을 막는다
          const sameOpen = (line: Line, index: number) => {
            if (line.done || nextStageLine(line.text)) return false
            const stage = featureStageOfLine(line.text)
            return stage && wanted[index] ? sameFeatureStage(stage, wanted[index]!) : head(line) === a.featureStages![index]
          }
          row["feature-steps"] = a.featureStages
            .map((stage, index) => {
              refuseLine(stage)
              const existing = steps.find((line) => {
                const number = parseStep(line)?.[0]
                return number !== undefined && !assigned.has(number) && sameOpen(line, index)
              })
              if (existing) {
                const number = parseStep(existing)![0]
                assigned.add(number)
                return number
              }
              // 앞 단계가 이미 맡은 줄은 뺀다. 번호가 겹친 줄을 함께 맡으면 feature-steps 의 번호가 같아진다
              const asked = steps.find((line) => {
                const number = parseStep(line)?.[0]
                return number !== undefined && !assigned.has(number) && !line.done && nextStageLine(line.text) && adoptsAskStage(stage, featureStageLineHead(line.text))
              })
              if (asked) {
                const head = featureStageLineHead(asked.text)
                const suffix = asked.text.slice(head.length)
                asked.text = head.replace(/^(\s*\d+[.)]?\s+).*$/, (_, number) => number + stage) + suffix
                const number = parseStep(asked)![0]
                assigned.add(number)
                return number
              }
              steps.push({ text: `${++max}. ${stage}`, done: false })
              assigned.add(max)
              return max
            })
            .join(",")
          // 이어받고도 남은, 맡은 단계와 같은 단계를 기다리던 열린 다음 단계 줄은 지운다. 남기면 같은 단계 줄이 둘이 된다
          steps = steps.filter((line) => {
            const number = parseStep(line)?.[0]
            if (number === undefined || line.done || assigned.has(number) || !nextStageLine(line.text)) return true
            return !a.featureStages!.some((text) => adoptsAskStage(text, featureStageLineHead(line.text)))
          })
          item[target] = steps
          item.status = "doing"
          delete item["feature-final-pr"]
          delete item["feature-final-report"]
          delete item.progress
          delete item.stages
        }
      }
      if (a.fields.pr !== undefined) row.pr = prValue(a.fields.pr)
      // 리뷰, 검증, 후속 줄은 줄 번호를 줬거나 대상 PR 이 한 줄에 걸려 있을 때만 그 줄에 붙인다
      if (!a.featureStages && hasPrRows(item)) {
        const target = a.rowPr ?? (/^#?[1-9]\d*$/.test(a.fields.pr ?? "") ? a.fields.pr!.replace("#", "") : undefined)
        const linked = target === undefined ? [] : rowsOfPr(item, a.repo ?? "", Number(target))
        if (a.prRow !== undefined || linked.length === 1) {
          const picked = pickRow(item, { number: a.prRow === undefined ? undefined : Number(a.prRow), pr: target === undefined ? undefined : Number(target), repo: a.repo })
          if (typeof picked === "string" || picked === null) throw new Refused(`${picked ?? "고를 PR 줄이 없다"}: ${id}`)
          assigned = picked
          move = { via: "worker", row: picked, repo: a.repo ?? "", changedBranch, givenPr: a.fields.pr !== undefined, byNumber: a.prRow !== undefined }
        }
      }
      // 줄 배정과 옛 PR, 옛 기능 단계 연결, 보고 표시의 정리, 줄의 PR 연결을 한곳에서 한다. 준 PR 은 같은 저장에서 그 줄에 걸린다
      if (move) setWorkerRow(row, move)
      if (!row["feature-steps"] && a.featureSteps) row["feature-steps"] = a.featureSteps
      // 지시서 「할 일」 번호와 보드 단계 번호의 짝. 새 단계를 만든 띄우기만 주고, 주지 않으면(같은 일의 재시도) 그대로 둔다
      if (a.todoSteps) row["todo-steps"] = a.todoSteps
      // 같은 dispatch 를 복구할 때는 새로 맡긴 시각으로 덮지 않는다.
      if (!sameLostDispatch) row.at = stamp
      row.status = "working"
      row.endedAt = null
      item.workers = rows
      // 대표 칸은 가장 늦게 맡긴 작업 중 구현·후속 줄이다. 끊긴 옛 줄을 되살릴 때는 더 늦은 줄이 있으면 대표를 두고, 새로 맡길 때는 이 줄이 가장 늦다
      const newer = sameLostDispatch && rows.some((one) => one !== row && work(one) && one.status === "working" && one.at.localeCompare(row.at) > 0)
      if (work(row) && !newer) {
        const sameRepresentative = item.worktree === row.worktree
        item.worktree = row.worktree
        if (row.branch !== null) item.branch = row.branch
        else if (!sameRepresentative) delete item.branch
      }
    } else {
      const ended = rows.filter((row) => row.status === "working" && (a.dispatch !== undefined ? row.dispatch === a.dispatch : row.worktree === a.fields.worktree))
      if (!ended.length) return false
      for (const row of ended) {
        row.status = a.status!
        row.endedAt = stamp
      }
      if (ended.some((row) => work(row) && row.worktree === item.worktree)) {
        const remaining = rows
          .filter((row) => work(row) && row.status === "working")
          .sort((a, b) => a.at.localeCompare(b.at))
          .at(-1)
        if (remaining) {
          const sameRepresentative = item.worktree === remaining.worktree
          item.worktree = remaining.worktree
          if (remaining.branch !== null) item.branch = remaining.branch
          else if (!sameRepresentative) delete item.branch
        } else if (a.clear) delete item.worktree
      }
    }
    // 워커 배정이 바뀌면 작업 중과 계획 전이 갈린다
    if (hasPrRows(item)) settleRows(item)
    return assigned ? { "pr-row": briefRow(assigned) } : unpicked ? { "pr-row-unpicked": unpicked } : true
  }
  if (a.cmd === "step") {
    const item = find(board, id)
    if (!item) throw noItem(id)
    if (!/^\d+$/.test(a.status ?? "")) throw new Refused("step 에는 단계 번호가 필요하다")
    const number = Number(a.status)
    const was = item.status
    if (a.exact) {
      const { source, lines, index } = findStep(item, id, number)
      lines[index].done = !a.undo
      item[source] = lines
      if (!a.undo) closeDecided(item)
      return itemView(item, was, number)
    }
    const [source, lines] = stepSource(item)
    const line = lines.find((row) => parseStep(row)?.[0] === number)
    if (!line || source === null) {
      throw new Refused(`${number} 번 단계 줄이 없다. 단계 줄은 --detail 이나 --next 의 「${number} …」, 「${number}. …」 로 시작하는 줄이다`)
    }
    line.done = !a.undo
    item[source] = lines
    if (!a.undo) closeDecided(item)
    return true
  }
  if (a.cmd === "step-edit" || a.cmd === "step-add") {
    const item = find(board, id)
    if (!item) throw noItem(id)
    const was = item.status
    let event: RegExpExecArray | null = null
    if (a.event !== undefined) {
      event = /^\s*#?([1-9]\d*)\s+(pr|merge|deploy|release)\s*$/.exec(a.event)
      if (!event) throw new Refused(`--event 는 "<PR 번호> <사건>" 이다. 사건은 pr, merge, deploy, release 다: ${a.event}`)
    }
    let number: number
    let text: string
    const [stepKey, stepLines] = stepSource(item)
    const numbers = stepLines.flatMap((line) => {
      const step = parseStep(line)
      return step ? [step[0]] : []
    })
    const max = Math.max(0, ...numbers)
    if (a.cmd === "step-edit") {
      if (!/^\d+$/.test(a.status ?? "")) throw new Refused("step-edit 에는 단계 번호가 필요하다: board.ts step-edit <id> <번호> <글>")
      if (!a.text?.trim()) throw new Refused("step-edit 에는 새 글이 필요하다: board.ts step-edit <id> <번호> <글>")
      number = Number(a.status)
      const { source, lines, index } = findStep(item, id, number)
      const fresh = normalizeLine(a.text)
      const explicit = parseStep(fresh)?.[0]
      refuseStepNumber(explicit, max)
      if (explicit !== number && (explicit !== undefined || /^\d+[.)]/.test(fresh.text))) {
        throw new Refused(`새 글은 ${number} 번으로 시작해야 한다: ${fresh.text}`)
      }
      if (explicit === undefined) fresh.text = `${number}. ${fresh.text}`
      const old = lines[index]
      // 줄 규칙보다 먼저 적힌 긴 줄에도 날짜 대기의 이유는 붙일 수 있어야 한다
      if (!onlyBasisChanged(old.text, fresh.text)) refuseLine(explicit === undefined ? fresh.text : a.text)
      if (event) fresh.text = withEventTag(fresh.text, event[1], event[2])
      if ((stageTag(old.text) && !stageTag(fresh.text)) || (parseEventTag(old.text) && !parseEventTag(fresh.text))) {
        throw new Refused(`${number} 번 줄의 사건 꼬리표를 지우는 글이다. 꼬리표를 지우려면 detail-edit 를 쓴다`)
      }
      // 표시를 새 글에 적지 않으면 기다림이 조용히 지워져 멈춤으로 알린다. 사건 꼬리표와 같이 빼는 글은 거절하고, 다른 표시를 적으면 그 표시를 쓴다.
      if (parseStepMark(old.text)?.mark && !parseStepMark(fresh.text)?.mark) {
        throw new Refused(`${number} 번 줄의 자동 진행 표시를 지우는 글이다. 표시를 새 글에 남기거나 step-mark plain 으로 지운다`)
      }
      const stagesBefore = stageTexts(item)
      lines[index] = { text: fresh.text, done: LEAD_MARK.test(a.text) ? fresh.done : old.done }
      item[source] = lines
      text = fresh.text
      warnStageTextChanged(item, id, stagesBefore, warn)
    } else {
      if (!a.status?.trim()) throw new Refused("step-add 에는 더할 글이 필요하다: board.ts step-add <id> <글>")
      if (item.status === "done") throw new Refused(`done 항목에는 단계를 더하지 않는다: ${id}. 다시 열려면 먼저 set ${id} doing 을 부른다`)
      const key = stepKey ?? "details"
      const fresh = normalizeLine(a.status)
      refuseLine(a.status)
      const explicit = parseStep(fresh)?.[0]
      refuseStepNumber(explicit, max)
      number = explicit ?? max + 1
      if (numbers.includes(number)) throw new Refused(`${number} 번 단계가 이미 있다. 있는 번호: ${numbers.join(" ")}`)
      text = explicit === undefined ? `${number}. ${fresh.text}` : fresh.text
      if (event) text = withEventTag(text, event[1], event[2])
      item[key] = [...((item[key] ?? []) as Line[]), { text, done: false }]
      if (!dropStaleProgress(item, id, warn) && PROGRESS.test(String(item.progress || "")))
        warn("progress-ahead", `${id} 의 progress 값이 단계 수보다 앞서 새 줄이 진행률에 안 보인다. progress 값을 지우면 단계 수로 센다`)
    }
    // PR 줄의 진행을 적은 줄에는 사건 꼬리표가 아니라 PR 줄 명령만 알린다. 두 안내가 다른 명령을 권하지 않게 한다
    if (!warnHandLine(item, id, text, warn) && a.event === undefined) warnMissingEvent(item, id, number, text, warn)
    if (typeof item.stages === "string" && item.stages.trim() && parseEventTag(text)) {
      warn("stages-tag", `${id} 는 stages 가 있는 항목이다. 줄 끝 꼬리표가 생기면 꼬리표 줄만 사건으로 끝나고 stages 의 단계는 저절로 끝나지 않는다`)
    }
    return itemView(item, was, number)
  }
  if (a.cmd === "step-mark") {
    const item = find(board, id)
    if (!item) throw noItem(id)
    const number = Number(a.status)
    const was = item.status
    const { source, lines, index } = findStep(item, id, number)
    const old = lines[index]
    if (stageTag(old.text) || stageNumbers(item).includes(number)) {
      throw new Refused(`${number} 번 줄은 사건 단계라 표시를 바꾸지 않는다: ${id}. 사건 단계는 머지와 배포 같은 사건이 끝낸다`)
    }
    const mark = a.text === "plain" ? null : (a.text as "auto" | "ask" | "wait")
    if (mark === "wait") {
      const problem = waitConditionProblem(a.condition ?? null)
      if (problem) throw new Refused(problem, "line-rule")
    }
    const text = withStepMark(old.text, mark, a.condition ?? null)
    if (text === null) {
      throw new Refused(
        mark === "wait"
          ? `${number} 번 줄에 wait 표시를 붙이지 못했다. 조건은 비어 있지 않고 ] 와 줄바꿈이 없어야 한다: ${a.condition ?? ""}`
          : `${number} 번 줄의 표시를 바꾸지 못했다. 번호 뒤에 알 수 없는 표시가 겹쳐 있으면 board.ts detail-edit 로 줄을 고친다: ${old.text}`,
      )
    }
    lines[index] = { text, done: old.done }
    item[source] = lines
    return itemView(item, was, number)
  }
  if (a.cmd === "mark") {
    const item = find(board, id)
    if (!item) throw noItem(id)
    if (!/^\d+$/.test(a.status ?? "")) throw new Refused("mark 에는 줄 번호가 필요하다")
    const number = Number(a.status)
    const lines = allLines(item)
    const line = lines[number - 1]
    if (number < 1 || !line) throw new Refused(`${number} 번 줄이 없다. 줄은 ${lines.length} 개다. 번호는 board.ts list 로 본다`)
    line.done = !a.undo
    if (!a.undo) closeDecided(item)
    return true
  }
  if (a.cmd === "detail-edit" || a.cmd === "detail-add") {
    const item = find(board, id)
    if (!item) throw noItem(id)
    const details = (item.details as Line[] | undefined) ?? []
    if (a.cmd === "detail-add") {
      const text = a.status
      if (!text?.trim()) throw new Refused("detail-add 에는 더할 글이 필요하다: board.ts detail-add <id> <글>")
      refuseLine(text)
      item.details = [...details, normalizeLine(text)]
      warnHandLine(item, id, text, warn)
      return true
    }
    if (!/^\d+$/.test(a.status ?? "")) throw new Refused("detail-edit 에는 줄 번호가 필요하다: board.ts detail-edit <id> <n> <글>")
    const number = Number(a.status)
    // 번호는 list 가 보여 주는 번호(빈 줄을 뺀 details·next 순서)다. 그 줄이 details 에 있을 때만 고친다
    const line = allLines(item)[number - 1]
    const at = line ? details.indexOf(line) : -1
    if (number < 1 || at < 0) throw new Refused(`list 의 ${number} 번 줄이 details 에 없다. board.ts list 로 번호를 본다`)
    if (!a.text?.trim()) throw new Refused("detail-edit 에는 새 글이 필요하다: board.ts detail-edit <id> <n> <글>")
    refuseLine(a.text)
    // 앞 표시가 없으면 끝냄 표시는 그대로 둔다. 글이 바뀌어도 같은 줄이므로 짝짓기로 찾지 않는다
    const fresh = normalizeLine(a.text)
    details[at] = LEAD_MARK.test(a.text) ? fresh : { text: fresh.text, done: line.done }
    item.details = details
    warnHandLine(item, id, a.text, warn)
    return true
  }
  if (a.cmd === "del-done" || (a.cmd === "del" && a.exact)) {
    const item = find(board, id)
    if (!item) throw noItem(id)
    // orch 의 --force 안내와 함께 쓰는 내부 동작이다.
    if (a.cmd === "del-done" && item.status !== "done")
      throw new Refused(`done 이 아닌 항목은 지우지 않는다: ${id} (지금 ${typeof item.status === "string" ? item.status : "없음"}). 상태와 상관없이 지우려면 orch board del ${id} --force 를 쓴다`)
    board.items = board.items.filter((row) => row !== item)
    return { deleted: [item.id] }
  }
  if (a.cmd === "del") {
    if (a.ifHandoff !== undefined) {
      // 인계 정리: 확인한 인계 번호가 그대로인 항목만 지운다. 그 사이 다시 만든 항목은 남긴다
      const item = find(board, id)
      if (!item) throw noItem(id)
      if (item.handoff !== a.ifHandoff)
        throw new Refused(`${id} 의 인계 번호가 ${a.ifHandoff} 가 아니라 지우지 않았다(지금 ${typeof item.handoff === "string" && item.handoff ? item.handoff : "없음"})`, "condition")
    }
    board.items = board.items.filter((item) => item.id !== id)
    return true
  }
  let item = find(board, id)
  const was = item?.status
  if (item && a.createOnly) throw new Refused(`이미 있는 항목이다: ${id}`, "exists")
  // --exact 는 있는 항목만 고친다. --title 을 함께 주면 없는 항목을 만든다(orch board set <id> <상태> --title)
  if (!item && ((a.exact && a.fields.title === undefined) || a.ifRev !== undefined)) throw noItem(id)
  if (a.ifRev !== undefined && linesRev(item) !== a.ifRev) throw new Refused(`읽은 뒤 ${id} 의 줄이 바뀌어 저장하지 않았다. 다시 읽어 판정한다`, "stale")
  if (!item) {
    if (!a.status) throw new Refused("새 항목에는 status 가 필요하다", "needs-status")
    item = { id, title: a.fields.title || id, createdAt: localIso(now) }
    board.items.push(item)
  }
  // stages 와 줄이 같은 명령에서 바뀌는 경우는 비교하지 않도록 쓰기 전 값으로 잰다
  const stagesBefore = stageTexts(item)
  if (a.status || (a.exact && a.status !== undefined)) {
    if (!STATUSES.includes(a.status)) throw new Refused(`status 는 ${STATUSES.join("|")} 중 하나다`)
    item.status = a.status
  }
  if (a.ifTaskRef !== undefined && item["task-ref"] !== a.ifTaskRef) throw new Refused(`업무 번호가 바뀌어 저장하지 않았다: ${id} (지금 ${item["task-ref"] || "없음"})`, "condition")
  if (/\s/.test(a.fields["task-ref"] ?? "")) throw new Refused(`--task-ref 에는 공백을 쓰지 않는다: ${a.fields["task-ref"]}`)
  const task = a.fields.task
  if (task && !/^https?:\/\//.test(task)) throw new Refused(`--task 는 http 나 https 로 시작하는 주소다: ${task}`)
  const issue = a.fields.issue
  if (issue && !ISSUE_URL.test(issue)) throw new Refused(`--issue 는 https://github.com/<owner>/<repo>/issues/<번호> 꼴이다: ${issue}`)
  const rawPriority = a.priority
  if (rawPriority === "none") delete item.priority
  else if (rawPriority !== undefined) {
    const priority = Number(rawPriority)
    if (!/^\d+$/.test(rawPriority) || !isBoardPriority(priority)) throw new Refused(`--priority 는 1 이상의 정수(최대 ${Number.MAX_SAFE_INTEGER}) 또는 none 이다: ${rawPriority}`)
    item.priority = priority
  }
  const skipTask = a.fill && (a.ifTaskRef === undefined ? Boolean(item.task || item["task-ref"]) : Boolean(item.task))
  for (const key of FIELDS) {
    if (a.fill && (key === "task" || key === "task-ref") && (skipTask || (a.ifTaskRef !== undefined && key === "task-ref"))) continue
    const value = a.fields[key]
    if (value === "" || (key === "progress" && value === "auto")) delete item[key]
    else if (value !== undefined) item[key] = PR_FIELDS.has(key) ? prValue(value) : value
  }
  for (const [key, values] of [
    ["details", a.detail],
    ["next", a.next],
  ] as const) {
    if (values === undefined) continue
    const lines = values.flatMap((value) => value.split("\n")).filter((line) => line)
    // 새로 적는 줄만 본다. 이미 있던 줄을 다시 쓰는 통째 저장에는 되풀이해 알리지 않는다
    const known = new Set(((item[key] ?? []) as Line[]).map((line) => line.text))
    for (const line of lines) if (!known.has(normalizeLine(line).text)) warnHandLine(item, id, line, warn)
    if (lines.length > 0) item[key] = inheritLines(lines, item[key] as Line[] | undefined)
    else delete item[key]
  }
  if (a.detail !== undefined || a.next !== undefined) {
    warnStageTextChanged(item, id, stagesBefore, warn)
    // 같은 명령이 progress 를 직접 줬으면 그 값을 따른다
    if (a.fields.progress === undefined) dropStaleProgress(item, id, warn)
  }
  if (item.status === "doing" && progressOf(item) === null) throw new Refused(MISSING_PROGRESS(id), "needs-progress")
  return a.exact ? itemView(item, was) : true
}
