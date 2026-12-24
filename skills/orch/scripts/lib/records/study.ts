// 공부 후보 파일(<orch 루트>/study/<slug>.md)을 읽고 쓴다. 순서와 상태의 뜻은 lib/help/records.ts 의 도움말이 소유한다.
//
// 파일 형식과 상태 칸은 study.schema.ts 가 정의한다. 폴더 바로 아래의 `.md` 가운데 README.md 와 옛 표 파일(LEGACY_FILE)은 후보가 아니다.
//
// 같은 후보:
//     slug 가 같거나, 주제를 NFC 로 맞추고 빈칸을 하나로 줄이고 소문자로 바꾼 값이 같으면 같은 후보다.
//
// 상태 전이:
//     열린 후보는 `후보` 와 `리뷰함` 이다. 아직 글을 쓰지도 빼지도 않았다. `리뷰함` 은 사용자가 공부하겠다고 고른 후보다.
//     바꿀 수 있는 것은 후보 → 리뷰함, 후보 → 뺌, 리뷰함 → 글 씀, 리뷰함 → 뺌 이다.
//
// 옛 표 파일:
//     5.16.0 전에는 `candidates.md` 한 파일의 표 한 줄이 후보 하나였다. 표 머리는 LEGACY_COLUMNS 다.
//     읽기는 옮기기(study-candidates.ts migrate)만 한다. 칸 안의 `|` 는 `\|` 로 쓰였다.

import { readdirSync, readFileSync, statSync } from "node:fs"
import { join } from "node:path"
import { FIELDS, parse, type Candidate, type Field, type Status } from "./study.schema.ts"

export { FIELDS, parse, STATUSES, statusOf, type Candidate, type Field, type Status } from "./study.schema.ts"

export const SLUG = /^[a-z0-9]+(?:-[a-z0-9]+)*$/
export const SLUG_MAX = 80
export const LEGACY_FILE = "candidates.md"
export const LEGACY_COLUMNS = ["주제", "질문", "생긴 곳", "참고", "상태"] as const

export const OPEN: ReadonlySet<Status> = new Set<Status>(["후보", "리뷰함"])
export const NEXT: Readonly<Record<Status, readonly Status[]>> = {
  후보: ["리뷰함", "뺌"],
  리뷰함: ["글 씀", "뺌"],
  뺌: [],
  "글 씀": [],
}

// 같은 주제 판정은 지식 후보와 함께 쓰려고 core 로 옮겼다
export { sameTopic } from "../../core/topic.ts"

export function validSlug(slug: string): boolean {
  return slug.length <= SLUG_MAX && SLUG.test(slug)
}

// 사용자 글을 머리 한 줄에 담는다. 줄바꿈은 빈칸으로 바꾼다
export function oneLine(value: string): string {
  return value.replace(/\r?\n|\r/g, " ").trim()
}

export function render(values: Record<Field, string>, body = ""): string {
  const head = FIELDS.map((field) => `${field}: ${values[field]}`.trimEnd())
  const rest = body.trim() === "" ? [] : ["", body.trimEnd()]
  return ["---", ...head, "---", ...rest, ""].join("\n")
}

// 칸 하나를 바꾼 글. 칸이 없으면 머리 끝에 더한다
export function withField(candidate: Candidate, field: Field, value: string): string {
  const lines = [...candidate.lines]
  const line = `${field}: ${value}`
  const at = candidate.at[field]
  if (at === undefined) lines.splice(candidate.end, 0, line)
  else lines[at] = line
  return lines.join("\n")
}

export type Scan = {
  candidates: Candidate[]
  // 파일이나 머리를 읽지 못한 `.md`
  broken: string[]
  // 옛 표 파일. 없으면 null
  legacy: string | null
}

// 폴더가 없으면 빈 결과다
export function scan(dir: string): Scan {
  const out: Scan = { candidates: [], broken: [], legacy: null }
  let names: string[]
  try {
    names = readdirSync(dir).sort()
  } catch {
    return out
  }
  for (const name of names) {
    if (!name.endsWith(".md") || name === "README.md") continue
    const file = join(dir, name)
    try {
      if (!statSync(file).isFile()) continue
    } catch {
      continue
    }
    if (name === LEGACY_FILE) {
      out.legacy = file
      continue
    }
    let text: string
    try {
      text = readFileSync(file, "utf8")
    } catch {
      // 파일 하나를 읽지 못해도 나머지 후보는 읽는다
      out.broken.push(file)
      continue
    }
    const found = parse(text, file, name.slice(0, -3))
    if (found && found.values["주제"]) out.candidates.push(found)
    else out.broken.push(file)
  }
  return out
}

export function isOpen(candidate: Candidate): boolean {
  return candidate.status !== null && OPEN.has(candidate.status)
}

// 로컬 시간대의 YYYY-MM-DD
export function localDate(date: Date = new Date()): string {
  const pad = (n: number) => String(n).padStart(2, "0")
  return `${date.getFullYear()}-${pad(date.getMonth() + 1)}-${pad(date.getDate())}`
}

// --- 옛 표 파일 ---

export type LegacyRow = { index: number; cells: string[] }

export function splitRow(line: string): string[] {
  let body = line.trim()
  if (body.startsWith("|")) body = body.slice(1)
  if (body.endsWith("|") && !body.endsWith("\\|")) body = body.slice(0, -1)
  return body.split(/(?<!\\)\|/).map((cell) => cell.trim().replace(/\\\|/g, "|"))
}

// 표 머리가 LEGACY_COLUMNS 인 첫 표의 행. 표가 없으면 null 이다
export function parseLegacy(text: string): LegacyRow[] | null {
  const lines = text.split(/\r?\n/)
  const head = lines.findIndex((line) => {
    if (!line.trim().startsWith("|")) return false
    const cells = splitRow(line)
    return cells.length === LEGACY_COLUMNS.length && cells.every((cell, i) => cell === LEGACY_COLUMNS[i])
  })
  if (head < 0 || head + 1 >= lines.length || !lines[head + 1].trim().startsWith("|")) return null
  const rows: LegacyRow[] = []
  for (let i = head + 2; i < lines.length && lines[i].trim().startsWith("|"); i++) {
    const cells = splitRow(lines[i])
    while (cells.length < LEGACY_COLUMNS.length) cells.push("")
    rows.push({ index: rows.length + 1, cells })
  }
  return rows
}
