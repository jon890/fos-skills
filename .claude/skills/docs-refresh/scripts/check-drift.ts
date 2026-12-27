#!/usr/bin/env node
// fos-skills 의 설명 문서가 원본(매니페스트, 코드의 목록)과 어긋난 자리를 찾는다.
// 어느 문서를 어느 원본과 대조하는지는 ../references/sources.md 가 소유한다. 이 파일은 그 표 가운데 자동으로 대조할 수 있는 행만 구현한다.
//
// 사용법 (cwd 와 상관없이 --root 가 저장소 루트다. 주지 않으면 이 스킬이 든 저장소다)
//   node .claude/skills/docs-refresh/scripts/check-drift.ts [--root DIR] [--summary]
//
// 출력
//   어긋남마다 한 줄: `DOCS-DRIFT <문서>:<줄> <무엇이 다른지>`. 문서는 루트 기준 상대 경로다.
//   --summary 면 어긋남이 있을 때 한 줄만 낸다: `DOCS-DRIFT <N>건. <확인 명령>`. 없으면 아무것도 내지 않는다.
//
// 종료 코드
//   0  어긋남 없음
//   1  어긋남 있음
//   2  실행 실패(원본 파일이 없거나 읽지 못함, 모르는 옵션). stderr 에 이유를 낸다

import { existsSync, readdirSync, readFileSync } from "node:fs"
import { dirname, join, relative, resolve } from "node:path"
import { fileURLToPath, pathToFileURL } from "node:url"
import { lineKinds } from "../../../../modules/kit/code-fence.ts"
import { isMain } from "../../../../modules/kit/is-main.ts"

export type Drift = { doc: string; line: number; message: string }

export type Row = { line: number; cells: string[] }

// Markdown 표의 한 행을 칸으로 나눈다. `\|` 는 칸 안의 글자다
export function splitRow(text: string): string[] {
  const body = text.trim().replace(/^\|/, "").replace(/\|$/, "")
  const cells: string[] = []
  let cur = ""
  for (let i = 0; i < body.length; i++) {
    if (body[i] === "\\" && body[i + 1] === "|") {
      cur += "|"
      i++
    } else if (body[i] === "|") {
      cells.push(cur.trim())
      cur = ""
    } else cur += body[i]
  }
  cells.push(cur.trim())
  return cells
}

// 제목이 heading 인 절의 첫 표에서 머리와 구분선을 뺀 행. 절이 없으면 null 이다. line 은 1부터다
export function sectionTable(md: string, heading: string): { headingLine: number; rows: Row[] } | null {
  const lines = md.split("\n")
  const kinds = lineKinds(lines)
  const start = lines.findIndex((l, i) => kinds[i] === "text" && /^#{1,6} /.test(l) && l.replace(/^#+ /, "").trim() === heading)
  if (start < 0) return null
  const rows: Row[] = []
  let inTable = false
  for (let i = start + 1; i < lines.length; i++) {
    const l = lines[i]
    if (kinds[i] !== "text") continue
    if (/^#{1,6} /.test(l)) break
    if (l.trim().startsWith("|")) {
      inTable = true
      const cells = splitRow(l)
      if (cells.every((c) => /^:?-+:?$/.test(c))) continue
      rows.push({ line: i + 1, cells })
    } else if (inTable) break
  }
  return { headingLine: start + 1, rows: rows.slice(1) }
}

const codes = (cell: string): string[] => [...cell.matchAll(/`([^`]+)`/g)].map((m) => m[1])

// 사용자에게 보일 「스킬 목록」에서 뺀다. plugin.json 에는 있어도 표의 필수 행이 아니다.
// extensions/orch-compat 는 예전 `/fos-skills:orch` 호출을 foreman 으로 연결하는 호환 스킬이라 목록에 넣지 않는다.
export const SKILL_LIST_HIDDEN = ["extensions/orch-compat"]

// 1. 루트 README 「스킬 목록」 과 .claude-plugin/plugin.json 의 skills
export function checkSkillList(readme: string, manifestSkills: string[], hidden: readonly string[] = SKILL_LIST_HIDDEN): Omit<Drift, "doc">[] {
  const table = sectionTable(readme, "스킬 목록")
  if (!table) return [{ line: 1, message: "「스킬 목록」 절이 없다" }]
  const listed = new Map<string, number>()
  for (const row of table.rows) {
    const m = row.cells[0]?.match(/\]\(([^)]+?)\/README\.md\)/)
    if (m) listed.set(m[1].replace(/^\.\//, ""), row.line)
  }
  const hiddenSet = new Set(hidden.map((s) => s.replace(/^\.\//, "")))
  const declared = manifestSkills.map((s) => s.replace(/^\.\//, ""))
  const out: Omit<Drift, "doc">[] = []
  for (const s of declared) {
    if (hiddenSet.has(s)) continue
    if (!listed.has(s)) out.push({ line: table.headingLine, message: `스킬 목록 표에 ${s} 가 없다(plugin.json 의 skills 에 있다)` })
  }
  for (const [s, line] of listed) {
    if (hiddenSet.has(s)) continue
    if (!declared.includes(s)) out.push({ line, message: `스킬 목록 표의 ${s} 가 plugin.json 의 skills 에 없다` })
  }
  return out
}

// 2. 보드 README 의 단축키와 register.js 의 Button hotkey
export function boardHotkeys(registerJs: string): Set<string> {
  return new Set([...registerJs.matchAll(/hotkey:\s*(["'])([^'"]+)\1/g)].map((m) => m[2]))
}

export function checkBoardHotkeys(readme: string, hotkeys: Set<string>): Omit<Drift, "doc">[] {
  const out: Omit<Drift, "doc">[] = []
  const table = sectionTable(readme, "단축키")
  if (!table) return [{ line: 1, message: "「단축키」 절이 없다" }]
  const inTable = new Set<string>()
  for (const row of table.rows) for (const k of codes(row.cells[0] ?? "")) if (/^[a-z]$/.test(k)) inTable.add(k)
  for (const k of hotkeys) if (!inTable.has(k)) out.push({ line: table.headingLine, message: `단축키 표에 \`${k}\` 가 없다(register.js 의 hotkey 에 있다)` })
  // 표와 본문 어디서든 한 글자 키로 쓴 것은 register.js 에 있어야 한다
  readme.split("\n").forEach((l, i) => {
    for (const m of l.matchAll(/`([a-z])`/g)) {
      if (!hotkeys.has(m[1])) out.push({ line: i + 1, message: `\`${m[1]}\` 키가 register.js 의 hotkey 에 없다` })
    }
  })
  return out
}

