#!/usr/bin/env node
// SKILL.md 가 `~/.claude/references/skill-structure.md` 의 세 층(목표, 워크플로우 개요, 단계별 절)을 따르는지 보고 경고만 낸다.
//
// 사용법: node check_skill_structure.ts [repo-root] [--scope <저장소 안 경로>]
//
// 대상은 감사 대상(target_files.ts) 가운데 SKILL.md 다. 같은 문장 검사는 범위와 관계없이 저장소의 모든 SKILL.md 와 비교한다.
// 프런트매터는 보지 않는다. 코드 블록(``` 나 ~~~ 로 감싼 곳) 안은 줄 길이와 같은 문장 검사에서 뺀다.
//
// 규칙
//     goal           본문 앞 5줄(빈 줄 제외) 안에 `**목표:` 가 없다
//     overview-late  첫 칸이 `단계` 인 개요 표의 머리가 본문 40줄 뒤에 있다
//     section        개요 표의 행마다 같은 번호와 이름의 `## N. 이름` 절이 하나씩 없다. 표에 없는 `## N.` 절도 알린다.
//                    표가 여럿이면 첫 표만 본다
//     step-list      개요 표 뒤에 표와 단계 수가 같은 `1.` 로 시작하는 번호 목록이 있다. 같은 단계를 두 번 적은 신호다
//     long-line      코드 블록과 표 밖의 한 줄이 200자(코드 포인트)를 넘는다
//     long-cell      표 칸 하나가 150자를 넘는다
//     verdict-codes  하이픈으로 이은 대문자 판정 코드(`GATE-OK` 꼴)가 코드 블록 밖에 10종 이상 있다. reference 로 옮길 신호다.
//                    기준값 근거: 2026-12-11 저장소 SKILL.md 실측에서 orch 31종, 나머지는 4종 이하였다
//     dup-sentence   30자 이상인 같은 문장(목록 기호, 굵게 표시, 공백 차이는 무시)이 다른 SKILL.md 에도 있다
//
// 출력은 경고마다 한 줄 `STRUCTURE-WARN <파일>:<줄> <규칙> <설명>` 이고 파일과 줄 순이다. 파일은 저장소 루트 기준 상대 경로다.
// 끝에 `스킬 구조 경고 N건 (SKILL.md M개)` 요약 줄을 낸다.
//
// 종료 코드: 0 검사를 마쳤다(경고가 있어도 0), 2 범위 인자 오류, 3 범위 안에 SKILL.md 가 없다.
// 지금은 손보지 않은 스킬이 많아 경고만 낸다. 실패로 올리는 것은 스킬을 고친 뒤 따로 정한다.

import { isMain, readTextReplace, write } from "./io.ts"
import { PY_SPACE, pyHead, pyLen, pySplitLines, pyStrip } from "../../../modules/kit/py.ts"
import { pathName, pyPath, pyResolve, relativeTo } from "./pylike.ts"
import { iterTargets, resolveScope, takeScope, ValueError } from "./target_files.ts"

export const GOAL_LINES = 5
export const OVERVIEW_LINES = 40
export const MAX_LINE = 200
export const MAX_CELL = 150
export const MAX_CODES = 10
export const MIN_SENTENCE = 30

export type Warning = { file: string; line: number; rule: string; message: string }

// 문서 한 줄. line 은 파일 기준 1부터 센 번호다
type Line = { line: number; text: string; code: boolean }

const FENCE = /^\s*(```|~~~)/
const HEADING = /^##\s+(\d+)\.\s+(.+?)\s*#*\s*$/
const LIST_ITEM = /^(\d+)\.\s/
const CODE_WORD = /(?<![A-Za-z0-9-])[A-Z][A-Z0-9]*(?:-[A-Z][A-Z0-9]*)+(?![A-Za-z0-9-])/g
const SPACES = new RegExp(`${PY_SPACE}+`, "g")

// 프런트매터를 뺀 본문 줄과 코드 블록 여부를 낸다
export function bodyLines(text: string): Line[] {
  const raw = pySplitLines(text)
  let start = 0
  if (raw.length && pyStrip(raw[0]) === "---") {
    const end = raw.findIndex((l, i) => i > 0 && pyStrip(l) === "---")
    start = end < 0 ? 0 : end + 1
  }
  const out: Line[] = []
  let fence: string | null = null
  for (let i = start; i < raw.length; i++) {
    const text = raw[i]
    const m = FENCE.exec(text)
    if (m) {
      if (fence === null) fence = m[1]
      else if (m[1] === fence) fence = null
      out.push({ line: i + 1, text, code: true })
      continue
    }
    out.push({ line: i + 1, text, code: fence !== null })
  }
  return out
}

const isTable = (l: Line) => !l.code && l.text.trimStart().startsWith("|")

// 표 한 줄을 칸으로 나눈다. 인라인 코드 안과 `\|` 의 세로줄은 칸 경계가 아니다
export function cells(row: string): string[] {
  const text = row.trim().replace(/^\|/, "").replace(/\|$/, "")
  const out: string[] = []
  let cur = ""
  let inCode = false
  for (let i = 0; i < text.length; i++) {
    const ch = text[i]
    if (ch === "\\" && text[i + 1] === "|") {
      cur += "\\|"
      i++
      continue
    }
    if (ch === "`") inCode = !inCode
    if (ch === "|" && !inCode) {
      out.push(cur.trim())
      cur = ""
      continue
    }
    cur += ch
  }
  out.push(cur.trim())
  return out
}

