// 기본은 대상 워크트리의 AGENTS.md 와 표지가 든 추적 Markdown 미리보기다. --apply 는 워크트리별 잠금 안에서
// 파일을 다시 읽고 모든 파일의 모든 조각을 검증한 뒤, 차이가 있는 파일만 원자적으로 교체한다.
import { realpathSync } from "node:fs"
import { join } from "node:path"
import { fileURLToPath } from "node:url"
import { parseArgs } from "node:util"
import { expandArgs } from "../lib/args.ts"
import { atomicWrite } from "../lib/fs.ts"
import { git, repoArgProblem } from "../lib/git.ts"
import { withOwnerLock } from "../lib/owner-lock.ts"
import { fragmentError, fragmentFiles, fragmentLocation, inspectFragments, updatedText, worktreeRoot } from "../lib/setup/shared-fragments.ts"
import { renderHelp } from "../lib/help/format.ts"
import { FRAGMENT_NEXT, FRAGMENTS_SYNC, next } from "../lib/help/tools.ts"

function diffLines(text: string, prefix: string): string[] {
  return text
    ? text
        .split(/\r\n|\r|\n/)
        .slice(0, -1)
        .map((line) => prefix + line)
    : []
}

// 검증에 걸리거나 쓰지 못한 파일을 오류에 적을 수 있게 파일을 함께 던진다
class FileError extends Error {
  file: string
  constructor(file: string, error: unknown) {
    super((error as Error).message)
    this.file = file
  }
}

function sync(root: string, apply: boolean): string[] {
  const checked = fragmentFiles(root).map((file) => {
    try {
      const { text, edits } = inspectFragments(file)
      return { file, text, edits, updated: text === null ? null : updatedText(text, edits) }
    } catch (error) {
      throw new FileError(file, error)
    }
  })
  if (checked.every((found) => found.edits.length === 0)) return [`FRAGMENT-SKIP ${join(root, "AGENTS.md")} 등록한 조각이 없다`]
  if (apply) {
    for (const { file, text, updated } of checked) {
      if (updated === null || text === updated) continue
      try {
        atomicWrite(file, updated)
      } catch (error) {
        throw new FileError(file, error)
      }
    }
  }
  return checked.flatMap(({ file, edits }) =>
    edits.flatMap((edit) => {
      const location = fragmentLocation(file, edit)
      if (edit.before === edit.after) return [`FRAGMENT-OK ${location}`]
      if (apply) return [`FRAGMENT-APPLIED ${location}`]
      return [`FRAGMENT-PREVIEW ${location}`, ...diffLines(edit.before, "-"), ...diffLines(edit.after, "+")]
    }),
  )
}

export function main(argv: string[]): number {
  let file = "AGENTS.md"
  try {
    const options = { repo: { type: "string" }, apply: { type: "boolean" }, help: { type: "boolean", short: "h" } } as const
    const { values } = parseArgs({ args: expandArgs(argv, options), options })
    if (values.help) {
      console.log(renderHelp(FRAGMENTS_SYNC))
      return 0
    }
    const problem = values.repo === undefined ? null : repoArgProblem(values.repo)
    if (problem) throw new Error(problem)
    const root = worktreeRoot(values.repo ?? process.cwd())
    if (!root) throw new Error("Git 워크트리에서 실행한다")
    file = join(root, file)
    let lines: string[]
    if (values.apply) {
      const gitDir = git(root, ["rev-parse", "--absolute-git-dir"])
      if (gitDir.code !== 0) throw new Error("워크트리의 Git 관리 폴더를 찾을 수 없다")
      const lock = join(gitDir.stdout.replace(/\r?\n$/, ""), "orch-fragments.lock")
      lines = withOwnerLock(lock, () => sync(root, true))
    } else {
      lines = sync(root, false)
    }
    console.log(lines.map((line) => (/^[-+]/.test(line) ? line : next(line, FRAGMENT_NEXT))).join("\n"))
    return 0
  } catch (error) {
    console.error(next(fragmentError(error instanceof FileError ? error.file : file, error), FRAGMENT_NEXT))
    return 2
  }
}

if (import.meta.main || (process.argv[1] && realpathSync(process.argv[1]) === fileURLToPath(import.meta.url))) process.exitCode = main(process.argv.slice(2))
