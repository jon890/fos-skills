// orch 가 보드 저장소에 넘기는 보드 동작(BoardOp)을 만든다. 예전에는 core 의 함수가 board.ts 명령 인자를 만들었다.
// 보드 저장소의 동작 타입과 단계 표시 파서를 쓰는 코드는 여기 둔다.
// 설계: docs/features/board/board-store/design.md 「orch 호출부가 바뀌는 꼴」.
import { linesRev, prRowsRev } from "../../../../../modules/work-board/item.ts"
import { find, hasOpenNext, stepsOf, type AutoFlag, type BoardOp, type Item } from "../../../../../modules/work-board/ops.ts"
import type { PurePlan } from "../../../../../modules/work-board/store.ts"
import { NOTE, detailLines, detailText, prNumbers, prSteps, reflectedPrs, withNote, type BoardDetail, type BoardItem, type BoardStep } from "../../core/board.ts"
import { boardWorkerRows, type WorkerRow } from "../../core/board-workers.ts"
import { advanceSteps, mergedList, prMergeEditLines } from "../../core/milestones.ts"
import type { StageKind, Stages } from "../../core/board-pr-stages.ts"
import type { LinkPlan } from "../../core/feature-link.ts"
import { parseStepMark } from "../../../../../extensions/work-board/hooks/step-marks.js"

// 조건 전체가 그 PR 의 머지인 wait 단계. `PR #N 머지`, `#N merge` 만 맞는다
export function mergeWaitStep(step: BoardStep, pr: string): boolean {
  const mark = parseStepMark(step.text)
  if (mark?.mark !== "wait") return false
  const merge = /^(?:PR\s+)?#([1-9]\d*)\s+(?:머지|merge)$/i.exec(mark.condition ?? "")
  return merge?.[1] === pr
}

// 조건에 그 항목 id 를 적은 [wait] 단계인가. 요청의 답을 기다리는 단계를 요청 항목 id 로 알아본다
export function waitsForItem(text: string, id: string): boolean {
  const mark = parseStepMark(text)
  return mark?.mark === "wait" && (mark.condition ?? "").split(/[^\w.-]+/).includes(id)
}

// 일반 단계는 근거 괄호 밖의 번호를 본다. wait 단계는 조건 전체가 그 PR 머지를 가리켜야 한다.
// 줄 끝 사건 꼬리표는 호출자가 별도로 처리한다.
export function mergePrSteps(steps: BoardStep[], pr: string): number[] {
  const numbered = new Set(prSteps(steps, pr))
  return steps
    .filter((step) => {
      if (step.done) return false
      const mark = parseStepMark(step.text)
      if (mark?.mark !== "wait") return numbered.has(step.number)
      return mergeWaitStep(step, pr)
    })
    .map((step) => step.number)
}

// 끊김 줄 하나를 끝남으로 접는 동작. 같은 dispatch 로 다시 쓰고(배정 시각을 지킨다) 끝낸다.
// 줄이 대표 칸이면 끝낼 때 대표 칸을 비우고, 아니면 대표 칸과 브랜치를 원래대로 되돌린다
export function foldLostOps(id: string, item: Record<string, unknown>, row: WorkerRow & { dispatch: string }): BoardOp[] {
  const representative = typeof item.worktree === "string" ? item.worktree : ""
  const own = !representative || representative === row.worktree
  return [
    { kind: "worker-add", id, role: row.role, fields: { worktree: row.worktree }, dispatch: row.dispatch },
    { kind: "worker-end", id, result: "done", dispatch: row.dispatch, ...(own ? { clear: true } : {}) },
    ...(own ? [] : [{ kind: "set", id, fields: { worktree: representative, branch: typeof item.branch === "string" ? item.branch : "" } } as BoardOp]),
  ]
}

// 머지 반영 묶음 전체에 붙이는 되돌리기 표시. flag 는 `merge:77` 꼴이다
export function autoFlag(flag: string, extend = false): AutoFlag {
  const at = flag.indexOf(":")
  return { kind: flag.slice(0, at), pr: flag.slice(at + 1), extend }
}

export function withAutoOps(ops: BoardOp[], flag: string): BoardOp[] {
  return ops.map((op) => ({ ...op, auto: autoFlag(flag) }) as BoardOp)
}

// 반영 다음 틱의 상태 맞추기로 기록에 더할 수 있는 동작. set 에 상태 하나나 worktree 칸 하나만 있다
export function autoExtendable(op: BoardOp): boolean {
  if (op.kind !== "set" || op.auto) return false
  const fields = Object.keys(op.fields ?? {})
  const extra = [op.priority, op.detail, op.next, op.exact, op.createOnly, op.fill, op.ifTaskRef].some((value) => value !== undefined && value !== false)
  if (extra || fields.some((name) => name !== "worktree")) return false
  return op.status !== undefined || fields.length > 0
}

