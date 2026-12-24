#!/usr/bin/env node
// 워크트리를 지우면 되살릴 수 없는 것이 함께 지워지는지 본다. 읽기 전용이다.
//
// 사용법: check_worktree.ts WORKTREE...
//
// `git worktree remove` 는 git 이 무시하는 파일을 말없이 지운다. 아래 가운데 하나라도 있으면 `남김` 과 이유를 낸다.
//   1. git 이 무시하는 설정 파일(`.env` 등)이 있거나 그 목록을 읽지 못했다
//   2. 안쪽에 다른 git 저장소가 있거나 읽지 못한 하위 폴더가 있다
//
// 종료 코드: 0 모두 지워도 됨, 1 남길 워크트리가 하나라도 있음, 2 입력 오류.

import { readArgs, type Entry } from "./cli.ts"
import { isMain, write } from "./io.ts"
import { worktreeLoss } from "./lib/git_survey.ts"
import { expanduser, isDir, pyResolve } from "./pylike.ts"

const USAGE = `usage: check_worktree.ts [-h] worktree [worktree ...]
`

const HELP = `${USAGE}
워크트리를 지우면 되살릴 수 없는 것이 함께 지워지는지 본다. 읽기 전용이다.

positional arguments:
  worktree

options:
  -h, --help  show this help message and exit
`

const ENTRY: Entry = {
  prog: "check_worktree.ts",
  usage: USAGE,
  help: HELP,
  spec: { options: [], positionals: [{ name: "worktrees", nargs: "*" }] },
}

export function main(argv: string[]): number {
  const args = readArgs(argv, ENTRY)
  if (typeof args === "number") return args
  const paths = ((args.positionals.worktrees as string[] | undefined) ?? []).map((p) => pyResolve(expanduser(p)))
  const bad = paths.find((p) => !isDir(p))
  if (paths.length === 0 || bad !== undefined) {
    write(2, bad === undefined ? "입력 오류: 워크트리 경로가 하나 이상 필요하다\n" : `입력 오류: 폴더가 아니다: ${bad}\n`)
    return 2
  }
  let held = false
  for (const path of paths) {
    const why = worktreeLoss(path)
    if (why) held = true
    write(1, why ? `남김 ${path}: ${why}\n` : `지워도 됨 ${path}\n`)
  }
  return held ? 1 : 0
}

if (isMain(import.meta.url, import.meta.main)) process.exitCode = main(process.argv.slice(2))
