// Markdown 의 줄, 제목 앵커, 링크를 읽는다. adr-docs.ts 와 doc-forms.ts 가 함께 쓴다.
// 코드 블록과 코드 스팬 안의 글은 제목이나 링크로 읽지 않는다. 앵커 규칙은 adr-docs.ts 머리 주석의 「앵커 슬러그」 에 있다.

import { fenceReader, withoutComments } from "./io.ts"

export const BOM = /^\uFEFF/

// 목록 항목의 머리. 목록 안에서 들여 쓴 줄은 코드 블록이 아니라 항목의 이어지는 내용이다.
const LIST_ITEM = /^ {0,3}(?:[-*+]|\d+[.)])(?:\s|$)/
const INDENTED = /^(?: {4}|\t)/

// 코드 블록에 든 줄. 펜스 블록과, 빈 줄 뒤 4칸(탭) 들여 쓴 코드 블록이다. 검사(prose)와 supersede 가 같은 판정을 쓴다.
export function hiddenFlags(lines: string[]): boolean[] {
  const fence = fenceReader()
  let inList = false
  let indented = false
  let prevBlank = true
  return lines.map((raw, index) => {
    const line = index === 0 ? raw.replace(BOM, "") : raw
    const blank = line.trim() === ""
    // 들여쓴 코드 블록 안이거나 그 첫 줄이 목록 표시로 시작하면 펜스를 열지 않는다
    if (indented && !blank && !INDENTED.test(line)) indented = false
    const startsCode = !inList && prevBlank && !blank && INDENTED.test(line)
    const fenced = fence(line, !indented && !(startsCode && !/^\s*[`~]/.test(line)))
    prevBlank = blank
    if (fenced === "open" && LIST_ITEM.test(line)) inList = true
    if (fenced) return true
    if (startsCode) indented = true
    if (indented) return true
    if (LIST_ITEM.test(line)) inList = true
    else if (!blank && !/^\s/.test(line)) inList = false
    return false
  })
}

// 코드 블록 줄을 빈 줄로, 코드 스팬을 빈 글로 바꾼다. 줄 번호는 그대로다.
//   펜스 블록과, 빈 줄 뒤 4칸(탭) 들여 쓴 코드 블록을 지운다. 목록 안의 들여쓴 줄은 코드 블록으로 보지 않는다.
//   코드 스팬은 한 문단 안에서 여러 줄에 걸칠 수 있어 줄을 이은 뒤 지운다.
export function prose(text: string, stripSpans = true): string[] {
  const lines = text.replace(BOM, "").split(/\r?\n/)
  const hidden = hiddenFlags(lines)
  // HTML 주석은 코드 줄을 비운 뒤에 지운다. hiddenFlags 가 주석 줄을 숨기면 문서 양식 표시를 잃는다.
  const out = withoutComments(lines.map((line, i) => (hidden[i] ? "" : line)).join("\n"))
  if (!stripSpans) return out.split("\n")
  // 여러 줄 코드 스팬: 빈 줄을 넘지 않는 짝 백틱 사이를 지우고 줄 바꿈은 남긴다
  return out.replace(/(`+)((?:(?!\n[ \t]*\n)[\s\S])*?)\1(?!`)/g, (all) => all.replace(/[^\n]/g, "")).split("\n")
}

export const HEADING = /^ {0,3}(#{1,6})\s+(.*?)\s*$/
export type InlineLink = { start: number; end: number; text: string; target: string }

export function inlineDestination(line: string, i: number): { target: string; end: number } | undefined {
  while (i < line.length && /\s/.test(line[i])) i++
  let target: string
  if (line[i] === "<") {
    const close = line.indexOf(">", i)
    if (close < 0) return undefined
    target = line.slice(i + 1, close)
    i = close + 1
  } else {
    let depth = 0
    const from = i
    for (; i < line.length; i++) {
      const c = line[i]
      if (c === "\\") i++
      else if (c === "(") depth++
      else if (c === ")") {
        if (depth === 0) break
        depth--
      } else if (/\s/.test(c)) break
    }
    target = line.slice(from, i)
  }
  // 제목은 따옴표나 괄호로 감싼다. `(제목)` 도 대상이 아니다.
  const tail = /^\s*(?:(?:"[^"]*"|'[^']*'|\([^)]*\))\s*)?\)/.exec(line.slice(i))
  return tail ? { target, end: i + tail[0].length } : undefined
}

// `[` 바로 앞의 `!` 가 이스케이프되지 않았으면 이미지다. 링크의 시작은 그 `!` 다.
function linkStart(line: string, bracket: number) {
  if (line[bracket - 1] !== "!") return bracket
  let slashes = 0
  for (let i = bracket - 2; i >= 0 && line[i] === "\\"; i--) slashes++
  return slashes % 2 === 0 ? bracket - 1 : bracket
}

// 인라인 링크(이미지 포함). 글은 문단 안에서 여러 줄이어도 된다. 대상 안의 짝이 맞는 괄호는 경로의 일부다(GFM). `guide(v2).md` 를 자르지 않는다.
// 바깥 링크와 그 안의 이미지를 모두 낸다. 대상과 제목 안의 대괄호는 링크가 아니다.
export function inlineLinks(line: string): InlineLink[] {
  const found: InlineLink[] = []
  const destinations: [number, number][] = []
  for (const [bracket, end] of [...bracketEnds(line)].sort((a, b) => a[0] - b[0])) {
    if (line[end + 1] !== "(" || destinations.some(([from, to]) => bracket >= from && bracket < to)) continue
    const destination = inlineDestination(line, end + 2)
    if (!destination?.target) continue
    destinations.push([end + 2, destination.end])
    const start = linkStart(line, bracket)
    found.push({ start, end: destination.end, text: line.slice(bracket + 1, end), target: destination.target })
  }
  return found
}

// 인라인 링크를 바꾼 글. fn 이 링크마다 바꿀 글을 낸다. 이미 바꾼 범위 안의 안쪽 링크는 다시 바꾸지 않는다.
export function replaceLinks(line: string, fn: (link: InlineLink) => string): string {
  let out = ""
  let at = 0
  for (const link of inlineLinks(line)) {
    if (link.start < at) continue
    out += line.slice(at, link.start) + fn(link)
    at = link.end
  }
  return out + line.slice(at)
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

// 문단(빈 줄로 갈린 묶음)에서 offset 이 있는 줄. 줄 번호는 1부터가 아니라 base(그 문단의 첫 줄 번호)다.
function lineOf(lines: string[], offset: number, base: number) {
  let seen = 0
  for (let n = 0; n < lines.length; n++) {
    if (offset <= seen + lines[n].length) return base + n
    seen += lines[n].length + 1
  }
  return base + lines.length - 1
}

export function linksOf(lines: string[]): Link[] {
  const links: Link[] = []
  let i = 0
  while (i < lines.length) {
    if (lines[i].trim() === "") {
      i++
      continue
    }
    let j = i
    while (j + 1 < lines.length && lines[j + 1].trim() !== "") j++
    for (let n = i; n <= j; n++) {
      const def = REFERENCE_DEF.exec(lines[n])
      if (def) links.push({ line: n + 1, text: null, target: def[2].replace(/^<|>$/g, "") })
    }
    // 링크 글은 빈 줄 없이 이어진 문단 안에서 여러 줄일 수 있다. `]` 바로 다음이 `(` 여야 링크다.
    const paragraphLines = lines.slice(i, j + 1)
    const paragraph = paragraphLines.join("\n")
    const destinations: [number, number][] = []
    for (const [start, end] of [...bracketEnds(paragraph)].sort((a, b) => a[0] - b[0])) {
      if (paragraph[end + 1] !== "(" || destinations.some(([from, to]) => start >= from && start < to)) continue
      const found = inlineDestination(paragraph, end + 2)
      if (!found?.target) continue
      destinations.push([end + 2, found.end])
      links.push({ line: lineOf(paragraphLines, start, i + 1), text: paragraph.slice(start + 1, end), target: found.target })
    }
    i = j + 1
  }
  return links
}

// CommonMark 는 라벨의 줄바꿈과 연속 공백을 공백 하나로 본다.
export function referenceKey(label: string) {
  return label.trim().replace(/\s+/g, " ").toLowerCase()
}

// 여는 대괄호마다 닫는 위치를 찾는다. 이미지를 감싼 링크에서 바깥 대괄호도 짝을 이루어야 한다.
export function bracketEnds(line: string): Map<number, number> {
  const starts: number[] = []
  const ends = new Map<number, number>()
  for (let i = 0; i < line.length; i++) {
    if (line[i] === "\\") i++
    else if (line[i] === "[") starts.push(i)
    else if (line[i] === "]") {
      const start = starts.pop()
      if (start !== undefined) ends.set(start, i)
    }
  }
  return ends
}

// 문서 연결을 셀 때는 본문에서 실제로 쓰인 참조만 푼다. 깨진 링크 검사는 linksOf로 정의도 따로 본다.
export function* documentLinkTargets(lines: string[]): Generator<string> {
  const definitions = new Map<string, string>()
  for (const line of lines) {
    const def = REFERENCE_DEF.exec(line)
    if (!def || definitions.has(referenceKey(def[1]))) continue
    definitions.set(referenceKey(def[1]), def[2].replace(/^<|>$/g, ""))
  }
  let i = 0
  while (i < lines.length) {
    if (lines[i].trim() === "" || REFERENCE_DEF.exec(lines[i])) {
      i++
      continue
    }
    let j = i
    while (j + 1 < lines.length && lines[j + 1].trim() !== "" && !REFERENCE_DEF.exec(lines[j + 1])) j++
    const paragraph = lines.slice(i, j + 1).join("\n")
    const ends = bracketEnds(paragraph)
    const consumed: [number, number][] = []
    const inside = (at: number) => consumed.some(([from, to]) => at >= from && at < to)
    for (const [start, end] of [...ends].sort((a, b) => a[0] - b[0])) {
      if (inside(start)) continue
      const next = end + 1
      const inline = paragraph[next] === "(" ? inlineDestination(paragraph, next + 1) : undefined
      if (inline) {
        consumed.push([start, inline.end])
        if (inline.target) yield inline.target
        continue
      }
      const suffixEnd = paragraph[next] === "[" ? ends.get(next) : undefined
      if (suffixEnd !== undefined) {
        // 정의가 없는 라벨은 링크가 아니다. 안쪽 인라인 링크를 지우지 않는다.
        const suffix = paragraph.slice(next + 1, suffixEnd)
        const target = definitions.get(referenceKey(suffix || paragraph.slice(start + 1, end)))
        if (!target) continue
        consumed.push([start, suffixEnd + 1])
        yield target
        continue
      }
      const shortcut = definitions.get(referenceKey(paragraph.slice(start + 1, end)))
      if (shortcut) yield shortcut
    }
    i = j + 1
  }
}

// 로컬 파일 링크면 [경로, 앵커] 를 낸다. URL 스킴, //, / 로 시작하는 경로는 로컬 파일이 아니다.
// CommonMark 가 이스케이프하는 ASCII 문장 부호. `%5C` 는 인코딩된 역슬래시라 여기서 풀지 않는다.
const MD_ESCAPED = /\\([!"#$%&'()*+,\-./:;<=>?@[\\\]^_`{|}~])/g

export function unescapeMarkdown(text: string): string {
  return text.replace(MD_ESCAPED, "$1")
}

export function splitLocal(target: string): [string, string] | null {
  if (/^[A-Za-z][A-Za-z0-9+.-]*:/.test(target) || target.startsWith("/")) return null
  const hash = target.indexOf("#")
  const pathPart = (hash < 0 ? target : target.slice(0, hash)).replace(/\?.*$/, "")
  const anchor = hash < 0 ? "" : target.slice(hash + 1)
  return [decode(unescapeMarkdown(pathPart)), anchor]
}

export function decode(text: string) {
  try {
    return decodeURIComponent(text)
  } catch {
    return text
  }
}
