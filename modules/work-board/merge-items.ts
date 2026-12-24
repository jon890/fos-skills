// 보드 항목 둘을 하나로 합친 값을 만든다. 합쳐도 되는지는 부르는 쪽(skills/orch/scripts/core/board-tidy.ts)이 먼저 정하고, 여기서는 값만 만든다.
// 설계: docs/features/board/board-morning-tidy/design.md 「합칠 때 나머지 값」. 받은 항목은 고치지 않는다.
import { prNumbers } from "../../skills/orch/scripts/core/board-pr-stages.ts"
import { eventNumbers, prMergeEditLines } from "../../skills/orch/scripts/core/milestones.ts"
import { hideEventTag, parseEventTag } from "../../extensions/work-board/hooks/event-tags.js"
import { parseStepMark } from "../../extensions/work-board/hooks/step-marks.js"
import { lineProblem } from "../../extensions/work-board/hooks/line-rules.js"
import { normalizeLines, stepSource, type Line } from "./item.ts"
import { parseStep, type Item } from "./ops.ts"
import { isBoardPriority } from "./priority.ts"

// 열린 단계가 모두 한 PR 의 머지로 끝나는 항목의 단계 번호. prStep 은 PR 이 열리면 끝나는 단계다
export type PrEnd = { pr: string; merge: number; prStep?: number }

type Row = Record<string, unknown>
const NUMBER = /^\s*\d+[.)]?\s+/
const PR_WORD = /(?<![A-Za-z])PR(?![A-Za-z])/
const rowsOf = (item: Item): Row[] => (Array.isArray(item.workers) ? (item.workers as Row[]) : [])
const linesOf = (item: Item, key: string): Line[] => normalizeLines(item[key] || []).filter((line) => line.text.trim())
const listOf = (item: Item, key: string): unknown[] => (Array.isArray(item[key]) ? (item[key] as unknown[]) : [])
const titleOf = (item: Item): string => (typeof item.title === "string" && item.title.trim() ? item.title.trim() : item.id)

// 줄 규칙(80자 따위)을 지키는 가장 긴 옛 제목을 붙인다. 제목을 줄여도 어기면 null 이다
function withTitle(title: string, make: (title: string) => string): string | null {
  const chars = [...title]
  for (let size = chars.length; size > 0; size--) {
    const text = make(size === chars.length ? title : `${chars.slice(0, size).join("").trimEnd()}…`)
    if (lineProblem(text) === null) return text
  }
  return null
}

function absorbedLine(item: Item): Line[] {
  const text = withTitle(titleOf(item), (title) => `합친 항목: ${title}`)
  return text === null ? [] : [{ text, done: false }]
}

// 참고 줄의 글. 숫자로 시작해(「3 개 파일」, 「2026 계획」) 단계로 읽히면 앞에 「- 」 를 붙인다
function noteText(text: string): string {
  return parseStep({ text, done: false }) === null ? text : `- ${text}`
}

function put(item: Item, key: string, value: unknown): void {
  if (value === undefined || value === "" || (Array.isArray(value) && value.length === 0)) delete item[key]
  else item[key] = value
}

// pr 과 merged-pr 칸의 저장 꼴. 하나면 숫자, 여럿이면 쉼표로 이은 글이다
function prField(numbers: string[]): number | string | undefined {
  return numbers.length > 1 ? numbers.join(", ") : numbers.length === 1 ? Number(numbers[0]) : undefined
}

// 두 방법에 공통인 칸. 남길 항목의 값을 두고 비었을 때만 흡수하는 항목의 값을 쓴다
function base(keep: Item, drop: Item): Item {
  const merged = structuredClone(keep)
  for (const key of ["owner", "task", "task-ref", "issue", "branch", "worktree"]) if (!merged[key]) put(merged, key, drop[key])
  const reflected = [...new Set([...prNumbers(keep["merged-pr"]), ...prNumbers(drop["merged-pr"])])]
  put(merged, "merged-pr", prField(reflected))
  put(merged, "pr", prField([...new Set([...prNumbers(keep.pr), ...prNumbers(drop.pr)])].filter((pr) => !reflected.includes(pr))))
  put(merged, "auto-undone", [...new Set([...listOf(keep, "auto-undone"), ...listOf(drop, "auto-undone")])])
  merged.absorbed = [...new Set([...listOf(keep, "absorbed"), ...listOf(drop, "absorbed"), drop.id])]
  const priorities = [keep.priority, drop.priority].filter(isBoardPriority)
  put(merged, "priority", priorities.length ? Math.min(...priorities) : undefined)
  // 진행률은 단계로 다시 세고, 되돌리기 기록은 합치기 전 단계를 가리켜 쓸 수 없다
  delete merged.progress
  delete merged["auto-undo"]
  return merged
}

