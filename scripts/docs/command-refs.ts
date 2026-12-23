#!/usr/bin/env node
// 문서와 변경 조각이 부르는 명령이 실제로 있는지 보는 검사. CI 의 문서 테스트(doc-script-refs.spec.ts)와 pre-commit 훅이 함께 쓴다.
//
// 사용: node scripts/docs/command-refs.ts <스테이징한 변경 조각 경로 ...>
//   경로는 지금 폴더(커밋하는 저장소의 최상위) 기준이다. 내용은 작업 트리가 아니라 인덱스에서 읽는다.
//
// 검사:
//   - SKILL.md 가 있는 스킬의 조각은 orch doctor 의 checkScripts 로 본다(없는 `orch <묶음> <동작>`, 없는 스크립트)
//   - 모든 조각은 orch 를 옛 진입점이나 파일 경로로 부르지 않는지 본다(oldCallFinder)
//
// 출력: 표준 오류에 위반마다 한 줄. `MISSING <조각>:<줄> <경로>` 나 `OLD-CALL <조각>:<줄>: <줄 내용>`
// 종료 코드: 0 위반 없음, 1 위반이 있거나 스테이징된 내용을 읽지 못했다

import { spawnSync } from "node:child_process"
import { globSync, mkdirSync, mkdtempSync, readdirSync, rmSync, symlinkSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { basename, dirname, join } from "node:path"
import { checkScripts } from "../../skills/orch/scripts/doctor/orch-doctor.ts"
import { isMain } from "../../modules/kit/is-main.ts"
import { isFile, SKILL_ROOTS } from "../lib/skill_paths.ts"

const ROOT = join(import.meta.dirname, "..", "..")

function escapeRegExp(text: string): string {
  return text.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")
}

// orch 진입 스크립트 이름을 정규식의 선택지로 만든다(긴 이름 먼저)
export function entryNames(root: string = ROOT): string {
  const scripts = join(root, "skills/orch/scripts")
  // 진입 스크립트는 묶음 폴더(scripts/<묶음>/) 아래에 있다. core, lib, handlers 는 진입 스크립트가 아니다
  const entries = new Set(
    globSync("*/*.ts", { cwd: scripts })
      .filter((p) => !["core", "lib", "handlers"].includes(dirname(p)))
      .map((p) => basename(p, ".ts")),
  )
  for (const p of globSync("*.py", { cwd: scripts })) entries.add(basename(p, ".py"))
  return [...entries]
    .sort((a, b) => b.length - a.length)
    .map(escapeRegExp)
    .join("|")
}

// 문서 한 편에서 옛 꼴로 orch 를 부르는 줄을 `<경로>:<줄>: <내용>` 으로 돌려준다(docs/features/orch/orch-cli/spec.md 의 REQ8)
export function oldCallFinder(root: string = ROOT): (rel: string, text: string) => string[] {
  const joined = entryNames(root)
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

// 스킬 하나의 조각만 checkScripts 에 보인다. 임시 폴더에 changes/ 만 실제 파일로 두고 나머지는 링크한다.
// checkScripts 는 링크한 문서를 읽지 않아 스테이징한 조각만 보고, 조각이 가리키는 스크립트는 링크로 찾는다
function missingRefs(root: string, unit: string, texts: Map<string, string>): string[] {
  const snapshot = mkdtempSync(join(tmpdir(), "fragment-refs-"))
  try {
    const parent = join(snapshot, dirname(unit))
    const skill = join(snapshot, unit)
    mkdirSync(join(skill, "changes"), { recursive: true })
    for (const name of readdirSync(join(root, dirname(unit)))) {
      if (name !== basename(unit)) symlinkSync(join(root, dirname(unit), name), join(parent, name))
    }
    for (const name of readdirSync(join(root, unit))) {
      if (name !== "changes") symlinkSync(join(root, unit, name), join(skill, name))
    }
    for (const [path, text] of texts) writeFileSync(join(skill, "changes", basename(path)), text)
    return checkScripts(skill)
      .lines.filter((line) => line.startsWith("MISSING "))
      .map((line) => line.replace("MISSING ", `MISSING ${unit}/`))
  } finally {
    rmSync(snapshot, { recursive: true, force: true })
  }
}

// 조각의 명령 참조 문제. read 는 스테이징된 내용이고 읽지 못하면 null 이다
export function fragmentRefProblems(root: string, paths: string[], read: (path: string) => string | null): string[] {
  const problems: string[] = []
  const units = new Map<string, Map<string, string>>()
  const oldCalls = oldCallFinder(root)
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
    if (!(SKILL_ROOTS as readonly string[]).includes(top) || !isFile(join(root, unit, "SKILL.md"))) continue
    units.set(unit, (units.get(unit) ?? new Map()).set(path, text))
  }
  for (const [unit, texts] of units) problems.push(...missingRefs(root, unit, texts))
  return problems
}

export function main(paths: string[], root: string = process.cwd()): number {
  const read = (path: string) => {
    const blob = spawnSync("git", ["show", `:${path}`], { cwd: root, encoding: "utf8" })
    return blob.error || blob.status !== 0 ? null : blob.stdout
  }
  const problems = fragmentRefProblems(root, paths, read)
  for (const problem of problems) process.stderr.write(`${problem}\n`)
  return problems.length > 0 ? 1 : 0
}

if (isMain(import.meta.url, import.meta.main)) process.exitCode = main(process.argv.slice(2))