// 3. 문서의 `orch <묶음> <동작>` 과 skills/orch/scripts/lib/commands.ts 의 명령 표
export type CommandTable = {
  groups: string[]
  resolve: (argv: string[]) => { error: string } | { command: { retired?: { since: string; doc: string } } }
}

export function checkOrchCommands(md: string, table: CommandTable): Omit<Drift, "doc">[] {
  const out: Omit<Drift, "doc">[] = []
  const lines = md.split("\n")
  const kinds = lineKinds(lines)
  lines.forEach((l, i) => {
    // 코드로 적은 명령(인라인 코드의 맨 앞, 코드 펜스 줄의 맨 앞)은 묶음 이름이 없으면 오타다. 본문의 `orch 루트` 같은 말은 보지 않는다
    const asCode = [...l.matchAll(/`orch ([a-z][a-z-]*)/g)].map((m) => m[1])
    if (kinds[i] === "code") asCode.push(...[...l.matchAll(/^\s*(?:\$ )?orch ([a-z][a-z-]*)/g)].map((m) => m[1]))
    for (const group of new Set(asCode)) {
      if (!table.groups.includes(group)) out.push({ line: i + 1, message: `\`orch ${group}\` 의 묶음 ${group} 가 orch 명령 표에 없다` })
    }
    for (const m of l.matchAll(/(?<![\w./-])orch ([a-z][a-z-]*)((?: [a-z][a-z-]*){0,2})/g)) {
      const group = m[1]
      if (!table.groups.includes(group)) continue
      const words = m[2].trim() ? m[2].trim().split(" ") : []
      const r = table.resolve([group, ...words])
      const shown = ["orch", group, ...words].join(" ")
      if ("error" in r) {
        if (r.error.includes("모르는 동작")) out.push({ line: i + 1, message: `\`${shown}\` 가 orch 명령 표에 없다` })
      } else if (r.command.retired) out.push({ line: i + 1, message: `\`${shown}\` 는 물러난 명령이다(${r.command.retired.doc})` })
    }
  })
  return out
}

// 4. docs/features/orch/orch-events/flow.md 「이벤트 목록」 과 events.ts 의 EVENTS
const EVENTS_DOC = "docs/features/orch/orch-events/flow.md"

