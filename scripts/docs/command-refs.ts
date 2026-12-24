#!/usr/bin/env node
// 문서와 변경 조각이 부르는 명령이 실제로 있는지 보는 검사. CI 의 문서 테스트(doc-script-refs.spec.ts)와 pre-commit 훅이 함께 쓴다.
//
// 사용: node scripts/docs/command-refs.ts <스테이징한 변경 조각 경로 ...>
//   경로는 지금 폴더(커밋하는 저장소의 최상위) 기준이다. 조각 내용과 스크립트가 있는지는 작업 트리가 아니라 인덱스로 본다.
//   `git add -N` 만 한 파일은 커밋에 들어가지 않으므로 인덱스에 없는 것으로 본다.
//   검사 코드와 명령 표는 작업 트리의 것을 불러온다. 명령 표(skills/orch/scripts/lib/commands.ts)에 스테이징하지 않은 변경이 있거나
//   추적되지 않으면 검사하지 않는다. CI 가 다시 본다.
//
// 검사:
//   - SKILL.md 가 있는 스킬의 조각은 orch doctor 의 checkScripts 로 본다(없는 `orch <묶음> <동작>`, 없는 스크립트)
//   - 모든 조각은 orch 를 옛 진입점이나 파일 경로로 부르지 않는지 본다(oldCallFinder)
//
// 출력: 표준 오류에 위반마다 한 줄. `MISSING <조각>:<줄> <경로>` 나 `OLD-CALL <조각>:<줄>: <줄 내용>`
// 종료 코드: 0 위반 없음, 3 위반이 있거나 스테이징된 조각을 읽지 못했다. 그 밖의 값은 검사를 실행하지 못한 것이다
//   (불러오는 파일의 문법 오류, git 실패, 스테이징하지 않은 명령 표). pre-commit 은 3 일 때만 커밋을 막는다

