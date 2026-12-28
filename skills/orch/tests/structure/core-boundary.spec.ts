// core 의 의존과 순수 테스트의 실행 환경 경계를 소스에서 검사한다.
import assert from "node:assert/strict"
import { mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { basename, dirname, isAbsolute, join, relative, resolve } from "node:path"
import { test } from "node:test"
import { fileURLToPath } from "node:url"

const tests = dirname(fileURLToPath(import.meta.url))
const scripts = resolve(tests, "../../scripts")
const core = join(scripts, "core")
// core 가 함께 쓰는 modules 파일. 외부 상태를 읽지 않는 함수만 둔 파일이고, 이 파일도 아래에서 같은 규칙으로 검사한다(ADR-028)
const SHARED = [resolve(tests, "../../../../modules/kit/code-fence.ts"), resolve(tests, "../../../../modules/test-summary.ts")]

function sources(root: string): string[] {
  return readdirSync(root, { withFileTypes: true }).flatMap((entry) =>
    entry.isDirectory() ? sources(join(root, entry.name)) : entry.name.endsWith(".ts") && !entry.name.endsWith(".spec.ts") ? [join(root, entry.name)] : [],
  )
}

function dependencies(source: string) {
  // import type, 부수 효과 import 와 재수출도 같은 의존이다.
  return source.matchAll(/\b(?:import|export)\s+(?:(?:type\s+)?(?:[\w$]+(?:\s*,\s*)?)?(?:\{[^}]*\}|\*(?:\s+as\s+[\w$]+)?)?\s+from\s*)?['"]([^'"\n]+)['"]/g)
}

