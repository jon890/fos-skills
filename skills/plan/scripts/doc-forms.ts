#!/usr/bin/env node
// 저장소의 여섯 문서(제품 목적, 구조, 스키마, ADR, 흐름, 용어집)가 공통 양식을 지키는지 본다.
//
// 자리와 양식, 옮기는 순서는 spec 스킬의 references/project-docs.md 가 갖는다. 이 파일은 막는 판정만 갖는다.
// `adr-docs.ts check --changed-since REF` 가 checkForms 를 부르므로 저장소마다 설치할 것이 없다.
//
// 사용법 (cwd: 대상 저장소 안)
//   node doc-forms.ts show <문서>... [--kind 종류]    표시와 상관없이 어긴 자리를 모두 보인다. 읽기만 한다
//   node doc-forms.ts adopt <문서> [--kind 종류]      문서 끝에 옮겼다는 표시를 쓴다. 남은 위반은 절 이름으로 적는다.
//                                                    다시 부르면 다 고친 절을 목록에서 뺀다. 절을 새로 더하지는 않는다
//   --kind  prd | code-architecture | data-schema | flow | glossary. 정해진 이름이 아닌 파일에 준다
//
// 문서 끝의 표시. 코드 블록 안의 표시는 예시로 보고 읽지 않는다
//   <!-- 문서 양식: code-architecture
//   남은 절:
//   - 핵심 패턴 > 인증 흐름
//   -->
//
// 출력 (위반마다 한 줄. adr-docs.ts 의 위반과 같은 꼴이다)
//   FORM_SECTION     정해진 절이 없거나 비었다
//   FORM_FILE        구조 문서의 표나 폴더 그림에 파일을 적었다
//   FORM_FIELD       스키마 문서에 필드 표나 형식 정의를 적었다
//   FORM_DEFINITION  스키마 목차의 행에 형식을 정의한 파일로 가는 링크가 없다
//   FORM_PLACE       용어집을 docs/glossary.md 가 아닌 자리에 만들거나 고쳤다
//   FORM_TERM        용어집에 `**용어**:` 꼴의 항목이 없다
//   FORM_ADR         새 ADR 에 정해진 항목이 없다
//   FORM_MARKER      표시가 없거나, 지워졌거나, 잘못 적혔다
//   FORM_REMAINING   남은 절의 목록이 늘었거나, 다 고친 절이 남았거나, 남은 절의 내용이 늘었다
//   stderr `경고: <경로>:1: FORM_NOT_MOVED ...`   아직 새 양식으로 옮기지 않은 문서를 고쳤다. 막지 않는다
//
// 종료 코드: 0 위반 없음, 1 위반 있음, 2 실행하지 못했다

import { isUtf8 } from "node:buffer"
import { lstatSync, readFileSync, statSync, writeFileSync } from "node:fs"
import { join, posix, relative, resolve, sep } from "node:path"
import { isMain, spawnSync, withoutComments, write } from "./io.ts"
import { cellsOf, hasCellSeparator } from "./kit/markdown-tables.ts"
import { hiddenFlags, linksOf, splitLocal } from "./markdown-text.ts"

export type Kind = "prd" | "code-architecture" | "data-schema" | "flow" | "glossary"
export type FormViolation = { path: string; line: number; code: string; message: string }
// 절에 묶인 위반. section 이 null 이면 문서 전체의 위반이라 남은 절에 둘 수 없다
type Found = FormViolation & { section: string | null }
type Line = { at: number; text: string; raw: string; code: boolean; lang: string }
type Section = { key: string; title: string; level: number; at: number; lines: Line[] }
type Marker = { kind: string; remaining: string[]; at: number; error: string | null }
type Doc = { path: string; sections: Section[]; markers: Marker[] }

export const REQUIRED_SECTIONS: Record<Kind, string[]> = {
  prd: ["제품 목적과 대상", "주요 사용자 시나리오", "제품 범위와 성공 기준"],
  "code-architecture": ["디렉터리 배치", "새 파일을 둘 자리", "의존 방향", "이름 규칙"],
  "data-schema": ["관리 원칙", "저장 형식 목차"],
  flow: ["주요 상호작용", "상세 설계"],
  glossary: [],
}
export const REQUIRED_ADR_ITEMS = ["status", "결정", "맥락", "대안 기각", "감당할 것"]

