#!/usr/bin/env node
// 테스트 파일과 테스트 도우미가 자식 프로세스를 띄우면 실패한다(test-speed 스펙 DECISION20, 사용자 2026-12-14).
// 지금 띄우는 파일은 허용 목록(no-process-allowlist.txt)에 두고, 목록은 줄기만 한다.
// 목록에 없는 파일이 띄우면 NEW 로, 목록의 파일이 더는 띄우지 않거나 없어졌으면 STALE 로 실패한다.
// CI 에서는 check-no-process-tests.spec.ts 가 저장소 전체에 같은 판정을 돌린다.
//
// 사용: node scripts/test-runner/check-no-process-tests.ts [--repo DIR] [--json] [--prune]
//   --json   띄우는 파일마다 { path, reasons } 를 낸다. 묶음을 나눌 때 쓴다
//   --prune  허용 목록에서 STALE 만 지운다. 목록에 더하지는 않는다
//
// 대상(파일 시스템에서 찾는다. git 을 부르지 않는다. .git, node_modules, git 이 무시하는 작업 폴더(.orch, .omc), `.git` 이 든 하위 폴더(다른 워크트리)는 건너뛴다):
//   - 테스트 파일: `*.spec.ts`
//   - 테스트 도우미: 경로에 tests, test, fixtures, helpers, testkit 폴더가 든 .ts, .mts, .js, .mjs, .cjs 파일
//
// 띄운다고 보는 것(정적 분석이다):
//   - `node:child_process`(`child_process`)를 값으로 import, require, process.getBuiltinModule 로 받는다. `import type` 만 하면 띄우지 않는다
//   - orch 의 proc.ts 에서 늘 실제 프로세스를 띄우는 함수(runProcess, runGroup, runInherit)를 import 한다.
//     run, runAsync 는 withRun 으로 가짜를 넣을 수 있어 세지 않는다
//   - 띄우는 테스트 도우미를 상대 경로로 import 한다(도우미끼리도 따라간다). 제품 코드를 거쳐 띄우는 것은 보지 않는다
//
// 종료 코드: 0 NEW 도 STALE 도 없다, 1 있다, 2 사용법 오류나 허용 목록을 읽지 못했다

import { existsSync, readdirSync, readFileSync, writeFileSync } from "node:fs"
import { stripTypeScriptTypes } from "node:module"
import { join, posix, resolve } from "node:path"
import { isMain } from "../../modules/kit/is-main.ts"
import { WORK_FOLDER_NAMES } from "../../skills/orch/scripts/lib/work-folder.ts"
import { ALLOWLIST, parseAllowlist } from "./no-process-allowlist.ts"
import { blankComments, scanLiterals } from "./scan-literals.ts"
import { TEST_FILE, TEST_HELPER_FILE } from "./test-select.ts"

export { ALLOWLIST, parseAllowlist }

export type SourceFile = { path: string; source: string }
// 띄우는 파일과 그 까닭. 까닭은 `node:child_process`, `proc.ts runProcess` 같은 직접 호출이나 import 한 도우미 경로다
export type Spawning = Map<string, string[]>
export type Verdict = { added: [string, string[]][]; stale: string[] }

// 프로세스를 띄우기 전에 실행 차단을 확인하는 테스트다.
const BUILTIN_PROCESS_EXCEPTIONS = new Set(["skills/orch/tests/helpers/in-process.spec.ts"])

const CHILD_PROCESS = /^(?:node:)?child_process$/
const ALWAYS_SPAWNS = new Set(["runProcess", "runGroup", "runInherit"])
// 건너뛰는 폴더 이름. .claude 아래에도 테스트가 있어 점 폴더를 다 건너뛰지 않는다
const SKIP_DIRS = new Set([".git", "node_modules", ...WORK_FOLDER_NAMES, ".omc"])

export function isTestFile(path: string): boolean {
  return TEST_FILE.test(path)
}

export function isHelper(path: string): boolean {
  return !isTestFile(path) && TEST_HELPER_FILE.test(path)
}

// import 문의 이름 묶음에서 값으로 받는 이름. `type X` 와 `import type` 은 뺀다
function valueNames(clause: string): string[] {
  if (/^\s*type\s/.test(clause)) return []
  const out: string[] = []
  const braces = /\{([^}]*)\}/.exec(clause)
  const outside = clause.replace(/\{[^}]*\}/, "")
  for (const part of braces ? braces[1].split(",") : []) {
    const m = /^\s*(type\s+)?(\w+)/.exec(part)
    if (m && !m[1]) out.push(m[2])
  }
  for (const m of outside.matchAll(/\*(?:\s*as\s+\w+)?|\b\w+\b/g)) out.push(m[0].startsWith("*") ? "*" : m[0])
  return out
}

