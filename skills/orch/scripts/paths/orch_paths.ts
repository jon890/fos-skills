// orch 작업 폴더의 경로를 셸과 문서에 이름으로 낸다. 경로 규칙은 lib/paths.ts 가 소유한다.
//
// 사용법:
//     orch_paths.ts [--repo DIR] [--ensure] NAME
//     orch_paths.ts [--repo DIR] check
//     orch_paths.ts [--repo DIR] layout [revert|enable]
//     orch_paths.ts [--repo DIR] folder [try|revert|enable|scan <폴더>|ignore-session <pid>]
//     NAME 은 lib/paths.ts 의 NAMES(overlay, config, specs, queue, hooks, bin 등)나 root, board, tmp 다. 절대경로 한 줄을 낸다. --repo 의 기본은 현재 디렉터리다.
//     tmp 는 터미널마다 임시 폴더 하나를 낸다. ORCA_TERMINAL_HANDLE 이 있으면 같은 터미널의 호출은 늘 같은 폴더를 받고,
//     없으면 호출할 때마다 새 폴더를 만든다. 폴더는 만든 사용자만 쓴다(0700). 같은 이름을 다른 사용자가 먼저 만들었거나
//     심볼릭 링크이면 그 폴더를 쓰지 않고 새 폴더를 만든다.
//     state/<이름> 은 상태 파일의 지금 경로다. 이름은 lib/state-layout.ts 의 표에 있는 옛 이름이고 `gh/logs` 처럼 안의 경로를 붙일 수 있다.
//     상태 폴더 하나를 가리키는 이름은 없다. 파일마다 자리가 다를 수 있다.
//     board 는 lib/board/board-file.ts 의 boardPath 가 고른 보드 위치다.
//     --ensure  폴더를 만들고 git 이 루트를 무시하게 한다. 파일 이름이면 그 부모 폴더를 만든다.
//               --repo 로 준 경로가 폴더가 아니면 만들지 않고 종료 코드 2 다. 잘못 적은 경로에 새 작업 폴더가 생기지 않게 한다
//               옛 구조가 남아 있으면 만들지 않고 종료 코드 2 다. 빈 새 폴더에서 조용히 시작하지 않게 한다
//     check     옛 구조가 남아 있으면 옮기는 명령을 알리고 종료 코드 2 다. 셸 스크립트가 시작할 때 부른다
//     layout    상태 파일의 배치를 보고, 되돌리고, 자동 옮기기를 다시 켠다(state-layout-command.ts)
//     folder    작업 폴더의 이름(.orch, .foreman)을 보고, 옮기고, 되돌린다(folder-command.ts). 답이 Promise 다
//     옵션은 고유 접두로 줄여 쓸 수 있다(lib/args.ts).
//
// 종료 코드: 0 냈다, 2 사용법 오류이거나 옛 구조가 남아 있다(check, --ensure), 3 옮기거나 되돌리지 않았다(layout revert, folder)

import { createHash } from "node:crypto"
import { lstatSync, mkdirSync, mkdtempSync, statSync } from "node:fs"
import { tmpdir } from "node:os"
import { dirname, join, resolve } from "node:path"
import { parseArgs } from "node:util"
import { expandArgs } from "../lib/args.ts"
import { boardPath } from "../lib/board/board-file.ts"
import { ConfigError } from "../lib/config.ts"
import { ensure, ensureIgnored, NAMES, orchDir, pathOf, requireMigrated } from "../lib/paths.ts"
import { resolveOldName, writeState } from "../lib/state-layout.ts"
import { renderHelp } from "../lib/help/format.ts"
import { PATHS } from "../lib/help/tools.ts"
import { LAYOUT_ACTIONS, stateLayout, type LayoutAction } from "./state-layout-command.ts"
import { makeFolder } from "../lib/folder-place.ts"

const CHOICES = ["root", "board", "check", "tmp", ...Object.keys(NAMES)]
const USAGE = `사용법: orch_paths.ts [--repo DIR] [--ensure] {${CHOICES.join(",")},state/<이름>} | layout [${LAYOUT_ACTIONS.join("|")}] | folder [try|revert|enable|scan <폴더>|ignore-session <pid>]`
const STATE = /^state\/(?=.)/
// 상태 폴더를 통째로 가리키던 옛 이름
const OLD_STATE = new Set(["state", "state/", "heavy-slot", "hooks-state"])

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

