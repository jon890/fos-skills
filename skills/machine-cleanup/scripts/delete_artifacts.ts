#!/usr/bin/env node
// `survey_artifacts.ts --json-out` 목록의 산출물 폴더만 지운다. 기본은 dry-run 이다.
//
// 사용법: delete_artifacts.ts ARTIFACTS_JSON [--path PATH ...] [--apply]
//
// --path 를 주면 목록 가운데 그 경로만 다룬다(일부만 승인받았을 때). 목록에 없는 경로면 입력 오류다.
// 지우기 직전에 폴더마다 다시 확인하고, 하나라도 다르면 남기고 이유를 낸다.
//   1. 경로가 조사한 프로젝트 안이고, 중간에 심볼릭 링크가 끼어들지 않았다
//   2. 조사 때와 같은 폴더다(dev, ino, 생성 시각). 없으면 `이미 없다`, 권한 등으로 읽지 못하면 `확인하지 못함` 이다
//   3. `survey_artifacts.ts` 의 후보 조건을 지금도 만족한다
//
// 종료 코드: 0 실패 없음, 1 실패나 있는지 확인하지 못한 폴더가 하나라도 있음, 2 입력 오류.

import { rmSync } from "node:fs"
import { readArgs, type Entry } from "./cli.ts"
import { isMain, readInput, rjust, rstrip, write } from "./io.ts"
import { loadJson, osErrorMessage, pyResolve } from "./pylike.ts"
import { type Artifact, inspectArtifact } from "./survey_artifacts.ts"
import { entryId, humanKb, type Unread } from "./survey_system.ts"

const USAGE = `usage: delete_artifacts.ts [-h] [--path PATH] [--apply] artifacts_json
`

const HELP = `${USAGE}
\`survey_artifacts.ts --json-out\` 목록의 산출물 폴더만 지운다. 기본은 dry-run 이다.

positional arguments:
  artifacts_json

options:
  -h, --help      show this help message and exit
  --path PATH     거듭 주면 그 경로를 모두 다룬다
  --apply
`

const ENTRY: Entry = {
  prog: "delete_artifacts.ts",
  usage: USAGE,
  help: HELP,
  spec: {
    options: [
      { name: "path", value: true, append: true },
      { name: "apply", value: false },
    ],
    positionals: [{ name: "artifacts_json", nargs: 1 }],
  },
}

// 문제가 있으면 이유 문장, 폴더가 있는지 확인하지 못했으면 Unread, 없으면 null
export function recheck(item: Artifact): string | Unread | null {
  if (!item.path.startsWith(`${item.project}/`) || pyResolve(item.path) !== item.path) return "조사한 프로젝트 안의 실제 경로가 아니다"
  const id = entryId(item.path)
  if (id === null) return "이미 없다"
  if ("unread" in id) return id
  if (id.dev !== item.dev || id.ino !== item.ino || id.birthtime_ns !== item.birthtime_ns) return "조사 때와 다른 폴더다"
  return inspectArtifact(item.path).why
}

function readItems(text: string): Artifact[] {
  const data = loadJson(text) as { items?: unknown } | null
  const items = data?.items
  const text_ = (v: unknown) => typeof v === "string" && v !== ""
  if (!Array.isArray(items) || items.some((i) => !i || !["path", "project", "dev", "ino", "birthtime_ns"].every((k) => text_(i[k])))) throw new Error("survey_artifacts.ts --json-out 형식이 아니다")
  return items
}

export function main(argv: string[]): number {
  const args = readArgs(argv, ENTRY)
  if (typeof args === "number") return args
  const apply = args.options.apply === true
  const only = args.options.path as string[] | undefined
  let items: Artifact[]
  try {
    items = readItems(readInput(args.positionals.artifacts_json as string))
    const missing = only?.find((p) => !items.some((i) => i.path === p))
    if (missing !== undefined) throw new Error(`조사 목록에 없는 경로다: ${missing}`)
  } catch (error) {
    write(2, `입력을 읽을 수 없다: ${(error as Error).message}\n`)
    return 2
  }
  if (only) items = items.filter((i) => only.includes(i.path))
  write(1, apply ? "## 실행\n" : "## dry-run (변경 없음, 실제 삭제는 --apply)\n")
  let failed = 0
  let unread = 0
  let done = 0
  let bytes = 0
  for (const item of items) {
    let status = apply ? "삭제" : "삭제 예정"
    const why = recheck(item)
    let detail = typeof why === "string" ? why : why ? `확인하지 못함: ${why.unread}` : ""
    if (why && typeof why !== "string") unread += 1
    if (detail) status = "유지"
    else if (apply) {
      try {
        rmSync(item.path, { recursive: true })
      } catch (error) {
        status = "실패"
        detail = osErrorMessage(error, item.path)
        failed += 1
      }
    }
    if (status.startsWith("삭제")) {
      done += 1
      bytes += item.size_bytes ?? 0
    }
    write(1, `${rstrip(`[${status}] ${rjust(humanKb((item.size_bytes ?? 0) / 1024), 6)}  ${item.path}  ${detail}`)}\n`)
  }
  write(1, `\n${apply ? "삭제" : "삭제 예정"} ${done}개 ${humanKb(bytes / 1024)}, 유지 ${items.length - done - failed}개, 실패 ${failed}개\n`)
  return failed || unread ? 1 : 0
}

if (isMain(import.meta.url, import.meta.main)) process.exitCode = main(process.argv.slice(2))
