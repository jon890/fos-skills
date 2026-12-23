// 보드 항목 둘을 하나로 합친 값을 만든다. 합쳐도 되는지는 부르는 쪽(skills/orch/scripts/core/board-tidy.ts)이 먼저 정하고, 여기서는 값만 만든다.
// 설계: docs/features/board/board-morning-tidy/design.md 「합칠 때 나머지 값」. 받은 항목은 고치지 않는다.
import { prNumbers } from "../../skills/orch/scripts/core/board-pr-stages.ts"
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
    const linked = new RegExp(`#${pr}(?!\\d)`).test(body) ? body : PR_WORD.test(body) ? body.replace(PR_WORD, `PR #${pr}`) : `${body} #${pr}`
    added.push({ text: withTitle(titleOf(drop), (title) => `${next}. ${title}: ${linked}`) ?? `${next}. ${linked}`, done: false })
    numbers.set(number, next++)
  }
  // 단계로 세지 않던 번호 붙은 줄은 번호를 뗀다. 그대로 옮기면 남긴 항목의 단계 번호와 겹친다
  const notes = ["details", "next"].flatMap((key) =>
    linesOf(drop, key).flatMap((line) => (numberOf(line) === undefined ? [line] : key === dropKey ? [] : [{ ...line, text: line.text.replace(NUMBER, "") }])),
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
