import type { Comparison } from "../preview/compare.ts"

type Row = { text: string; kind: "heading" | "text" | "code" | "list" | "bold" | "link"; depth: number }

export function comparisonText(preview: Comparison): string {
  if (!preview.canApprove) return preview.reason
  if (preview.kind === "new") return "## 새 글\n" + preview.after
  const context = preview.context ? preview.context + "\n\n" : ""
  return context + "## 변경 전\n" + preview.before + "\n\n## 변경 후\n" + preview.after
}

// 터미널에서 제어 문자가 명령으로 해석되지 않게 보이는 글자로 바꾼다.
function plain(text: string) {
  return text.replace(/\p{Cc}/gu, (c) => (c === "\t" ? c : "\\u" + c.charCodeAt(0).toString(16).padStart(4, "0")))
}

export function approvalLines(text: string) {
  return text.split(/\r\n?|\n/).map(plain)
}

function cells(line: string) {
  if (!line.includes("|")) return []
  const parts = line.split(/(?<!\\)\|/)
  if (parts.length < 2) return []
  if (!parts.at(-1)?.trim()) parts.pop()
  if (!parts[0]?.trim()) parts.shift()
  return parts
}

function classify(text: string): Row {
  const heading = /^ {0,3}(#{1,6})\s+/.exec(text)
  if (heading) return { text, kind: "heading", depth: heading[1].length - 1 }
  const item = /^(\s*)(?:[-+*]|\d+[.)])\s+/.exec(text)
  if (item) return { text, kind: "list", depth: Math.floor(item[1].length / 2) }
  if (/^\s*\[.*?\]\(https?:\/\/[^\s)]+\)\s*$/i.test(text)) return { text, kind: "link", depth: 0 }
  if (/\*\*.+\*\*|__.+__/.test(text)) return { text, kind: "bold", depth: 0 }
  return { text, kind: "text", depth: 0 }
}

function* sourceLines(text: string) {
  let fence = ""
  for (const raw of text.split(/\r\n?|\n/)) {
    const line = plain(raw)
    const marker = /^ {0,3}(`{3,}|~{3,})/.exec(line)?.[1]
    const code = Boolean(fence || marker)
    if (!fence && marker) fence = marker
    else if (marker?.startsWith(fence) && line.trim() === marker) fence = ""
    yield { line, code }
  }
}

// 호스트는 링크도 글자로만 그린다. 지원하지 않는 문법도 원문을 남긴다.
export function reportRows(text: string): Row[] {
  const lines = Array.from(sourceLines(text))
  const rows: Row[] = []
  for (let i = 0; i < lines.length; i++) {
    const { line, code } = lines[i]
    if (code) {
      rows.push({ text: line, kind: "code", depth: 0 })
      continue
    }
    const header = cells(line)
    const divider = header.length ? cells(lines[i + 1]?.line ?? "") : []
    if (header.length && divider.length === header.length && divider.every((cell) => /^:?-{3,}:?$/.test(cell.trim()))) {
      const names = header.map((name) => name.trim())
      let next = i + 2
      // 긴 제목을 매 행에 복제하면 원문보다 지나치게 커지므로 그 표는 그대로 둔다.
      if (names.every((name) => name.length > 0 && name.length <= 120)) {
        while (next < lines.length && !lines[next].code) {
          const values = cells(lines[next].line)
          if (values.length !== names.length) break
          if (next > i + 2) rows.push(classify(""))
          values.forEach((value, index) => rows.push({ text: names[index] + " · " + value, kind: "text", depth: 0 }))
          next++
        }
      }
      if (next > i + 2) {
        i = next - 1
        continue
      }
    }
    rows.push(classify(line))
  }
  return rows
}

const labels = [
  /^(?:판단할 일|결정할 일|판단|결정|질문|요약)\s*[:：]\s*\S/,
  /^(?:권장안|권장|추천)\s*[:：]\s*\S/,
  /^(?:핵심 영향|영향|핵심 주의점|주의점|주의|위험)\s*[:：]\s*\S/,
  /^(?:행동|조치|할 일|다음 행동|지금 할 조치|직접 할 조치)\s*[:：]\s*\S/,
]

// 명시한 항목만 한 줄씩 고른다. 자유 형식이면 첫 문장까지만 쓴다.
export function summary(text: string, fieldsOnly = false): string {
  const fields = new Map<number, string>()
  let first = ""
  for (const raw of sourceLines(text)) {
    if (raw.code) continue
    const line = raw.line
      .trim()
      .replace(/^(?:#{1,6}|[-+*])\s+/, "")
      .replaceAll("**", "")
    if (!line || line.includes("|") || line.startsWith("<")) continue
    const short = Array.from(line.slice(0, 160))
    const clipped = short.length > 72 ? short.slice(0, 71).join("") + "…" : line
    const index = labels.findIndex((pattern) => pattern.test(line))
    if (index < 0) first ||= clipped.split(/(?<!^\d+\.)(?<=[.!?])\s+/)[0]
    else if (!fields.has(index)) fields.set(index, clipped)
  }
  return fields.size
    ? labels
        .map((_, index) => fields.get(index))
        .filter(Boolean)
        .join("\n")
    : fieldsOnly
      ? ""
      : first
}
