// 기본은 조각별 변경 미리보기다. --apply 만 현재 워크트리의 AGENTS.md 를 쓴다.
import { realpathSync } from 'node:fs'
import { join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { parseArgs } from 'node:util'
import { expandArgs } from '../lib/args.ts'
import { atomicWrite } from '../lib/fs.ts'
import { git } from '../lib/git.ts'
import { withOwnerLock } from '../lib/owner-lock.ts'
import { fragmentError, fragmentLocation, inspectFragments, updatedText, worktreeRoot } from '../lib/shared-fragments.ts'

const USAGE = '사용법: orch fragments sync [--repo DIR] [--apply]'

function diffLines(text: string, prefix: string): string[] {
  return text ? text.split(/\r\n|\r|\n/).slice(0, -1).map((line) => prefix + line) : []
}

function sync(file: string, apply: boolean): string[] {
  const { text, edits } = inspectFragments(file)
  if (text === null || edits.length === 0) return [`FRAGMENT-SKIP ${file} 등록한 조각이 없다`]
  const updated = updatedText(text, edits)
  if (apply && text !== updated) atomicWrite(file, updated)
  return edits.flatMap((edit) => {
    const location = fragmentLocation(file, edit)
    if (edit.before === edit.after) return [`FRAGMENT-OK ${location}`]
    if (apply) return [`FRAGMENT-APPLIED ${location}`]
    return [`FRAGMENT-PREVIEW ${location}`, ...diffLines(edit.before, '-'), ...diffLines(edit.after, '+')]
  })
}

export function main(argv: string[]): number {
  let file = 'AGENTS.md'
  try {
    const options = { repo: { type: 'string' }, apply: { type: 'boolean' }, help: { type: 'boolean', short: 'h' } } as const
    const { values } = parseArgs({ args: expandArgs(argv, options), options })
    if (values.help) {
      console.log(USAGE)
      return 0
    }
    const root = worktreeRoot(values.repo ?? process.cwd())
    if (!root) throw new Error('Git 워크트리에서 실행한다')
    file = join(root, file)
    let lines: string[]
    if (values.apply) {
      const gitDir = git(root, ['rev-parse', '--absolute-git-dir'])
      if (gitDir.code !== 0) throw new Error('워크트리의 Git 관리 폴더를 찾을 수 없다')
      const lock = join(gitDir.stdout.replace(/\r?\n$/, ''), 'orch-fragments.lock')
      lines = withOwnerLock(lock, () => sync(file, true))
    } else {
      lines = sync(file, false)
    }
    console.log(lines.join('\n'))
    return 0
  } catch (error) {
    console.error(fragmentError(file, error))
    return 2
  }
}

if (import.meta.main || (process.argv[1] && realpathSync(process.argv[1]) === fileURLToPath(import.meta.url))) process.exitCode = main(process.argv.slice(2))