// 통째 저장(detail 을 주는 set)은 마지막 하나만 맨 앞에 둔다. 나머지 칸 변경과 단계 동작의 순서는 보존한다
export function rewriteFirst(ops: BoardOp[]): BoardOp[] {
  let rewrite: BoardOp | undefined
  const rest: BoardOp[] = []
  for (const op of ops) {
    if (op.kind === "set" && op.detail !== undefined) rewrite = op
    else rest.push(op)
  }
  return rewrite ? [rewrite, ...rest] : rest
}

// 읽은 항목의 줄 지문이 잠금 안의 보드와 같을 때만 ops 를 쓰는 계획 함수. 다르거나 항목이 없으면 retry-later 로 다음 실행에 넘긴다.
// prRev 를 주면 PR 줄 지문도 본다. 지문 옵션(--if-rev, --if-pr-rev)을 board.ts 에 넘기던 것을 계획 함수가 잠금 안에서 본다(설계 「orch 호출부가 바뀌는 꼴」)
export function sameLinesPlan(id: string, rev: string, ops: BoardOp[], prRev?: string): PurePlan {
  return (board) => {
    const item = find(board, id)
    const same = item && linesRev(item) === rev && (prRev === undefined || prRowsRev(item) === prRev)
    return same ? ops : { refuse: { kind: "retry-later", message: `읽은 뒤 ${id} 의 줄이 바뀌어 저장하지 않았다. 다시 읽어 판정한다` } }
  }
}

// 항목에 남은 일. 없으면 null 이고 닫아도 된다. 합친 항목(absorbed 칸)을 닫는 모든 경로와 아침 정리가 이것 하나로 정한다.
// 이번에 끝낼 단계는 closing 으로 뺀다. prs 는 남은 PR, working 은 작업 중 worker 가 있는지다. 주지 않으면 항목의 칸만 보고 정한다
export function leftWork(item: Item, opts: { closing?: Iterable<number>; prs?: string[]; working?: boolean } = {}): string | null {
  const closing = new Set(opts.closing)
  const { steps, outside } = stepsOf(item)
  const reflected = reflectedPrs(item)
  if (item.status === "decide") return "정할 것이 남았다"
  if (steps.some((step) => !step.done && !closing.has(step.number))) return "끝나지 않은 단계가 있다"
  if (outside.some(({ line }) => line.text.startsWith(NOTE))) return "남은 일 줄이 있다"
  if (hasOpenNext(item)) return "번호 단계 밖의 다음 할 일이 있다"
  if ((opts.prs ?? [...prNumbers(item.pr)].filter((pr) => !reflected.has(pr))).length > 0) return "반영하지 않은 PR 이 있다"
  return (opts.working ?? boardWorkerRows(item).some((row) => row.status === "working")) ? "worker 가 작업 중이다" : null
}

// 사건 하나로 끝낼 동작(core/milestones.ts 의 advanceSteps). done 이면 단계를 끝낸 뒤 done 으로 바꾸고 worktree 칸을 비운다
export function advanceOps(id: string, steps: BoardStep[], stages: Stages, reached: StageKind, opts: Parameters<typeof advanceSteps>[3]): { ops: BoardOp[]; done: boolean } {
  // 확인 대기([wait]) 판정은 단계 표시 파서가 있는 이쪽이 맡는다. core 는 호출자가 알린 줄만 남긴다
  const plan = advanceSteps(steps, stages, reached, { ...opts, holdWait: (step) => parseStepMark(step.text)?.mark === "wait" })
  const ops: BoardOp[] = plan.steps.map((number) => ({ kind: "step", id, number: String(number) }))
  if (plan.done) ops.push({ kind: "set", id, status: "done", fields: { worktree: "" } })
  return { ops, done: plan.done }
}

