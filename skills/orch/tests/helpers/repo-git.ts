// 저장소 위치만 묻는 git 호출에 답하는 가짜다. 임시 폴더를 `git init` 대신 `.git` 폴더 하나로 저장소로 읽게 한다.
// lib/git.ts 의 repoArgProblem(작업 트리인가)과 mainCheckout(주 checkout 이 어디인가) 같은 rev-parse 만 답한다.
// 그 밖의 git 호출과 다른 명령은 refuse 로 넘긴다. in-process.ts 의 runner 로 주거나 lib/proc.ts 의 withRun 으로 감싼다.
//
// 저장소는 `-C <폴더>`(없으면 cwd)에서 위로 올라가며 처음 `.git` 이 있는 폴더다. 없으면 진짜 git 처럼 어떤 git 명령이든 128 로 끝난다.
// `.git` 이 `gitdir: <주 저장소>/.git/worktrees/<이름>` 한 줄인 파일이면 그 주 저장소에 딸린 워크트리다(linkedWorktree 가 만든다).
// 워크트리의 --git-common-dir 은 주 저장소의 .git, --git-dir 은 그 gitdir 이다.
//   rev-parse --is-inside-work-tree                     true
//   rev-parse --git-dir, --path-format=absolute --git-common-dir   <저장소>/.git
//   rev-parse --show-toplevel                           <저장소>
//   rev-parse --git-path <경로>                         <저장소>/.git/<경로>
//   check-ignore                                        1(무시하는 경로가 없다. .gitignore 없는 새 저장소와 같다)

import { existsSync, mkdirSync, readFileSync, realpathSync, statSync, writeFileSync } from 'node:fs'
import { basename, dirname, join } from 'node:path'
import type { RunOptions, RunResult, Runner } from '../../scripts/lib/proc.ts'

const ok = (stdout: string): RunResult => ({ code: 0, stdout: `${stdout}\n`, stderr: '', timedOut: false })
const OUTSIDE: RunResult = { code: 128, stdout: '', stderr: 'fatal: not a git repository (or any of the parent directories): .git\n', timedOut: false }

// 폴더에서 위로 올라가며 처음 `.git` 이 있는 폴더. 없으면 null 이다. work-board 의 withGitTop 에도 준다(없으면 '')
export function top(dir: string): string | null {
  let current: string
  try {
    current = realpathSync(dir)
  } catch {
    return null
  }
  for (;;) {
    if (existsSync(join(current, '.git'))) return current
    const parent = dirname(current)
    if (parent === current) return null
    current = parent
  }
}

// 주 저장소 main 에 딸린 워크트리 폴더 tree 를 만든다. 진짜 git 의 linked worktree 처럼 `.git` 파일 하나를 둔다
export function linkedWorktree(main: string, tree: string): void {
  const name = basename(tree)
  mkdirSync(join(main, '.git', 'worktrees', name), { recursive: true })
  mkdirSync(tree, { recursive: true })
  writeFileSync(join(tree, '.git'), `gitdir: ${join(realpathSync(main), '.git', 'worktrees', name)}\n`)
}

// 워크트리면 { gitDir, commonDir }, 주 저장소면 둘 다 <저장소>/.git
function gitDirs(repo: string): { gitDir: string; commonDir: string } {
  const dot = join(repo, '.git')
  if (statSync(dot).isDirectory()) return { gitDir: dot, commonDir: dot }
  const gitDir = /^gitdir:\s*(.+)$/m.exec(readFileSync(dot, 'utf8'))?.[1]?.trim() ?? dot
  return { gitDir, commonDir: dirname(dirname(gitDir)) }
}

export function repoGit(refuse: Runner) {
  return (argv: string[], opts: RunOptions = {}): RunResult => {
    if (basename(argv[0]) !== 'git') return refuse(argv, opts)
    const at = argv.indexOf('-C')
    const args = at >= 0 ? argv.slice(at + 2) : argv.slice(1)
    const repo = top(at >= 0 ? argv[at + 1] : (opts.cwd ?? process.cwd()))
    if (!repo) return OUTSIDE
    if (args[0] !== 'rev-parse' && args[0] !== 'check-ignore') return refuse(argv, opts)
    if (args[0] === 'check-ignore') return { code: 1, stdout: '', stderr: '', timedOut: false }
    if (args.includes('--is-inside-work-tree')) return ok('true')
    const path = args.indexOf('--git-path')
    if (path >= 0 && args[path + 1]) return ok(join(repo, '.git', args[path + 1]))
    const dirs = gitDirs(repo)
    if (args.includes('--git-common-dir')) return ok(dirs.commonDir)
    if (args.includes('--git-dir')) return ok(dirs.gitDir)
    if (args.includes('--show-toplevel')) return ok(repo)
    return refuse(argv, opts)
  }
}

// in-process.ts 의 runner 꼴. 저장소 위치를 묻는 git 만 답하고 나머지는 거절로 남긴다
export const repoRunner = (argv: string[], opts: RunOptions, refuse: Runner): RunResult => repoGit(refuse)(argv, opts)