type Import = { clause: string | null; from: string; dynamic: boolean }

// import, export from, 동적 import, require 의 경로. 문자열과 주석 안의 글은 코드로 보지 않는다(scanLiterals 가 가린다).
// clause 는 정적 import 의 이름 묶음이고, 경로만 쓰는 import 와 동적 import 는 null 이다
function runtimeImportsSource(source: string): string {
  // 타입의 import(...) 는 TypeScript 파서가 지운다. 검사 입력이 구문상 불완전해도 기존 검색을 계속한다.
  if (!/\bimport\s*\(/.test(source)) return source
  try {
    return stripTypeScriptTypes(source, { mode: "transform" })
  } catch {
    return source
  }
}

// 이름 묶음의 길이에 제한이 없도록 앞 문자열이 끝난 곳부터 본다
export function importsOf(source: string): Import[] {
  source = blankComments(runtimeImportsSource(source))
  const out: Import[] = []
  let last = 0
  for (const lit of scanLiterals(source)) {
    const before = source.slice(last, lit.start)
    last = lit.end
    const dynamic = /\b(?:import|require)\s*\(\s*$/.test(before)
    const named = /(?:^|[\n;])\s*(import|export)\s+((?:type\s+)?(?:[^\s,{}*'"`;()]+\s*,?\s*)?(?:\*(?:\s*as\s+[^\s,{}*'"`;()]+)?|\{[^}]*\})?)\s*from\s*$/.exec(before)
    const bare = /(?:^|[\n;])\s*import\s*$/.test(before)
    if (dynamic || bare) out.push({ clause: null, from: lit.value, dynamic })
    // `export type { X } from` 은 타입만 넘긴다
    else if (named) out.push({ clause: named[1] === "export" && /^\s*type\s/.test(named[2]) ? "type x" : named[2].trimEnd(), from: lit.value, dynamic: false })
  }
  return out
}

// 파일이 스스로 띄우는 까닭. 없으면 빈 목록이다. path(저장소 상대 경로)를 주면 `./proc.ts` 같은 상대 경로를 그 파일 자리에서 푼다
export function directReasons(source: string, path = ""): string[] {
  const reasons = new Set<string>()
  for (const { clause, from } of importsOf(source)) {
    if (CHILD_PROCESS.test(from) && (clause === null || valueNames(clause).length > 0)) reasons.add("node:child_process")
    const target = path && /^\.\.?\//.test(from) ? posix.normalize(posix.join(posix.dirname(path), from)) : from
    if (/(?:^|\/)lib\/proc\.ts$/.test(target) && clause !== null) {
      for (const name of valueNames(clause)) if (ALWAYS_SPAWNS.has(name)) reasons.add(`proc.ts ${name}`)
    }
  }
  if (
    !BUILTIN_PROCESS_EXCEPTIONS.has(path) &&
    scanLiterals(source).some(({ value, start }) => CHILD_PROCESS.test(value) && /(?<![\w$.])process\s*\.\s*getBuiltinModule\s*\(\s*$/.test(source.slice(0, start)))
  )
    reasons.add("node:child_process")
  return [...reasons]
}

// 상대 경로로 import 한 파일(저장소 상대 경로). 타입만 받는 import 는 뺀다
export function localImports(path: string, source: string): string[] {
  const dir = posix.dirname(path)
  const specs = importsOf(source)
    .filter(({ clause }) => clause === null || !/^\s*type\s/.test(clause))
    .map(({ from }) => from)
  return [...new Set(specs.filter((s) => /^\.\.?\//.test(s)).map((s) => posix.normalize(posix.join(dir, s))))]
}

// 테스트 파일과 도우미 가운데 띄우는 것. 도우미를 import 하면 그 도우미가 띄울 때 띄운다고 본다
export function findSpawning(files: SourceFile[]): Spawning {
  const scanned = files.filter((f) => isTestFile(f.path) || isHelper(f.path))
  const direct = new Map(scanned.map((f) => [f.path, directReasons(f.source, f.path)]))
  const deps = new Map(scanned.map((f) => [f.path, localImports(f.path, f.source).filter((dep) => isHelper(dep) && direct.has(dep))]))
  // 띄우는 도우미 집합을 더 늘지 않을 때까지 넓힌다. 도우미끼리 서로 import 해도 끝난다
  const spawning = new Set([...direct].filter(([path, reasons]) => isHelper(path) && reasons.length > 0).map(([path]) => path))
  for (let grew = true; grew;) {
    grew = false
    for (const [path, list] of deps) {
      if (isHelper(path) && !spawning.has(path) && list.some((dep) => spawning.has(dep))) {
        spawning.add(path)
        grew = true
      }
    }
  }
  const out: Spawning = new Map()
  for (const { path } of scanned) {
    const reasons = [...(direct.get(path) as string[]), ...(deps.get(path) as string[]).filter((dep) => spawning.has(dep))]
    if (reasons.length > 0) out.set(path, reasons)
  }
  return out
}

export function compare(found: Spawning, allowed: string[]): Verdict {
  const allow = new Set(allowed)
  return {
    added: [...found].filter(([path]) => !allow.has(path)).sort(([a], [b]) => a.localeCompare(b)),
    stale: allowed.filter((path) => !found.has(path)).sort(),
  }
}

export function render(found: Spawning, allowed: string[], verdict: Verdict): string[] {
  return [
    ...verdict.added.map(([path, reasons]) => `NEW ${path} (${reasons.join(", ")}) 새 테스트가 프로세스를 띄운다. 판단은 함수로 부르고 GitHub, git 은 메모리 가짜로 바꾼다`),
    ...verdict.stale.map((path) => `STALE ${path} 더는 프로세스를 띄우지 않는다. ${ALLOWLIST} 에서 뺀다(--prune)`),
    `결과: 프로세스를 띄우는 테스트 파일 ${found.size}개(허용 목록 ${allowed.length}개), 새로 띄우는 파일 ${verdict.added.length}개, 목록에서 뺄 파일 ${verdict.stale.length}개`,
  ]
}

// 허용 목록에서 지울 경로를 뺀 글. 주석과 순서는 그대로 둔다
export function pruneAllowlist(text: string, stale: string[]): string {
  const drop = new Set(stale)
  return text
    .split("\n")
    .filter((line) => !drop.has(line.trim()))
    .join("\n")
}

// 저장소 안의 테스트 파일과 도우미. 다른 워크트리(`.git` 이 든 하위 폴더)와 SKIP_DIRS 는 건너뛴다
export function listSources(repo: string): SourceFile[] {
  const out: SourceFile[] = []
  const walk = (rel: string) => {
    const full = rel ? join(repo, rel) : repo
    if (rel && existsSync(join(full, ".git"))) return
    for (const entry of readdirSync(full, { withFileTypes: true })) {
      if (SKIP_DIRS.has(entry.name)) continue
      const path = rel ? `${rel}/${entry.name}` : entry.name
      if (entry.isDirectory()) walk(path)
      else if (entry.isFile() && (isTestFile(path) || isHelper(path))) out.push({ path, source: readFileSync(join(repo, path), "utf8") })
    }
  }
  walk("")
  return out.sort((a, b) => a.path.localeCompare(b.path))
}

function main(argv: string[]): number {
  let repo = join(import.meta.dirname, "..", "..")
  let json = false
  let prune = false
  for (let i = 0; i < argv.length; i++) {
    if (argv[i] === "--json") json = true
    else if (argv[i] === "--prune") prune = true
    else if (argv[i] === "--repo" && argv[i + 1] !== undefined) repo = resolve(argv[++i])
    else {
      process.stderr.write("사용: node scripts/test-runner/check-no-process-tests.ts [--repo DIR] [--json] [--prune]\n")
      return 2
    }
  }
  const found = findSpawning(listSources(repo))
  if (json) {
    process.stdout.write(
      `${JSON.stringify(
        [...found].map(([path, reasons]) => ({ path, reasons })),
        null,
        2,
      )}\n`,
    )
    return 0
  }
  const listFile = join(repo, ALLOWLIST)
  let text: string
  try {
    text = readFileSync(listFile, "utf8")
  } catch {
    process.stderr.write(`허용 목록을 읽지 못했다: ${listFile}\n`)
    return 2
  }
  let allowed = parseAllowlist(text)
  let verdict = compare(found, allowed)
  if (prune && verdict.stale.length > 0) {
    writeFileSync(listFile, pruneAllowlist(text, verdict.stale))
    process.stdout.write(`허용 목록에서 ${verdict.stale.length}개를 뺐다\n`)
    allowed = allowed.filter((path) => !verdict.stale.includes(path))
    verdict = compare(found, allowed)
  }
  process.stdout.write(`${render(found, allowed, verdict).join("\n")}\n`)
  return verdict.added.length > 0 || verdict.stale.length > 0 ? 1 : 0
}

if (isMain(import.meta.url, import.meta.main)) process.exitCode = main(process.argv.slice(2))