// 머지된 PR 을 stages 가 있는 항목에 반영하는 동작. board-sync.ts, finish-pr.ts, board-release.ts 가 함께 쓴다.
//   - 하위 항목의 남은 일 줄을 note 로 바꾼다(마지막 PR 이면 지운다). note 가 undefined 면 그 줄을 그대로 둔다
//   - reached(merge 나 deploy)까지의 단계를 끝낸다(advanceOps)
//   - 마지막 PR 이면 pr 칸을 두고 merged-pr 에도 적는다. pr 칸에 남겨 릴리스 확인(board-release.ts)과 배포 확인이 찾게 하고,
//     merged-pr 에 적어 다음 틱에 다시 판정하지 않게 한다
//   - 중간 PR 이면 pr 칸을 비우고 merged-pr 에 쌓는다. remaining 이 있으면(pr 칸에 다른 열린 PR 이 남았다) 비우지 않고 그 PR 들을 남긴다
export function mergedOps(
  item: BoardItem | Record<string, unknown>,
  steps: BoardStep[],
  stages: Stages,
  pr: string,
  reached: StageKind,
  opts: { last: boolean; doneAfter: StageKind | null; note: string | null | undefined; remaining?: string[]; kinds?: Map<number, StageKind> },
): { ops: BoardOp[]; done: boolean } {
  const id = String(item.id)
  const details = (Array.isArray(item.details) ? item.details : []) as BoardDetail[]
  const next = opts.note === undefined ? details : withNote(details, opts.last ? null : opts.note)
  const same = next.length === details.length && next.every((d, i) => detailText(d) === detailText(details[i]))
  const advanced = advanceOps(id, steps, stages, reached, {
    last: opts.last,
    doneAfter: opts.doneAfter,
    kinds: opts.kinds,
    releaseWait: (step) => mergeWaitStep(step, pr),
  })
  const merged = mergedList(item["merged-pr"], pr)
  return {
    ops: [
      ...(same ? [] : [{ kind: "set", id, detail: detailLines(next) } as BoardOp]),
      ...advanced.ops,
      opts.last ? { kind: "set", id, fields: { "merged-pr": merged } } : { kind: "set", id, fields: { pr: (opts.remaining ?? []).join(", "), "merged-pr": merged } },
    ],
    done: advanced.done,
  }
}

// 합친 항목(absorbed 칸이 있다)에 머지를 반영하는 동작. board-sync.ts 와 finish-pr.ts 가 함께 쓴다.
// 마지막 PR 인지 보지 않고, 그 PR 의 묶음과 글에 그 PR 을 적은 단계만 끝낸다. 남은 일 줄은 다른 작업의 것일 수 있어 그대로 둔다.
// 여기서는 닫지 않는다. board-sync 가 다음에 남은 일(leftWork)이 없는 것을 보고 닫는다
export function absorbedMergeOps(
  item: BoardItem | Record<string, unknown>,
  steps: BoardStep[],
  stages: Stages,
  pr: string,
  opts: { doneAfter: StageKind | null; remaining: string[]; kinds: Map<number, StageKind> },
): BoardOp[] {
  const { ops } = mergedOps(item, steps, stages, pr, "merge", { ...opts, last: false, note: undefined })
  const closing = new Set(ops.flatMap((op) => (op.kind === "step" ? [Number(op.number)] : [])))
  const named = mergePrSteps(steps, pr).filter((number) => !closing.has(number))
  return [...ops.slice(0, -1), ...named.map((number): BoardOp => ({ kind: "step", id: String(item.id), number: String(number) })), ops.at(-1)!]
}

// [pr] 단계가 없는 묶음의 머지 줄에 그 PR 번호를 적는 step-edit 동작(core/milestones.ts 의 prMergeEditLines)
export function prMergeOps(item: BoardItem | Record<string, unknown>, prs: string[]): Extract<BoardOp, { kind: "step-edit" }>[] {
  return prMergeEditLines(item, prs).map((edit) => ({ kind: "step-edit", id: String(item.id), number: String(edit.number), text: edit.text }))
}

// 중간 PR 을 옛 단계 항목(stages 칸이 없다)에 반영하는 동작. 남은 일 줄을 바꾸고, 그 PR 의 단계를 끝내고, pr 칸을 비우고 merged-pr 에 쌓는다.
// merged-pr 에 적은 PR 은 board-sync 가 다시 연결하지도 다시 판정하지도 않는다. 남은 일 줄이 단계가 아니라 단계 번호는 그대로다.
// note 가 undefined 면 남은 일 줄을 그대로 둔다. merged 는 항목의 지금 merged-pr 칸이다. 업무 하나에 중간 PR 이 여럿이면 앞 PR 을 지우지 않고 뒤에 더한다
export function intermediateOps(id: string, details: BoardDetail[], steps: BoardStep[], pr: string, note: string | null | undefined, merged: unknown = null): BoardOp[] {
  const next = note === undefined ? details : withNote(details, note)
  const same = next.length === details.length && next.every((d, i) => d === details[i])
  return [
    ...(same ? [] : [{ kind: "set", id, detail: detailLines(next) } as BoardOp]),
    ...mergePrSteps(steps, pr).map((n): BoardOp => ({ kind: "step", id, number: String(n) })),
    { kind: "set", id, fields: { pr: "", "merged-pr": [...new Set([...prNumbers(merged), pr])].join(", ") } },
  ]
}

