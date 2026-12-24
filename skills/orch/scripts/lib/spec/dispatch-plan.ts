import { existsSync, readdirSync, readFileSync, statSync } from "node:fs"
import { homedir } from "node:os"
import { basename, dirname, isAbsolute, join } from "node:path"
import { cellsOf, sections } from "../../../../../modules/kit/markdown-tables.ts"
import { isFile } from "../fs.ts"
import { git } from "../git.ts"
import { outsideFences } from "./common-rules.ts"
import { readSpecFrontmatter, type FrontmatterRead } from "./spec-frontmatter.ts"

export type LoopSource = { ref: string } | { root: string }

const TICK = /`([^`]+)`/g
const ticks = (line: string): string[] => [...line.matchAll(TICK)].map((m) => m[1])
const splitLines = (text: string): string[] => text.split(/\r?\n/)
const removePrefix = (text: string, prefix: string): string => (text.startsWith(prefix) ? text.slice(prefix.length) : text)

function field(line: string, name: string): string | null {
  let stripped = removePrefix(removePrefix(line.trim(), "- "), "* ").trim()
  stripped = stripped.replace(/^\*\*([^*]+?)\*\*/, "$1")
  if (!stripped.startsWith(`${name}:`)) return null
  return stripped.slice(name.length + 1)
}

export function ownedPaths(lines: string[], document: FrontmatterRead): [string, number][] {
  const owned: [string, number][] = []
  if (document.format === "frontmatter") {
    document.meta.paths?.forEach((glob, index) => owned.push([glob, document.line(["paths", index])]))
  } else if (document.format === "legacy")
    outsideFences(lines).forEach((line, index) => {
      const rest = field(line, "담당")
      if (rest !== null) for (const glob of ticks(rest.replace(/!?\[[^\]\n]*\]\([^)]+\)/g, ""))) owned.push([glob, index + 1])
    })
  return owned
}

const PLAN_REF = /(?:^|\/)(?:tasks|data\/[^/]+\/plan)\/[^/]+(?:\/(?:phase[^/]*\.md|index\.json|verification-plan\.md))?\/?$/
const DESIGN_REF = /(?:^|\/)(?:technical-)?design\.md$/
const PHASE_FILE = /^phase[^/]*\.md$/

// 계획은 아직 커밋하지 않았을 수 있어 현재 작업 경로를 먼저 본다. 기준 브랜치에만 있는 계획도 읽는다.
export function phasePaths(repoRoot: string, source: LoopSource, target: string): string[] {
  const leaf = basename(target)
  if (PHASE_FILE.test(leaf)) return [target]
  const dir = /^(?:index\.json|verification-plan\.md)$/.test(leaf) ? dirname(target) : target.replace(/\/$/, "")
  const disk = documentDiskPath(repoRoot, source, dir)
  if (existsSync(disk) && statSync(disk).isDirectory()) {
    const local = readdirSync(disk)
      .filter((name) => PHASE_FILE.test(name))
      .map((name) => join(dir, name))
    if (local.length > 0) return local
  }
  if (isAbsolute(dir) || dir.startsWith("~/") || "root" in source) return []
  const rel = removePrefix(dir, "./")
  const files = git(repoRoot, ["ls-tree", "-r", "--name-only", "-z", source.ref, "--", rel]).stdout.split("\0")
  return files.filter((file) => dirname(file) === rel && PHASE_FILE.test(basename(file)))
}

export function documentDiskPath(repoRoot: string, source: LoopSource, target: string): string {
  if (target.startsWith("~/")) return join(homedir(), target.slice(2))
  return isAbsolute(target) ? target : join("root" in source ? source.root : repoRoot, target)
}

export function readDispatchDocument(repoRoot: string, source: LoopSource, target: string): string | null {
  const disk = documentDiskPath(repoRoot, source, target)
  if (isFile(disk)) return readFileSync(disk, "utf8")
  if (isAbsolute(target) || target.startsWith("~/") || "root" in source) return null
  const found = git(repoRoot, ["show", `${source.ref}:${removePrefix(target, "./")}`])
  return found.code === 0 ? found.stdout : null
}

export function dispatchReferences(body: string, offset: number): { plans: Map<string, number>; designs: Map<string, number> } {
  const plans = new Map<string, number>()
  const designs = new Map<string, number>()
  for (const [index, line] of outsideFences(splitLines(body)).entries()) {
    const words = [...ticks(line), ...line.replace(TICK, "").split(/[\s()[\]"',;]+/)]
    for (const word of words) {
      const path = word.trim().replace(/[.:]+$/, "")
      if (/[<>$*{}]|:\/\//.test(path)) continue
      const refs = PLAN_REF.test(path) ? plans : DESIGN_REF.test(path) ? designs : null
      if (refs && !refs.has(path)) refs.set(path, offset + index + 1)
    }
  }

  return { plans, designs }
}

// 변경 파일 표의 첫 칸 판독은 plan 의 verify_task.ts manifest 와 같다. 백틱 경로가 하나면 설명이 붙어도 읽고,
// 표 머리와 구분 행이 아닌데 첫 칸의 백틱 경로가 하나가 아니면 unread 에 넣는다
const TABLE_RULE = /^\s*\|[\s:|-]*-[\s:|-]*$/

// 한 백틱에 적은 경로들(`a.ts, b.ts`, `a.ts -> b.ts`). 하나로 읽으면 첫 경로만 담당과 대조된다. 중괄호 묶음(`{a,b}.ts`)의 쉼표는 경로의 일부다
function cellPaths(value: string): string[] {
  let depth = 0
  const marked = value.replace(/[{}]|,|->|→/g, (mark) => {
    if (mark === "{") depth += 1
    else if (mark === "}") depth -= 1
    else if (depth <= 0) return "\n"
    return mark
  })
  return marked
    .split("\n")
    .map((path) => removePrefix(path.trim(), "./"))
    .filter(Boolean)
}

export function changeRows(doc: string): { paths: string[]; unread: string[] } {
  const paths: string[] = []
  const unread: string[] = []
  const parts = sections(doc)
  const files = parts.get("변경 파일") ?? parts.get("Critical Files") ?? ""
  const rows = splitLines(files)
  for (const [index, row] of rows.entries()) {
    if (!row.trimStart().startsWith("|") || TABLE_RULE.test(row) || TABLE_RULE.test(rows[index + 1] ?? "")) continue
    const found = [...(cellsOf(row)[0] ?? "").matchAll(TICK)]
    if (found.length === 1) paths.push(...cellPaths(found[0][1]))
    else unread.push(row.trim())
  }
  return { paths, unread }
}

export function changeFiles(doc: string): string[] {
  return changeRows(doc).paths
}

export function planReferences(text: string): Map<string, number> {
  const doc = readSpecFrontmatter(text)
  return dispatchReferences(doc.format === "frontmatter" ? doc.body : text, 0).plans
}

export function planDirectory(target: string): string {
  return /^(?:index\.json|verification-plan\.md|phase[^/]*\.md)$/.test(basename(target)) ? dirname(target) : target.replace(/\/$/, "")
}
