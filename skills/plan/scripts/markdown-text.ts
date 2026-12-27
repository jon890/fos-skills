// Markdown 의 줄, 제목 앵커, 링크를 읽는다. adr-docs.ts 와 doc-forms.ts 가 함께 쓴다.
// 코드 블록과 코드 스팬 안의 글은 제목이나 링크로 읽지 않는다. 앵커 규칙은 adr-docs.ts 머리 주석의 「앵커 슬러그」 에 있다.

import { fenceReader } from "./io.ts"

export const BOM = /^\uFEFF/

// 목록 항목의 머리. 목록 안에서 들여 쓴 줄은 코드 블록이 아니라 항목의 이어지는 내용이다.
const LIST_ITEM = /^( {0,3})(?:[-*+]|\d+[.)])(?=[ \t]|$)/
const INDENTED = /^(?: {4}|\t)/
const CODE_SPANS = /(`+)((?:(?!\n[ \t]*\n)[\s\S])*?)\1(?!`)/g

// 코드 블록에 든 줄. 펜스 블록과, 빈 줄 뒤 4칸(탭) 들여 쓴 코드 블록이다. 검사(prose)와 supersede 가 같은 판정을 쓴다.
export function hiddenFlags(lines: string[]): boolean[] {
  // 양식 검사는 HTML 주석에 적힌 문서 이동 표식을 원문에서 읽는다.
  return visibleMarkdownLines(lines, false).map((line) => line === null)
}

