#!/usr/bin/env node
// `survey_system.ts --trash-json-out` 목록에 있는 `~/.Trash` 맨 위 항목만 지운다. 기본은 dry-run 이다.
//
// 사용법:
//   delete_trash.ts TRASH_JSON [--apply]
//
// TRASH_JSON 은 `survey_system.ts --trash-json-out FILE` 이 쓴 파일이고, `-` 이면 표준 입력을 읽는다.
// 사용자가 승인한 것은 조사 때 본 항목이다. 승인 뒤에 휴지통에 들어온 항목은 목록에 없으므로 건드리지 않고 개수만 보인다.
// 지우기 직전에 항목마다 다시 확인하고, 하나라도 다르면 남기고 이유를 낸다.
//   1. 목록의 기준 폴더가 이 맥의 `~/.Trash` 이고, 항목 이름이 그 폴더 바로 아래를 가리킨다(`/` 나 `..` 가 든 이름은 거부)
//   2. 항목이 아직 있다(없으면 이미 비워진 것이라 건너뛴다. 권한 등으로 읽지 못하면 `확인하지 못함` 으로 남긴다)
//   3. 항목의 dev, ino, 수정 시각, 생성 시각이 조사 때와 같다(같은 이름과 수정 시각을 가진 다른 항목이 다시 들어왔어도 남긴다)
// --apply 가 없으면 아무것도 바꾸지 않고 무엇을 할지만 보인다.
//
// 종료 코드: 0 실패 없음, 1 실패나 있는지 확인하지 못한 항목이 하나라도 있음, 2 입력 오류.

import { readdirSync, rmSync } from "node:fs"
import { readArgs, type Entry } from "./cli.ts"
import { isMain, readInput, rjust, rstrip, write } from "./io.ts"
import { pyStrCompare } from "./kit/py.ts"
import { abspath, basename, dirname, expanduser, loadJson, osErrorMessage, osJoin } from "./pylike.ts"
import { entryId, humanKb, type Unread } from "./survey_system.ts"

const USAGE = `usage: delete_trash.ts [-h] [--apply] trash_json
`

// argparse 가 만든 도움말(80칸)과 같다. 옵션 이름 대신 파일 이름이 .ts 다
const HELP = `${USAGE}
\`survey_system.ts --trash-json-out\` 목록에 있는 ~/.Trash 맨 위 항목만 지운다. 기본은 dry-run 이다.

positional arguments:
  trash_json

options:
  -h, --help  show this help message and exit
  --apply
`

const ENTRY: Entry = {
  prog: "delete_trash.ts",
  usage: USAGE,
  help: HELP,
  spec: { options: [{ name: "apply", value: false }], positionals: [{ name: "trash_json", nargs: 1 }] },
}

type Json = Record<string, any>
type Result = { name: string; status: string; detail: string; size_bytes: number; unread?: true }

const result = (item: Json, status: string, detail = ""): Result => ({ name: item.name, status, detail, size_bytes: item.size_bytes || 0 })

// 목록의 기준 폴더가 이 맥의 ~/.Trash 가 아니면 이유 문장, 맞으면 null
export function checkBase(base: string): string | null {
  if (basename(base) !== ".Trash") return "기준 폴더가 .Trash 가 아니다"
  if (abspath(base) !== abspath(expanduser("~/.Trash"))) return "기준 폴더가 이 맥의 ~/.Trash 가 아니다"
  return null
}

// 지우기 직전 재확인. 문제가 있으면 이유 문장, 항목이 있는지 확인하지 못했으면 Unread, 없으면 null
export function recheck(item: Json, base: string): string | Unread | null {
  const name: string = item.name
  if (name === "" || name === "." || name === ".." || name.includes("/") || name.includes("\0")) return "항목 이름이 휴지통 바로 아래를 가리키지 않는다"
  const path = osJoin(base, name)
  if (dirname(abspath(path)) !== abspath(base)) return "휴지통 바로 아래가 아니다"
  const id = entryId(path)
  if (id === null) return "이미 없다"
  if ("unread" in id) return id
  if (id.dev !== item.dev || id.ino !== item.ino) return "조사 때와 다른 항목이다(같은 이름으로 다른 항목이 들어왔다)"
  if (id.mtime_ms !== item.mtime_ms || id.birthtime_ns !== item.birthtime_ns) return "조사 뒤 항목이 바뀌었다(수정 시각이나 생성 시각이 다르다)"
  return null
}