// 같은 워크트리의 줄은 at 이 늦은 것만 남기고 빈 pr 은 앞 줄 값으로 채운다
function joinRows(rows: Row[]): Row[] {
  const last = new Map<unknown, Row>()
  for (const row of rows.map((row) => ({ ...row })).sort((a, b) => String(a.at ?? "").localeCompare(String(b.at ?? "")))) {
    const before = last.get(row.worktree)
    if (before?.pr && !row.pr) row.pr = before.pr
    last.delete(row.worktree)
    last.set(row.worktree, row)
  }
  return [...last.values()]
}

function movedTodo(row: Row, numbers: ReadonlyMap<number, number>): Row {
  const { "todo-steps": old, ...rest } = row
  const pairs = String(old ?? "")
    .split(",")
    .flatMap((pair) => {
      const [todo, step] = pair.split("=").map(Number)
      const to = numbers.get(step)
      return to === undefined ? [] : [`${todo}=${to}`]
    })
  return pairs.length ? { ...rest, "todo-steps": pairs.join(",") } : rest
}

// 같은 PR 의 머지만 남은 두 항목. 남길 항목의 단계를 두고, 흡수하는 항목의 열린 단계는 글이 다를 때만 뒤 번호로 붙인다.
// 붙인 줄은 글의 `#<PR>` 로 그 머지가 끝낸다(skills/orch/scripts/lib/board/board-ops.ts 의 absorbedMergeOps)
export function mergeSamePr(keep: Item, drop: Item, end: { keep: PrEnd; drop: PrEnd }): Item {
  const merged = base(keep, drop)
  const [keepKey, keepLines] = stepSource(keep)
  const [dropKey, dropLines] = stepSource(drop)
  const numberOf = (line: Line): number | undefined => parseStep(line)?.[0]
  const mergeText = keepLines.find((line) => numberOf(line) === end.keep.merge)?.text.replace(NUMBER, "")
  const numbers = new Map<number, number>()
  const added: Line[] = []
  let next = Math.max(0, ...keepLines.map((line) => numberOf(line) ?? 0)) + 1
  for (const line of dropLines) {
    const number = numberOf(line)
    if (number === undefined || line.done || number === end.drop.prStep) continue
    const body = line.text.replace(NUMBER, "")
    if (body === mergeText) continue
    const pr = end.drop.pr
    const linked = new RegExp(`#${pr}(?![A-Za-z0-9])`).test(body) ? body : PR_WORD.test(body) ? body.replace(PR_WORD, `PR #${pr}`) : `${body} #${pr}`
    added.push({ text: withTitle(titleOf(drop), (title) => `${next}. ${title}: ${linked}`) ?? `${next}. ${linked}`, done: false })
    numbers.set(number, next++)
  }
  // 단계로 세지 않던 번호 붙은 줄은 번호를 뗀다. 그대로 옮기면 남긴 항목의 단계 번호와 겹친다
  const notes = ["details", "next"].flatMap((key) =>
    linesOf(drop, key).flatMap((line) => (numberOf(line) === undefined ? [line] : key === dropKey ? [] : [{ ...line, text: noteText(line.text.replace(NUMBER, "")) }])),
  )
  const key = keepKey ?? "details"
  // 단계가 next 에 있는 항목이면 참고 줄은 details 에 둔다. next 의 번호 없는 줄은 끝나지 않은 할 일로 세어 항목이 닫히지 않는다
  if (key === "next") merged.details = [...linesOf(keep, "details"), ...absorbedLine(drop), ...notes]
  merged[key] = [...linesOf(keep, key), ...(key === "next" ? [] : [...absorbedLine(drop), ...notes]), ...added]
  merged.stages = [...(end.keep.prStep === undefined ? [] : [`pr=${end.keep.prStep}`]), `merge=${end.keep.merge}`].join(",")
  const rows = joinRows([...rowsOf(keep), ...rowsOf(drop).map((row) => movedTodo(row, numbers))])
  put(
    merged,
    "workers",
    rows.map(({ stages: _stages, ...row }) => row),
  )
  return merged
}

// 요청 항목과, 그 요청의 답을 기다리는 항목. 요청 항목은 시작하지 않은 상태(기본 단계 그대로, PR 과 worker 줄 없음)여야 한다.
// 기본 단계(seed)를 빼면 단계가 없으므로 다른 쪽의 줄을 번호까지 그대로 옮긴다. 단계 번호를 쓰는 stages, checks, worker 줄도 고칠 것이 없다
export function mergeSameRequest(request: Item, other: Item, seed: string[]): Item {
  const merged = base(request, other)
  merged.details = [...linesOf(request, "details").filter((line) => !seed.includes(line.text)), ...absorbedLine(other), ...linesOf(other, "details")]
  put(merged, "next", [...linesOf(request, "next"), ...linesOf(other, "next")])
  for (const key of ["stages", "checks", "workers"]) put(merged, key, structuredClone(other[key]))
  return merged
}