// 상태 파일의 지금 경로. 표에 없는 이름이면 null, 상태를 읽지 못하면 StateUnavailable 을 던진다
function statePath(repo: string, name: string, make: boolean): string | null {
  if (!make || resolveOldName(repo, name) === null) return resolveOldName(repo, name)
  // 이름이 파일인지 폴더인지는 확장자로 본다. 번호가 붙은 로그(loop.log.1)도 파일이다. 파일이면 그 부모 폴더를 만든다.
  // 경로는 구간 안에서 구한다. 밖에서 구하면 그 사이 옮겨진 옛 자리에 폴더를 다시 만들 수 있다
  return writeState(repo, () => {
    const path = resolveOldName(repo, name)!
    mkdirSync(/\.[a-z]+(\.\d+)?$/.test(path) ? dirname(path) : path, { recursive: true })
    return [path]
  })[0]
}

// 이동 모듈은 이 말을 받았을 때만 읽는다. 셸이 자주 부르는 경로 조회를 늦추지 않으려는 것이다
async function folder(repo: string, words: string[]): Promise<number> {
  const { folderCommand } = await import("./folder-command.ts")
  try {
    const code = await folderCommand(repo, words, (line) => process.stdout.write(`${line}\n`))
    if (code !== null) return code
    process.stderr.write(`${USAGE}\north_paths: error: folder 뒤의 말이 틀렸다: ${words.join(" ")}\n다음: orch paths --help 로 옵션을 확인한다\n`)
  } catch (e) {
    if (!(e instanceof ConfigError)) throw e
    process.stderr.write(`orch_paths: ${e.message.replace(/\s+/g, " ")}\n`)
  }
  return 2
}

export function main(argv: string[]): number | Promise<number> {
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
  if (positionals[0] === "layout" && positionals.length <= 2 && !values.ensure && (positionals.length === 1 || (LAYOUT_ACTIONS as readonly string[]).includes(positionals[1]))) {
    try {
      return stateLayout(resolve(values.repo ?? "."), (positionals[1] ?? null) as LayoutAction, (line) => process.stdout.write(`${line}\n`))
    } catch (e) {
      if (!(e instanceof ConfigError)) throw e
      process.stderr.write(`orch_paths: ${e.message.replace(/\s+/g, " ")}\n`)
      return 2
    }
  }
  if (positionals[0] === "folder" && !values.ensure) return folder(resolve(values.repo ?? "."), positionals.slice(1))
  if (positionals.length !== 1 || !(CHOICES.includes(positionals[0]) || STATE.test(positionals[0]))) {
    const given =
      positionals.length === 0
        ? "이름이 없다"
        : OLD_STATE.has(positionals[0])
          ? `${positionals[0]} 이름은 없어졌다. 상태 파일마다 자리가 다를 수 있어 파일 이름으로 묻는다(예: orch paths state/loop.log)`
          : `모르는 이름: ${positionals.join(" ")}`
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
  if (values.ensure && values.repo !== undefined && !statSync(values.repo, { throwIfNoEntry: false })?.isDirectory()) {
    process.stderr.write(`orch_paths: --repo 가 디렉터리가 아니다: ${values.repo}\n`)
    return 2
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
      makeFolder(root)
      ensureIgnored(repo)
    }
    process.stdout.write(`${root}\n`)
  } else if (STATE.test(name)) {
    const path = statePath(repo, name.replace(STATE, ""), values.ensure === true)
    if (path === null) {
      process.stderr.write(`orch_paths: 상태 파일 표에 없는 이름: ${name}\n다음: 이름을 확인한다. 표는 lib/state-folders.ts 의 STATE_FOLDERS 다\n`)
      return 2
    }
    process.stdout.write(`${path}\n`)
  } else {
    process.stdout.write(`${values.ensure ? ensure(name, repo) : pathOf(name, repo)}\n`)
  }
  return 0
}

// 직접 실행할 때만 돈다. 테스트는 main 을 import 해 부른다
if (import.meta.main) process.exitCode = await main(process.argv.slice(2))
