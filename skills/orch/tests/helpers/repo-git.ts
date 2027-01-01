// 저장소 위치만 묻는 git 호출에 답하는 가짜다. 임시 폴더를 `git init` 대신 `.git` 폴더 하나로 저장소로 읽게 한다.
// lib/git.ts 의 repoArgProblem(작업 트리인가)과 mainCheckout(주 checkout 이 어디인가) 같은 rev-parse 만 답한다.
// 그 밖의 git 호출과 다른 명령은 refuse 로 넘긴다. in-process.ts 의 runner 로 주거나 lib/proc.ts 의 withRun 으로 감싼다.
//
// 저장소는 `-C <폴더>`(없으면 cwd)에서 위로 올라가며 처음 `.git` 이 있는 폴더다. 없으면 진짜 git 처럼 어떤 git 명령이든 128 로 끝난다.
//   rev-parse --is-inside-work-tree                     true
//   rev-parse --git-dir, --path-format=absolute --git-common-dir   <저장소>/.git
//   rev-parse --show-toplevel                           <저장소>
//   rev-parse --git-path <경로>                         <저장소>/.git/<경로>
//   check-ignore                                        1(무시하는 경로가 없다. .gitignore 없는 새 저장소와 같다)
// `.git` 이 `gitdir: <주 저장소>/.git/worktrees/<이름>` 한 줄인 파일이면 연결된 워크트리다(linkedWorktree 가 만든다).
//   --git-dir 와 --git-path 는 그 gitdir, --git-common-dir 는 주 저장소의 .git 이고 --show-toplevel 은 워크트리 폴더다.

import { existsSync, mkdirSync, readFileSync, realpathSync, statSync, writeFileSync } from "node:fs"
import { basename, dirname, join } from "node:path"
import type { RunOptions, RunResult, Runner } from "../../scripts/lib/proc.ts"

const ok = (stdout: string): RunResult => ({ code: 0, stdout: `${stdout}\n`, stderr: "", timedOut: false })
const OUTSIDE: RunResult = { code: 128, stdout: "", stderr: "fatal: not a git repository (or any of the parent directories): .git\n", timedOut: false }

// 폴더가 든 저장소(위로 올라가며 처음 `.git` 이 있는 폴더). 없으면 null 이다
export function repoTop(dir: string): string | null {
  let current: string
  try {
    current = realpathSync(dir)
  } catch {
    return null
  }
  for (;;) {
    if (existsSync(join(current, ".git"))) return current
    const parent = dirname(current)
    if (parent === current) return null
    current = parent
  }
}

// 저장소의 git 폴더. `.git` 이 파일이면 그 안의 gitdir 이다
function gitDirOf(repo: string): string {
  const dotGit = join(repo, ".git")
  if (statSync(dotGit).isDirectory()) return dotGit
  return readFileSync(dotGit, "utf8")
    .replace(/^gitdir: /, "")
    .trim()
}

// 워크트리의 gitdir(<주 저장소>/.git/worktrees/<이름>)이면 주 저장소의 .git, 아니면 그대로다
function commonDirOf(gitDir: string): string {
  const at = gitDir.lastIndexOf("/.git/worktrees/")
  return at < 0 ? gitDir : gitDir.slice(0, at + "/.git".length)
}

// main 저장소(`.git` 폴더가 있는 곳)에 연결된 워크트리 폴더 dir 를 만든다. `git worktree add` 대신 쓴다
export function linkedWorktree(main: string, dir: string): void {
  const gitDir = join(main, ".git", "worktrees", basename(dir))
  mkdirSync(gitDir, { recursive: true })
  mkdirSync(dir, { recursive: true })
  writeFileSync(join(dir, ".git"), `gitdir: ${gitDir}\n`)
  writeFileSync(join(gitDir, "gitdir"), `${join(dir, ".git")}\n`)
}

export function repoGit(refuse: Runner) {
  return (argv: string[], opts: RunOptions = {}): RunResult => {
    if (basename(argv[0]) !== "git") return refuse(argv, opts)
    const at = argv.indexOf("-C")
    const args = at >= 0 ? argv.slice(at + 2) : argv.slice(1)
    // 진짜 git 처럼 -C 로 준 파일(폴더가 아닌 것)에는 들어가지 못한다
    if (at >= 0 && statSync(argv[at + 1], { throwIfNoEntry: false })?.isFile()) return { ...OUTSIDE, stderr: `fatal: cannot change to '${argv[at + 1]}': Not a directory\n` }
    const repo = repoTop(at >= 0 ? argv[at + 1] : (opts.cwd ?? process.cwd()))
    if (!repo) return OUTSIDE
    if (args[0] !== "rev-parse" && args[0] !== "check-ignore") return refuse(argv, opts)
    if (args[0] === "check-ignore") return { code: 1, stdout: "", stderr: "", timedOut: false }
    if (args.includes("--is-inside-work-tree")) return ok("true")
    const gitDir = gitDirOf(repo)
    const path = args.indexOf("--git-path")
    if (path >= 0 && args[path + 1]) return ok(join(gitDir, args[path + 1]))
    if (args.includes("--show-toplevel") && args.includes("--git-common-dir")) return ok(repo + "\n" + commonDirOf(gitDir))
    if (args.includes("--git-common-dir")) return ok(commonDirOf(gitDir))
    if (args.includes("--git-dir")) return ok(gitDir)
    if (args.includes("--show-toplevel")) return ok(repo)
    return refuse(argv, opts)
  }
}

// in-process.ts 의 runner 꼴. 저장소 위치를 묻는 git 만 답하고 나머지는 거절로 남긴다
export const repoRunner = (argv: string[], opts: RunOptions, refuse: Runner): RunResult => repoGit(refuse)(argv, opts)
