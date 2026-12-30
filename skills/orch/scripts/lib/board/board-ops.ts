// orch 가 보드 저장소에 넘기는 보드 동작(BoardOp)을 만든다. 예전에는 core 의 함수가 board.ts 명령 인자를 만들었다.
// 보드 저장소의 동작 타입과 단계 표시 파서를 쓰는 코드는 여기 둔다.
// 설계: docs/features/board/board-store/design.md 「orch 호출부가 바뀌는 꼴」.
import { linesRev, prRowsRev } from "../../../../../modules/work-board/item.ts"
import { find, type AutoFlag, type BoardOp } from "../../../../../modules/work-board/ops.ts"
import { itemView, type Item, type PurePlan } from "../../../../../modules/work-board/store.ts"
import { detailLines, detailText, prNumbers, stepPrs, withNote, type BoardDetail, type BoardItem, type BoardStep } from "../../core/board.ts"
import type { WorkerRow } from "../../core/board-workers.ts"
import { withoutEvidence } from "../../core/evidence.ts"
import { appendBeforeBasis, withoutWaitBasis } from "../../core/wait-basis.ts"
import { advanceSteps, mergedList, prMergeEditLines } from "../../core/milestones.ts"
import type { StageKind, Stages } from "../../core/board-pr-stages.ts"
import type { LinkPlan } from "../../core/feature-link.ts"
import { mergeTaskReference, mergeWaitReference, prReferences, type PrReference } from "../../core/board-pr-reference.ts"
import { STEP, parseEventTag } from "../../../../../extensions/work-board/hooks/event-tags.js"
import { parseStepMark, withStepMark } from "../../../../../extensions/work-board/hooks/step-marks.js"

// 조건 전체가 PR 하나의 머지인 wait 단계가 기다리는 PR 번호. `PR #N 머지`, `#N merge` 만 읽고 그 밖의 단계는 null 이다
export function mergeWaitPr(step: BoardStep): string | null {
  const ref = stepMergeWait(step)
  return ref && !ref.repo && step.localPrs !== false ? ref.number : null
}

export function stepMergeWait(step: BoardStep): PrReference | null {
  const mark = parseStepMark(step.text)
  if (mark?.mark !== "wait") return null
  return mergeWaitReference(mark.condition)
}

// wait 단계에서 맨 앞 wait 표시만 뗀 글과 그렇게 고치는 동작. 뒤에 다른 표시가 있으면([wait: …] [auto] 구현) 그 표시가 남는다.
// step-mark plain 은 표시가 없는 글만 만들고 step-edit 는 표시가 사라지는 글을 거절해, 남는 표시가 있는지로 동작을 고른다.
// 표시뿐이던 줄은 표시를 떼면 빈 단계가 되므로 할 일(filler)을 채운다. 그 글에 PR 번호를 적으면 다음 틱에 갱신 필요로 알리므로 적지 않는다
export function withoutWait(id: string, step: BoardStep, filler = "기다리던 PR 이 머지된 뒤 할 일"): { text: string; ops: BoardOp[] } {
  const number = String(step.number)
  // 날짜 대기의 이유만 남은 줄도 표시뿐인 줄이다
  const empty = parseStepMark(withoutWaitBasis(step.text))?.body === ""
  const filled = empty ? appendBeforeBasis(step.text, filler) : step.text
  const plain = withStepMark(filled, null)
  if (plain !== null) return { text: plain, ops: [...(empty ? [{ kind: "step-edit", id, number, text: filled } as const] : []), { kind: "step-mark", id, number, mark: "plain" }] }
  const text = (STEP.exec(filled)?.[0] ?? "") + (parseStepMark(filled)?.body ?? "")
  return { text, ops: [{ kind: "step-edit", id, number, text }] }
}

// 조건 전체가 그 PR 의 머지인 wait 단계
export function mergeWaitStep(step: BoardStep, pr: string): boolean {
  return mergeWaitPr(step) === pr
}

// 조건에 그 항목 id 를 적은 [wait] 단계인가. 요청의 답을 기다리는 단계를 요청 항목 id 로 알아본다
export function waitsForItem(text: string, id: string): boolean {
  const mark = parseStepMark(text)
  return mark?.mark === "wait" && (mark.condition ?? "").split(/[^\w.-]+/).includes(id)
}

// `orch board show` 가 보이고 answer 와 mark 가 받는 줄 이름. 단계는 그 번호, 단계 번호가 없는 줄은 `L<줄 번호>` 다.
// index 는 itemView 의 lines 안 자리(0부터)이고 줄 번호는 mark 의 번호와 같다
export function lineLabel(line: { number: number | null }, index: number): string {
  return line.number === null ? `L${index + 1}` : String(line.number)
}

export const LINE_NAME = /^L?[1-9]\d*$/i

// mark 는 줄 번호(1부터), name 은 줄 이름이다
export type NamedLine = { mark: number; name: string; text: string; done: boolean }

