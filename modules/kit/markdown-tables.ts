import { PY_SPACE, pySplitLines, pyStrip } from "./py.ts"

const FENCE = new RegExp("^" + PY_SPACE + "*(`{3,}|~{3,})")
// 여는 줄은 `1. ```sh` 처럼 목록 표시와 같은 줄에도 온다. 닫는 줄에는 목록 표시가 올 수 없다(code-fence.ts 와 같다)
const LISTED_FENCE = new RegExp("^" + PY_SPACE + "*(?:(?:[-*+]|\\d{1,9}[.)])[ \\t]{1,4})+(`{3,}(?!.*`)|~{3,})")
export const SPLIT_CELLS = /(?<!\\)\|/

// 코드 예시 안의 제목과 표는 계약으로 읽지 않는다. 첫 `##` 앞은 빈 이름('')의 머리로 모은다
export function sections(text: string): Map<string, string> {
  const result = new Map<string, string[]>([['', []]])
  let current = ''
  let fence: string | null = null
  for (const line of pySplitLines(text)) {
    const marker = FENCE.exec(line) ?? (fence === null ? LISTED_FENCE.exec(line) : null)
    if (marker) {
      const token = marker[1]
      if (fence === null) {
        fence = token
        result.get(current)!.push('')
      } else if (token[0] === fence[0] && token.length >= fence.length) fence = null
      continue
    }
    if (fence) continue
    if (line.startsWith('## ')) {
      current = pyStrip(line.slice(3))
      const previous = result.get(current)
      if (previous) previous.push('')
      else result.set(current, [])
    } else {
      result.get(current)!.push(line)
    }
  }
  return new Map([...result].map(([name, lines]) => [name, pyStrip(lines.join('\n'))]))
}

// 인라인 코드 안의 `|` 를 칸 구분으로 세지 않는다. 닫히지 않은 백틱은 코드가 아니라 글자로 본다.
// 코드 밖의 `\|` 는 기존 분리와 같이 칸 구분이 아니다.
export function protectCodeSpanPipes(line: string): string {
  let out = ''
  let index = 0
  while (index < line.length) {
    if (line[index] === '\\' && index + 1 < line.length) {
      out += line[index] + line[index + 1]
      index += 2
      continue
    }
    if (line[index] !== '`') {
      out += line[index]
      index += 1
      continue
    }
    let width = 1
    while (index + width < line.length && line[index + width] === '`') width += 1
    const token = '`'.repeat(width)
    let cursor = index + width
    let closer = -1
    while (cursor < line.length) {
      if (line.startsWith(token, cursor) && line[cursor + width] !== '`') {
        closer = cursor
        break
      }
      if (line[cursor] === '`') {
        while (cursor < line.length && line[cursor] === '`') cursor += 1
        continue
      }
      cursor += 1
    }
    if (closer < 0) {
      out += line[index]
      index += 1
      continue
    }
    out += line.slice(index, closer + width).replaceAll('|', '\u0001')
    index = closer + width
  }
  return out
}

export function cellsOf(line: string, preserveEmptyEdges = false): string[] {
  const protectedLine = protectCodeSpanPipes(pyStrip(line))
  const row = preserveEmptyEdges ? protectedLine.replace(/^\||(?<!\\)\|$/g, "") : protectedLine.replace(/^\|+|\|+$/g, "")
  return row.split(SPLIT_CELLS)
    .map((cell) => pyStrip(cell).replaceAll("\u0001", "|").replaceAll("\\|", "|"))
}

export function hasCellSeparator(line: string): boolean {
  return SPLIT_CELLS.test(protectCodeSpanPipes(pyStrip(line)))
}