import { spawnSync } from "node:child_process"
import { mkdirSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { dirname, join, relative } from "node:path"
import { checkScripts } from "../../skills/orch/scripts/doctor/orch-doctor.ts"
import { SCRIPTS_DIR } from "../../skills/orch/scripts/lib/commands.ts"
import { isMain } from "../../modules/kit/is-main.ts"
import { SKILL_ROOTS } from "../lib/skill_paths.ts"

// pre-commit.ts 가 같은 값을 갖는다. 그쪽은 이 모듈을 불러오지 않는다
export const VIOLATION = 3
const COMMAND_TABLE = "skills/orch/scripts/lib/commands.ts"

function escapeRegExp(text: string): string {
  return text.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")
}

// orch 진입 스크립트 이름을 정규식의 선택지로 만든다(긴 이름 먼저). files 는 저장소 상대 경로 목록이다
export function entryNames(files: string[]): string {
  // 진입 스크립트는 묶음 폴더(scripts/<묶음>/) 아래에 있다. core, lib, handlers 는 진입 스크립트가 아니다
  const entries = new Set(
    files.flatMap((file) => {
      const found = /^skills\/orch\/scripts\/(?:(?!(?:core|lib|handlers)\/)[^/]+\/([^/]+)\.ts|([^/]+)\.py)$/.exec(file)
      return found ? [found[1] ?? found[2]] : []
    }),
  )
  return [...entries]
    .sort((a, b) => b.length - a.length)
    .map(escapeRegExp)
    .join("|")
}

// 문서 한 편에서 옛 꼴로 orch 를 부르는 줄을 `<경로>:<줄>: <내용>` 으로 돌려준다(docs/features/orch/orch-cli/spec.md 의 REQ8)
export function oldCallFinder(files: string[]): (rel: string, text: string) => string[] {
  const joined = entryNames(files)
  // 정규식의 \\b 는 Python 처럼 한글도 글자로 보게 \\p{L}, \\p{N} 으로 쓴다
  const old = new RegExp(`"\\$SKILL_DIR/bin/orch\\.ts"\\s+[a-z_-]+|(?:\\$SKILL_DIR|\\$\\{?ORCH_SCRIPTS\\}?)/(?:scripts/)?(?:[a-z]+/)?(?:${joined})\\.(?:ts|py)(?![\\p{L}\\p{N}_])`, "u")
  // 산문의 맨 `<이름>.ts --옵션` 도 옛 꼴이다. 새 꼴은 `orch <묶음> <동작>` 이라 파일 이름에 옵션을 붙여 부르지 않는다.
  // 머리 주석을 가리키는 파일 이름 언급(예: `merge_queue.ts` 의 머리 주석)은 뒤에 옵션이 없어 걸리지 않는다
  const bare = new RegExp(`(?<![\\p{L}\\p{N}_/.-])(?:${joined})\\.(?:ts|py)\\s+--?[a-z]`, "u")
  return (rel, text) => {
    const rows = text.split("\n")
    return rows.flatMap((row, i) => {
      if (row.includes("orch-compat") || (i > 0 && rows[i - 1].includes("orch-compat"))) return []
      return old.test(row) || bare.test(row) ? [`${rel}:${i + 1}: ${row.trim().slice(0, 120)}`] : []
    })
  }
}

// 인덱스의 스크립트 이름만 빈 파일로 만든 임시 폴더에 조각을 두고 checkScripts 를 돌린다. 내용은 읽지 않고 있는지만 본다.
// 문서(.md)는 조각만 두므로 다른 문서는 검사하지 않는다
function missingRefs(tracked: Set<string>, units: Map<string, Map<string, string>>): string[] {
  const hasCommand = (path: string) => tracked.has(join("skills/orch/scripts", relative(SCRIPTS_DIR, path)))
  const snapshot = realpathSync(mkdtempSync(join(tmpdir(), "fragment-refs-")))
  try {
    for (const path of tracked) {
      if (path.endsWith(".md") || !/^(?:skills|export-only-skills)\/(?:.*\/)?(?:scripts|bin)\//.test(path)) continue
      mkdirSync(dirname(join(snapshot, path)), { recursive: true })
      writeFileSync(join(snapshot, path), "")
    }
    return [...units].flatMap(([unit, texts]) => {
      mkdirSync(join(snapshot, unit, "changes"), { recursive: true })
      for (const [path, text] of texts) writeFileSync(join(snapshot, path), text)
      return checkScripts(join(snapshot, unit), hasCommand)
        .lines.filter((line) => line.startsWith("MISSING "))
        .map((line) => line.replace("MISSING ", `MISSING ${unit}/`))
    })
  } finally {
    rmSync(snapshot, { recursive: true, force: true })
  }
}

// 조각의 명령 참조 문제. files 는 인덱스의 파일 목록, read 는 스테이징된 내용이고 읽지 못하면 null 이다
export function fragmentRefProblems(files: string[], paths: string[], read: (path: string) => string | null): string[] {
  const problems: string[] = []
  const units = new Map<string, Map<string, string>>()
  const tracked = new Set(files)
  const oldCalls = oldCallFinder(files)
  for (const path of paths) {
    const [top, name, folder, ...rest] = path.split("/")
    if (![...SKILL_ROOTS, "extensions"].includes(top) || folder !== "changes" || rest.length !== 1) continue
    const text = read(path)
    if (text === null) {
      problems.push(`${path}: 스테이징된 내용을 읽지 못했다`)
      continue
    }
    problems.push(...oldCalls(path, text).map((line) => `OLD-CALL ${line}`))
    const unit = `${top}/${name}`
    if (!(SKILL_ROOTS as readonly string[]).includes(top) || !tracked.has(`${unit}/SKILL.md`)) continue
    units.set(unit, (units.get(unit) ?? new Map()).set(path, text))
  }
  if (units.size > 0) problems.push(...missingRefs(tracked, units))
  return problems
}

export function main(paths: string[], root: string = process.cwd(), run: typeof spawnSync = spawnSync): number {
  const git = (args: string[]) => run("git", args, { cwd: root, encoding: "utf8", maxBuffer: 64 * 1024 * 1024 })
  const names = (args: string[]) => {
    const listed = git(args)
    if (listed.error || listed.status !== 0) throw new Error(`인덱스의 파일 목록을 읽지 못했다: ${listed.error?.message ?? listed.stderr.trim()}`)
    return listed.stdout.split("\0").filter(Boolean)
  }
  // 작업 트리와 인덱스를 견줘 새로 더한 것으로 나오는 파일은 `git add -N` 만 한 것이다.
  // 옛 파일을 지웠으면 git 이 이름 변경으로 묶으므로 --no-renames 로 푼다
  const intent = new Set(names(["diff", "--name-only", "--no-renames", "--diff-filter=A", "-z"]))
  const files = names(["ls-files", "-z"]).filter((file) => !intent.has(file))
  if (!files.includes(COMMAND_TABLE) || git(["diff", "--quiet", "--", COMMAND_TABLE]).status !== 0) {
    process.stderr.write(`명령 표에 스테이징하지 않은 변경이 있다: ${COMMAND_TABLE}\n`)
    return 1
  }
  const read = (path: string) => {
    const blob = git(["show", `:${path}`])
    return blob.error || blob.status !== 0 ? null : blob.stdout
  }
  const problems = fragmentRefProblems(files, paths, read)
  for (const problem of problems) process.stderr.write(`${problem}\n`)
  return problems.length > 0 ? VIOLATION : 0
}

if (isMain(import.meta.url, import.meta.main)) process.exitCode = main(process.argv.slice(2))
