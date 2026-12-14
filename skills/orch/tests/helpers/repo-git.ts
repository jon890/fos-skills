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

import { existsSync, realpathSync } from 'node:fs'
import { basename, dirname, join } from 'node:path'
import type { RunOptions, RunResult, Runner } from '../../scripts/lib/proc.ts'

const ok = (stdout: string): RunResult => ({ code: 0, stdout: `${stdout}\n`, stderr: '', timedOut: false })
const OUTSIDE: RunResult = { code: 128, stdout: '', stderr: 'fatal: not a git repository (or any of the parent directories): .git\n', timedOut: false }

function top(dir: string): string | null {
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
    if (args.includes('--git-common-dir') || args.includes('--git-dir')) return ok(join(repo, '.git'))
    if (args.includes('--show-toplevel')) return ok(repo)
    return refuse(argv, opts)
  }
}

// in-process.ts 의 runner 꼴. 저장소 위치를 묻는 git 만 답하고 나머지는 거절로 남긴다
export const repoRunner = (argv: string[], opts: RunOptions, refuse: Runner): RunResult => repoGit(refuse)(argv, opts)
