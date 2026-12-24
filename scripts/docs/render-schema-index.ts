#!/usr/bin/env node
// 저장 파일 형식의 정의(*.schema.ts)를 모아 docs/data-schema.md 의 목차를 만든다.
//
// 왜 필요한가:
//   형식의 원본은 그 파일을 쓰는 코드 옆의 `<이름>.schema.ts` 하나다. 문서에는 어디에 무엇이 있는지만 두어, 필드를 고칠 때 문서를 함께 고치지 않게 한다.
//
// 읽는 것: skills/, export-only-skills/, extensions/, modules/ 아래 모든 *.schema.ts 의 STORED({ path, summary, cleanup }).
// 쓰는 것: docs/data-schema.md 의 시작 표시(START)와 끝 표시(END) 사이. 폴더(TITLES)마다 제목과 표를 두고, 경로 순서로 한 줄에 경로, 담는 것 한 문장, schema 파일 링크를 적는다.
//   옮긴 형식이 없는 폴더도 제목과 한 줄을 둔다. 여러 PR 이 서로 다른 폴더의 형식을 함께 옮길 때 같은 줄을 고치지 않게 하려는 것이다.
//
// 사용: node scripts/docs/render-schema-index.ts [--check]
//   --check  쓰지 않고 지금 목차가 schema 파일과 같은지만 본다
// 출력: 목차를 고쳤으면 문서의 저장소 상대 경로 한 줄. 이미 같으면 아무것도 내지 않는다. 오류는 고칠 파일과 함께 stderr 에 낸다.
// 종료 코드: 0 목차가 같거나 고쳤다, 1 --check 에서 목차가 다르거나 STORED 가 규칙에 어긋난다, 2 사용법 오류거나 문서에 시작과 끝 표시가 한 쌍 없다

import { globSync, readFileSync, writeFileSync } from "node:fs"
import { basename, join } from "node:path"
import { pathToFileURL } from "node:url"
import { isMain } from "../../modules/kit/is-main.ts"
import type { StateFolder } from "../../skills/orch/scripts/lib/state-folders.ts"

const ROOT = join(import.meta.dirname, "..", "..")
const USAGE = "usage: render-schema-index.ts [-h] [--check]"
export const COMMAND = "node scripts/docs/render-schema-index.ts"
export const DOC = "docs/data-schema.md"
export const START = `<!-- stored-schemas:start ${COMMAND} 가 만든다. 직접 고치지 않는다 -->`
export const END = "<!-- stored-schemas:end -->"

// 상태 폴더(skills/orch/scripts/lib/state-folders.ts 의 STATE_FOLDERS)가 맡는 일. 폴더를 더하면 타입 검사가 여기에 적게 한다
const FOLDER_ROLES: Record<StateFolder, string> = {
  loop: "상주 루프와 코디네이터 터미널",
  workers: "worker 띄우기와 이어 띄우기",
  merge: "머지 큐와 PR 추적",
  notices: "이미 알린 것의 표시",
  board: "보드, 요청, 인계",
  notes: "밤사이 기록과 지식 후보",
  records: "지우지 않는 이력과 통계",
  gh: "GitHub 조회 캐시와 호출 기록",
}
const EMPTY = "아직 옮긴 형식이 없다."

const MACHINE = "`~/.cache/orch/` 머신 폴더"
const OTHER = "그 밖의 파일"

const folderTitle = (folder: StateFolder): string => `\`${folder}/\` ${FOLDER_ROLES[folder]}`
const isFolder = (name: string): name is StateFolder => Object.hasOwn(FOLDER_ROLES, name)
// 목차에 늘 두는 절의 제목. 이 순서로 낸다
const TITLES: readonly string[] = [...Object.keys(FOLDER_ROLES).filter(isFolder).map(folderTitle), MACHINE, OTHER]

// 그 경로를 담을 절의 제목. 아는 폴더가 아니면 「그 밖의 파일」 이라 목차에서 빠지지 않는다
function titleOf(path: string): string {
  const [root, folder] = path.split("/")
  if (root === "store" && isFolder(folder)) return folderTitle(folder)
  return path.startsWith("~/.cache/orch/") ? MACHINE : OTHER
}

// file 은 저장소 상대 경로, stored 는 그 파일이 내보낸 값 그대로다. 꼴은 schemaProblems 가 본다
export type Schema = { file: string; stored: unknown }
export type Stored = { path: string; summary: string; cleanup: string }

export function schemaFiles(root: string): string[] {
  return globSync("{skills,export-only-skills,extensions,modules}/**/*.schema.ts", { cwd: root, exclude: (name) => basename(name) === "node_modules" }).sort()
}