export function visibleMarkdownLines(lines: string[], hideCommentOnly = true): (string | null)[] {
  const fence = fenceReader()
  let listIndent = 0
  let indented = false
  let prevBlank = true
  const cursor: CommentCursor = { open: false, lastEnd: -1, codeEnd: 0 }
  const facts = lines.some((line) => line.includes("<!--")) ? commentFacts(lines) : undefined
  const lastCommentEnd = lines.findLastIndex((line) => line.includes("-->"))
  let offset = 0
  return lines.map((raw, index) => {
    const lineStart = offset
    offset += raw.length + 1
    const line = index === 0 ? raw.replace(BOM, "") : raw
    const blank = line.trim() === ""
    // 들여쓴 코드 블록 안이거나 그 첫 줄이 목록 표시로 시작하면 펜스를 열지 않는다
    if (indented && !blank && !INDENTED.test(line)) indented = false
    const startsCode = listIndent === 0 && prevBlank && !blank && INDENTED.test(line)
    const fenced = cursor.open ? null : fence(line, !indented && !(startsCode && !/^\s*[`~]/.test(line)))
    prevBlank = blank
    if (fenced === "open") listIndent = listContentIndent(line, listIndent) ?? listIndent
    if (startsCode && !cursor.open && !fenced) indented = true
    if (fenced || indented) {
      cursor.codeEnd = 0
      return null
    }
    const comment = facts ? maskComments(raw, lineStart, cursor, facts, index < lastCommentEnd) : { text: raw, masked: false, blockIndent: undefined }
    const commentOnly = comment.masked && comment.text.trim() === ""
    if (commentOnly) {
      if (comment.blockIndent !== undefined) {
        prevBlank = true
        if (comment.blockIndent < listIndent) listIndent = 0
      }
      if (hideCommentOnly) return null
    }
    const indent = listContentIndent(comment.text.replace(BOM, ""), listIndent)
    if (indent !== undefined) listIndent = indent
    else if (!blank && !/^\s/.test(comment.text)) listIndent = 0
    return comment.text
  })
}

function listContentIndent(line: string, current: number) {
  const item = LIST_ITEM.exec(line)
  if (!item) return undefined
  if (current && item[1].length >= current) return current
  const start = item[0].length
  let column = start
  let i = start
  for (; line[i] === " " || line[i] === "\t"; i++) {
    column += line[i] === "\t" ? 4 - (column % 4) : 1
    if (column - start > 4) return start + 1
  }
  return i === line.length ? start + 1 : column
}

type CommentFacts = { codeEnds: Map<number, number>; linkStarts: Map<number, number> }
type CommentCursor = { open: boolean; blockIndent?: number; lastEnd: number; codeEnd: number }

// 여는 백틱마다 같은 길이의 다음 백틱을 기록한다. 어느 쌍이 코드인지부터 정하면 주석 안의 백틱에 속는다.
function commentFacts(lines: string[]): CommentFacts {
  const codeEnds = new Map<number, number>()
  const linkStarts = new Map<number, number>()
  let offset = 0
  const offsets = lines.map((line) => {
    const start = offset
    offset += line.length + 1
    return start
  })
  for (const block of markdownBlocks(lines)) {
    const { text, definition } = block
    if (!text.includes("<!--")) continue
    const address = blockAddress(block)
    const rawPosition = (offset: number) => {
      const { row, column } = address(offset)
      return offsets[row] + column
    }
    const ticks = [...text.matchAll(/`+/g)]
    const nextTick = new Map<number, number>()
    for (const tick of ticks.reverse()) {
      const size = tick[0].length
      const close = nextTick.get(size)
      if (close !== undefined) codeEnds.set(rawPosition(tick.index), rawPosition(close) + size)
      nextTick.set(size, tick.index)
    }
    const ranges = [...scanLinks(text)].map((link) => ({ start: link.targetStart, end: link.end }))
    if (definition) ranges.push({ start: definition[0].lastIndexOf(definition[2]), end: text.length })
    ranges.sort((a, b) => a.start - b.start)
    let i = 0
    for (const { index } of text.matchAll(/<!--|`+/g)) {
      while (i < ranges.length && ranges[i].end <= index) i++
      if (ranges[i]?.start <= index) linkStarts.set(rawPosition(index), rawPosition(ranges[i].start))
    }
  }
  return { codeEnds, linkStarts }
}

function maskComments(line: string, offset: number, cursor: CommentCursor, facts: CommentFacts, closesLater: boolean) {
  const lastClose = line.lastIndexOf("-->")
  let masked = cursor.open
  let blockIndent = cursor.open ? cursor.blockIndent : undefined
  let text = ""
  let at = 0
  for (const { 0: token, index } of line.matchAll(/<!--|-->|\\[\\<`]|`+/g)) {
    const position = offset + index
    if (cursor.open) {
      if (token === "-->") {
        text += " ".repeat(index + 3 - at)
        at = index + 3
        cursor.open = false
        cursor.lastEnd = offset + at
      }
      continue
    }
    // 먼저 열린 코드나 링크 안에서는 주석을 열지 않는다. 끝난 주석 안에서 시작한 링크는 제외한다.
    const linkStart = facts.linkStarts.get(position)
    if (position < cursor.codeEnd || (linkStart !== undefined && linkStart >= cursor.lastEnd)) continue
    if (token.startsWith("`")) cursor.codeEnd = facts.codeEnds.get(position) ?? 0
    else if (token === "<!--" && (index < lastClose || closesLater)) {
      text += line.slice(at, index)
      at = index
      cursor.open = true
      const prefix = line.slice(0, index).replace(BOM, "")
      cursor.blockIndent = /^ {0,3}$/.test(prefix) ? prefix.length : undefined
      masked = true
      if (cursor.blockIndent !== undefined) blockIndent = Math.min(blockIndent ?? cursor.blockIndent, cursor.blockIndent)
    }
  }
  return { text: text + (cursor.open ? " ".repeat(line.length - at) : line.slice(at)), masked, blockIndent }
}

// 코드 블록 줄을 빈 줄로, 코드 스팬을 빈 글로 바꾼다. 줄 번호는 그대로다.
//   펜스 블록과, 빈 줄 뒤 4칸(탭) 들여 쓴 코드 블록을 지운다. 목록 안의 들여쓴 줄은 코드 블록으로 보지 않는다.
//   코드 스팬은 한 문단 안에서 여러 줄에 걸칠 수 있어 줄을 이은 뒤 지운다.
export function prose(text: string, stripSpans = true): string[] {
  const lines = text.replace(BOM, "").split(/\r?\n/)
  const out = visibleMarkdownLines(lines).map((line) => line ?? "")
  if (!stripSpans) return out
  // 여러 줄 코드 스팬: 빈 줄을 넘지 않는 짝 백틱 사이를 지우고 줄 바꿈은 남긴다
  return out
    .join("\n")
    .replace(CODE_SPANS, (all) => all.replace(/[^\n]/g, ""))
    .split("\n")
}

export const HEADING = /^ {0,3}(#{1,6})\s+(.*?)\s*$/
export type InlineLink = { start: number; end: number; text: string; target: string; targetStart: number }

function inlineDestination(text: string, i: number): { target: string; targetStart: number; end: number } | undefined {
  while (i < text.length && /\s/.test(text[i])) i++
  let targetStart = i
  let targetEnd: number
  if (text[i] === "<") {
    targetStart = ++i
    for (; i < text.length && text[i] !== ">"; i++) {
      if (text[i] === "\n" || text[i] === "<") return undefined
      if (text[i] === "\\" && /[<>\\]/.test(text[i + 1] ?? "")) i++
    }
    if (text[i] !== ">") return undefined
    targetEnd = i++
  } else {
    let depth = 0
    for (; i < text.length; i++) {
      const c = text[i]
      if (c === "\\" && ESCAPABLE.test(text[i + 1] ?? "")) i++
      else if (c === "(") {
        // CommonMark 구현은 깊이에 상한을 둘 수 있다. 닫히지 않은 대상 후보가 겹쳐도 끝까지 다시 훑지 않는다.
        if (++depth > 32) return undefined
      } else if (c === ")") {
        if (depth === 0) break
        depth--
      } else if (/\s/.test(c)) break
    }
    if (depth !== 0) return undefined
    targetEnd = i
  }
  if (text[i] === ")") return { target: text.slice(targetStart, targetEnd), targetStart, end: i + 1 }
  if (i === text.length || !/\s/.test(text[i])) return undefined
  while (i < text.length && /\s/.test(text[i])) i++
  const opener = text[i]
  if (opener === '"' || opener === "'" || opener === "(") {
    const closer = opener === "(" ? ")" : opener
    for (i++; i < text.length && text[i] !== closer; i++) {
      if (opener === "(" && text[i] === "(") return undefined
      if (text[i] === "\\" && ESCAPABLE.test(text[i + 1] ?? "")) i++
    }
    if (text[i] !== closer) return undefined
    for (i++; i < text.length && /\s/.test(text[i]); i++) {
      /* 제목 뒤 공백 */
    }
  }
  return text[i] === ")" ? { target: text.slice(targetStart, targetEnd), targetStart, end: i + 1 } : undefined
}

// 바깥 링크와 그 안의 이미지도 찾는다. 링크의 대상과 제목은 다시 링크로 읽지 않는다.
function* scanLinks(text: string, definitions?: Map<string, string>): Generator<InlineLink> {
  if (!text.includes("](") && !definitions?.size) return
  const ends = bracketEnds(text)
  const destinations = new Map<number, number>()
  for (let start = 0; start < text.length; start++) {
    const endOfDestination = destinations.get(start)
    if (endOfDestination !== undefined) {
      destinations.delete(start)
      start = endOfDestination - 1
      continue
    }
    const end = ends.get(start)
    if (end === undefined) continue
    const next = end + 1
    const inline = text[next] === "(" ? inlineDestination(text, next + 1) : undefined
    if (inline) {
      destinations.set(next, inline.end)
      yield { ...inline, start: text[start - 1] === "!" ? start - 1 : start, text: text.slice(start + 1, end) }
      continue
    }
    if (!definitions?.size) continue
    const suffixEnd = ends.get(next)
    const hasLabel = suffixEnd !== undefined && suffixEnd > next + 1
    const labelStart = hasLabel ? next + 1 : start + 1
    const labelEnd = hasLabel ? suffixEnd : end
    // GFM 참조 라벨은 999자까지다. 긴 대괄호 묶음의 안쪽마다 전체 글을 복사하지 않는다.
    const target = labelEnd - labelStart <= 999 ? definitions.get(referenceKey(text.slice(labelStart, labelEnd))) : undefined
    if (target) {
      yield { start, end: (suffixEnd ?? end) + 1, target, targetStart: -1, text: text.slice(start + 1, end) }
      start = suffixEnd ?? end
    } else if (suffixEnd !== undefined && text[suffixEnd + 1] !== "(") {
      // 정의 없는 [글][이름] 뒤의 이름은 단축 참조로 다시 해석하지 않는다.
      start = suffixEnd
    }
  }
}

export function inlineLinks(text: string): InlineLink[] {
  return [...scanLinks(text)]
}

export function replaceLinks(text: string, fn: (link: InlineLink) => string): string {
  let out = ""
  let at = 0
  for (const link of scanLinks(text)) {
    if (link.start < at || !link.target) continue
    out += text.slice(at, link.start) + fn(link)
    at = link.end
  }
  return out + text.slice(at)
}

// 각주 정의(`[^1]: 설명`)는 링크가 아니다
// 대상 뒤에는 따옴표나 괄호로 감싼 제목만 올 수 있다. `[참고]: 이 문서는 초안이다` 는 정의가 아니라 문장이다
export const REFERENCE_DEF = /^ {0,3}\[(?!\^)([^\]\n]+)\]:\s*(<[^>]+>|\S+)(?=\s*$|\s+(?:"[^"]*"|'[^']*'|\([^)]*\))\s*$)/
const SETEXT = /^ {0,3}(=+|-+)\s*$/
const HTML_ANCHOR = /<a\s[^>]*?\b(?:id|name)\s*=\s*["']([^"']+)["']/gi
// setext 밑줄 앞 줄이 될 수 없는 줄: 빈 줄, 제목, 목록, 표, 인용
const NOT_PARAGRAPH = /^\s*$|^ {0,3}(?:#|[-*+]\s|\d+[.)]\s|\||>)/

export function slugify(heading: string): string {
  const text = heading
    .replace(/\s+#+\s*$/, "")
    .replace(/^[\s\S]*$/, (all) => replaceLinks(all, (l) => l.text))
    .replace(/`/g, "")
    .toLowerCase()
  return text.replace(/[^\p{L}\p{N}\p{M} _-]/gu, "").replace(/ /g, "-")
}

// 그 파일이 내는 앵커. 코드 블록 안 제목은 빼고, 같은 슬러그는 GitHub(github-slugger)처럼 번호를 붙인다.
// 번호는 이미 쓴 앵커와 겹치지 않을 때까지 올린다. `foo`, `foo`, `foo-1` 이면 `foo`, `foo-1`, `foo-1-1` 이다.
export function anchorsOf(text: string): Set<string> {
  return anchorInfo(text).found
}

// 같은 이름 제목이 둘 이상인 문서에서 그 제목들이 내는 앵커(`foo`, `foo-1`, ...). 어느 제목을 가리키는지 읽는 쪽이 알기 어렵다.
export function ambiguousAnchorsOf(text: string): Set<string> {
  return anchorInfo(text).ambiguous
}

export function anchorInfo(text: string): { found: Set<string>; ambiguous: Set<string> } {
  const found = new Set<string>()
  const groups = new Map<string, string[]>()
  const counts = new Map<string, number>()
  const used = new Set<string>()
  const lines = prose(text, false)
  lines.forEach((line, i) => {
    for (const a of line.matchAll(HTML_ANCHOR)) found.add(a[1].toLowerCase())
    let heading: string | null = null
    const m = HEADING.exec(line)
    if (m) heading = m[2]
    else if (i > 0 && SETEXT.test(line) && !NOT_PARAGRAPH.test(lines[i - 1]) && !SETEXT.test(lines[i - 1])) heading = lines[i - 1].trim()
    if (heading === null) return
    const base = slugify(heading)
    let slug = base
    if (used.has(base)) {
      let n = counts.get(base) ?? 0
      do slug = `${base}-${++n}`
      while (used.has(slug))
      counts.set(base, n)
    }
    used.add(slug)
    found.add(slug)
    groups.set(base, [...(groups.get(base) ?? []), slug])
  })
  const ambiguous = new Set<string>()
  for (const slugs of groups.values()) if (slugs.length > 1) for (const s of slugs) ambiguous.add(s)
  return { found, ambiguous }
}

export type Link = { line: number; text: string | null; target: string }

type MarkdownBlock = { text: string; line: number; columns: number[]; definition?: RegExpExecArray }

function* markdownBlocks(lines: string[]): Generator<MarkdownBlock> {
  let paragraph: string[] = []
  let columns: number[] = []
  let start = 0
  let quoteDepth = 0
  for (const [i, raw] of lines.entries()) {
    // 인용 표시만 떼고 같은 깊이의 줄을 잇는다. 대상의 칸은 원문 위치로 되돌릴 수 있게 남긴다.
    const quote = /^(?:\uFEFF)?(?: {0,3}>[ \t]?)+/.exec(raw)?.[0] ?? ""
    const depth = quote.replace(/[^>]/g, "").length
    const line = raw.slice(quote.length)
    const def = REFERENCE_DEF.exec(line)
    const blank = line.trim() === ""
    const block = HEADING.test(line) || LIST_ITEM.test(line) || depth !== quoteDepth
    if ((blank || def || block) && paragraph.length > 0) {
      yield { text: paragraph.join("\n"), line: start, columns }
      paragraph = []
      columns = []
    }
    if (def) yield { text: line, line: i, columns: [quote.length], definition: def }
    else if (!blank) {
      if (paragraph.length === 0) start = i
      paragraph.push(line)
      columns.push(quote.length)
    }
    quoteDepth = depth
  }
  if (paragraph.length > 0) yield { text: paragraph.join("\n"), line: start, columns }
}

function blockAddress(block: MarkdownBlock) {
  const starts = [0]
  for (let i = block.text.indexOf("\n"); i >= 0; i = block.text.indexOf("\n", i + 1)) starts.push(i + 1)
  return (offset: number) => {
    let lo = 0
    let hi = starts.length
    while (hi - lo > 1) {
      const mid = Math.floor((lo + hi) / 2)
      if (starts[mid] <= offset) lo = mid
      else hi = mid
    }
    return { row: block.line + lo, column: offset - starts[lo] + block.columns[lo] }
  }
}

export function linksOf(lines: string[]): Link[] {
  return [...linkSpansOf(lines)].map(({ line, text, target }) => ({ line, text, target }))
}

export function* linkSpansOf(lines: string[]): Generator<Link & { targetLine: number; targetColumn: number }> {
  for (const block of markdownBlocks(lines)) {
    const firstLine = block.line + 1
    if (block.definition) {
      const def = block.definition
      const targetColumn = block.columns[0] + def[0].lastIndexOf(def[2]) + Number(def[2].startsWith("<"))
      yield { line: firstLine, text: null, target: definitionTarget(def), targetLine: firstLine, targetColumn }
      continue
    }
    if (!block.text.includes("](")) continue
    const address = blockAddress(block)
    for (const link of scanLinks(block.text)) {
      if (!link.target) continue
      const { row, column } = address(link.targetStart)
      yield { line: address(link.start).row + 1, text: link.text, target: link.target, targetLine: row + 1, targetColumn: column }
    }
  }
}

function referenceKey(label: string) {
  return label.trim().replace(/\s+/g, " ").toLowerCase()
}

function definitionTarget(def: RegExpExecArray) {
  return def[2].replace(/^<|>$/g, "")
}

function referenceDefinitions(blocks: MarkdownBlock[]) {
  const definitions = new Map<string, string>()
  for (const { definition } of blocks) {
    if (!definition) continue
    const key = referenceKey(definition[1])
    if (!definitions.has(key)) definitions.set(key, definitionTarget(definition))
  }
  return definitions
}

// 링크 뒤 줄 번호를 보존하며 실제 링크와 참조 정의를 지운다.
export function withoutLinks(lines: string[]): string[] {
  const blocks = [...markdownBlocks(lines)]
  const definitions = referenceDefinitions(blocks)
  const out = lines.map(() => "")
  for (const block of blocks) {
    if (block.definition) continue
    const pieces: string[] = []
    let at = 0
    for (const link of scanLinks(block.text, definitions)) {
      if (link.start < at || !link.target) continue
      pieces.push(block.text.slice(at, link.start), block.text.slice(link.start, link.end).replace(/[^\n]+/g, " "))
      at = link.end
    }
    pieces.push(block.text.slice(at))
    pieces
      .join("")
      .split("\n")
      .forEach((line, i) => {
        out[block.line + i] = line
      })
  }
  return out
}

// 여는 대괄호마다 닫는 위치를 찾는다. 이미지를 감싼 링크에서 바깥 대괄호도 짝을 이루어야 한다.
export function bracketEnds(text: string) {
  const starts: number[] = []
  // 위치는 연속된 정수다. 짝이 없는 자리는 0이고 닫는 위치는 항상 0보다 크다.
  const ends = new Uint32Array(text.length)
  for (let i = 0; i < text.length; i++) {
    if (text[i] === "\\" && ESCAPABLE.test(text[i + 1] ?? "")) i++
    else if (text[i] === "[") starts.push(i)
    else if (text[i] === "]") {
      const start = starts.pop()
      if (start !== undefined) ends[start] = i
    }
  }
  return {
    get: (start: number) => ends[start] || undefined,
    *[Symbol.iterator](): Generator<[number, number]> {
      for (let start = 0; start < ends.length; start++) {
        if (ends[start]) yield [start, ends[start]]
      }
    },
  }
}

// 문서 연결을 셀 때는 본문에서 실제로 쓰인 참조만 푼다.
export function* documentLinkTargets(lines: string[]): Generator<string> {
  const blocks = [...markdownBlocks(lines)]
  const definitions = referenceDefinitions(blocks)
  for (const block of blocks) {
    if (block.definition) continue
    for (const link of scanLinks(block.text, definitions)) if (link.target) yield link.target
  }
}

const ESCAPABLE = /[!-/:-@[-`{-~]/
const ESCAPED_PUNCTUATION = /\\([!-/:-@[-`{-~])/g

// 로컬 파일 링크면 [경로, 앵커] 를 낸다. URL 스킴, //, / 로 시작하는 경로는 로컬 파일이 아니다.
export function splitLocal(target: string): [string, string] | null {
  if (/^[A-Za-z][A-Za-z0-9+.-]*:/.test(target) || target.startsWith("/")) return null
  const hash = target.indexOf("#")
  const pathPart = (hash < 0 ? target : target.slice(0, hash)).replace(/\?.*$/, "")
  const anchor = hash < 0 ? "" : target.slice(hash + 1)
  return [decode(pathPart.replace(ESCAPED_PUNCTUATION, "$1")), anchor]
}

export function decode(text: string) {
  try {
    return decodeURIComponent(text)
  } catch {
    return text
  }
}