const isRule = (row: string) => cells(row).every((c) => /^:?-+:?$/.test(c))

type Overview = { header: Line; rows: { line: number; step: number; name: string }[]; end: number }

// 첫 칸이 `단계` 인 첫 표를 찾는다. end 는 표 마지막 줄의 본문 순번이다
export function findOverview(lines: Line[]): Overview | null {
  for (let i = 0; i < lines.length; i++) {
    if (!isTable(lines[i]) || cells(lines[i].text)[0] !== "단계") continue
    if (i > 0 && isTable(lines[i - 1])) continue
    const rows: Overview["rows"] = []
    let j = i + 1
    for (; j < lines.length && isTable(lines[j]); j++) {
      if (isRule(lines[j].text)) continue
      const [step, name] = cells(lines[j].text)
      if (/^\d+$/.test(step ?? "")) rows.push({ line: lines[j].line, step: Number(step), name: name ?? "" })
    }
    return { header: lines[i], rows, end: j - 1 }
  }
  return null
}

function checkGoal(file: string, lines: Line[]): Warning[] {
  const head = lines.filter((l) => pyStrip(l.text) !== "").slice(0, GOAL_LINES)
  if (head.some((l) => l.text.includes("**목표:"))) return []
  const line = head.length ? head[0].line : 1
  return [{ file, line, rule: "goal", message: `본문 앞 ${GOAL_LINES}줄 안에 \`**목표:\` 한 줄이 없다` }]
}

function checkOverview(file: string, lines: Line[], ov: Overview): Warning[] {
  const out: Warning[] = []
  const index = lines.indexOf(ov.header)
  if (index >= OVERVIEW_LINES) {
    out.push({ file, line: ov.header.line, rule: "overview-late", message: `개요 표가 본문 ${index + 1}째 줄에 있다. 앞 ${OVERVIEW_LINES}줄 안으로 옮긴다` })
  }

  const headings = lines
    .filter((l) => !l.code)
    .map((l) => ({ l, m: HEADING.exec(l.text) }))
    .filter((h) => h.m)
  if (!headings.length && ov.rows.length) {
    out.push({ file, line: ov.header.line, rule: "section", message: `개요 표의 ${ov.rows.length}단계에 맞는 \`## N. 이름\` 절이 하나도 없다` })
  } else {
    for (const row of ov.rows) {
      const same = headings.filter((h) => Number(h.m![1]) === row.step)
      if (!same.length) {
        out.push({ file, line: row.line, rule: "section", message: `${row.step}단계 "${row.name}" 에 맞는 \`## ${row.step}. ${row.name}\` 절이 없다` })
        continue
      }
      if (same.length > 1) out.push({ file, line: same[1].l.line, rule: "section", message: `\`## ${row.step}.\` 절이 ${same.length}개다` })
      const title = same[0].m![2]
      if (title !== row.name) out.push({ file, line: same[0].l.line, rule: "section", message: `절 이름 "${title}" 이 개요 표 ${row.step}단계 이름 "${row.name}" 과 다르다` })
    }
    const steps = new Set(ov.rows.map((r) => r.step))
    for (const h of headings) {
      if (!steps.has(Number(h.m![1]))) out.push({ file, line: h.l.line, rule: "section", message: `\`## ${h.m![1]}.\` 절에 맞는 개요 표 행이 없다` })
    }
  }

  // 개요 표 뒤의 번호 목록. 들여 쓴 줄과 빈 줄은 같은 목록의 이어진 줄로 본다
  if (ov.rows.length >= 2) {
    for (let i = ov.end + 1; i < lines.length; i++) {
      const l = lines[i]
      if (l.code || !/^1\.\s/.test(l.text)) continue
      let count = 1
      let j = i + 1
      for (; j < lines.length; j++) {
        const t = lines[j].text
        if (lines[j].code && !/^\s/.test(t)) break
        const m = LIST_ITEM.exec(t)
        if (m) {
          if (Number(m[1]) !== count + 1) break
          count++
          continue
        }
        if (pyStrip(t) === "" || /^\s/.test(t)) continue
        break
      }
      if (count === ov.rows.length) {
        out.push({ file, line: l.line, rule: "step-list", message: `개요 표와 같은 ${count}개 번호 목록이 있다. 같은 단계를 두 번 적었으면 \`## N. 이름\` 절로 옮긴다` })
      }
      i = j - 1
    }
  }
  return out
}