export const namedLines = (item: Item): NamedLine[] => itemView(item, item.status).lines.map((line, index) => ({ mark: index + 1, name: lineLabel(line, index), text: line.text, done: line.done }))

// 줄 이름으로 줄을 고른다. 번호가 있는 줄도 L 번호로 고를 수 있어 번호가 겹친 줄을 가린다. 하나로 정해지지 않으면 던진다
export function pickLines(rows: NamedLine[], names: string[]): NamedLine[] {
  const picked = names.map((asked) => {
    const name = asked.toUpperCase()
    const found = rows.filter((row) => row.name === name || `L${row.mark}` === name)
    if (found.length === 1) return found[0]
    if (found.length === 0) throw new Error(`${name} 줄이 없다. 있는 줄: ${rows.map((row) => row.name).join(" ") || "없음"}`)
    throw new Error(`${name} 번 단계 줄이 둘 이상이다. L 번호로 고른다: ${found.map((row) => `L${row.mark} ${row.text}`).join(" | ")}`)
  })
  return [...new Set(picked)]
}

export { stepPrs }

// 앞에 작업 설명이 붙어도 글이 그 PR 의 머지로 끝나면 머지 단계다. 뒤의 괄호 설명은 떼되,
// 구현하기(#7 머지)처럼 괄호 안에 머지할 PR 을 적었으면 그 안을 읽는다.
function mergeTaskPr(body: string): PrReference | null {
  let text = withoutEvidence(body).trim()
  for (let tail = /\(([^()]*)\)$/.exec(text); tail; tail = /\(([^()]*)\)$/.exec(text)) {
    if (prReferences(tail[1]).length > 0) return mergeTaskReference(tail[1].trim())
    text = text.slice(0, tail.index).trimEnd()
  }
  return mergeTaskReference(text)
}

export function stepMergeTask(step: BoardStep): PrReference | null {
  const mark = parseStepMark(step.text)
  if (mark?.mark || prReferences(withoutEvidence(step.text)).length !== 1) return null
  return mergeTaskPr(mark?.body ?? step.text)
}

// 줄 끝 사건 꼬리표가 우선이다. 기다리는 조건만 있는 줄은 머지로 끝나고, 뒤에 일이 있으면 표시만 뗀다.
export function mergePrSteps(steps: BoardStep[], pr: string): number[] {
  return steps
    .filter((step) => {
      if (step.done) return false
      const tag = parseEventTag(step.text)
      if (tag) return tag.event === "merge" && tag.pr === pr
      const mark = parseStepMark(step.text)
      if (mark?.mark === "wait") return !mark.body && mergeWaitPr(step) === pr
      const ref = stepMergeTask(step)
      return step.localPrs !== false && ref !== null && !ref.repo && ref.number === pr
    })
    .map((step) => step.number)
}

// 보드 동기화와 PR 마무리가 같은 대기 표시를 뗀다. 사건 꼬리표를 함께 적었으면 그 사건이 단계를 끝낸다.
export function mergeWaitOps(id: string, steps: BoardStep[], pr: string): BoardOp[] {
  return steps.flatMap((step) => {
    if (step.done || !mergeWaitStep(step, pr) || !parseStepMark(step.text)?.body) return []
    const tag = parseEventTag(step.text)
    if (tag?.event === "merge" && tag.pr === pr) return []
    return withoutWait(id, step).ops
  })
}

