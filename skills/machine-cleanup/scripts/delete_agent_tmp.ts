#!/usr/bin/env node
// `survey_agent_tmp.ts --json-out` 목록에 있는 Claude Code 임시 세션 폴더만 지운다. 기본은 dry-run 이다.
//
// 사용법: delete_agent_tmp.ts AGENT_TMP_JSON [--path PATH ...] [--apply]
//
// AGENT_TMP_JSON 은 `survey_agent_tmp.ts --json-out FILE` 이 쓴 파일이고, `-` 이면 표준 입력을 읽는다.
// --path 를 주면 목록 가운데 그 경로만 다룬다(일부만 승인받았을 때). 목록에 없는 경로면 입력 오류다.
// 지우기 직전에 폴더마다 다시 확인하고, 하나라도 다르거나 확인하지 못하면 남기고 이유를 낸다.
//   1. 목록의 기준 폴더가 지금 이 컴퓨터의 임시 폴더이고, 경로가 그 안의 아는 배치다(링크나 링크를 거친 경로는 거부)
//   2. 조사 때와 같은 폴더이고(dev, ino, 생성 시각), 안의 항목이 조사 뒤 바뀌지 않았다
//   3. `survey_agent_tmp.ts` 의 후보 조건을 지금도 만족한다. --apply 면 프로세스와 세션을 폴더마다 새로 읽는다
//
// 종료 코드: 0 실패 없음, 1 실패가 하나라도 있거나 쓰는 프로세스나 폴더가 있는지를 확인하지 못함, 2 입력 오류.

import { rmSync } from "node:fs"
import { readArgs, type Entry } from "./cli.ts"
import { clock, isMain, readInput, rjust, rstrip, write } from "./io.ts"
import { loadJson, osErrorMessage, pyResolve, pyTime } from "./pylike.ts"
import { agentTmpRoot, type Item, LIMITS, measure, readUsage, rootProblem, sessionAt, sessionIdOf, type Usage, whyKept } from "./survey_agent_tmp.ts"
import { entryId, humanKb, type Unread } from "./survey_system.ts"

const USAGE = `usage: delete_agent_tmp.ts [-h] [--path PATH] [--apply] agent_tmp_json
`

const HELP = `${USAGE}
\`survey_agent_tmp.ts --json-out\` 목록에 있는 임시 세션 폴더만 지운다. 기본은 dry-run 이다.

positional arguments:
  agent_tmp_json

options:
  -h, --help   show this help message and exit
  --path PATH  거듭 주면 그 경로를 모두 다룬다
  --apply
`

const ENTRY: Entry = {
  prog: "delete_agent_tmp.ts",
  usage: USAGE,
  help: HELP,
  spec: {
    options: [
      { name: "path", value: true, append: true },
      { name: "apply", value: false },
    ],
    positionals: [{ name: "agent_tmp_json", nargs: 1 }],
  },
}

// 지우기 직전 재확인. 문제가 있으면 이유 문장, 폴더가 있는지 확인하지 못했으면 Unread, 없으면 null. 오래 걸리는 훑기를 마친 뒤 usage 로 쓰는 프로세스를 읽는다
export function recheck(item: Item, root: string, usage: () => Usage): string | Unread | null {
  const id = entryId(item.path)
  if (id === null) return "이미 없다"
  if ("unread" in id) return id
  const session = sessionAt(root, item.path)
  if (!session || pyResolve(item.path) !== item.path) return "임시 폴더 안의 아는 배치가 아니거나 링크를 거친 경로다"
  if (id.dev !== item.dev || id.ino !== item.ino || id.birthtime_ns !== item.birthtime_ns) return "조사 때와 다른 폴더다(같은 이름으로 다시 만들어졌다)"
  const seen = measure(item.path, clock() + LIMITS.folderSec)
  if (seen.why === null && String(seen.changed_ns) !== item.changed_ns) return "조사 뒤 안의 항목이 바뀌었다"
  return whyKept(session, seen, usage(), pyTime())
}

function readItems(text: string, root: string): Item[] {
  const data = loadJson(text) as { base?: unknown; items?: unknown } | null
  const items = data?.items
  const valid = (i: any) => i && ["path", "changed_ns", "dev", "ino", "birthtime_ns"].every((k) => typeof i[k] === "string" && i[k] !== "") && Number.isFinite(i.size_bytes)
  if (!Array.isArray(items) || !items.every(valid)) throw new Error("survey_agent_tmp.ts --json-out 형식이 아니다")
  if (data?.base !== root) throw new Error(`기준 폴더가 이 컴퓨터의 임시 폴더(${root})가 아니다`)
  return items
}

export function main(argv: string[]): number {
  const args = readArgs(argv, ENTRY)
  if (typeof args === "number") return args
  const apply = args.options.apply === true
  const only = args.options.path as string[] | undefined
  const root = agentTmpRoot()
  let items: Item[]
  try {
    items = readItems(readInput(args.positionals.agent_tmp_json as string), root)
    const missing = only?.find((p) => !items.some((i) => i.path === p))
    if (missing !== undefined) throw new Error(`조사 목록에 없는 경로다: ${missing}`)
  } catch (error) {
    write(2, `입력을 읽을 수 없다: ${(error as Error).message}\n`)
    return 2
  }
  // 목록의 세션 id 폴더를 먼저 지워도 짝인 번호 폴더의 주인을 안다
  const ids = items.flatMap((i) => sessionIdOf(i.path) ?? [])
  if (only) items = items.filter((i) => only.includes(i.path))

  let first: Usage
  try {
    const bad = items.length ? rootProblem(root) : null
    if (bad) throw new Error(bad)
    first = readUsage(root, ids)
  } catch (error) {
    write(2, `${(error as Error).message}\n쓰는 프로세스를 확인하지 못해 아무것도 지우지 않았다\n`)
    return 1
  }

  write(1, apply ? "## 실행\n" : "## dry-run (변경 없음, 실제 삭제는 --apply)\n")
  const counts = { kept: 0, unread: 0, failed: 0, done: 0, bytes: 0 }
  for (const item of items) {
    let status = apply ? "삭제" : "삭제 예정"
    let detail = ""
    try {
      const why = recheck(item, root, () => (apply ? readUsage(root, ids) : first))
      detail = typeof why === "string" ? why : why ? `확인하지 못함: ${why.unread}` : ""
      if (why && typeof why !== "string") counts.unread += 1
      if (detail) status = "유지"
      // 폴더 안의 링크는 따라가지 않고 링크만 지운다
      else if (apply) rmSync(item.path, { recursive: true })
    } catch (error) {
      status = "실패"
      detail = osErrorMessage(error, item.path)
    }
    if (status === "유지") counts.kept += 1
    else if (status === "실패") counts.failed += 1
    else {
      counts.done += 1
      counts.bytes += item.size_bytes
    }
    write(1, `${rstrip(`[${status}] ${rjust(humanKb(item.size_bytes / 1024), 6)}  ${item.path}  ${detail}`)}\n`)
  }
  write(1, `\n${apply ? "삭제" : "삭제 예정"} ${counts.done}개 ${humanKb(counts.bytes / 1024)}, 유지 ${counts.kept}개, 실패 ${counts.failed}개\n`)
  return counts.failed || counts.unread ? 1 : 0
}

if (isMain(import.meta.url, import.meta.main)) process.exitCode = main(process.argv.slice(2))