// 묶을 항목 하나. link 는 끝나지 않은 연결 PR 과 그 머지 단계(없으면 merge 가 비고 단계를 새로 만든다)다
export type BundlePart = { item: Item; link: { pr: string; merge?: number; prStep?: number } | null }

const plainPr = (text: string): string => text.replace(/#(?=\d)/g, "")
const refOf = (item: Item): string => String(item["task-ref"] ?? "")

// 진행 칸에 단계 수(2/5)가 아닌 글이 있으면 정할 내용이다. 합치면 칸이 지워져 줄로 옮긴다
function progressNote(item: Item): Line[] {
  const text = typeof item.progress === "string" ? item.progress.trim() : ""
  return text && text !== "auto" && !/^\d+\s*\/\s*\d+$/.test(text) ? [{ text: noteText(`${titleOf(item)}에서 정할 것: ${text}`), done: false }] : []
}

// 끝난 줄의 사건 꼬리표를 참고 글로 바꾼다. 꼬리표가 남으면 동기화가 합친 항목의 다른 PR 을 반영하지 않는다
function settledTag(line: Line): Line {
  const tag = line.done ? parseEventTag(line.text) : null
  return tag ? { ...line, text: `${hideEventTag(line.text)} (PR #${tag.pr})` } : line
}

const retitled = (item: Item, title: string): Line[] => (titleOf(item) === title ? [] : absorbedLine(item))

// 사용자가 고른 묶음을 한 항목으로 만든다. parts 의 첫 항목이 남는다. 끝나지 않은 PR 은 묶음에 하나까지여야 한다.
// 남기는 항목의 단계 번호는 그대로 두고, 나머지의 열린 단계를 옛 제목과 함께 뒤 번호로 붙인다. defaults 는 기본 사건 단계의 글이다.
// merges 는 그 PR 의 머지가 끝내도 되는 단계 번호다. 부르는 쪽이 다른 단계가 함께 끝나지 않는지 확인한다
export function mergeBundle(parts: BundlePart[], title: string, defaults: ReadonlySet<string>): { item: Item; merges: number[] } {
  const keep = parts[0].item
  const drops = parts.slice(1)
  const merged = drops.reduce((item, drop) => base(item, drop.item), structuredClone(keep))
  // 업무 번호와 주소, 브랜치와 워크트리는 한 항목의 값을 함께 쓴다. 따로 채우면 서로 다른 일의 값이 섞인다
  const pair = (from: Item | undefined, keys: string[]) => keys.forEach((key) => put(merged, key, from?.[key]))
  pair(parts.find(({ item }) => item["task-ref"] || item.task)?.item, ["task", "task-ref"])
  pair([...parts.filter((part) => part.link), ...parts].find(({ item }) => item.branch || item.worktree)?.item, ["branch", "worktree"])

  const key = stepSource(keep)[0] ?? "details"
  const numberOf = (line: Line): number | undefined => parseStep(line)?.[0]
  let next = 1
  const steps: Line[] = []
  const notes: Line[] = []
  const todos: Line[] = []
  const checks: unknown[] = []
  const rows: Row[] = []
  const merges: number[] = []
  let stage: { merge: number; prStep?: number; body: string } | null = null
  const add = (item: Item, make: (title: string) => string, fallback: string): number => {
    steps.push({ text: withTitle(plainPr(titleOf(item)), (old) => `${next}. ${make(old)}`) ?? `${next}. ${fallback}`, done: false })
    return next++
  }

  for (const { item, link } of parts) {
    const own = item === keep
    const [source, lines] = stepSource(item)
    const events = eventNumbers(item)
    const numbers = new Map<number, number>()
    const open = lines.filter((line) => numberOf(line) !== undefined && !line.done)
    // PR 이 없는 항목의 기본 사건 단계는 합친 뒤 어느 PR 도 끝내지 않는다. 빼고, 남는 단계가 없으면 제목을 단계로 둔다
    const seeds = link ? [] : open.filter((line) => events.has(numberOf(line)!) && defaults.has(line.text.replace(NUMBER, "")))
    const left = open.filter((line) => !seeds.includes(line))
    notes.push(...(own && drops.length ? retitled(item, title) : absorbedLine(item)), ...progressNote(item))
    if (own) {
      if (source) steps.push(...lines.filter((line) => numberOf(line) !== undefined && !seeds.includes(line)).map(settledTag))
      next = Math.max(0, ...steps.map((line) => numberOf(line)!)) + 1
      left.forEach((line) => numbers.set(numberOf(line)!, numberOf(line)!))
    }
    for (const from of ["details", "next"]) {
      for (const line of linesOf(item, from)) {
        if (from === source && numberOf(line) !== undefined) continue
        // 단계로 세지 않던 번호 붙은 줄은 번호를 뗀다. 그대로 옮기면 단계 번호와 겹친다
        ;(from === "next" ? todos : notes).push({ ...line, text: noteText(line.text.replace(NUMBER, "")) })
      }
    }
    const lead = refOf(merged)
    const ref = refOf(item) && refOf(item) !== lead ? ` (${refOf(item)})` : ""
    for (const line of own ? [] : left) {
      const number = numberOf(line)!
      const body = line.text.replace(NUMBER, "")
      const mark = parseStepMark(line.text)
      const text = mark?.mark ? mark.body : body
      const head = mark?.mark ? `[${mark.mark}${mark.condition ? `: ${mark.condition}` : ""}] ` : ""
      const merging = link !== null && number === link.merge
      // 같은 PR 의 머지 단계가 앞에 있으면 글이 다를 때만 남기고, 글에 PR 번호를 적어 그 머지로 끝나게 한다
      if (merging && stage && plainPr(body) === plainPr(stage.body)) {
        numbers.set(number, stage.merge)
        continue
      }
      const linked = merging && stage && !new RegExp(`#${link.pr}(?![A-Za-z0-9])`).test(text) ? `${text} #${link.pr}` : text
      const to = add(item, (old) => `${head}${linked.includes(old) ? linked : linked ? `${old}: ${linked}` : old}${ref}`, `${head}${linked}${ref}`)
      numbers.set(number, to)
      if (merging && stage) merges.push(to)
    }
    if (link && !stage) {
      const from = lines.find((line) => numberOf(line) === link.merge)
      const merge = link.merge === undefined ? undefined : numbers.get(link.merge)
      const prStep = link.prStep === undefined ? undefined : numbers.get(link.prStep)
      stage = {
        merge: merge ?? add(item, (old) => `${old} PR #${link.pr} 머지${ref}`, `PR #${link.pr} 머지${ref}`),
        ...(prStep === undefined ? {} : { prStep }),
        body: from?.text.replace(NUMBER, "") ?? `PR #${link.pr} 머지`,
      }
      merges.push(stage.merge, ...(prStep === undefined ? [] : [prStep]))
    } else if (!link && left.length === 0 && (open.length > 0 || lines.every((line) => numberOf(line) === undefined))) {
      add(item, (old) => `${old}${ref}`, `${item.id}${ref}`)
    }
    // 옮긴 단계가 없으면 업무 번호를 적을 줄이 없어 참고 줄로 남긴다
    if (ref && !own && !steps.some((line) => line.text.endsWith(ref))) {
      notes.push({ text: withTitle(titleOf(item), (old) => `합친 항목의 업무: ${old}${ref}`) ?? `합친 항목의 업무:${ref}`, done: false })
    }
    rows.push(...rowsOf(item).map((row) => movedTodo(row, numbers)))
    for (const check of listOf(item, "checks") as Row[]) {
      const to = numbers.get(Number(check.step))
      const line = steps.find((one) => numberOf(one) === to)
      if (to !== undefined && line) checks.push({ ...check, step: to, ...(check.body === undefined ? {} : { body: line.text.replace(NUMBER, "") }) })
    }
  }
  if (key === "next") {
    merged.details = notes
    merged.next = [...todos, ...steps]
  } else {
    merged.details = [...notes, ...steps]
    put(merged, "next", todos)
  }
  put(merged, "checks", checks)
  put(merged, "stages", stage ? [...(stage.prStep === undefined ? [] : [`pr=${stage.prStep}`]), `merge=${stage.merge}`].join(",") : undefined)
  put(
    merged,
    "workers",
    joinRows(rows).map(({ stages: _stages, ...row }) => row),
  )
  merged.title = title
  // 동기화가 곧바로 머지 줄에 PR 번호를 적으면 정리를 되돌릴 수 없으므로 같은 규칙으로 미리 적는다
  const pr = parts.find((part) => part.link)?.link?.pr
  for (const edit of pr ? prMergeEditLines(merged, [pr]) : []) {
    const line = (merged[key] as Line[]).find((one) => numberOf(one) === edit.number)!
    if (lineProblem(edit.text) === null) line.text = edit.text
  }
  return { item: merged, merges }
}

// 우리가 보낸 요청의 항목과, 사용자가 같은 일이라고 고른 항목. 옮기는 규칙은 mergeSameRequest 그대로이고 제목만 바꾼다
export function mergeRequestBundle(request: Item, other: Item, seed: string[], title: string): Item {
  const merged = mergeSameRequest(request, other, seed)
  merged.details = [...retitled(request, title), ...(merged.details as Line[]), ...progressNote(other)].map(settledTag)
  if (merged.next) merged.next = (merged.next as Line[]).map(settledTag)
  merged.title = title
  return merged
}