// 기능 항목 연결 쓰기(board-follow.ts). feature-advance 한 번이고, 되돌리기 기록을 남기도록 link:<PR> 표시를 붙인다.
// table 은 설계 머지의 PR 나눔 표다. 주면 다음 단계 줄을 더하지 않고 같은 동작으로 PR 줄을 만든다. 줄 지문은 계획 함수(linkPlan)가 본다
export function featureLinkOp(id: string, pr: string, plan: LinkPlan, table?: { rows: unknown[]; commit: string }): BoardOp {
  const auto = autoFlag(`link:${pr}`)
  if (table) return { kind: "feature-advance", id, pr, done: plan.done.join(","), status: "doing", prRows: table.rows, design: table.commit, guard: {}, auto }
  return { kind: "feature-advance", id, pr, done: plan.done.join(","), status: plan.status, ...(plan.add ? { add: plan.add } : {}), ...(plan.lastStage ? { final: true } : {}), guard: {}, auto }
}

// 재설계 머지의 쓰기(board-follow.ts). 적용 설계 커밋은 계획 함수(redesignPlan)가 본다
export function redesignOp(id: string, pr: string, table: { rows: unknown[]; commit: string }): BoardOp {
  return { kind: "pr-rows-apply", id, prRows: table.rows, design: table.commit, pr, auto: autoFlag(`link:${pr}`) }
}

// 동작을 board.ts 명령 꼴 글로 보인다. dry-run 출력과 테스트의 기대값이 쓴다. 이 글로 board.ts 를 띄우지 않는다.
// 지문 필드(guard)는 orch 가 쓰지 않아 보이지 않는다
export function opArgs(op: BoardOp): string[] {
  const out: string[] = [op.kind, ...(op.id === undefined ? [] : [op.id])]
  const flag = (name: string, value: unknown) => {
    if (value !== undefined && value !== false) out.push(`--${name}`, ...(value === true ? [] : [typeof value === "string" ? value : JSON.stringify(value)]))
  }
  const fields = (values: Record<string, unknown> | undefined) => {
    for (const [name, value] of Object.entries(values ?? {})) flag(name, value)
  }
  switch (op.kind) {
    case "set":
      if (op.status !== undefined) out.push(op.status)
      flag("exact", op.exact)
      flag("create-only", op.createOnly)
      fields(op.fields)
      flag("priority", op.priority)
      for (const line of op.detail ?? []) flag("detail", line)
      for (const line of op.next ?? []) flag("next", line)
      flag("fill", op.fill)
      flag("if-task-ref", op.ifTaskRef)
      break
    case "step":
      out.push(String(op.number))
      flag("exact", op.exact)
      flag("undo", op.undo)
      break
    case "mark":
      out.push(String(op.number))
      flag("undo", op.undo)
      break
    case "step-edit":
      out.push(String(op.number), op.text)
      flag("event", op.event)
      break
    case "step-add":
      out.push(op.text)
      flag("event", op.event)
      break
    case "detail-add":
      out.push(op.text)
      break
    case "detail-edit":
      out.push(String(op.number), op.text)
      break
    case "step-mark":
      out.push(String(op.number), op.mark, ...(op.condition === undefined ? [] : [op.condition]))
      break
    case "worker-add":
      out.push(op.role)
      fields(op.fields)
      flag("dispatch", op.dispatch)
      flag("keep-current", op.keepCurrent)
      flag("keep-dispatch", op.keepDispatch)
      flag("feature-steps", op.featureSteps)
      flag("todo-steps", op.todoSteps)
      for (const stage of op.featureStages ?? []) flag("feature-stage", stage)
      flag("feature-report", op.featureReport)
      flag("pr-row", op.prRow)
      flag("row-pr", op.rowPr)
      flag("repo", op.repo)
      break
    case "worker-end":
      out.push(op.result)
      flag("dispatch", op.dispatch)
      flag("worktree", op.worktree)
      flag("clear", op.clear)
      break
    case "worker-set":
      flag("worktree", op.worktree)
      flag("pr", op.pr)
      break
    case "worker-link":
      flag("worktree", op.worktree)
      flag("pr", op.pr)
      flag("repo", op.repo)
      break
    case "feature-advance":
      flag("pr", op.pr)
      flag("report", op.report)
      flag("done", op.done)
      flag("status", op.status)
      flag("add", op.add)
      flag("final", op.final)
      flag("feature", op.feature)
      flag("feature-repo", op.featureRepo)
      flag("pr-rows", op.prRows)
      flag("design", op.design)
      flag("pr-row", op.prRow)
      flag("repo", op.repo)
      break
    case "pr-rows-apply":
      flag("pr-rows", op.prRows)
      flag("design", op.design)
      flag("pr", op.pr)
      flag("links", op.links)
      break
    case "pr-row-merge":
      flag("pr", op.pr)
      flag("repo", op.repo)
      flag("pr-row", op.row)
      break
    case "pr-row-sync":
      flag("facts", op.facts)
      break
    case "del":
      flag("exact", op.exact)
      flag("if-handoff", op.ifHandoff)
      break
    default:
      break
  }
  if (op.auto) out.push(op.auto.extend ? "--auto-extend" : "--auto", `${op.auto.kind}:${op.auto.pr}`)
  return out
}