// 실제로 저장할 동작에서 머지 대기를 푼 줄만 고른다. 표시가 없어진 뒤에도 다음 사건이 그 일을 끝내지 않게 기록한다.
export function releasedMergeWaits(steps: BoardStep[], ops: BoardOp[]): { number: number; text: string }[] {
  return ops.flatMap((op) => {
    if (op.kind !== "step-edit" && !(op.kind === "step-mark" && op.mark === "plain")) return []
    const step = steps.find((one) => one.number === Number(op.number))
    if (!step || !stepMergeWait(step)) return []
    const text = withoutWait(op.id, step).text
    if (op.kind === "step-edit" && op.text !== text) return []
    return [{ number: step.number, text }]
  })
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

// 항목에 남은 일. PR 줄의 머지로 닫는 보드 저장소도 같은 함수를 쓰도록 저장소에 둔다
export { leftWork } from "../../../../../modules/work-board/ops.ts"

// 사건 하나로 끝낼 동작(core/milestones.ts 의 advanceSteps). done 이면 단계를 끝낸 뒤 done 으로 바꾸고 worktree 칸을 비운다
// held 는 대기를 푼 단계의 번호다(lib/advance/step-ready.ts 의 releasedHeld). 표시가 없어도 wait 처럼 남긴다
export function advanceOps(
  id: string,
  steps: BoardStep[],
  stages: Stages,
  reached: StageKind,
  opts: Parameters<typeof advanceSteps>[3] & { held?: ReadonlySet<number> },
): { ops: BoardOp[]; done: boolean } {
  // 확인 대기([wait]) 판정은 단계 표시 파서가 있는 이쪽이 맡는다. core 는 호출자가 알린 줄만 남긴다
  // 완료 지점 앞에 적힌 후속 작업도 PR 번호를 언급했다는 이유로 함께 끝내지 않는다.
  const plan = advanceSteps(steps, stages, reached, {
    ...opts,
    holdWait: (step) => parseStepMark(step.text)?.mark === "wait" || opts.held?.has(step.number) === true || prReferences(withoutEvidence(step.text)).length > 0,
  })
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
  opts: { last: boolean; doneAfter: StageKind | null; note: string | null | undefined; remaining?: string[]; kinds?: Map<number, StageKind>; held?: ReadonlySet<number> },
): { ops: BoardOp[]; done: boolean } {
  const id = String(item.id)
  const details = (Array.isArray(item.details) ? item.details : []) as BoardDetail[]
  const next = opts.note === undefined ? details : withNote(details, opts.last ? null : opts.note)
  const same = next.length === details.length && next.every((d, i) => detailText(d) === detailText(details[i]))
  // 마일스톤 외에 머지를 명시한 줄과 조건뿐인 대기도 먼저 센다. 완료 지점 뒤의 줄도 이 머지로 끝날 수 있다.
  const events = opts.kinds ?? new Set(Object.values(stages))
  const manual = steps.filter((step) => !events.has(step.number))
  const closing = new Set(mergePrSteps(manual, pr).filter((number) => !opts.held?.has(number)))
  const advanced = advanceOps(
    id,
    steps.filter((step) => !closing.has(step.number)),
    stages,
    reached,
    {
      last: opts.last,
      doneAfter: opts.doneAfter,
      kinds: opts.kinds,
      held: opts.held,
    },
  )
  const merged = mergedList(item["merged-pr"], pr)
  return {
    ops: [
      ...(same ? [] : [{ kind: "set", id, detail: detailLines(next) } as BoardOp]),
      ...mergeWaitOps(id, manual, pr),
      ...[...closing].map((number): BoardOp => ({ kind: "step", id, number: String(number) })),
      ...advanced.ops,
      opts.last ? { kind: "set", id, fields: { "merged-pr": merged } } : { kind: "set", id, fields: { pr: (opts.remaining ?? []).join(", "), "merged-pr": merged } },
    ],
    done: advanced.done,
  }
}

// 합친 항목(absorbed 칸이 있다)에 머지를 반영하는 동작. board-sync.ts 와 finish-pr.ts 가 함께 쓴다.
// 마지막 PR 인지 보지 않고, 그 PR 의 묶음과 머지 자체가 할 일인 단계만 끝낸다. 남은 일 줄은 다른 작업의 것일 수 있어 그대로 둔다.
// 여기서는 닫지 않는다. board-sync 가 다음에 남은 일(leftWork)이 없는 것을 보고 닫는다
export function absorbedMergeOps(
  item: BoardItem | Record<string, unknown>,
  steps: BoardStep[],
  stages: Stages,
  pr: string,
  opts: { doneAfter: StageKind | null; remaining: string[]; kinds: Map<number, StageKind>; held?: ReadonlySet<number> },
): BoardOp[] {
  return mergedOps(item, steps, stages, pr, "merge", { ...opts, last: false, note: undefined }).ops
}

// [pr] 단계가 없는 묶음의 머지 줄에 그 PR 번호를 적는 step-edit 동작(core/milestones.ts 의 prMergeEditLines)
export function prMergeOps(item: BoardItem | Record<string, unknown>, prs: string[]): Extract<BoardOp, { kind: "step-edit" }>[] {
  return prMergeEditLines(item, prs).map((edit) => ({ kind: "step-edit", id: String(item.id), number: String(edit.number), text: edit.text }))
}

// 중간 PR 을 옛 단계 항목(stages 칸이 없다)에 반영하는 동작. 남은 일 줄을 바꾸고, 그 PR 의 단계를 끝내고, pr 칸을 비우고 merged-pr 에 쌓는다.
// merged-pr 에 적은 PR 은 board-sync 가 다시 연결하지도 다시 판정하지도 않는다. 남은 일 줄이 단계가 아니라 단계 번호는 그대로다.
// note 가 undefined 면 남은 일 줄을 그대로 둔다. merged 는 항목의 지금 merged-pr 칸이다. 업무 하나에 중간 PR 이 여럿이면 앞 PR 을 지우지 않고 뒤에 더한다
export function intermediateOps(
  id: string,
  details: BoardDetail[],
  steps: BoardStep[],
  pr: string,
  note: string | null | undefined,
  merged: unknown = null,
  closing: number[] = mergePrSteps(steps, pr),
): BoardOp[] {
  const next = note === undefined ? details : withNote(details, note)
  const same = next.length === details.length && next.every((d, i) => d === details[i])
  return [
    ...(same ? [] : [{ kind: "set", id, detail: detailLines(next) } as BoardOp]),
    ...mergeWaitOps(id, steps, pr),
    ...closing.map((n): BoardOp => ({ kind: "step", id, number: String(n) })),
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
      flag("settle", op.settle)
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
      flag("settle", op.settle)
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