function checkLengths(file: string, lines: Line[]): Warning[] {
  const out: Warning[] = []
  for (const l of lines) {
    if (l.code) continue
    if (isTable(l)) {
      cells(l.text).forEach((c, k) => {
        if (pyLen(c) > MAX_CELL) out.push({ file, line: l.line, rule: "long-cell", message: `${k + 1}번째 칸이 ${pyLen(c)}자다(기준 ${MAX_CELL}자)` })
      })
      continue
    }
    const n = pyLen(l.text.trimEnd())
    if (n > MAX_LINE) out.push({ file, line: l.line, rule: "long-line", message: `한 줄이 ${n}자다(기준 ${MAX_LINE}자)` })
  }
  return out
}

function checkCodes(file: string, lines: Line[]): Warning[] {
  const found = new Map<string, number>()
  for (const l of lines) {
    if (l.code) continue
    for (const m of l.text.matchAll(CODE_WORD)) if (!found.has(m[0])) found.set(m[0], l.line)
  }
  if (found.size < MAX_CODES) return []
  const first = Math.min(...found.values())
  const sample = [...found.keys()].slice(0, 3).join(", ")
  return [{ file, line: first, rule: "verdict-codes", message: `대문자 판정 코드가 ${found.size}종이다(기준 ${MAX_CODES}종, 예: ${sample}). 코드별 대응은 reference 로 옮긴다` }]
}

// 같은 문장 비교용으로 줄을 정규화한다. 표, 제목, 코드, 짧은 줄은 null 이다
export function sentenceKey(l: Line): string | null {
  if (l.code || isTable(l) || l.text.startsWith("#")) return null
  const s = pyStrip(l.text)
    .replace(/^(?:[-*>]|\d+\.)\s+/, "")
    .replaceAll("**", "")
    .replace(SPACES, " ")
    .trim()
  return pyLen(s) >= MIN_SENTENCE ? s : null
}

function checkDuplicates(scoped: Map<string, Line[]>, all: Map<string, Line[]>): Warning[] {
  const where = new Map<string, Map<string, number>>()
  for (const [file, lines] of all) {
    for (const l of lines) {
      const key = sentenceKey(l)
      if (key === null) continue
      if (!where.has(key)) where.set(key, new Map())
      const files = where.get(key)!
      if (!files.has(file)) files.set(file, l.line)
    }
  }
  const out: Warning[] = []
  for (const [file, lines] of scoped) {
    const seen = new Set<string>()
    for (const l of lines) {
      const key = sentenceKey(l)
      if (key === null || seen.has(key)) continue
      seen.add(key)
      const others = [...where.get(key)!.entries()].filter(([f]) => f !== file)
      if (!others.length) continue
      const list = others.map(([f, n]) => `${f}:${n}`).join(", ")
      out.push({ file, line: l.line, rule: "dup-sentence", message: `같은 문장이 ${list} 에도 있다: "${pyHead(key, 40)}"` })
    }
  }
  return out
}

// 한 파일의 경고. 같은 문장 검사는 여러 파일이 필요해 따로 돈다
export function checkFile(file: string, text: string): Warning[] {
  const lines = bodyLines(text)
  const ov = findOverview(lines)
  return [...checkGoal(file, lines), ...(ov ? checkOverview(file, lines, ov) : []), ...checkLengths(file, lines), ...checkCodes(file, lines)]
}

export function checkAll(scoped: Map<string, string>, all: Map<string, string>): Warning[] {
  const parse = (m: Map<string, string>) => new Map([...m].map(([f, t]) => [f, bodyLines(t)] as [string, Line[]]))
  const warnings = [...[...scoped].flatMap(([f, t]) => checkFile(f, t)), ...checkDuplicates(parse(scoped), parse(all))]
  return warnings.sort((a, b) => (a.file === b.file ? a.line - b.line : a.file < b.file ? -1 : 1))
}

function skillFiles(root: string, scope: string | null): Map<string, string> {
  const out = new Map<string, string>()
  for (const p of iterTargets(root, false, scope)) {
    if (pathName(p) === "SKILL.md") out.set(relativeTo(p, root), readTextReplace(p))
  }
  return out
}

export function main(argv: string[]): number {
  let root: string
  let scope: string | null
  try {
    const [rest, scopeArg] = takeScope(argv)
    root = pyResolve(pyPath(rest.length ? rest[0] : "."))
    scope = resolveScope(root, scopeArg)
  } catch (error) {
    if (!(error instanceof ValueError)) throw error
    write(2, `${error.message}\n`)
    return 2
  }
  const scoped = skillFiles(root, scope)
  if (!scoped.size) {
    write(2, "범위 안에 SKILL.md 가 없다. 스킬 구조 검사를 건너뛴다\n")
    return 3
  }
  const all = scope === null ? scoped : skillFiles(root, null)
  const warnings = checkAll(scoped, all)
  let out = ""
  for (const w of warnings) out += `STRUCTURE-WARN ${w.file}:${w.line} ${w.rule} ${w.message}\n`
  out += `스킬 구조 경고 ${warnings.length}건 (SKILL.md ${scoped.size}개)\n`
  write(1, out)
  return 0
}

if (isMain(import.meta.url, import.meta.main)) process.exitCode = main(process.argv.slice(2))
