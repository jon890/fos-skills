// 보드 항목을 읽는 orch 와 항목을 편집하는 board.ts 가 같은 형식과 줄 지문을 쓴다.
import { createHash } from "node:crypto"
import { rowsRevText } from "./pr-rows.ts"
import { featureStageOfLine, sameFeatureStage } from "../../skills/orch/scripts/core/feature-stages.ts"
import type { Line } from "./board.schema.ts"

export type { Line } from "./board.schema.ts"

export const LEAD_MARK = /^\s*(✓|\[[xX ]\]|▶|◇)\s*/
export const FIELDS = [
  "title",
  "owner",
  "pr",
  "worktree",
  "branch",
  "merged-pr",
  "task",
  "task-ref",
  "progress",
  "stages",
  "feature",
  "feature-repo",
  "request-from",
  "request-to",
  "issue",
  "claim",
  "handoff",
  "done-reason",
] as const
export const GET_FIELDS = ["status", ...FIELDS, "priority", "step"] as const

const DONE_MARKS = ["✓", "[x]", "[X]"]

// 옛 문자열을 {text, done} 으로 바꾼다. 객체의 done 값이 앞 표시보다 우선한다.
export function normalizeLine(line: unknown): Line {
  let text: string
  let done: boolean
  if (typeof line === "object" && line !== null && !Array.isArray(line)) {
    const row = line as Record<string, unknown>
    if (!("text" in row)) throw new Error("단계 줄 객체에 text 가 없다")
    text = String(row.text)
    done = row.done === true
  } else {
    text = String(line)
    const mark = LEAD_MARK.exec(text)
    done = Boolean(mark && DONE_MARKS.includes(mark[1]))
  }
  return { text: text.replace(LEAD_MARK, ""), done }
}

// Python 의 `value or ''` 처럼 거짓 값은 빈 줄 하나가 된다
export function normalizeLines(value: unknown): Line[] {
  const lines = Array.isArray(value) ? value : String(value || "").split("\n")
  return lines.map(normalizeLine)
}

// 줄 글과 끝냄 값을 함께 비교한다. 저장 형식이 달라도 같은 줄은 같은 지문이다.
export function linesRev(item: Record<string, unknown> | undefined): string {
  const lists = ["details", "next"].map((key) => (item && key in item ? normalizeLines(item[key]).map(({ text, done }) => [text, done]) : []))
  return createHash("sha1").update(JSON.stringify(lists)).digest("hex").slice(0, 12)
}

// PR 줄의 지문. linesRev 는 일반 줄만 보므로 PR 줄, 적용한 설계 커밋, 워커 배정이 바뀌었는지는 이 값으로 본다
export function prRowsRev(item: Record<string, unknown> | undefined): string {
  return createHash("sha1").update(rowsRevText(item)).digest("hex").slice(0, 12)
}

export function fieldText(value: unknown): string | null {
  return typeof value === "string" ? value || null : typeof value === "number" ? String(value) : null
}

export function itemTitle(item: Record<string, unknown>): string | null {
  return "title" in item ? fieldText(item.title) : String(item.id)
}

// 시작 단계 글(`기능 implementation 1/3`)이 끝나지 않은 다음 단계 줄(`3. [auto] 기능 implementation 1/1`, 옛 `[ask]` 줄)을 이어받는가.
// 다음 단계 줄인지는 부르는 쪽이 core/feature-stages.ts 의 nextStageLine 으로 먼저 고른다. lineText 는 근거 괄호를 뺀 앞부분이다.
// 글이 같거나 같은 단계(core/feature-stages.ts 의 sameFeatureStage)면 받는다. 구현은 순번이 같으면 전체 수가 달라도 같은 단계다.
// 보드 명령의 worker-add 와 띄우기 전 검사(skills/orch/scripts/core/board-find.ts)가 같이 쓴다
export function adoptsAskStage(stage: string, lineText: string): boolean {
  const asked = lineText.replace(/^\s*\d+[.)]?\s+/, "")
  const text = asked.replace(/^\[(?:auto|ask)\] /, "")
  if (text === asked) return false
  const [wanted, waiting] = [featureStageOfLine(`1. ${stage}`), featureStageOfLine(lineText)]
  return text === stage || Boolean(wanted && waiting && sameFeatureStage(wanted, waiting))
}

// 단계 줄을 읽을 칸과 그 줄. details 에 번호 단계 줄이 있으면 details, 없으면 next, 둘 다 없으면 빈 목록이다.
// 보드 명령과 띄우기 전 검사(spec-lint 의 보드 시작 단계 대조)가 같은 칸을 보게 한다
export function stepSource(item: Record<string, unknown>): [string | null, Line[]] {
  for (const key of ["details", "next"]) {
    const lines = normalizeLines(item[key] || [])
    if (lines.some((line) => /^\s*\d+[.)]?\s/.test(line.text))) return [key, lines]
  }
  return [null, []]
}
