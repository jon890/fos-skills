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
//   FORM_FILE        구조 문서의 표, `이름: 역할` 목록, 코드 블록에 파일이나 클래스를 적었다
//   FORM_FIELD       스키마 문서에 필드 표나 형식 정의를 적었다. 머리 칸이 달라도 칸이 이름과 타입이면 필드 표다
//   FORM_DEFINITION  스키마 목차의 행에 형식을 정의한 파일로 가는 링크가 없다
//   FORM_PLACE       용어집을 docs/glossary.md 가 아닌 자리에 만들거나 고쳤다
//   FORM_TERM        용어집에 `**용어**:` 꼴의 항목이 없다
//   FORM_ADR         새 ADR 에 정해진 항목이 없다
//   FORM_MARKER      표시가 없거나, 지워졌거나, 잘못 적혔다
//   FORM_REMAINING   남은 절의 목록이 늘었거나, 다 고친 절이 남았거나, 남은 절의 내용이 늘었다
//   stderr `경고: <경로>:1: FORM_NOT_MOVED ...`   아직 새 양식으로 옮기지 않은 문서를 고쳤다. 막지 않는다
//
// 정상 문서와 가리기 어려운 모양은 막지 않는다. 그 목록은 spec 스킬의 references/project-docs.md 「검사」 에 있다
//
// 종료 코드: 0 위반 없음, 1 위반 있음, 2 실행하지 못했다

import { isUtf8 } from "node:buffer"
import { lstatSync, readFileSync, statSync, writeFileSync } from "node:fs"
import { join, posix, relative, resolve, sep } from "node:path"
import { isMain, spawnSync, withoutComments, write } from "./io.ts"
import { cellsOf, hasCellSeparator } from "./kit/markdown-tables.ts"
import { bracketEnds, hiddenFlags, linksOf, REFERENCE_DEF, splitLocal } from "./markdown-text.ts"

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
  // 소문자 이름은 루트에서만 용어집으로 본다. 다른 폴더의 glossary.md 는 그 폴더 주제의 문서일 수 있다
  if (name === "GLOSSARY.md" || path === "glossary.md") return "glossary"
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

// 참조 링크(`[Order][o]`, `[o][]`, `[o]`)를 인라인 링크로 바꾸고 정의 줄을 비운다. 뒤의 판정은 인라인 링크만 안다
function inlineReferences(sections: Section[]): Section[] {
  const keyOf = (label: string) => label.trim().replace(/\s+/g, " ").toLowerCase()
  const definitions = new Map<string, string>()
  for (const line of sections.flatMap((section) => section.lines)) {
    const found = line.code ? null : REFERENCE_DEF.exec(line.text)
    if (found && !definitions.has(keyOf(found[1]))) definitions.set(keyOf(found[1]), found[2].replace(/^<|>$/g, ""))
  }
  if (definitions.size === 0) return sections
  const inline = (text: string) => {
    if (REFERENCE_DEF.test(text)) return ""
    const ends = bracketEnds(text)
    let out = ""
    let from = 0
    for (const [start, end] of [...ends].sort((a, b) => a[0] - b[0])) {
      if (start < from || text[end + 1] === "(") continue
      const labelEnd = text[end + 1] === "[" ? ends.get(end + 1) : undefined
      const label = labelEnd === undefined ? "" : text.slice(end + 2, labelEnd)
      const target = definitions.get(keyOf(label.trim() ? label : text.slice(start + 1, end)))
      if (!target) continue
      out += `${text.slice(from, end + 1)}(${/[\s()]/.test(target) ? `<${target}>` : target})`
      from = (labelEnd ?? end) + 1
    }
    return out + text.slice(from)
  }
  return sections.map((section) => ({ ...section, lines: section.lines.map((line) => (line.code ? line : { ...line, text: inline(line.text) })) }))
}

// ---------- 양식 판정 ----------

type IsDir = (path: string) => boolean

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