export function eventSpecs(eventsTs: string): Map<string, boolean> {
  const block = eventsTs.slice(eventsTs.indexOf("export const EVENTS"))
  const end = block.indexOf("})")
  const out = new Map<string, boolean>()
  for (const m of block.slice(0, end).matchAll(/^\s*(["']?)([a-z-]+)\1:\s*spec\((true|false)/gm)) out.set(m[2], m[3] === "true")
  return out
}

export function checkEvents(flow: string, events: Map<string, boolean>): Omit<Drift, "doc">[] {
  const table = sectionTable(flow, "이벤트 목록")
  if (!table) return [{ line: 1, message: "「이벤트 목록」 절이 없다" }]
  const out: Omit<Drift, "doc">[] = []
  const seen = new Set<string>()
  for (const row of table.rows) {
    const name = codes(row.cells[0] ?? "")[0]
    if (!name) continue
    seen.add(name)
    if (!events.has(name)) {
      out.push({ line: row.line, message: `이벤트 ${name} 가 events.ts 의 EVENTS 에 없다` })
      continue
    }
    const reject = row.cells[3]
    const want = events.get(name) ? "예" : "아니오"
    if (reject && reject !== want) out.push({ line: row.line, message: `이벤트 ${name} 의 거부 칸이 ${reject} 인데 events.ts 는 ${want} 다` })
  }
  for (const name of events.keys()) if (!seen.has(name)) out.push({ line: table.headingLine, message: `이벤트 목록 표에 ${name} 가 없다(events.ts 의 EVENTS 에 있다)` })
  return out
}

// 5. 문서가 백틱으로 적은 이 저장소의 경로가 있는지
// 스킬 README 의 상대 경로는 루트나 그 스킬 폴더 기준이다(pathBases).
// 전역 문서(루트 README, docs/)는 어느 스킬인지 문맥으로 정하는 경로(`scripts/lib/x.ts`)를 쓰므로 루트와 모든 스킬 폴더 가운데 한 곳에 있으면 있는 것으로 본다.
// `.claude/`, `.orch/` 는 다른 저장소나 각자의 PC 에 있는 자리를 가리키는 일이 많아 보지 않는다
// 팀 저장소의 배치를 가리키는 경로는 이 저장소에 없는 것이 맞다(scripts/team-export/export-to-team.ts 의 SHARED_TOOLS)
const ELSEWHERE = ["tools/browser-driver"]
const PREFIXES = [
  "skills/",
  "export-only-skills/",
  "extensions/",
  "scripts/",
  "tools/",
  "modules/",
  "githooks/",
  "bin/",
  ".claude-plugin/",
  ".codex-plugin/",
  ".github/",
  "references/",
  "templates/",
  "hooks/",
  "tests/",
  "changes/",
]

export function checkPaths(md: string, bases: string[], exists: (path: string) => boolean): Omit<Drift, "doc">[] {
  const out: Omit<Drift, "doc">[] = []
  const lines = md.split("\n")
  const kinds = lineKinds(lines)
  lines.forEach((l, i) => {
    if (kinds[i] !== "text") return
    for (const m of l.matchAll(/`([^`\s]+)`/g)) {
      const token = m[1].replace(/[:,.]+$/, "")
      if (/[<>*$?{}~"'()]/.test(token) || token.includes("..")) continue
      if (!PREFIXES.some((p) => token.startsWith(p)) || ELSEWHERE.some((p) => token.startsWith(p))) continue
      if (bases.some((b) => exists(b ? join(b, token) : token))) continue
      out.push({ line: i + 1, message: `경로 ${token} 가 없다` })
    }
  })
  return out
}

// 7. 루트 README 의 절 뼈대. 사용자 결정 2026-12-27. 2026-11-20 결정의 뼈대를 이 구성이 대신한다.
// 절을 더하거나 `###` 하위 절을 두면 상세가 README 로 돌아온 것이다. 상세는 docs/features/<영역>/<기능>/flow.md, docs/contributing.md, 스킬 README 에 둔다.
// 뼈대를 바꾸는 것은 사용자 결정이라, 바꾸면 이 목록과 ../references/readability.md 를 함께 고친다
export const README_OUTLINE = ["할 수 있는 일", "설치하기", "써 보기 전에", "흐름", "스킬 목록", "설치와 갱신", "기여"]

export function checkReadmeOutline(readme: string): Omit<Drift, "doc">[] {
  const out: Omit<Drift, "doc">[] = []
  const found: { line: number; title: string }[] = []
  const lines = readme.split("\n")
  const kinds = lineKinds(lines)
  lines.forEach((l, i) => {
    if (kinds[i] !== "text") return
    const m = /^(#{2,6}) (.+)$/.exec(l)
    if (!m) return
    if (m[1].length > 2) out.push({ line: i + 1, message: `하위 절 「${m[2].trim()}」 을 두지 않는다. 상세는 docs/ 로 옮긴다` })
    else found.push({ line: i + 1, title: m[2].trim() })
  })
  for (const h of found) if (!README_OUTLINE.includes(h.title)) out.push({ line: h.line, message: `절 「${h.title}」 이 README 뼈대에 없다. 상세는 docs/ 로 옮긴다` })
  const missing = README_OUTLINE.filter((t) => !found.some((h) => h.title === t))
  for (const t of missing) out.push({ line: 1, message: `README 뼈대의 절 「${t}」 이 없다` })
  const order = found.filter((h) => README_OUTLINE.includes(h.title)).map((h) => h.title)
  if (missing.length === 0 && order.join("\n") !== README_OUTLINE.join("\n")) out.push({ line: 1, message: `절 순서가 뼈대와 다르다: ${README_OUTLINE.join(" > ")}` })
  return out
}

// 8. 루트 README 「흐름」의 Mermaid 노드·화살표 글이 docs/images/development-loop.svg 의 보이는 글자에 있는지.
// 원본만 고치고 SVG 를 다시 그리지 않으면 GitHub 그림이 옛 이름을 보여 준다.
// 한 글자가 여러 요소와 여러 줄로 나뉘므로, 태그를 빼고 공백을 지운 뒤 포함으로 본다.
const LOOP_SVG = "docs/images/development-loop.svg"
const SHAPE_LABEL = /(?:\["([^"]*)"\]|\['([^']*)'\]|\{"([^"]*)"\}|\{'([^']*)'\}|\("([^"]*)"\)|\('([^']*)'\))/g

function decodeXml(text: string): string {
  return text
    .replace(/&#x([0-9a-fA-F]+);/g, (_, hex) => String.fromCodePoint(Number.parseInt(hex, 16)))
    .replace(/&#(\d+);/g, (_, dec) => String.fromCodePoint(Number(dec)))
    .replace(/&lt;/g, "<")
    .replace(/&gt;/g, ">")
    .replace(/&quot;/g, '"')
    .replace(/&apos;/g, "'")
    .replace(/&nbsp;/g, " ")
    .replace(/&amp;/g, "&")
}

// style 과 script 는 화면에 안 나온다. 남은 태그를 뺀 글자만 공백 없이 이어 붙인다.
export function svgVisibleText(svg: string): string {
  const noCode = svg.replace(/<style\b[^>]*>[\s\S]*?<\/style>/gi, "").replace(/<script\b[^>]*>[\s\S]*?<\/script>/gi, "")
  return decodeXml(noCode.replace(/<br\s*\/?>/gi, "").replace(/<[^>]+>/g, "")).replace(/\s+/g, "")
}

function mermaidLabels(readme: string): { line: number; text: string }[] {
  const lines = readme.split("\n")
  const out: { line: number; text: string }[] = []
  let marker = ""
  for (let i = 0; i < lines.length; i++) {
    const line = lines[i]
    if (!marker) {
      const open = /^(```+|~~~+)(.*)$/.exec(line)
      if (open && open[2].trim().startsWith("mermaid")) marker = open[1]
      continue
    }
    if (line.startsWith(marker) && line.slice(marker.length).trim() === "") {
      marker = ""
      continue
    }
    if (line.trim().startsWith("%%")) continue
    for (const match of line.matchAll(SHAPE_LABEL)) {
      const text = (match[1] ?? match[2] ?? match[3] ?? match[4] ?? match[5] ?? match[6] ?? "").trim()
      if (text) out.push({ line: i + 1, text })
    }
    const bare = line.replace(/"[^"]*"/g, "").replace(/'[^']*'/g, "")
    for (const match of bare.matchAll(/\|([^|]+)\|/g)) {
      const text = match[1].trim()
      if (text) out.push({ line: i + 1, text })
    }
  }
  return out
}

export function checkLoopFigure(readme: string, svg: string): Omit<Drift, "doc">[] {
  let visible = svgVisibleText(svg)
  const out: Omit<Drift, "doc">[] = []
  for (const label of mermaidLabels(readme)) {
    const key = label.text.replace(/\s+/g, "")
    const at = visible.indexOf(key)
    if (at < 0) out.push({ line: label.line, message: `흐름 그림에 「${label.text}」 이 없다. ${LOOP_SVG} 를 다시 그린다` })
    else visible = visible.slice(0, at) + visible.slice(at + key.length)
  }
  return out
}

// 스킬 폴더 기준 경로를 풀 때 쓰는 폴더들. 루트 기준 상대 경로다
export function componentDirs(root: string): string[] {
  const out: string[] = []
  for (const parent of ["skills", "export-only-skills", "extensions"]) {
    if (!existsSync(join(root, parent))) continue
    for (const name of readdirSync(join(root, parent)).sort()) out.push(`${parent}/${name}`)
  }
  return out
}

// 문서 하나의 경로를 풀 기준 폴더. 스킬과 확장 README 는 루트와 자기 폴더만, 전역 문서는 루트와 모든 스킬 폴더다
export function pathBases(doc: string, components: string[]): string[] {
  const dir = dirname(doc)
  return components.includes(dir) ? ["", dir] : ["", ...components]
}

// 흐름 문서(docs/features/<영역>/<기능>/flow.md). 목차인 docs/flow.md 에서 빠진 문서도 대조하게 폴더를 훑는다. 스펙과 설계는 그때의 기록이라 대조하지 않는다
export function flowDocs(root: string): string[] {
  const features = join(root, "docs/features")
  if (!existsSync(features)) return []
  return readdirSync(features, { withFileTypes: true })
    .filter((area) => area.isDirectory())
    .flatMap((area) => readdirSync(join(features, area.name)).map((name) => `docs/features/${area.name}/${name}/flow.md`))
    .sort()
    .filter((doc) => existsSync(join(root, doc)))
}

export function targetDocs(root: string): string[] {
  const docs = ["README.md", "docs/contributing.md", "docs/flow.md", "docs/code-architecture.md", "docs/data-schema.md", ...flowDocs(root)]
  for (const name of readdirSync(join(root, "skills")).sort()) if (existsSync(join(root, "skills", name, "README.md"))) docs.push(`skills/${name}/README.md`)
  docs.push("extensions/work-board/README.md")
  return docs.filter((d) => existsSync(join(root, d)))
}

export async function collect(root: string): Promise<Drift[]> {
  const read = (p: string) => readFileSync(join(root, p), "utf8")
  const drifts: Drift[] = []
  const add = (doc: string, list: Omit<Drift, "doc">[]) => drifts.push(...list.map((d) => ({ doc, ...d })))

  add("README.md", checkSkillList(read("README.md"), JSON.parse(read(".claude-plugin/plugin.json")).skills))
  add("README.md", checkReadmeOutline(read("README.md")))
  add("README.md", checkLoopFigure(read("README.md"), read(LOOP_SVG)))
  add("extensions/work-board/README.md", checkBoardHotkeys(read("extensions/work-board/README.md"), boardHotkeys(read("extensions/work-board/hooks/register.js"))))
  add(EVENTS_DOC, checkEvents(read(EVENTS_DOC), eventSpecs(read("skills/orch/scripts/lib/coordinator/events.ts"))))

  const commands = await import(pathToFileURL(join(root, "skills/orch/scripts/lib/commands.ts")).href)
  const table: CommandTable = { groups: commands.GROUPS, resolve: commands.resolveNew }
  const components = componentDirs(root)
  for (const doc of targetDocs(root)) {
    const md = read(doc)
    add(doc, checkOrchCommands(md, table))
    add(
      doc,
      checkPaths(md, pathBases(doc, components), (p) => existsSync(join(root, p))),
    )
  }
  return drifts
}

const HERE = dirname(fileURLToPath(import.meta.url))

export async function main(
  argv: string[],
  stdout: (text: string) => void = (text) => process.stdout.write(text),
  stderr: (text: string) => void = (text) => process.stderr.write(text),
): Promise<number> {
  let root = resolve(HERE, "../../../..")
  let summary = false
  for (let i = 0; i < argv.length; i++) {
    if (argv[i] === "--root") root = resolve(argv[++i] ?? "")
    else if (argv[i] === "--summary") summary = true
    else {
      stderr(`check-drift: 모르는 옵션이다: ${argv[i]}\n`)
      return 2
    }
  }
  let drifts: Drift[]
  try {
    drifts = await collect(root)
  } catch (e) {
    stderr(`check-drift: ${(e as Error)?.message ?? String(e)}\n`)
    return 2
  }
  if (summary) {
    if (drifts.length) {
      const script = relative(root, fileURLToPath(import.meta.url))
      stdout(`DOCS-DRIFT ${drifts.length}건. node ${script} 로 목록을 보고 docs-refresh 스킬로 고친다\n`)
    }
  } else for (const d of drifts) stdout(`DOCS-DRIFT ${d.doc}:${d.line} ${d.message}\n`)
  return drifts.length ? 1 : 0
}

if (isMain(import.meta.url, import.meta.main)) {
  process.exitCode = await main(process.argv.slice(2))
}
