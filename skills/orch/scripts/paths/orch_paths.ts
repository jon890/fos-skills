// orch 작업 폴더의 경로를 셸과 문서에 이름으로 낸다. 경로 규칙은 lib/paths.ts 가 소유한다.
//
// 사용법:
//     orch_paths.ts [--repo DIR] [--ensure] NAME
//     orch_paths.ts [--repo DIR] check
//     NAME 은 lib/paths.ts 의 NAMES(overlay, config, specs, queue, state, heavy-slot, hooks, hooks-state, bin)나
//     root, board, tmp 다. 절대경로 한 줄을 낸다. --repo 의 기본은 현재 디렉터리다.
//     tmp 는 터미널마다 임시 폴더 하나를 낸다. ORCA_TERMINAL_HANDLE 이 있으면 같은 터미널의 호출은 늘 같은 폴더를 받고,
//     없으면 호출할 때마다 새 폴더를 만든다. 폴더는 만든 사용자만 쓴다(0700). 같은 이름을 다른 사용자가 먼저 만들었거나
//     심볼릭 링크이면 그 폴더를 쓰지 않고 새 폴더를 만든다.
//     board 는 lib/board/board-file.ts 의 boardPath 가 고른 보드 위치다.
//     --ensure  폴더를 만들고 git 이 루트를 무시하게 한다. 파일 이름이면 그 부모 폴더를 만든다.
//               옛 구조가 남아 있으면 만들지 않고 종료 코드 2 다. 빈 새 폴더에서 조용히 시작하지 않게 한다
//     check     옛 구조가 남아 있으면 옮기는 명령을 알리고 종료 코드 2 다. 셸 스크립트가 시작할 때 부른다
//     옵션은 고유 접두로 줄여 쓸 수 있다(lib/args.ts).
//
// 종료 코드: 0 냈다, 2 사용법 오류이거나 옛 구조가 남아 있다(check, --ensure)

import { createHash } from "node:crypto"
import { lstatSync, mkdirSync, mkdtempSync } from "node:fs"
import { tmpdir } from "node:os"
import { join, resolve } from "node:path"
import { parseArgs } from "node:util"
import { expandArgs } from "../lib/args.ts"
import { boardPath } from "../lib/board/board-file.ts"
import { ConfigError } from "../lib/config.ts"
import { ensure, ensureIgnored, NAMES, orchDir, pathOf, requireMigrated } from "../lib/paths.ts"
import { renderHelp } from "../lib/help/format.ts"
import { PATHS } from "../lib/help/tools.ts"

const CHOICES = ["root", "board", "check", "tmp", ...Object.keys(NAMES)]
const USAGE = `사용법: orch_paths.ts [--repo DIR] [--ensure] {${CHOICES.join(",")}}`

const OPTIONS = {
  repo: { type: "string" },
  ensure: { type: "boolean" },
  help: { type: "boolean", short: "h" },
} as const

// 터미널 핸들로 정한 폴더를 만들거나 다시 쓴다. 안전하지 않으면 null 이다
function terminalTmp(base: string, handle: string): string | null {
  const uid = process.getuid?.() ?? 0
  const dir = join(base, `orch-t-${createHash("sha256").update(`${uid}:${handle}`).digest("hex").slice(0, 12)}`)
  try {
    mkdirSync(dir, { mode: 0o700 })
  } catch (e) {
    if ((e as NodeJS.ErrnoException).code !== "EEXIST") throw e
  }
  const st = lstatSync(dir)
  const owned = process.getuid === undefined || st.uid === uid
  return st.isDirectory() && owned && (st.mode & 0o077) === 0 ? dir : null
}

export function main(argv: string[]): number {
  let values: { repo?: string; ensure?: boolean; help?: boolean }
  let positionals: string[]
  try {
    ;({ values, positionals } = parseArgs({ args: expandArgs(argv, OPTIONS, ["repo"]), options: OPTIONS, allowPositionals: true }))
  } catch (e) {
    process.stderr.write(`${USAGE}\norch_paths: error: ${(e as Error).message}\n다음: orch paths --help 로 옵션을 확인한다\n`)
    return 2
  }
  if (values.help) {
    process.stdout.write(`${renderHelp(PATHS)}\n`)
    return 0
  }
  if (positionals.length !== 1 || !CHOICES.includes(positionals[0])) {
    const given = positionals.length === 0 ? "이름이 없다" : `모르는 이름: ${positionals.join(" ")}`
    process.stderr.write(`${USAGE}\norch_paths: error: ${given}. ${CHOICES.join(", ")} 중 하나다\n다음: orch paths --help 로 옵션을 확인한다\n`)
    return 2
  }
  const name = positionals[0]
  if (name === "tmp") {
    try {
      const base = resolve(tmpdir())
      const handle = process.env.ORCA_TERMINAL_HANDLE?.trim()
      const stable = handle ? terminalTmp(base, handle) : null
      process.stdout.write(`${stable ?? mkdtempSync(join(base, "orch-"))}\n`)
      return 0
    } catch (e) {
      process.stderr.write(`orch_paths: 임시 폴더를 만들지 못했다. ${(e as Error).message}\n`)
      return 2
    }
  }
  const repo = resolve(values.repo ?? ".")
  if (name === "check") return requireMigrated(repo, "orch_paths", null) ? 0 : 2
  if (values.ensure && !requireMigrated(repo, "orch_paths", null)) return 2
  if (name === "board") {
    try {
      process.stdout.write(`${boardPath(repo)}\n`)
    } catch (e) {
      if (!(e instanceof ConfigError)) throw e
      process.stderr.write(`orch_paths: ${e.message.replace(/\s+/g, " ")}\n`)
      return 2
    }
  } else if (name === "root") {
    const root = orchDir(repo)
    if (values.ensure) {
      mkdirSync(root, { recursive: true })
      ensureIgnored(repo)
    }
    process.stdout.write(`${root}\n`)
  } else {
    process.stdout.write(`${values.ensure ? ensure(name, repo) : pathOf(name, repo)}\n`)
  }
  return 0
}

// 직접 실행할 때만 돈다. 테스트는 main 을 import 해 부른다
if (import.meta.main) process.exitCode = main(process.argv.slice(2))