// 링크는 글만, 굵은 글씨와 백틱은 안의 글만 남긴다
const plainCell = (cell: string) =>
  cell
    .replace(/!?\[([^\]]*)\]\([^)]*\)/g, "$1")
    .replace(/<br\s*\/?>/gi, " , ")
    .replace(/\*\*|`/g, "")
    .trim()

const wordsOf = (text: string) => text.split(/[\s()[\],·&+]+/).filter(Boolean)
const isMarkdown = (word: string) => /\.mdx?(?:#.*)?$/i.test(word)

// 글 전체가 파일 이름인가. 파일을 언급한 문장과 `*` 가 든 이름 규칙은 아니다
function onlyFiles(text: string): boolean {
  const words = wordsOf(text)
  return words.length > 0 && words.every((word) => fileIn(word) !== null && !isMarkdown(word))
}

const FILE_HEAD = /^(?:파일|클래스|file|class)(?:\s*(?:이름|명|name))?$/i
// 이 머리 아래에서는 `Order` 처럼 한 낱말인 이름도 클래스로 본다
const CLASS_HEAD = /(?:^|\s)(?:파일|클래스|엔티티|컨트롤러|리포지토리|레포지토리|file|class|entity|controller|repository)(?:\s*(?:이름|명|name))?$/i
// 첫 칸이 아닌 자리에서는 이 머리 아래의 클래스만 역할 표로 본다. 규칙이 쓰라고 정한 클래스와 가리기 어렵다
const KIND_HEAD = /(?:^|\s)(?:서비스|컴포넌트|구현|구현체|service|component|implementation)(?:\s*(?:이름|명|name))?$/i
const FOLDER_HEAD = /(?:^|\s)(?:폴더|디렉터리|디렉토리|패키지|경로|folder|directory|package|path)$/i
// 파일을 역할이 아니라 예, 검사, 새로 만들 자리로 적는 머리
const EXAMPLE_HEAD = /예$|예시|검사|테스트|설정|근거|규칙|문서|이름|자리|둘 곳|막는|example|test|check|config/i
const RULE_HEAD = /규칙|금지|^rules?$/i
const NEW_FILE_HEAD = /새로|새 파일|더하|더할|추가|만드|만들|바꾸|바꿀|고칠|^(?:new|add)\b/i
const PLACE_HEAD = /둘 곳|둘 자리/
// 정한 자리일 수도, 지금 있는 자리일 수도 있다. 첫 머리가 서비스나 클래스면 지금 있는 자리로 본다
const LOCATION_HEAD = /위치|location/i
const REASON_HEAD = /^(?:규칙|(?:\S+ )?(?:이유|근거|검사)|reason|why|enforced by)$/i
const RELATION_HEAD = /부르|부를|호출|의존|참조|쓰는|import|from|caller|depend/i
// 이 머리가 있으면 의존 방향이나 새 파일의 자리를 적은 표로 보지 않는다
const ROLE_HEAD = /역할|책임|설명|용도|담당|하는 일|what it does|\brole|responsib|purpose|description/i
// 새 파일의 자리에도 설명은 붙는다. 이 머리가 있으면 자리를 적었어도 역할 표다
const DUTY_HEAD = /역할|책임|용도|담당|하는 일|what it does|\brole|responsib|purpose/i
// 값마다 원본인 파일과 그 값을 읽는 쪽을 적은 표의 머리다. 파일의 역할이 아니라 값의 주인을 정한다
const VALUE_HEAD = /^(?:\S+ )?(?:값|상태|데이터|정보|설정|상수|계약|value|state|data|setting|config|constant|contract)$/i
const SOURCE_HEAD = /^(?:값의 )?원본(?: (?:파일|위치|자리))?$|^(?:source(?: of truth)?|source file)$/i
const READER_HEAD = /^(?:읽는|쓰는|사용하는|바꾸는|고치는) (?:쪽|곳)$|^(?:사용처|readers?|consumers?|(?:read|used) by)$/i
const FOLDER_PATH = /^[\w.@<>*$~-]+(?:\/[\w.@<>*$~-]+)+$/

const PASCAL = /^(?=.*[a-z])[A-Z][A-Za-z0-9]*$/
const PASCAL_WORDS = /^[A-Z][a-z0-9]+(?:[A-Z]+[a-z0-9]*)+$/
const CLASS_NAME =
  /^[A-Z][A-Za-z0-9]*(?:Service|Controller|Repository|Client|Handler|Factory|Manager|Provider|Utils?|Helper|Config|Configuration|Mapper|Listener|Scheduler|Facade|Adapter|Entity|Dto|DTO|Dao|DAO|Exception|Filter|Interceptor|Validator|Converter|Publisher|Consumer|Producer|Processor|Aspect|Impl|Component|Module|Resolver|Guard|Middleware|Builder|Strategy|Registry|Parser|Loader|Runner|Executor|Properties|Advice|Application|UseCase|ViewModel|Page|Modal|Button|Form)$/
// 클래스가 아니라 제품과 언어의 이름이다
const PRODUCT_NAME =
  /(?:SQL|DB|MQ|JS|API|AI|QL|DSL|Hub|Lab|Script)$|^(?:CloudFront|CloudWatch|ClickHouse|ElastiCache|OpenSearch|BigQuery|WebSocket|SpringBoot|GraalVM|Redis|Valkey|Kafka|Elasticsearch|Memcached|Cassandra|Oracle|S3)$/

type NameTest = (name: string) => boolean
const isClass: NameTest = (name) => CLASS_NAME.test(name)
const isClassLike: NameTest = (name) => isClass(name) || (PASCAL_WORDS.test(name) && !PRODUCT_NAME.test(name))
const isPascal: NameTest = (name) => PASCAL.test(name) && !PRODUCT_NAME.test(name)

// 조사나 서술어가 있으면 이름이 아니라 문장이다
const SENTENCE_WORD = /다\.?$|[해돼]요\.?$|(?:에서|에게|으로|[으이하되]면)$|^(?:is|are|must|should|can|may|never|only)$/i

// `은`, `을` 은 받침 뒤에, `를` 은 받침 없는 글자 뒤에 붙을 때만 조사다. `마을` 과 `가을` 은 이름이다.
// `는` 은 받침을 보지 않는다. `없는`, `맞는` 처럼 꾸미는 말도 문장에 든다
function hasParticle(word: string): boolean {
  const found = /(.)([은는을를])\.?$/.exec(word)
  if (!found) return false
  if (found[2] === "는" || !/[가-힣]/.test(found[1])) return true
  const closed = (found[1].charCodeAt(0) - 0xac00) % 28 > 0
  return closed === /[은을]/.test(found[2])
}

const isShortName = (text: string) => wordsOf(text).length <= 3 && !wordsOf(text).some((word) => SENTENCE_WORD.test(word) || hasParticle(word))

// 글 전체가 클래스 이름이면 첫 이름을 낸다. `com.shop.OrderService`, `order/OrderService`, `OrderService.create()` 도 받는다.
// 괄호 안의 클래스는 `주문 서비스(OrderService)` 처럼 짧은 이름 뒤에서 글이 끝날 때만 본다. `인증(JwtAuthFilter)은 …` 은 규칙을 적은 문장이다
function classIn(cell: string, test: NameTest): string | null {
  const text = plainCell(cell).replace(/<[^<>]*>|\(\)/g, "")
  const named = (word: string, by: NameTest) => !word.endsWith("/") && !word.includes("*") && word.split("/").at(-1)!.split(".").some(by)
  const outer = wordsOf(text.replace(/\([^()]*\)/g, " "))
  if (outer.length > 0 && outer.every((word) => named(word, test))) return outer[0]
  const groups = [...text.matchAll(/([^()]*)\(([^()]*)\)/g)]
  const ended = wordsOf(text.slice(text.lastIndexOf(")") + 1)).length === 0
  if (!ended || !groups.every((found) => isShortName(found[1]))) return null
  const inner = wordsOf(groups.map((found) => found[2]).join(" "))
  // 클래스를 적으라는 칸이면 괄호 안도 `주문(Order)` 처럼 한 낱말인 이름까지 본다
  const innerTest = test === isPascal ? isPascal : isClass
  return inner.length > 0 && inner.every((word) => named(word, innerTest)) ? inner[0] : null
}

const TREE_LANGS = new Set(["", "text", "txt", "plaintext", "tree"])
// 옮기거나 이름을 바꾸면 안 되는 파일은 목록으로 적고 이유를 붙인다. 파일의 역할이 아니다.
// `옛 주문을 옮긴다` 같은 역할까지 받지 않게 하지 말라는 말만 받는다
const KEPT_FILE =
  /옮기(?:지|면)|옮길 수 없|이동하(?:지|면 안)|옮겨(?:서는|선) 안|바꾸(?:지|면 안)|바꿔(?:서는|선) 안|바꿀 수 없는 파일|(?:이름|경로|자리|위치)[^.]*바꿀 수 없(?!게)|이름을 (?:그대로|유지)|이 이름을 찾|지우(?:지|면 안)|(?:not|never|don't|cannot)\b[^.]*\b(?:move|rename|delete)/i
const LIST_ENTRY = /^\s*(?:[-*+]|\d+[.)])\s+(.*)$/
// `←` 는 뺀다. `order.ts  ← 주문을 만든다` 처럼 파일 옆에 역할을 적을 때도 쓴다
const ARROW = /[-=─━═]>|[→⇒↓⬇▼▲▶►◀◄▷◁▽△]/

// 절의 이름이 정한 뜻. 하위 절도 위 절의 뜻을 따른다
const isNaming = (section: Section) => /이름/.test(section.key)
const isDependency = (section: Section) => /의존/.test(section.key)
const isOwnership = (section: Section) => /소유|원본|ownership|source of truth/i.test(section.key)
const isNewPlace = (section: Section) => /새 파일|둘 자리/.test(section.key)

// 표에서 파일이나 클래스를 적은 행을 찾는 함수를 낸다. 없으면 null 이다
function fileFinder(table: Row[], section: Section, isFolder: IsDir): (row: Row) => string | null {
  const heads = table[0].head.map((cell) => plainCell(cell))
  const head = heads[0] ?? ""
  const role = heads.some((name) => ROLE_HEAD.test(name))
  // 의존 방향 절 밖에서는 나머지 머리가 관계와 그 이유뿐일 때만 의존 표다. 역할 표에 `호출하는 곳` 을 더한 것과 가린다
  const others = heads.slice(1)
  const relates = (name: string) => RELATION_HEAD.test(name)
  const relation = relates(head) || (isDependency(section) ? !role || others.some(relates) : others.some(relates) && others.every((name) => relates(name) || REASON_HEAD.test(name)))
  const byKind = KIND_HEAD.test(head) || CLASS_HEAD.test(head)
  const placed = heads.some((name) => PLACE_HEAD.test(name) || (!byKind && LOCATION_HEAD.test(name)))
  const newFile = NEW_FILE_HEAD.test(head) || (isNewPlace(section) && (!role || (placed && !heads.some((name) => DUTY_HEAD.test(name)))))
  const place = newFile || (!role && placed)
  const mixed = table.some((row) => classIn(row.cells[0] ?? "", isClass) !== null)
  const firstClass = CLASS_HEAD.test(head) ? isPascal : mixed ? isClassLike : isClass
  // 규칙이나 새 파일의 자리와 짝지은 파일은 역할을 적은 것이 아니다
  const paired = relation || newFile || RULE_HEAD.test(head)
  // 값의 원본을 적은 표. 머리 하나만 바꾼 파일 목록과 가리려고 첫 머리가 값이고, 읽는 쪽이 있거나 소유를 다루는 절일 때만 본다
  const owned =
    VALUE_HEAD.test(head) && others.some((name) => SOURCE_HEAD.test(name)) && !heads.some((name) => DUTY_HEAD.test(name)) && (others.some((name) => READER_HEAD.test(name)) || isOwnership(section))
  return (row) => {
    const first = row.cells[0] ?? ""
    // 설명 문서와 ADR 로 가는 링크는 코드 파일의 역할이 아니다. 링크 글만 본다
    const file = fileIn(first.replace(/\[([^\]]*)\]\([^)]*\.md(?:#[^)]*)?\)/g, "$1"))
    if (file) return file
    if (isNaming(section)) return null
    if (FILE_HEAD.test(head) && !first.includes("*")) return first.trim()
    if (!relation && !place && !FOLDER_HEAD.test(head)) {
      const found = classIn(first, firstClass)
      if (found) return found
    }
    const inFolder = FOLDER_HEAD.test(head) || wordsOf(plainCell(first)).some((word) => word.endsWith("/") || FOLDER_PATH.test(word) || isFolder(word))
    for (const [at, cell] of row.cells.entries()) {
      if (at === 0 || paired) continue
      const name = heads[at] ?? ""
      if (owned && (SOURCE_HEAD.test(name) || READER_HEAD.test(name))) continue
      const text = plainCell(cell)
      if (FILE_HEAD.test(name) || (CLASS_HEAD.test(name) && !inFolder)) {
        const target = /\]\(([^)]*)\)/.exec(cell)?.[1]
        const found = onlyFiles(text) || (target && onlyFiles(target)) ? text : classIn(cell, isPascal)
        if (found) return found
      }
      if (inFolder || place) continue
      if (onlyFiles(text) && !isNewPlace(section) && !EXAMPLE_HEAD.test(name)) return text
      const found = KIND_HEAD.test(name) ? classIn(cell, isClass) : null
      if (found) return found
    }
    return null
  }
}

function tablesOf(rows: Row[]): Row[][] {
  const tables = new Map<string[], Row[]>()
  for (const row of rows) {
    const table = tables.get(row.head)
    if (table) table.push(row)
    else tables.set(row.head, [row])
  }
  return [...tables.values()]
}

function structureViolations(section: Section, isFolder: IsDir): [number, string, string][] {
  const out: [number, string, string][] = []
  const fix = "이 문서에는 폴더만 적는다. 파일의 역할은 그 파일의 머리 주석으로 옮긴다"
  const add = (at: number, name: string) => out.push([at, "FORM_FILE", `${name} → ${fix}`])
  for (const table of tablesOf(rowsOf(section.lines))) {
    const find = fileFinder(table, section, isFolder)
    for (const row of table) {
      const found = find(row)
      if (found) add(row.at, found)
    }
  }
  // `파일: 역할` 목록. 목록 바로 앞의 글이나 항목이 옮기지 말라고 하면 역할이 아니다
  let intro = ""
  for (const line of section.lines) {
    if (line.code || line.text.trim() === "") continue
    const item = LIST_ENTRY.exec(line.text)?.[1]
    if (item === undefined) {
      if (!/^\s/.test(line.text)) intro = line.text
      continue
    }
    if (isNaming(section) || isNewPlace(section) || KEPT_FILE.test(section.key) || KEPT_FILE.test(intro) || KEPT_FILE.test(item)) continue
    const lead = /^(.+?)(?:\s*[:：](?=\s|$|[가-힣])|\s+[-–—]\s)/.exec(plainCell(item))?.[1]
    if (lead && (onlyFiles(lead.replace(/\([^()]*\)/g, " ")) || (!isDependency(section) && classIn(lead, isClass)))) add(line.at, lead)
  }
  for (const block of codeBlocks(section.lines)) {
    const entries = block.map((line) => {
      const lead = /^[\s│├└┬─|+`-]*/.exec(line.raw)![0]
      return { at: line.at, raw: line.raw, name: line.raw.slice(lead.length).split(/\s+/)[0], depth: lead.length, branch: /[├└]/.test(lead) }
    })
    const branched = entries.some((entry) => entry.branch)
    if (!branched && !TREE_LANGS.has(block[0].lang)) continue
    if (!branched && !entries.some((entry) => entry.name.endsWith("/"))) {
      // 가지가 없으면 줄의 절반 이상이 파일로 시작할 때만 파일 목록으로 본다. 화살표는 부르는 순서다
      const listed = entries.filter((entry) => entry.name !== "" && !/^\s*(?:`{3,}|~{3,})/.test(entry.raw))
      const files = listed.filter((entry) => fileIn(entry.name))
      if (files.length < 2 || files.length * 2 < listed.length || isNaming(section) || listed.some((entry) => ARROW.test(entry.raw))) continue
    }
    // 파일 아래에 가지가 있으면 폴더 그림이 아니라 부르는 순서를 그린 것이다
    const isLeaf = (name: string) => fileIn(name.replaceAll("*", "x")) !== null
    if (entries.some((entry, i) => isLeaf(entry.name) && entries[i + 1]?.branch && entries[i + 1].depth > entry.depth)) continue
    for (const entry of entries) {
      const file = fileIn(entry.name)
      if (file) add(entry.at, file)
    }
  }
  return out
}

const FIELD_HEAD = /^(?:필드|컬럼|칼럼|칸|속성|field|column|property)(?:\s*(?:이름|명|name))?$|^(?:nullable|자료형|데이터 타입|data type)$/i
const JSON_LANGS = new Set(["json", "jsonc", "json5"])
// 머리가 이것뿐이거나 이것들을 이은 것(`칸과 타입`, `필드(제약)`)이면 필드 표다
const FIELD_WORD = "(?:필드|컬럼|칼럼|칸|속성|fields?|columns?|property|properties)"
const FIELD_PART = new RegExp(`^${FIELD_WORD}(?:\\s*(?:이름|명|names?|목록|들|설명))?$`, "i")
// `주요 필드`, `포함하는 칸` 처럼 필드로 끝나는 머리
const FIELD_LAST = new RegExp(`\\s${FIELD_WORD}(?:\\s*(?:이름|명|names?|목록|들))?$`, "i")
const TYPE_HEAD = /^(?:(?:(?:필드|컬럼|칼럼|칸|field|column|property)\s*)?(?:타입|types?)|자료형|데이터 타입|data type)$/i
const NAME_HEAD = /^(?:이름|명칭|키|name|key|변수|멤버|attribute)$/i
const CONSTRAINT_HEAD = /^(?:null|nullable|not null|필수|필수 여부|required|제약|제약 조건|constraints?|pk)$/i
// 첫 머리가 설정이면 값이 타입 이름과 같아도 필드가 아니다
const SETTING_HEAD = /설정|옵션|환경 변수|option|setting|config|\benv/i
const OTHER_PART = /^(?:이름|뜻|설명|의미|역할|용도|기본값|name|description|default)$/i

// 다른 뜻으로 거의 쓰지 않는 타입 이름. 한국어 타입 이름은 앞의 넷만 여기에 든다
const STRONG_TYPE =
  /^(?:(?:big|small|tiny|medium)int|int(?:eger|\d+)?|u?int\d+|[iuf](?:8|16|32|64|128)|(?:big|small)?serial|n?varchar2?|character varying|(?:tiny|medium|long)text|jsonb|timestamptz|timestamp with(?:out)? time zone|datetime2?|bool(?:ean)?|uuid|decimal|numeric|double precision|bytea|(?:tiny|medium|long)?blob|varbinary|string|str|local_?date(?:_?time)?|offsetdatetime|zoneddatetime|bigdecimal|objectid|time\.time|문자열|불리언|정수|실수)$/i
const STRONG_BOXED = /^(?:Long|Short|Double|Float|Instant)$/
const WEAK_TYPE =
  /^(?:text|char|json|date|time|timestamp|interval|number|object|array|double|float|real|long|short|byte|bytes|binary|enum|map|list|set|any|숫자|날짜|시각|일시|배열|객체|목록|열거형)$/i
const CONTAINER = /^(?:list|set|map|array|optional|record|collection|dict|tuple|sequence|vec|option|readonlyarray)(?=[<[])/i
const KEY_CONSTRAINT = /\b(?:not null|unique|primary key|foreign key|auto_increment|pk|fk)\b/gi
const LOOSE_CONSTRAINT = /\b(?:null|undefined|none|nullable|unsigned|optional|required)\b|필수|선택|\bdefault\s+\S+/gi

// 칸 전체가 타입인지 본다. 제약과 길이, 배열과 유니온 표시는 붙어도 된다
function typeOf(cell: string): "strong" | "weak" | null {
  let text = plainCell(cell).replace(/'[^']*'|"[^"]*"/g, " enum ")
  text = text.replace(/\([^()]*\)?/g, " ").trim()
  if (CONTAINER.test(text)) return "strong"
  const keyed = KEY_CONSTRAINT.test(text)
  KEY_CONSTRAINT.lastIndex = 0
  const names = text
    .replace(KEY_CONSTRAINT, " ")
    .replace(LOOSE_CONSTRAINT, " ")
    .replace(/\[\]|[?!)*]/g, " ")
    .split(/[|,/&]/)
    .map((name) => name.trim().replace(/\s+/g, " "))
    .filter(Boolean)
  if (names.length === 0) return keyed ? "strong" : null
  const strong = names.map((name) => STRONG_TYPE.test(name) || STRONG_BOXED.test(name))
  if (!names.every((name, i) => strong[i] || WEAK_TYPE.test(name))) return null
  return keyed || strong.includes(true) ? "strong" : "weak"
}

// `id`, `order.items[]`, `userId?` 같은 필드 이름. `_at` 같은 이름 규칙, 타입 이름, `Money` 같은 값의 종류는 아니다
const isFieldName = (word: string) => /^[a-z][\w.$[\]-]*\??$/.test(word) && !word.endsWith("_") && typeOf(word) === null && fileIn(word) === null
// 머리가 이름이나 필드라고 밝힌 칸에서는 대문자로 시작해도 이름이다. `이름, 필수` 표에는 환경 변수, 파일, 제품도 적으므로 뺀다
const isName = (word: string) => /^[A-Za-z][\w.$[\]-]*\??$/.test(word)
const isRequired = (word: string) => isName(word) && !/^[A-Z][A-Z0-9_]{3,}$/.test(word) && !PRODUCT_NAME.test(word) && fileIn(word) === null

// 괄호 안의 쉼표와 빗금은 나누지 않는다
const itemsOf = (cell: string) =>
  plainCell(cell)
    .replace(/\((?:[^()]|\([^()]*\))*\)/g, (all) => all.replace(/[,;/]/g, " "))
    .split(/[,;/·]/)
    .map((item) => item.trim())
    .filter(Boolean)

const areFieldNames = (cell: string) => itemsOf(cell).length > 0 && itemsOf(cell).every(isFieldName)

// `id bigint`, `id: string`, `id(bigint)` 처럼 이름과 타입을 이은 글
function pairType(item: string): "strong" | "weak" | null {
  const found = /^([A-Za-z_]\w*)\??(?:\s*:\s*|\s+|\()(.+)$/.exec(item.replace(/[,;]$/, ""))
  return found && isFieldName(found[1]) ? typeOf(found[2].replace(/^([^()]*(?:\([^()]*\))?)\)$/, "$1")) : null
}

function arePairs(items: string[]): boolean {
  const pairs = items.map(pairType).filter((type) => type !== null)
  return pairs.length >= 2 && pairs.length * 2 >= items.length && pairs.includes("strong")
}

// 표가 필드를 적었으면 그렇게 본 까닭을 낸다. linked 는 글에 정의로 가는 링크가 있는지 본다
function fieldTable(head: string[], body: Row[], linked: (text: string) => boolean): string | null {
  const heads = head.map((cell) => plainCell(cell))
  const known = heads.find((name) => FIELD_HEAD.test(name))
  if (known) return `머리 칸 ${known}`
  const most = (test: (row: Row) => boolean) => body.filter(test).length * 2 >= body.length
  const setting = SETTING_HEAD.test(heads[0] ?? "")
  for (const [at, name] of heads.entries()) {
    const parts = name.split(/[,/·&+()]|[와과](?=\s)|\s(?:및|and)\s/i).flatMap((part) => part.trim() || [])
    const joined = parts.some((part) => FIELD_PART.test(part)) && parts.every((part) => [FIELD_PART, TYPE_HEAD, CONSTRAINT_HEAD, OTHER_PART].some((known) => known.test(part)))
    const cellOf = (row: Row) => row.cells[at] ?? ""
    if (joined && most((row) => cellOf(row) !== "" && !linked(cellOf(row)))) return `머리 칸 ${name}`
    const named = (cell: string) => itemsOf(cell).some((item) => isName(item.replace(/\s*\(.*$/, "")) || pairType(item) !== null)
    if (!setting && FIELD_LAST.test(name) && most((row) => named(cellOf(row)) && !linked(cellOf(row)))) return `머리 칸 ${name}`
  }
  if (setting) return null
  // `number`, `date` 처럼 설정 값으로도 쓰는 낱말은 같은 칸에 분명한 타입이 있거나 머리가 타입일 때만 타입으로 본다
  const strong = new Set(body.flatMap((row) => row.cells.flatMap((cell, at) => (typeOf(cell) === "strong" ? [at] : []))))
  const sure = strong.size > 0 || heads.some((name) => NAME_HEAD.test(name))
  const isOwnType = (cell: string) => {
    const name = plainCell(cell)
      .replace(/^(?:\[\]|\*)+|\[\]$/g, "")
      .split(".")
      .at(-1)!
    return PASCAL.test(name) && !PRODUCT_NAME.test(name)
  }
  const typed = (row: Row, at: number) => {
    const type = typeOf(row.cells[at])
    const under = TYPE_HEAD.test(heads[at] ?? "")
    // 정의로 가는 행은 목차다. 타입 칸을 따로 둔 필드 표만 막는다
    if (linked(row.text)) return under && type === "strong"
    return type === "strong" || (type === "weak" && strong.has(at)) || (under && (type !== null || (sure && isOwnType(row.cells[at]))))
  }
  const isField = (row: Row) =>
    row.cells.some((_, at) => {
      const byType = typed(row, at)
      if (!byType && !(CONSTRAINT_HEAD.test(heads[at] ?? "") && row.cells[at] !== "" && !linked(row.text))) return false
      return row.cells.some((cell, i) => {
        if (i === at) return false
        const name = NAME_HEAD.test(heads[i] ?? "")
        return byType ? areFieldNames(cell) || (name && cell !== "" && !/\*|^`?_|_`?$/.test(cell)) : name && itemsOf(cell).some(isRequired)
      })
    })
  if (most(isField)) return "이름과 타입을 적은 칸"
  return most((row) => row.cells.some((cell) => arePairs(itemsOf(cell)))) ? "이름과 타입을 이은 칸" : null
}

const TYPE_CODE =
  /^\s*(?:@\w+(?:\([^)]*\))?\s+)*(?:(?:pub(?:\(\w+\))?|export|default|declare|public|private|protected|internal|abstract|final|static|sealed|non-sealed|open|data|readonly|partial|const)\s+)*(?:type|interface|class|enum|record|struct|model|message)\s+[A-Za-z_]\w*[^;]*[{(=]/im
const TABLE_CODE = /\bcreate\s+table\b/i
const PYTHON_CLASS = /^\s*class\s+\w+\s*(?:\([^)]*\))?\s*:\s*(?:#.*)?$/m
// 형식을 만드는 함수: zod, valibot, joi, yup, TypeBox, drizzle, mongoose, SQLAlchemy
const SCHEMA_CALL = /\b(?:z|zod|v|t|yup|joi|type)\s*\.\s*(?:strict_?|loose_?)?object\s*\(|\b(?:pg|mysql|sqlite)Table\s*\(|\bnew\s+(?:\w+\.)?Schema\s*\(|=\s*(?:\w+\.)?Table\s*\(/i
const ER_FIELDS = /^\s*[^\s{}[]+(?:\[[^\]]*\])?\s*\{\s*$/m
const NOT_DEFINITION = /\.(?:md|mdx|markdown|txt|pdf|html?|png|jpe?g|gif|svg|webp)$/i

// 백틱 안의 링크는 화면에서 링크가 아니다
const withoutSpans = (text: string) => text.replace(/(`+)(?:(?!\1)[\s\S])*?\1/g, "")

function isDefinition(target: string, doc: string, isDir: IsDir): boolean {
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

function schemaViolations(section: Section, doc: string, inIndex: boolean, isDir: IsDir): [number, string, string][] {
  const out: [number, string, string][] = []
  const fieldFix = "필드와 형식은 코드의 정의를 원본으로 두고 목차에서 링크한다"
  const linked = (lines: Line[]) => linksOf(lines.map((line) => withoutSpans(line.text))).some((link) => isDefinition(link.target, doc, isDir))
  const rows = rowsOf(section.lines)
  const lineOf = (text: string): Line => ({ at: 0, text, raw: text, code: false, lang: "" })
  for (const body of tablesOf(rows)) {
    const why = fieldTable(body[0].head, body, (text) => linked([lineOf(text)]))
    if (why) out.push([body[0].at, "FORM_FIELD", `필드 표(${why}) → ${fieldFix}`])
  }
  for (const block of codeBlocks(section.lines)) {
    const text = block.map((line) => line.raw).join("\n")
    // 들여쓴 코드 블록은 울타리가 없어 첫 줄부터 내용이다
    const inner = block.map((line) => line.raw).filter((line) => !/^\s*(?:(?:[-*+]|\d+[.)])\s+)?(?:`{3,}|~{3,})/.test(line))
    const code = inner.join("\n")
    const diagram = block[0].lang === "mermaid"
    const found = diagram
      ? /\berDiagram\b/.test(text) && ER_FIELDS.test(text)
      : JSON_LANGS.has(block[0].lang) ||
        [TABLE_CODE, TYPE_CODE, PYTHON_CLASS, SCHEMA_CALL].some((form) => form.test(code)) ||
        (!/\balter\s+table\b/i.test(code) && arePairs(inner.map((line) => line.trim()).filter(Boolean)))
    if (found) out.push([block[0].at, "FORM_FIELD", `형식을 적은 코드 블록 → ${fieldFix}`])
  }
  if (!inIndex) return out
  const definitionFix = "형식을 정의한 코드, 스키마 파일, 마이그레이션 폴더로 가는 링크를 더한다"
  for (const row of rows) if (!linked([lineOf(row.text)])) out.push([row.at, "FORM_DEFINITION", `${row.cells[0]?.trim() || "빈 칸"} → ${definitionFix}`])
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

// 문서가 있는 폴더부터 저장소 루트까지. 문서에 적은 경로는 이 가운데 하나를 기준으로 한다
function basesOf(path: string): string[] {
  const dirs = path.split("/").slice(0, -1)
  return dirs.map((_, i) => dirs.slice(0, dirs.length - i).join("/")).concat(".")
}

function hasBody(section: Section) {
  return section.lines.some((line) => line.code || line.text.trim() !== "")
}

function formViolations(doc: Doc, kind: Kind, isDir: IsDir): Found[] {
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
  const isFolder: IsDir = (path) => basesOf(doc.path).some((base) => isDir(posix.join(base, path)))
  for (const section of inlineReferences(doc.sections)) {
    if (kind === "code-architecture") for (const [line, code, message] of structureViolations(section, isFolder)) add(section.key, line, code, message)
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

const PATH_FOLDERS = /(?:[\w.@<>*-]+\/)+/g
const withoutTargets = (line: Line) => (line.code ? line.raw : line.text).replace(/\]\([^)\n]*\)/g, "]")
// 줄이 같은지 볼 때 쓰는 내용. 파일을 옮겨 경로만 바뀐 줄을 같은 줄로 본다
const contentOf = (line: Line) => withoutTargets(line).replace(PATH_FOLDERS, "").replace(/\s+/g, "")

// 문서가 기준을 적지 않고 그 아래의 경로만 쓰는 흔한 소스 폴더
const SOURCE_ROOTS = ["src", "src/main/java", "src/main/kotlin", "src/main/resources", "src/test/java", "app", "lib", "packages", "apps"]

type SizeOf = (lines: Line[]) => number

// 공백, 표의 구분 줄, 링크 주소와 경로의 폴더 부분은 세지 않는다. 파일을 옮겨 링크만 고친 일을 내용이 늘어난 것으로 보지 않는다.
// `status/created_at/` 처럼 빗금으로 이은 이름은 경로가 아니라 내용이라 센다. 파일로 끝나거나, 저장소에 있는 폴더거나, `./`, `~/`, `$DIR/` 와 URL 이면 경로다
function sizer(docs: Doc[], isDir: IsDir): SizeOf {
  const seen = new Map<string, boolean>()
  const exists = (path: string) => {
    const known = seen.get(path) ?? isDir(path)
    seen.set(path, known)
    return known
  }
  const roots = [...new Set(docs.flatMap((doc) => basesOf(doc.path)))]
  const under = (bases: Iterable<string>, path: string) => [...bases].some((base) => exists(posix.join(base, path)))
  // 문서가 `src/main/` 기준이라고 적고 그 아래의 경로만 쓰기도 한다
  const written = new Set(roots.flatMap((root) => SOURCE_ROOTS.map((source) => posix.join(root, source))))
  for (const line of docs.flatMap((doc) => doc.sections.flatMap((section) => section.lines)))
    for (const [run] of withoutTargets(line).matchAll(PATH_FOLDERS)) for (const root of roots) if (exists(posix.join(root, run))) written.add(posix.join(root, run))
  const isPath = (run: string, before: string, after: string) => {
    if (/:\/\/$|[$~}]\/?$|(?:^|[\s`'"(=:])\/$/.test(before) || /^[.@]/.test(run) || FILE_NAME.test(/^[\w.<>*-]*/.exec(after)![0])) return true
    const parts = run.split("/").slice(0, -1)
    const variable = parts.findIndex((part) => /[<>*]/.test(part))
    const fixed = variable < 0 ? parts : parts.slice(0, variable)
    return fixed.length === 0 || under(roots, fixed[0]) || under(written, fixed.join("/"))
  }
  const contentSize = (line: Line) =>
    withoutTargets(line)
      .replace(PATH_FOLDERS, (run, at: number, all: string) => (isPath(run, all.slice(0, at), all.slice(at + run.length)) ? "" : run))
      .replace(/\s+/g, "").length
  return (lines) => lines.filter((line) => !TABLE_RULE.test(line.code ? line.raw : line.text)).reduce((sum, line) => sum + contentSize(line), 0)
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

function measure(doc: Doc, found: Found[], sizeOf: SizeOf): Map<string, Measure> {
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
export function compareDoc(path: string, text: string, base: { path: string; text: string } | null, isDir: IsDir): FormResult {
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
  const sizeOf = sizer(old ? [doc, old] : [doc], isDir)
  const now = measure(doc, found, sizeOf)
  const before = old ? measure(old, oldFound, sizeOf) : new Map<string, Measure>()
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
  isDir: IsDir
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