export async function loadSchemas(root: string): Promise<Schema[]> {
  const out: Schema[] = []
  for (const file of schemaFiles(root)) {
    const module = (await import(pathToFileURL(join(root, file)).href)) as { STORED?: unknown }
    out.push({ file, stored: module.STORED })
  }
  return out
}

// 문장이 끝나는 자리. `loop.json` 처럼 글자가 바로 이어지는 점은 세지 않는다
const SENTENCE_END = /[.!?](?=\s|$)/g

// STORED 가 규칙에 어긋난 곳. 한 줄이 `<파일>: <고칠 것>` 이다
export function schemaProblems(schemas: readonly Schema[]): string[] {
  const out: string[] = []
  const owner = new Map<string, string>()
  for (const { file, stored } of schemas) {
    const row = (typeof stored === "object" && stored !== null ? stored : {}) as Partial<Record<keyof Stored, unknown>>
    for (const key of ["path", "summary", "cleanup"] as const) {
      const value = row[key]
      if (typeof value !== "string" || value.trim() === "") out.push(`${file}: STORED.${key} 를 채운다`)
    }
    if (typeof row.summary === "string" && row.summary.trim() !== "") {
      const ends = row.summary.match(SENTENCE_END)?.length ?? 0
      if (ends !== 1 || !/[.!?]$/.test(row.summary) || row.summary.includes("\n")) {
        out.push(`${file}: STORED.summary 를 마침표로 끝나는 한 문장으로 쓴다. 자세한 설명은 타입 옆 주석에 둔다`)
      }
    }
    if (typeof row.path !== "string" || row.path.trim() === "") continue
    const first = owner.get(row.path)
    if (first) out.push(`${file}: ${row.path} 는 ${first} 가 이미 정의한다. 정의를 한 파일로 합친다`)
    else owner.set(row.path, file)
  }
  return out
}

const cell = (text: string): string => text.replaceAll("|", "\\|")

// 시작 표시부터 끝 표시까지의 글. schemaProblems 가 비어 있는 목록만 받는다
export function renderIndex(schemas: readonly Schema[]): string {
  const all = schemas.map(({ file, stored }) => ({ file, ...(stored as Stored) })).sort((a, b) => (a.path < b.path ? -1 : 1))
  const sections = TITLES.flatMap((title) => {
    const rows = all.filter(({ path }) => titleOf(path) === title).map(({ file, path, summary }) => `| \`${cell(path)}\` | ${cell(summary)} | [\`${basename(file)}\`](../${file}) |`)
    return [`### ${title}`, "", ...(rows.length ? ["| 경로 | 담는 것 | 형식 |", "| --- | --- | --- |", ...rows] : [EMPTY]), ""]
  })
  return [START, "", ...sections, END].join("\n")
}

// 문서의 목차 자리를 index 로 바꾼 글. 표시가 한 쌍이 아니면 null 이다
export function replaceIndex(doc: string, index: string): string | null {
  const starts = doc.split(START)
  if (starts.length !== 2) return null
  const ends = starts[1].split(END)
  if (ends.length !== 2 || starts[0].includes(END)) return null
  return `${starts[0]}${index}${ends[1]}`
}

export async function main(
  argv: string[],
  root: string = ROOT,
  stdout: (text: string) => void = (text) => process.stdout.write(text),
  stderr: (text: string) => void = (text) => process.stderr.write(text),
): Promise<number> {
  const fail = (code: number, ...lines: string[]): number => {
    for (const line of lines) stderr(`render-schema-index: ${line}\n`)
    return code
  }
  if (argv.length === 1 && (argv[0] === "-h" || argv[0] === "--help")) {
    stdout(`${USAGE}\n\n저장 파일 형식의 정의(*.schema.ts)를 모아 ${DOC} 의 목차를 만든다. 자세한 것은 이 파일의 머리 주석에 있다.\n`)
    return 0
  }
  const check = argv.length === 1 && argv[0] === "--check"
  if (argv.length && !check) return fail(2, `모르는 인자다: ${argv.join(" ")}`, USAGE)
  const schemas = await loadSchemas(root)
  const problems = schemaProblems(schemas)
  if (problems.length) return fail(1, ...problems)
  const file = join(root, DOC)
  const before = readFileSync(file, "utf8")
  const after = replaceIndex(before, renderIndex(schemas))
  if (after === null) return fail(2, `${DOC} 에 목차의 시작 표시와 끝 표시를 한 쌍 둔다`, START, END)
  if (after === before) return 0
  if (check) return fail(1, `${DOC} 의 목차가 schema 파일과 다르다. ${COMMAND} 를 돌리고 바뀐 문서를 함께 커밋한다`)
  writeFileSync(file, after)
  stdout(`${DOC}\n`)
  return 0
}

if (isMain(import.meta.url, import.meta.main)) process.exitCode = await main(process.argv.slice(2))
