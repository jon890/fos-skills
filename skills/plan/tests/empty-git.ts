// 커밋이 없는 저장소만 다루는 git 가짜. fixtures.ts 가 기본 git 으로 끼운다(테스트에서 프로세스를 띄우지 않기, 사용자 결정 2026-12-14).
// plan 의 검사기는 git 저장소인지, 루트가 어디인지를 묻고, 커밋과 브랜치가 없으면 git 이력을 보지 않는다. 그 질문만 실제 git 과 같은 꼴로 답한다.
//   - init: <폴더>/.git 폴더를 만든다. 저장소인지는 이 폴더가 위쪽에 있는지로 본다.
//   - rev-parse --show-toplevel, --git-dir, --path-format=absolute --git-common-dir: 실제 git 과 같은 경로를 낸다.
//   - ls-files -z, for-each-ref, diff --cached: 추적 파일, 참조, 색인이 없으니 빈 출력이다. --others 처럼 작업 파일을 보는 꼴은 받지 않는다.
//   - cat-file -e, show, grep: 커밋과 추적 파일이 없어 실제 git 처럼 실패한다.
// 저장소 밖이면 실제 git 처럼 128 로 끝난다. 표에 없는 명령은 129 와 `empty-git: 지원하지 않는다` 로 끝나 조용히 다른 답을 내지 않는다.
// 커밋과 브랜치가 필요한 테스트는 helpers.ts 의 git 메모리 가짜를 쓴다. 내보내는 스킬의 테스트라 Node 내장 모듈만 쓴다.

import { existsSync, mkdirSync, realpathSync, statSync } from "node:fs"
import { dirname, join, resolve } from "node:path"
import type { CommandCall, CommandResult } from "./inproc.ts"

const NOT_REPO = "fatal: not a git repository (or any of the parent directories): .git\n"

function topOf(start: string): string | null {
  for (let dir = realpathSync(start); ; dir = dirname(dir)) {
    if (existsSync(join(dir, ".git")) && statSync(join(dir, ".git")).isDirectory()) return dir
    if (dirname(dir) === dir) return null
  }
}

const ok = (stdout = ""): CommandResult => ({ status: 0, stdout, stderr: "" })
const fail = (status: number, stderr = ""): CommandResult => ({ status, stdout: "", stderr })

export function emptyGit(argv: string[], call: CommandCall): CommandResult {
  let args = [...argv]
  let cwd = call.cwd
  while (args[0] === "-C") {
    cwd = resolve(cwd, args[1])
    args = args.slice(2)
  }
  const unsupported = () => fail(129, `empty-git: 지원하지 않는다: git ${argv.join(" ")}\n`)
  if (args[0] === "init") {
    if (args.some((a) => !["init", "--quiet", "-q", "-b", "main"].includes(a))) return unsupported()
    mkdirSync(join(cwd, ".git"), { recursive: true })
    return ok()
  }
  const top = existsSync(cwd) ? topOf(cwd) : null
  if (!top) return fail(128, NOT_REPO)
  const shape = args.join(" ")
  if (shape === "rev-parse --show-toplevel") return ok(`${top}\n`)
  if (shape === "rev-parse --git-dir") return ok(cwd === top ? ".git\n" : `${join(top, ".git")}\n`)
  if (shape === "rev-parse --path-format=absolute --git-common-dir") return ok(`${join(top, ".git")}\n`)
  if (shape === "ls-files -z" || shape === "for-each-ref --format=%(refname) refs/heads refs/remotes" || shape === "diff --cached --name-status -z --find-renames") return ok()
  if (args[0] === "cat-file" && args[1] === "-e" && args.length === 3) return fail(128, `fatal: Not a valid object name ${args[2]}\n`)
  if (args[0] === "grep") return fail(1)
  return unsupported()
}