function issues(file: string, root = core): string[] {
  const source = readFileSync(file, "utf8")
  const found: string[] = []
  const report = (at: number, reason: string) => found.push(`${file}:${source.slice(0, at).split("\n").length}: ${reason}`)
  for (const match of dependencies(source)) {
    const name = match[1]
    const target = resolve(dirname(file), name)
    const rel = relative(root, target)
    const local = name.startsWith(".") && rel !== ".." && !rel.startsWith("../") && !isAbsolute(rel)
    // zod 는 설정 검사표(config-schema.ts) 하나만 쓴다(docs/adr/030-plugin-npm-dependencies.md)
    const schemaZod = name === "zod" && basename(file) === "config-schema.ts"
    if (!local && !SHARED.includes(target) && name !== "node:path" && name !== "node:crypto" && !schemaZod) report(match.index, `금지 import: ${name}`)
  }
  for (const rule of [/\bprocess\s*\./g, /\bDate\s*\.\s*now\s*\(/g, /\bnew\s+Date\s*\(\s*\)/g, /\brequire\s*\(/g, /\bimport\s*\(/g, /\bglobalThis\b/g]) {
    for (const match of source.matchAll(rule)) report(match.index, `외부 상태 접근: ${match[0]}`)
  }
  return found
}

function importCycles(root: string): string[] {
  const files = new Set(sources(root).sort())
  const visited = new Set<string>()
  const chain: string[] = []
  const cycles = new Set<string>()
  function visit(file: string): void {
    const start = chain.indexOf(file)
    if (start !== -1) {
      cycles.add([...chain.slice(start), file].map((entry) => relative(root, entry)).join(" -> "))
      return
    }
    if (visited.has(file)) return
    visited.add(file)
    chain.push(file)
    for (const [, name] of dependencies(readFileSync(file, "utf8"))) {
      if (!name.startsWith(".")) continue
      const target = resolve(dirname(file), name)
      if (files.has(target)) visit(target)
    }
    chain.pop()
  }
  for (const file of files) visit(file)
  return [...cycles]
}

function testIssues(file: string): string[] {
  const source = readFileSync(file, "utf8")
  const found: string[] = []
  const fakeImport = /(?:import|export)[^;]*?from\s*['"][^'"]*fixtures\/fake-bin\.ts['"]/g
  // core 테스트는 이 실행 파일 선택 환경에 기대지 않는다. 점 표기와 대괄호 표기를 함께 본다.
  const environment = /\b(?:process\s*\.\s*env|env)\s*(?:\.\s*(?:ORCA|GH|PATH)\b|\[\s*['"](?:ORCA|GH|PATH)['"]\s*\])/g
  const environmentMap = /[,{]\s*(?:ORCA|GH|PATH|['"](?:ORCA|GH|PATH)['"])\s*:/g
  for (const rule of [fakeImport, environment, environmentMap])
    for (const match of source.matchAll(rule)) found.push(`${file}:${source.slice(0, match.index).split("\n").length}: 순수 테스트의 외부 실행 환경`)
  return found
}

test("core 는 허용한 순수 의존과 입력 값만 쓴다", () => {
  const files = sources(core)
  assert.ok(files.length > 0)
  assert.deepEqual(
    files.flatMap((file) => issues(file)),
    [],
  )
  // 범위를 파일 자신으로 좁혀, 같은 폴더의 다른 파일을 거쳐 외부 상태를 읽는 것도 막는다
  assert.deepEqual(
    SHARED.flatMap((file) => issues(file, file)),
    [],
  )
  const specs = readdirSync(core).filter((name) => name.endsWith(".spec.ts"))
  assert.deepEqual(
    specs.flatMap((name) => testIssues(join(core, name))),
    [],
  )
})

// lib 맨 위에는 모든 명령 묶음이 쓰는 실행 기반만 둔다. 폴더 규칙은 docs/code-architecture.md 의 orch 스크립트 구조 절이 소유한다
const LIB_TOP = [
  "args",
  "bundle",
  "commands",
  "config",
  "config-reference-file.schema",
  "config-reference-stamp",
  "config-reference.schema",
  "env",
  "flock",
  "folder-paths",
  "folder-place",
  "fs",
  "git",
  "install-record",
  "orca",
  "orca-rejected-flags",
  "orca-rejected-flags.schema",
  "output",
  "owner-lock",
  "paths",
  "private-words",
  "private-words.schema",
  "proc",
  "process",
  "py",
  "repo-visibility.schema",
  "retired",
  "state-folders",
  "state-layout",
  "state-marker.schema",
  "state-move",
  "state-move-hold.schema",
  "state-move-last.schema",
  "state-move.schema",
  "state-mover-lock.schema",
  "state-section-mark.schema",
  "state-unknown.schema",
  "stdout-pipe",
  "terminal-rebind",
  "work-folder",
  "usage-mark",
]

function libTopFiles(lib: string): string[] {
  return readdirSync(lib, { withFileTypes: true })
    .filter((entry) => entry.isFile() && entry.name.endsWith(".ts") && !entry.name.endsWith(".spec.ts"))
    .map((entry) => entry.name.slice(0, -3))
    .sort()
}

// lib 맨 위는 하위 폴더를, github/ 는 맨 위와 github/ 밖의 하위 폴더를 import 하지 않는다. lib 밖(core 등)은 이 검사가 보지 않는다
function libLayerIssues(lib: string): string[] {
  const found: string[] = []
  const files = [...libTopFiles(lib).map((name) => join(lib, `${name}.ts`)), ...sources(join(lib, "github"))]
  for (const file of files) {
    const own = relative(lib, dirname(file))
    for (const match of dependencies(readFileSync(file, "utf8"))) {
      if (!match[1].startsWith(".")) continue
      const rel = relative(lib, resolve(dirname(file), match[1]))
      if (rel.startsWith("..") || isAbsolute(rel)) continue
      const folder = dirname(rel) === "." ? "" : rel.split("/")[0]
      if (folder !== "" && folder !== own) found.push(`${relative(lib, file)}: ${match[1]}`)
    }
  }
  return found
}

test("lib 맨 위에는 정한 파일만 있다", () => {
  assert.deepEqual(libTopFiles(join(scripts, "lib")), [...LIB_TOP].sort())
})

// 예외 하나. orca 를 부르는 명령은 lib/orca.ts 를 불러오므로 두 맥 경계 판정(multi-mac/orca-direct.ts)을 거기서 등록한다.
// lib/orca.ts 를 불러오지 않는 hooks/worktree-create.ts 는 등록되지 않아, PATH 에 래퍼가 있으면 래퍼를 거친다.
// 명령마다 등록하면 빠뜨린 명령이 조용히 래퍼 프로세스를 다시 띄운다
const LAYER_EXCEPTIONS = ["orca.ts: ./multi-mac/orca-direct.ts"]

test("lib 맨 위와 github 는 정한 예외 말고 다른 lib 하위 폴더를 import 하지 않는다", () => {
  assert.deepEqual(libLayerIssues(join(scripts, "lib")), LAYER_EXCEPTIONS)
})

test("폴더 규칙 검사는 맨 위의 새 파일과 하위 폴더를 가리키는 import 를 잡는다", () => {
  const lib = mkdtempSync(join(tmpdir(), "lib-layers-"))
  try {
    mkdirSync(join(lib, "github"))
    mkdirSync(join(lib, "board"))
    writeFileSync(join(lib, "args.ts"), "import { x } from '../core/json.ts'\nimport { y } from './proc.ts'\n")
    writeFileSync(join(lib, "proc.ts"), "export const y = 1\n")
    writeFileSync(join(lib, "github", "gh.ts"), "import { y } from '../proc.ts'\nimport type { T } from './types.ts'\n")
    writeFileSync(join(lib, "board", "board.ts"), "import { y } from '../proc.ts'\n")
    assert.deepEqual(libTopFiles(lib), ["args", "proc"])
    assert.deepEqual(libLayerIssues(lib), [])
    writeFileSync(join(lib, "new-top.ts"), "export * from './board/board.ts'\n")
    writeFileSync(join(lib, "github", "gh.ts"), "import { b } from '../board/board.ts'\n")
    assert.deepEqual(libTopFiles(lib), ["args", "new-top", "proc"])
    assert.deepEqual(libLayerIssues(lib), ["new-top.ts: ./board/board.ts", "github/gh.ts: ../board/board.ts"])
  } finally {
    rmSync(lib, { recursive: true, force: true })
  }
})

test("orch 스크립트의 정적 import 는 순환하지 않는다", () => {
  assert.deepEqual(importCycles(scripts), [])
})

test("여러 파일에 걸친 순환은 경로를 표시하고 공유 의존은 허용한다", () => {
  const dir = mkdtempSync(join(tmpdir(), "import-cycles-"))
  const a = join(dir, "a.ts")
  const b = join(dir, "b.ts")
  const c = join(dir, "c.ts")
  try {
    writeFileSync(a, "import type { Value } from './b.ts'\nimport './c.ts'\n")
    writeFileSync(b, "export { value } from './c.ts'\n")
    writeFileSync(c, "export const value = 1\n")
    assert.deepEqual(importCycles(dir), [])
    writeFileSync(c, "import './a.ts'\n")
    assert.deepEqual(importCycles(dir), ["a.ts -> b.ts -> c.ts -> a.ts"])
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
})

test("금지 import 와 외부 상태 접근은 임시 파일의 줄 번호로 거부한다", () => {
  const dir = mkdtempSync(join(tmpdir(), "core-boundary-"))
  const file = join(dir, "bad.ts")
  try {
    for (const source of [
      "import type { Value } from '../lib/value.ts'",
      "import { readFile } from 'node:fs'",
      "export * from '../lib/value.ts'",
      "import 'node:fs'",
      "pro" + "cess.env.X",
      "Date" + ".now()",
      "new " + "Date()",
      "requ" + 'ire("x")',
      "imp" + 'ort("x")',
      "global" + "This",
    ]) {
      writeFileSync(file, "// 첫 줄\n" + source + "\n")
      assert.match(issues(file, dir).join("\n"), /bad\.ts:2:/, source)
    }
    writeFileSync(file, "import type { Value } from './value.ts'\nimport { basename } from 'node:path'\nimport { createHash } from 'node:crypto'\n")
    assert.deepEqual(issues(file, dir), [])
    // modules 는 정한 파일만 가져올 수 있고, 그 파일은 옆 파일도 가져오지 못한다
    writeFileSync(file, `import { lineKinds } from '${relative(dir, SHARED[0])}'\n`)
    assert.deepEqual(issues(file, dir), [])
    writeFileSync(file, `import { write } from '${relative(dir, join(dirname(SHARED[0]), "io.ts"))}'\n`)
    assert.match(issues(file, dir).join("\n"), /bad\.ts:1: 금지 import: .*io\.ts/)
    writeFileSync(file, "import { write } from './io.ts'\n")
    assert.match(issues(file, file).join("\n"), /bad\.ts:1: 금지 import: \.\/io\.ts/)
    // zod 는 config-schema.ts 만 가져올 수 있다
    writeFileSync(file, "import * as z from 'zod'\n")
    assert.match(issues(file, dir).join("\n"), /bad\.ts:1: 금지 import: zod/)
    const schema = join(dir, "config-schema.ts")
    writeFileSync(schema, "import * as z from 'zod'\n")
    assert.deepEqual(issues(schema, dir), [])
    writeFileSync(file, "import { fakeBin } from './fixtures/" + "fake-bin.ts'\n")
    assert.equal(testIssues(file).length, 1)
    writeFileSync(file, "const settings = {" + "ORCA" + ': "fake"}\n')
    assert.equal(testIssues(file).length, 1)
    for (const expression of ["pro" + "cess.env." + "ORCA", 'env["' + "GH" + '"]', "pro" + 'cess.env["' + "PATH" + '"]']) {
      writeFileSync(file, expression + ' = "fake"\n')
      assert.equal(testIssues(file).length, 1, expression)
    }
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
})