export type Remover = (path: string) => void

// 폴더 안의 링크는 따라가지 않고 링크만 지운다
const rmtree: Remover = (path) => rmSync(path, { recursive: true })

// 항목 하나를 처리한다. status: 삭제, 삭제 예정, 유지, 실패
export function processItem(item: Json, base: string, apply: boolean, remove: Remover = rmtree): Result {
  const why = recheck(item, base)
  if (typeof why === "string") return result(item, "유지", why)
  if (why) return { ...result(item, "유지", `확인하지 못함: ${why.unread}`), unread: true }
  if (!apply) return result(item, "삭제 예정")
  try {
    remove(osJoin(base, item.name))
  } catch (error) {
    return result(item, "실패", osErrorMessage(error, item.name))
  }
  return result(item, "삭제")
}

export function main(argv: string[]): number {
  const args = readArgs(argv, ENTRY)
  if (typeof args === "number") return args
  const apply = args.options.apply === true
  let base: string
  let items: Json[]
  try {
    const data = loadJson(readInput(args.positionals.trash_json as string)) as Json
    if (data === null || typeof data !== "object" || Array.isArray(data)) throw new Error("survey_system.ts --trash-json-out 형식이 아니다")
    base = data.base
    items = data.items
    // 삭제 전에 모든 항목을 검사한다. 하나라도 틀리면 아무것도 지우지 않고 입력 오류로 끝낸다
    const finite = (v: unknown) => typeof v === "number" && Number.isFinite(v)
    if (
      typeof base !== "string" ||
      !Array.isArray(items) ||
      items.some(
        (i) =>
          i === null ||
          typeof i !== "object" ||
          typeof i.name !== "string" ||
          typeof i.dev !== "string" ||
          typeof i.ino !== "string" ||
          !finite(i.mtime_ms) ||
          typeof i.birthtime_ns !== "string" ||
          (i.size_bytes !== undefined && i.size_bytes !== null && !finite(i.size_bytes)),
      )
    ) {
      throw new Error("survey_system.ts --trash-json-out 형식이 아니다")
    }
    const bad = checkBase(base)
    if (bad) throw new Error(bad)
  } catch (error) {
    write(2, `입력을 읽을 수 없다: ${(error as Error).message}\n`)
    return 2
  }

  write(1, apply ? "## 실행\n" : "## dry-run (변경 없음, 실제 삭제는 --apply)\n")
  write(1, `기준: 조사 때 본 ${items.length}개 항목만 지운다. 목록에 없는 항목은 건드리지 않는다\n`)
  const results = items.map((i) => processItem(i, base, apply))
  for (const r of results) write(1, `${rstrip(`[${r.status}] ${rjust(humanKb(r.size_bytes / 1024), 6)}  ${osJoin(base, r.name)}  ${r.detail}`)}\n`)
  const counts = new Map<string, [number, number]>()
  for (const r of results) {
    const slot = counts.get(r.status) ?? [0, 0]
    slot[0] += 1
    slot[1] += r.size_bytes
    counts.set(r.status, slot)
  }
  write(1, "\n## 합계\n")
  for (const key of [...counts.keys()].sort(pyStrCompare)) {
    const [count, size] = counts.get(key)!
    write(1, `${rjust(String(count), 4)}개 ${rjust(humanKb(size / 1024), 6)}  ${key}\n`)
  }
  // 조사 뒤 새로 들어온 항목은 목록에 없으므로 지우지 않았다. 개수만 알린다
  try {
    const listed = new Set(items.map((i) => i.name))
    const extra = readdirSync(base).filter((n) => !listed.has(n)).length
    write(1, `목록에 없어 건드리지 않은 항목 ${extra}개 (조사 뒤 휴지통에 들어온 항목)\n`)
  } catch {
    write(1, "휴지통을 다시 읽지 못해 목록에 없는 항목 수는 알 수 없다\n")
  }
  return counts.get("실패") || results.some((r) => r.unread) ? 1 : 0
}

if (isMain(import.meta.url, import.meta.main)) process.exitCode = main(process.argv.slice(2))