const KIND_BY_NAME: Record<string, Kind> = {
  "prd.md": "prd",
  "code-architecture.md": "code-architecture",
  "data-schema.md": "data-schema",
  "flow.md": "flow",
  "glossary.md": "glossary",
}
// 이 폴더 아래의 문서는 표본이나 양식이라 보지 않는다
const EXCLUDED_DIRS = new Set(["tests", "test", "__tests__", "fixtures", "testdata", "examples", "templates", "node_modules", ".claude", ".agents", ".codex"])
const HEAD_KEY = "(머리말)"
const HEADING = /^ {0,3}(#{1,6})\s+(.*?)(?:\s+#+)?\s*$/
const TABLE_RULE = /^\s*\|?\s*:?-+:?\s*(?:\|\s*:?-+:?\s*)*\|?\s*$/
const MARKER = /^ {0,3}<!--\s*문서 양식:\s*([^\s>]+)([\s\S]*?)-->/gm

// ---------- 문서 읽기 ----------

function excluded(path: string) {
  return path
    .split("/")
    .slice(0, -1)
    .some((part) => EXCLUDED_DIRS.has(part))
}

export function kindByPath(path: string): Kind | null {
  if (excluded(path)) return null
  const name = posix.basename(path)
  if (name === "GLOSSARY.md") return "glossary"
  return posix.basename(posix.dirname(path)) === "docs" ? (KIND_BY_NAME[name] ?? null) : null
}

// 용어집의 자리는 프로젝트마다 docs/glossary.md 하나다. 다른 자리면 옮길 경로를 낸다
function glossaryMove(kind: string | null | undefined, path: string): string | null {
  // 하위 프로젝트의 폴더 이름이 docs 여도 그 아래의 docs/glossary.md 는 맞는 자리다
  if (kind !== "glossary" || /(?:^|\/)docs\/glossary\.md$/.test(path)) return null
  const dirs = path.split("/").slice(0, -1)
  const docs = dirs.indexOf("docs")
  const place = [...(docs < 0 ? dirs : dirs.slice(0, docs)), "docs", "glossary.md"].join("/")
  return `용어집의 자리는 ${place} 하나다 → git mv 로 옮기고 이 파일을 가리키던 링크를 고친다`
}

function markersOf(text: string, hidden: boolean[]): Marker[] {
  const shown = text
    .split("\n")
    .map((line, i) => (hidden[i] ? "" : line))
    .join("\n")
  return [...shown.matchAll(MARKER)].map((found) => {
    const rest = found[2].split("\n").map((line) => line.trim())
    const body = rest.filter(Boolean)
    const remaining = body.slice(1).map((line) => line.replace(/^-\s+/, "").replace(/\s+/g, " "))
    const listed = body.length === 0 || (body[0] === "남은 절:" && body.length > 1 && body.slice(1).every((line) => /^-\s+\S/.test(line)))
    return {
      kind: found[1],
      remaining: listed ? remaining : [],
      at: shown.slice(0, found.index).split("\n").length,
      error: listed ? null : "표시를 읽지 못한다. 종류 뒤에 `남은 절:` 줄과 `- 절 이름` 줄만 적는다",
    }
  })
}

function parseDoc(path: string, source: string): Doc {
  const text = source.replace(/^\uFEFF/, "").replace(/\r\n?/g, "\n")
  const raw = text.split("\n")
  const hidden = hiddenFlags(raw)
  // 주석 안의 글은 내용이 아니다. 줄 수는 그대로다
  const shown = withoutComments(text).split("\n")
  const sections: Section[] = [{ key: HEAD_KEY, title: HEAD_KEY, level: 1, at: 1, lines: [] }]
  const trail: string[] = []
  let lang = ""
  let inCode = false
  shown.forEach((line, i) => {
    // 주석 안의 코드 블록도 화면에 보이지 않는 글이다
    const commented = line.trim() === "" && raw[i].trim() !== ""
    const code = hidden[i] && !commented
    const fence = /^\s*(?:[-*+]\s+)?(?:`{3,}|~{3,})\s*([\w-]*)/.exec(raw[i])
    if (code && !inCode) lang = fence ? fence[1].toLowerCase() : ""
    inCode = code
    const heading = code ? null : HEADING.exec(line)
    if (heading && heading[1].length > 1) {
      const level = heading[1].length
      const title = heading[2].replace(/\s+/g, " ")
      trail.length = Math.min(trail.length, level - 2)
      while (trail.length < level - 2) trail.push("")
      trail.push(title)
      // 이 이름은 주석인 표시에 적힌다. 제목의 `-->` 를 그대로 두면 주석이 거기서 끝나 남은 절을 읽지 못한다
      sections.push({ key: trail.filter(Boolean).join(" > ").replaceAll("-->", "→"), title, level, at: i + 1, lines: [] })
      return
    }
    if (heading) return
    sections.at(-1)!.lines.push({ at: i + 1, text: line, raw: commented ? "" : raw[i], code, lang })
  })
  return { path, sections, markers: markersOf(text, hidden) }
}

// ---------- 양식 판정 ----------

const FILE_NAME =
  /[^/]\.(?:[cm]?[jt]s|[jt]sx|vue|svelte|jsonc?|md|py|rb|go|rs|java|kts?|scala|groovy|gradle|swift|cs|php|sql|prisma|proto|graphql|xml|properties|sh|ya?ml|toml|txt|html|s?css|svg|png)$/i
// 파일이 아니라 기술 이름이나 Java 패키지 이름이다
const TECH_NAME = /^(?:node|next|nuxt|vue|nest|express|three|chart|d3)\.js$/i
const PACKAGE_NAME = /^(?:com|org|net|io|kr)(?:\.[a-z0-9_]+){2,}$/
const SCRIPT_FILE = /\.[cm]?[jt]sx?$/

// 표의 칸이나 그림의 한 줄에 적은 파일. 없으면 null 이다. 자리 표시(`<이름>.ts`)는 파일로, `*` 가 든 이름 규칙은 파일이 아닌 것으로 본다
export function fileIn(text: string, isFile: (word: string) => boolean = () => false): string | null {
  const words = text
    .replace(/<[^<>]*>/g, "x")
    .split(/[\s`()[\],]+/)
    .map((word) => word.replace(/#.*$/, ""))
  const named = (word: string) => FILE_NAME.test(word) && !TECH_NAME.test(word) && !(PACKAGE_NAME.test(word) && !SCRIPT_FILE.test(word))
  return words.find((word) => word !== "" && !word.includes("*") && (named(word) || isFile(word))) ?? null
}

type Row = { at: number; text: string; cells: string[]; head: string[] }

// 절 안의 표 본문 행. 머리 행과 구분 줄은 뺀다
function rowsOf(lines: Line[]): Row[] {
  const rows: Row[] = []
  let head: string[] | null = null
  lines.forEach((line, i) => {
    if (line.code || !hasCellSeparator(line.text)) {
      head = null
      return
    }
    if (TABLE_RULE.test(line.text)) return
    const next = lines[i + 1]
    if (head === null && next && !next.code && TABLE_RULE.test(next.text) && next.text.includes("-")) head = cellsOf(line.text)
    else rows.push({ at: line.at, text: line.text, cells: cellsOf(line.text), head: head ?? [] })
  })
  return rows
}

function codeBlocks(lines: Line[]): Line[][] {
  const blocks: Line[][] = []
  lines.forEach((line, i) => {
    if (!line.code) return
    if (i > 0 && lines[i - 1].code && lines[i - 1].at === line.at - 1) blocks.at(-1)!.push(line)
    else blocks.push([line])
  })
  return blocks
}

const FILE_HEAD = /^(?:파일|클래스|file|class)(?:\s*(?:이름|명|name))?$/i
const TREE_LANGS = new Set(["", "text", "txt", "plaintext", "tree"])

function structureViolations(section: Section): [number, string, string][] {
  const out: [number, string, string][] = []
  const fix = "이 문서에는 폴더만 적는다. 파일의 역할은 그 파일의 머리 주석으로 옮긴다"
  for (const row of rowsOf(section.lines)) {
    // 설명 문서와 ADR 로 가는 링크는 코드 파일의 역할이 아니다. 링크 글만 본다
    const file = fileIn((row.cells[0] ?? "").replace(/\[([^\]]*)\]\([^)]*\.md(?:#[^)]*)?\)/g, "$1"))
    if (file) out.push([row.at, "FORM_FILE", `${file} → ${fix}`])
    else if (!/이름/.test(section.title) && FILE_HEAD.test((row.head[0] ?? "").trim()) && !(row.cells[0] ?? "").includes("*")) out.push([row.at, "FORM_FILE", `${row.cells[0].trim()} → ${fix}`])
  }
  for (const block of codeBlocks(section.lines)) {
    if (!TREE_LANGS.has(block[0].lang)) continue
    const entries = block.map((line) => {
      const lead = /^[\s│├└┬─|+`-]*/.exec(line.raw)![0]
      return { at: line.at, name: line.raw.slice(lead.length).split(/\s+/)[0], depth: lead.length, branch: /[├└]/.test(lead) }
    })
    if (!entries.some((entry) => entry.branch || entry.name.endsWith("/"))) continue
    // 파일 아래에 가지가 있으면 폴더 그림이 아니라 부르는 순서를 그린 것이다
    const isLeaf = (name: string) => fileIn(name.replaceAll("*", "x")) !== null
    if (entries.some((entry, i) => isLeaf(entry.name) && entries[i + 1]?.branch && entries[i + 1].depth > entry.depth)) continue
    for (const entry of entries) {
      const file = fileIn(entry.name)
      if (file) out.push([entry.at, "FORM_FILE", `${file} → ${fix}`])
    }
  }
  return out
}

const FIELD_HEAD = /^(?:필드|컬럼|칼럼|칸|속성|field|column|property)(?:\s*(?:이름|명|name))?$|^(?:nullable|자료형|데이터 타입|data type)$/i
const JSON_LANGS = new Set(["json", "jsonc", "json5"])
const TYPE_CODE =
  /^\s*(?:@\w+(?:\([^)]*\))?\s+)*(?:(?:export|default|declare|public|private|protected|internal|abstract|final|static|sealed|non-sealed|open|data|readonly|partial|const)\s+)*(?:type|interface|class|enum|record|struct|model|message)\s+[A-Za-z_]\w*[^;]*[{(=]/im
const TABLE_CODE = /\bcreate\s+table\b/i
const ER_FIELDS = /^\s*[^\s{}[]+(?:\[[^\]]*\])?\s*\{\s*$/m
const NOT_DEFINITION = /\.(?:md|mdx|markdown|txt|pdf|html?|png|jpe?g|gif|svg|webp)$/i

// 백틱 안의 링크는 화면에서 링크가 아니다
const withoutSpans = (text: string) => text.replace(/(`+)(?:(?!\1)[\s\S])*?\1/g, "")

function isDefinition(target: string, doc: string, isDir: (path: string) => boolean): boolean {
  if (/^https?:\/\//i.test(target)) {
    const name = target.replace(/^https?:\/\/[^/]*/i, "").replace(/[?#].*$/, "")
    return /\/[^/]+\.\w+$/.test(name) && !NOT_DEFINITION.test(name)
  }
  const local = splitLocal(target)
  if (!local || local[0] === "") return false
  if (posix.basename(local[0]) === "data-schema.md") return true
  if (NOT_DEFINITION.test(local[0])) return false
  const path = posix.normalize(posix.join(posix.dirname(doc), local[0]))
  return !path.startsWith("..") && (/\.\w+$/.test(path) || isDir(path) || !local[0].endsWith("/"))
}

function schemaViolations(section: Section, doc: string, inIndex: boolean, isDir: (path: string) => boolean): [number, string, string][] {
  const out: [number, string, string][] = []
  const fieldFix = "필드와 형식은 코드의 정의를 원본으로 두고 목차에서 링크한다"
  const linked = (lines: Line[]) => linksOf(lines.map((line) => withoutSpans(line.text))).some((link) => isDefinition(link.target, doc, isDir))
  const rows = rowsOf(section.lines)
  const tables = new Map<string[], Row[]>()
  for (const row of rows) tables.set(row.head, [...(tables.get(row.head) ?? []), row])
  for (const [head, body] of tables) {
    const field = head.find((cell) => FIELD_HEAD.test(cell.replace(/[`*]/g, "").trim()))
    if (field) out.push([body[0].at, "FORM_FIELD", `필드 표(머리 칸 ${field.trim()}) → ${fieldFix}`])
  }
  for (const block of codeBlocks(section.lines)) {
    const text = block.map((line) => line.raw).join("\n")
    const inner = block
      .slice(1)
      .map((line) => line.raw)
      .join("\n")
    const diagram = block[0].lang === "mermaid"
    const found = diagram ? /\berDiagram\b/.test(text) && ER_FIELDS.test(text) : JSON_LANGS.has(block[0].lang) || TABLE_CODE.test(text) || TYPE_CODE.test(inner)
    if (found) out.push([block[0].at, "FORM_FIELD", `형식을 적은 코드 블록 → ${fieldFix}`])
  }
  if (!inIndex) return out
  const definitionFix = "형식을 정의한 코드, 스키마 파일, 마이그레이션 폴더로 가는 링크를 더한다"
  for (const row of rows)
    if (!linked([{ at: row.at, text: row.text, raw: row.text, code: false, lang: "" }])) out.push([row.at, "FORM_DEFINITION", `${row.cells[0]?.trim() || "빈 칸"} → ${definitionFix}`])
  if (rows.length > 0) return out
  const items: Line[][] = []
  for (const line of section.lines) {
    if (line.code) continue
    if (/^[-*+]\s/.test(line.text)) items.push([line])
    else if (items.length > 0 && /^\s+\S/.test(line.text)) items.at(-1)!.push(line)
  }
  for (const item of items) if (!linked(item)) out.push([item[0].at, "FORM_DEFINITION", `${item[0].text.replace(/^[-*+]\s+/, "").trim()} → ${definitionFix}`])
  return out
}

function hasBody(section: Section) {
  return section.lines.some((line) => line.code || line.text.trim() !== "")
}

function formViolations(doc: Doc, kind: Kind, isDir: (path: string) => boolean): Found[] {
  const out: Found[] = []
  const add = (section: string | null, line: number, code: string, message: string) => out.push({ path: doc.path, line, code, message, section })
  for (const name of REQUIRED_SECTIONS[kind]) {
    const at = doc.sections.findIndex((section) => section.title === name && section.level <= 3 && section.key !== HEAD_KEY)
    if (at < 0) {
      add(null, 1, "FORM_SECTION", `${name} → 이 이름의 절을 만든다. 해당하는 내용이 없으면 이유를 한 줄로 적는다`)
      continue
    }
    const own = doc.sections[at]
    const below = doc.sections.slice(at + 1)
    const end = below.findIndex((section) => section.level <= own.level)
    if (![own, ...(end < 0 ? below : below.slice(0, end))].some(hasBody)) add(null, own.at, "FORM_SECTION", `${name} → 절이 비었다. 해당하는 내용이 없으면 이유를 한 줄로 적는다`)
  }
  if (kind === "glossary" && !doc.sections.some((section) => section.lines.some((line) => !line.code && /^\s*(?:[-*+]\s+)?\*\*[^*]+\*\*\s*(?:\([^)]*\)\s*)?:/.test(line.text)))) {
    add(null, 1, "FORM_TERM", "용어 항목이 없다 → `**용어**:` 아래에 이 저장소에서 쓰는 뜻을 적는다")
  }
  let index: Section | null = null
  let linkedRows = 0
  for (const section of doc.sections) {
    if (kind === "code-architecture") for (const [line, code, message] of structureViolations(section)) add(section.key, line, code, message)
    if (kind !== "data-schema") continue
    if (section.title === "저장 형식 목차" && section.level <= 3) index = section
    else if (index && section.level <= index.level) index = null
    if (index) linkedRows += linksOf(section.lines.map((line) => (line.code ? "" : withoutSpans(line.text)))).filter((link) => isDefinition(link.target, doc.path, isDir)).length
    for (const [line, code, message] of schemaViolations(section, doc.path, index !== null, isDir)) add(section.key, line, code, message)
  }
  if (kind === "data-schema") {
    const top = doc.sections.find((section) => section.title === "저장 형식 목차" && section.level <= 3)
    if (top && linkedRows === 0 && !out.some((v) => v.code === "FORM_DEFINITION")) add(null, top.at, "FORM_DEFINITION", "저장 형식 목차 → 형식을 정의한 코드로 가는 링크를 하나 이상 둔다")
  }
  return out
}

export function adrViolations(path: string, text: string): FormViolation[] {
  const doc = parseDoc(path, text)
  const lines = doc.sections.flatMap((section) => section.lines).filter((line) => !line.code)
  return REQUIRED_ADR_ITEMS.flatMap((name) => {
    const at = lines.findIndex((line) => {
      const item = /^\s*[-*+]\s+(?:\*\*)?([^*:]+?)(?:\*\*)?\s*:/.exec(line.text)
      return item?.[1] === name
    })
    const filled = at >= 0 && (/:\s*\S/.test(lines[at].text.replace(/^[^:]*/, "").replace(/\*\*/g, "")) || /^\s+\S/.test(lines.slice(at + 1).find((line) => line.text.trim() !== "")?.text ?? ""))
    return filled ? [] : [{ path, line: at < 0 ? 1 : lines[at].at, code: "FORM_ADR", message: `${name} → 새 ADR 에는 \`- **${name}**:\` 항목을 적는다` }]
  })
}

// ---------- 남은 절의 비교 ----------

// 공백, 표의 구분 줄, 링크 주소와 경로의 폴더 부분은 세지 않는다. 파일을 옮겨 링크만 고친 일을 내용이 늘어난 것으로 보지 않는다
const contentOf = (line: Line) =>
  (line.code ? line.raw : line.text)
    .replace(/\]\([^)\n]*\)/g, "]")
    .replace(/(?:[\w.@<>*-]+\/)+/g, "")
    .replace(/\s+/g, "")

function sizeOf(lines: Line[]): number {
  return lines.filter((line) => !TABLE_RULE.test(line.code ? line.raw : line.text)).reduce((sum, line) => sum + contentOf(line).length, 0)
}

// 줄을 다른 문서에서 찾을 때 쓰는 내용. 코드 블록의 첫 줄은 울타리뿐이라 블록 전체로 찾는다
function evidenceOf(section: Section): Map<number, string> {
  const out = new Map(section.lines.map((line) => [line.at, contentOf(line)]))
  for (const block of codeBlocks(section.lines)) out.set(block[0].at, block.map(contentOf).join("\n"))
  return out
}

// 처음 옮길 때 남은 절의 위반이 옛 문서의 어느 절에서 왔는지 찾는다. 절 이름과 자리는 양식에 맞춰 바뀌므로 위반이 난 줄로 찾는다.
// 옛 줄 하나는 한 번만 쓴다. 옛 문서에 없던 위반이 있으면 null 을 낸다
function sourceFinder(doc: Doc, found: Found[], old: Doc) {
  const pool = new Map<string, string[]>()
  for (const section of old.sections) for (const text of evidenceOf(section).values()) if (text) pool.set(text, [...(pool.get(text) ?? []), section.key])
  const evidence = new Map(doc.sections.flatMap((section) => [...evidenceOf(section)]))
  return (key: string): Set<string> | null => {
    const from = new Set(old.sections.some((section) => section.key === key) ? [key] : [])
    let missing = false
    for (const line of new Set(found.filter((v) => v.section === key).map((v) => v.line))) {
      const left = pool.get(evidence.get(line) ?? "") ?? []
      if (left.length === 0) missing = true
      else {
        const known = left.findIndex((name) => from.has(name))
        from.add(left.splice(Math.max(known, 0), 1)[0])
      }
    }
    return missing ? null : from
  }
}

type Measure = { size: number; count: number }

function measure(doc: Doc, found: Found[]): Map<string, Measure> {
  const out = new Map<string, Measure>()
  for (const section of doc.sections) {
    const now = out.get(section.key) ?? { size: 0, count: 0 }
    out.set(section.key, { size: now.size + sizeOf(section.lines), count: now.count })
  }
  for (const v of found) if (v.section !== null) out.get(v.section)!.count++
  return out
}

const violation = (path: string, line: number, code: string, message: string): FormViolation => ({ path, line, code, message })
const plain = ({ path, line, code, message }: Found): FormViolation => ({ path, line, code, message })

export type FormResult = { violations: FormViolation[]; outside: FormViolation[]; warnings: string[] }

// 문서 하나를 기준 커밋의 같은 문서(basePath, baseText)와 비교한다. baseText 가 null 이면 새 문서다
export function compareDoc(path: string, text: string, base: { path: string; text: string } | null, isDir: (path: string) => boolean): FormResult {
  const none: FormResult = { violations: [], outside: [], warnings: [] }
  if (excluded(path)) return none
  const doc = parseDoc(path, text)
  // 기능 문서처럼 대상이 아니던 파일에서 옮겨 왔으면 새 문서다
  const past = base && !excluded(base.path) ? parseDoc(base.path, base.text) : null
  const old = past && (past.path === path || past.markers.length > 0 || kindByPath(past.path) === kindByPath(path)) ? past : null
  const byPath = kindByPath(path)
  const marker = doc.markers[0]
  const oldMarker = old?.markers[0]
  const fail = (line: number, code: string, message: string): FormResult => ({ ...none, violations: [violation(path, line, code, message)] })
  const move = glossaryMove(marker?.kind ?? oldMarker?.kind ?? byPath, path)
  if (move) return fail(1, "FORM_PLACE", move)
  if (!marker) {
    if (oldMarker) return fail(1, "FORM_MARKER", `문서 양식: ${oldMarker.kind} → 지운 표시를 되돌린다. 옮긴 문서는 계속 검사한다`)
    if (!byPath) return none
    if (old) return { ...none, warnings: [`${path}:1: FORM_NOT_MOVED 아직 새 양식으로 옮기지 않아 검사하지 않는다. 옮기는 순서는 spec 스킬의 references/project-docs.md 에 있다`] }
  }
  if (doc.markers.length > 1) return fail(doc.markers[1].at, "FORM_MARKER", "표시가 둘 이상이다 → 하나만 둔다")
  if (marker?.error) return fail(marker.at, "FORM_MARKER", marker.error)
  if (marker && !(marker.kind in REQUIRED_SECTIONS)) return fail(marker.at, "FORM_MARKER", `${marker.kind} → 종류는 ${Object.keys(REQUIRED_SECTIONS).join(", ")} 가운데 하나다`)
  if (marker && byPath && marker.kind !== byPath) return fail(marker.at, "FORM_MARKER", `${marker.kind} → 파일 이름에 맞는 종류는 ${byPath} 다`)
  if (marker && oldMarker && oldMarker.kind !== marker.kind) return fail(marker.at, "FORM_MARKER", `${marker.kind} → 기준의 종류는 ${oldMarker.kind} 였다. 종류를 바꾸지 않는다`)

  const kind = (marker?.kind ?? byPath) as Kind
  const found = formViolations(doc, kind, isDir)
  const oldFound = old ? formViolations(old, kind, isDir) : []
  const now = measure(doc, found)
  const before = old ? measure(old, oldFound) : new Map<string, Measure>()
  const out: FormViolation[] = []
  const outside: FormViolation[] = []
  if (!marker) out.push(violation(path, 1, "FORM_MARKER", `새 문서에는 표시가 있어야 한다 → 문서 끝에 \`<!-- 문서 양식: ${kind} -->\` 를 둔다`))

  const listed = new Set(marker?.remaining)
  const listedBefore = new Set(oldMarker?.remaining)
  const sourcesOf = old && !oldMarker ? sourceFinder(doc, found, old) : null
  const allSources = new Set<string>()
  let total = 0
  const sum = (keys: Iterable<string>) => [...keys].reduce((all, key) => all + (before.get(key)?.size ?? 0), 0)
  for (const key of listed) {
    const line = marker!.at
    const size = now.get(key)
    const was = before.get(key)
    if (!size || size.count === 0) {
      out.push(violation(path, line, "FORM_REMAINING", `${key} → 다 고쳤다. 남은 절 목록에서 지운다`))
      continue
    }
    // 같은 절에 있던 위반이면 수와 글자 수로 비교한다. 처음 옮길 때는 옛 문서의 다른 절에서 온 줄도 받는다
    const same = was && (oldMarker ? listedBefore.has(key) : was.count > 0) ? was : null
    const sources = sourcesOf?.(key) ?? null
    if (!same && !sources) {
      const why = sourcesOf ? "기준 문서에 없던 위반이 있다. 그 위반을 고치거나, 이름을 바꾼 절이면 옛 줄 그대로 둔다" : "그 절의 위반을 고친다"
      out.push(violation(path, line, "FORM_REMAINING", `${key} → 남은 절을 새로 더할 수 없다. ${why}`))
      listed.delete(key)
      continue
    }
    const grown = same && size.count > same.count && !sources
    const limit = Math.max(same && !grown ? same.size : 0, sources ? sum(sources) : 0)
    for (const name of sources ?? [key]) allSources.add(name)
    total += size.size
    const at = doc.sections.find((section) => section.key === key)!.at
    if (grown) out.push(violation(path, at, "FORM_REMAINING", `${key} → 위반이 ${was!.count}건에서 ${size.count}건으로 늘었다. 더한 내용을 원본으로 옮긴다`))
    else if (size.size > limit) out.push(violation(path, at, "FORM_REMAINING", `${key} → 글자 수가 ${limit}자에서 ${size.size}자로 늘었다. 남은 절에는 내용을 더하지 않는다`))
  }
  // 옛 절 하나를 여러 절로 나누며 저마다 늘리면 절마다 비교해서는 보이지 않는다
  if (sourcesOf && total > sum(allSources) && !out.some((v) => v.code === "FORM_REMAINING"))
    out.push(violation(path, marker!.at, "FORM_REMAINING", `남은 절을 모두 더한 글자 수가 ${sum(allSources)}자에서 ${total}자로 늘었다 → 남은 절에는 내용을 더하지 않는다`))

  // 옮긴 문서에 다른 PR 이 먼저 넣은 위반은 이 PR 의 몫이 아니다. 기준의 목록에 있던 절은 여기에 들지 않는다
  const inherited = new Map<string, number>()
  const keyOf = (v: Found) => [v.section, v.code, v.message].join("\n")
  if (oldMarker) for (const v of oldFound) if (v.section === null || !listedBefore.has(v.section)) inherited.set(keyOf(v), (inherited.get(keyOf(v)) ?? 0) + 1)
  for (const v of found) {
    if (v.section !== null && listed.has(v.section)) continue
    const left = inherited.get(keyOf(v)) ?? 0
    if (left > 0) inherited.set(keyOf(v), left - 1)
    ;(left > 0 ? outside : out).push(plain(v))
  }
  return { violations: out, outside, warnings: [] }
}

export type FormInput = {
  // 이 PR 이 고친 Markdown 과, 그 가운데 새로 만든 ADR
  changed: string[]
  newAdrs: string[]
  read: (path: string) => string
  base: (path: string) => { path: string; text: string } | null
  isDir: (path: string) => boolean
}

export function checkForms(input: FormInput): FormResult {
  const result: FormResult = { violations: [], outside: [], warnings: [] }
  for (const path of input.changed) {
    const one = compareDoc(path, input.read(path), input.base(path), input.isDir)
    result.violations.push(...one.violations)
    result.outside.push(...one.outside)
    result.warnings.push(...one.warnings)
  }
  for (const path of input.newAdrs) result.violations.push(...adrViolations(path, input.read(path)))
  return result
}

// ---------- 명령 ----------

class UsageError extends Error {}

function markerText(kind: Kind, remaining: string[]) {
  return remaining.length ? `<!-- 문서 양식: ${kind}\n남은 절:\n${remaining.map((key) => `- ${key}\n`).join("")}-->` : `<!-- 문서 양식: ${kind} -->`
}

function replaceMarker(text: string, next: string): string {
  const lines = text.split("\n")
  const hidden = hiddenFlags(lines)
  let done = false
  const out = text.replace(MARKER, (all, ...rest) => {
    const offset = rest.at(-2) as number
    if (done || hidden[text.slice(0, offset).split("\n").length - 1]) return all
    done = true
    return next
  })
  return done ? out : `${text.trimEnd()}\n\n${next}\n`
}

function isDirIn(root: string) {
  return (path: string) => statSync(join(root, path), { throwIfNoEntry: false })?.isDirectory() ?? false
}

function parseCommand(argv: string[]) {
  const [command, ...rest] = argv
  if (command !== "show" && command !== "adopt") throw new UsageError("사용법: doc-forms.ts show <문서>... | adopt <문서> [--kind 종류]")
  const paths: string[] = []
  let kind: string | undefined
  for (let i = 0; i < rest.length; i++) {
    if (rest[i] === "--kind") kind = rest[++i] ?? ""
    else if (rest[i].startsWith("-")) throw new UsageError(`모르는 옵션이다: ${rest[i]}`)
    else paths.push(rest[i])
  }
  if (kind !== undefined && !(kind in REQUIRED_SECTIONS)) throw new UsageError(`--kind 는 ${Object.keys(REQUIRED_SECTIONS).join(", ")} 가운데 하나다`)
  if (paths.length === 0 || (command === "adopt" && paths.length > 1)) throw new UsageError(command === "adopt" ? "adopt 는 문서 하나를 받는다" : "문서 경로를 준다")
  return { command, paths, kind: kind as Kind | undefined }
}

const format = (v: FormViolation) => `${v.path}:${v.line}: ${v.code} ${v.message}\n`

export function main(argv: string[]): number {
  try {
    const { command, paths, kind: given } = parseCommand(argv)
    const top = spawnSync("git", ["rev-parse", "--show-toplevel"], { cwd: process.cwd(), encoding: "utf8" })
    if (top.error || top.status !== 0) throw new UsageError("git 저장소 안에서 실행한다")
    const root = top.stdout.trim()
    let failed = false
    for (const written of paths) {
      const abs = resolve(process.cwd(), written)
      if (!lstatSync(abs, { throwIfNoEntry: false })?.isFile()) throw new UsageError(`문서를 찾지 못했다: ${written}`)
      const path = relative(root, abs).split(sep).join("/")
      const bytes = readFileSync(abs)
      // 깨진 글자로 읽은 내용을 adopt 가 다시 쓰면 원래 글자를 되찾을 수 없다
      if (!isUtf8(bytes)) throw new UsageError(`${written}: UTF-8 이 아니어서 읽지 못했다. UTF-8 로 바꾼 뒤 다시 부른다`)
      const text = bytes.toString("utf8")
      const doc = parseDoc(path, text)
      const kind = given ?? ((doc.markers[0]?.kind ?? kindByPath(path)) as Kind | null)
      if (!kind || !(kind in REQUIRED_SECTIONS)) throw new UsageError(`${written}: 문서 종류를 알 수 없다. --kind 로 준다`)
      const found = formViolations(doc, kind, isDirIn(root))
      const move = glossaryMove(kind, path)
      if (move) found.unshift({ path, line: 1, code: "FORM_PLACE", message: move, section: null })
      if (command === "show") {
        for (const v of found) write(1, format(v))
        failed ||= found.length > 0
        continue
      }
      const marked = doc.markers[0]
      const keys = [...new Set(found.flatMap((v) => (v.section === null ? [] : [v.section])))]
      const blocked = found.filter((v) => v.section === null || (marked && !marked.remaining.includes(v.section)))
      if (blocked.length > 0) {
        for (const v of blocked) write(1, format(v))
        write(2, "표시를 쓰지 않았다. 위 자리를 먼저 고친다\n")
        return 1
      }
      const next = replaceMarker(text, markerText(kind, keys))
      if (next !== text) writeFileSync(abs, next)
      write(2, `${path}: ${keys.length ? `남은 절 ${keys.length}개를 적었다` : "남은 절이 없다"}\n`)
    }
    return failed ? 1 : 0
  } catch (error) {
    write(2, `doc-forms: ${error instanceof Error ? error.message : String(error)}\n`)
    return 2
  }
}

if (isMain(import.meta.url, import.meta.main)) process.exitCode = main(process.argv.slice(2))
