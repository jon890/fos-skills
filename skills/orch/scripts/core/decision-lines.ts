import type { BoardItem } from "./board.ts"
export const NOTE_LINE = /^참고\s*:/

export const flatten = (value: unknown) =>
  String(value || "")
    .replace(/\s+/g, " ")
    .trim()

export function lines(value: unknown): string[] {
  return (Array.isArray(value) ? value : String(value || "").split("\n")).flatMap((line) => {
    const text = typeof line === "string" ? line : line?.text
    return (typeof line !== "string" && line?.done === true) || /^\s*(?:✓|\[[xX]\])/.test(String(text || "")) ? [] : flatten(text) && !NOTE_LINE.test(flatten(text)) ? [flatten(text)] : []
  })
}

export function decisionLines(item: BoardItem) {
  const open = [...lines(item.details), ...lines(item.next)]
  const raw = [...(Array.isArray(item.details) ? item.details : String(item.details || "").split("\n")), ...(Array.isArray(item.next) ? item.next : String(item.next || "").split("\n"))]
  // 결정 줄이 있었는데 모두 끝났으면 더 물을 결정이 없다. `참고:` 줄만 있으면 제목으로 묻는다
  const decisionLine = (line: unknown) => {
    const text = flatten(typeof line === "string" ? line : (line as { text?: unknown } | null)?.text)
    return Boolean(text) && !NOTE_LINE.test(text.replace(/^(?:✓|\[[xX]\])\s*/, ""))
  }
  if (!open.length && raw.some(decisionLine)) return []
  return [...new Set(open.length ? open : [flatten(item.title) || item.id])]
}
