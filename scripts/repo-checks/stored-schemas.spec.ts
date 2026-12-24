// 저장 파일의 형식이 코드 옆 schema 파일(*.schema.ts) 하나에만 정의돼 있는지 본다. 규칙은 docs/data-schema.md 의 「관리 원칙」 이다.
//
// stored-schemas-backlog.json 은 아직 schema 파일로 옮기지 않은 상태 파일의 이름을 폴더마다 적은 목록이다. 옮긴 PR 이 그 줄을 지운다.
// 새 상태 파일은 여기에 더하지 않고 schema 파일을 만든다. 여러 PR 이 서로 다른 폴더의 줄을 지워도 충돌하지 않게 빈 목록도 두 줄로 둔다(formatBacklog).

import assert from "node:assert/strict"
import { globSync, readFileSync } from "node:fs"
import { dirname, join } from "node:path"
import { describe, test } from "node:test"
import { isWholeFolder, STATE_FOLDERS, UNKNOWN } from "../../skills/orch/scripts/lib/state-folders.ts"
import { COMMAND, DOC, loadSchemas, renderIndex, replaceIndex, schemaFiles, schemaProblems, type Stored } from "../docs/render-schema-index.ts"

const ROOT = join(import.meta.dirname, "..", "..")
const BACKLOG = "scripts/repo-checks/stored-schemas-backlog.json"
const FOLDERS = "skills/orch/scripts/lib/state-folders.ts"

const read = (path: string): string => readFileSync(join(ROOT, path), "utf8")

// 폴더마다의 상태 이름. STATE_FOLDERS 와 옮길 목록이 같은 꼴이다
type Names = Record<string, readonly string[]>

// 상태 이름의 새 배치 경로. 폴더 전체가 상태 하나인 `gh` 는 그 안의 파일을 적은 이름(`gh/<파일>`)도 폴더를 겹쳐 적지 않는다
function statePaths(folders: Names): string[] {
  return Object.entries(folders).flatMap(([folder, names]) => names.map((name) => (isWholeFolder(name.split("/")[0]) ? `store/${name}` : `store/${folder}/${name}`)))
}

// 옮길 목록 파일의 글. 폴더는 STATE_FOLDERS 순서이고 빈 목록도 여는 줄과 닫는 줄을 나눈다
function formatBacklog(folders: readonly string[], backlog: Names): string {
  const blocks = folders.map((folder) =>
    [`  ${JSON.stringify(folder)}: [`, ...(backlog[folder]?.length ? [backlog[folder].map((name) => `    ${JSON.stringify(name)}`).join(",\n")] : []), "  ]"].join("\n"),
  )
  return `{\n${blocks.join(",\n")}\n}\n`
}

const within = (path: string, state: string): boolean => path === state || path.startsWith(`${state}/`)

// states 는 상태 파일이나 폴더의 경로, defined 는 schema 파일이 정의한 경로다.
// 잠금(`.lock`)은 형식을 정의하지 않아도 되고, 정의하면 잠금 이름이나 잠그는 파일의 이름이 states 에 있어야 한다.
// 폴더를 정하지 못한 파일을 두는 `store/unknown/` 은 담는 이름이 정해져 있지 않아 STATE_FOLDERS 에 없어도 된다.
// 형식이 여럿인 폴더를 일부만 옮기면 남은 것을 `<폴더>/<파일>` 로 목록에 적는다. 폴더 이름만 두면 무엇이 남았는지 모른다
function backlogProblems(states: readonly string[], defined: readonly string[], backlog: readonly string[]): string[] {
  const known = (path: string) => states.some((state) => within(path, state) || within(path.replace(/\.lock$/, ""), state))
  return [
    ...states
      .filter((state) => !state.endsWith(".lock") && ![...defined, ...backlog].some((path) => within(path, state)))
      .map((state) => `${state}: 형식 정의가 없다. 이 파일을 쓰는 코드 옆에 <이름>.schema.ts 를 만들고 ${COMMAND} 를 돌린다. ${BACKLOG} 에는 더하지 않는다`),
    ...defined
      .filter((path) => path.startsWith("store/") && !within(path, `store/${UNKNOWN}`) && !known(path))
      .map((path) => `${path}: ${FOLDERS} 의 STATE_FOLDERS 에 없는 경로다. 이 경로를 적은 schema 파일의 STORED.path 를 고치거나, 없앤 상태면 schema 파일을 지운다`),
    ...backlog
      .filter((path) => defined.some((done) => within(done, path)))
      .map((path) => `${path}: schema 파일로 옮겼다. ${BACKLOG} 에서 이 줄을 지운다. 이 폴더에 옮기지 않은 형식이 남았으면 그 형식마다 <폴더>/<파일> 줄로 바꾼다`),
    ...backlog.filter((path) => !known(path)).map((path) => `${path}: ${FOLDERS} 의 STATE_FOLDERS 에 없다. ${BACKLOG} 에서 이 줄을 지운다`),
  ]
}

// 실행할 때 불러오는 모듈 이름. `import type` 은 실행할 때 사라져 세지 않는다. 이름 뒤의 주석은 runtime-policy.ts 의 STATIC_IMPORTS 처럼 통째로 넘긴다
function runtimeImports(text: string): string[] {
  return [
    ...text.matchAll(
      /^(?:import|export)\s+(?!type\b)(?:(?:\/\/(?:(?!\*\/)[^\n])*\n|\/\*(?!\/)(?:(?!\*\/)[^\n])*\*\/|\/(?!\/(?:(?!\*\/)[^\n])*\n|\*(?!\/)(?:(?!\*\/)[^\n])*\*\/)|[^"'`;/])*?\bfrom\s+)?["']([^"']+)["']/gm,
    ),
  ].map((m) => m[1])
}

const FILE_IO = /^(?:node:)?fs(?:\/promises)?$|\/(?:fs|state-layout)\.ts$/

// schema 파일이 파일을 읽고 쓰는 모듈이나 zod 를 불러오는 곳. zod 는 거쳐서 불러와도 의존 설치가 실패한 머신에서 죽으므로 끝까지 따라간다
function importProblems(file: string, readText: (path: string) => string): string[] {
  const out = runtimeImports(readText(file))
    .filter((name) => FILE_IO.test(name))
    .map((name) => `${file}: ${name} 를 import 하지 않는다. 파일을 읽고 쓰는 일은 이 형식을 쓰는 코드에 둔다`)
  const seen = new Set([file])
  for (const from of seen) {
    for (const name of runtimeImports(readText(from))) {
      if (name === "zod" || name.startsWith("zod/")) out.push(`${file}: zod 를 불러온다${from === file ? "" : `(${from})`}. 의존 설치가 실패한 머신에서도 상태를 읽게 zod 없이 확인한다`)
      if (name.startsWith(".")) seen.add(join(dirname(from), name))
    }
  }
  return out
}

// STORED 는 문서의 목차를 만드는 데만 쓴다. 실행 코드가 STORED.path 로 파일을 열면 새 배치와 옛 배치를 구분하지 못한다.
// 이름을 바꿔 가져오는 import 도 STORED 라는 글자가 남고, 글자가 남지 않는 통째 import 는 따로 잡는다
const WHOLE_IMPORT = /(?:\*(?:\s+as\s+\w+)?\s+from\s+|\bimport\s*\(\s*)["'`][^"'`]*\.schema\.ts["'`]/

function storedUses(file: string, text: string): string[] {
  return text.split("\n").flatMap((line, i) => {
    if (/^\s*(?:\/\/|\*|\/\*)/.test(line) || (file.endsWith(".schema.ts") && line === "export const STORED = {")) return []
    if (!/\bSTORED\b/.test(line) && !WHOLE_IMPORT.test(line)) return []
    return [`${file}:${i + 1}: 실행 코드에서 STORED 를 쓰지 않는다. 형식은 타입과 읽기 함수만 이름으로 import 하고, 파일은 skills/orch/scripts/lib/state-layout.ts 의 stateFile 로 연다`]
  })
}

// 목차를 만드는 scripts/docs/ 와 테스트를 뺀 코드
function codeFiles(): string[] {
  return globSync("{skills,export-only-skills,extensions,modules,scripts,githooks,.claude/skills}/**/*.{ts,js,mjs}", { cwd: ROOT, exclude: (name) => /(?:^|\/)node_modules$/.test(name) }).filter(
    (file) => !file.startsWith("scripts/docs/") && !/\.(?:spec|test)\.ts$/.test(file),
  )
}

describe("저장 파일의 형식 정의", () => {
  test("schema 파일의 STORED 가 비지 않았고, 설명이 한 문장이고, 경로가 겹치지 않는다", async () => {
    assert.deepEqual(schemaProblems(await loadSchemas(ROOT)), [])
  })

  test("docs/data-schema.md 의 목차가 schema 파일과 같다", async () => {
    const doc = read(DOC)
    assert.ok(replaceIndex(doc, renderIndex(await loadSchemas(ROOT))) === doc, `${DOC} 의 목차가 schema 파일과 다르다. ${COMMAND} 를 돌리고 바뀐 문서를 함께 커밋한다`)
  })

  test("상태 파일마다 schema 파일이 있거나 아직 옮기지 않은 목록에 있고, 옮긴 것은 목록에 없다", async () => {
    const defined = (await loadSchemas(ROOT)).map(({ stored }) => (stored as Stored).path)
    assert.deepEqual(backlogProblems(statePaths(STATE_FOLDERS), defined, statePaths(JSON.parse(read(BACKLOG)))), [])
  })

  test("옮길 목록은 폴더마다 나뉘고, 목록이 빈 폴더도 여는 줄과 닫는 줄을 남긴다", () => {
    const text = read(BACKLOG)
    assert.equal(text, formatBacklog(Object.keys(STATE_FOLDERS), JSON.parse(text)), `${BACKLOG} 에서는 옮긴 이름의 줄만 지운다. 폴더 이름과 대괄호 줄은 목록이 비어도 그대로 둔다`)
  })

  test("schema 파일은 파일을 읽거나 쓰는 모듈과 zod 를 불러오지 않는다", () => {
    assert.deepEqual(
      schemaFiles(ROOT).flatMap((file) => importProblems(file, read)),
      [],
    )
  })
})

describe("STORED 의 쓰임", () => {
  test("실행 코드는 STORED 를 가져오지 않는다", () => {
    const files = codeFiles()
    assert.ok(files.includes("skills/orch/scripts/loop/steps/queue-turns.ts"))
    assert.deepEqual(
      files.flatMap((file) => storedUses(file, read(file))),
      [],
    )
  })

  test("이름을 바꾼 import, 통째 import, 정의한 파일 안에서 쓰는 것을 모두 잡고 타입과 읽기 함수는 허용한다", () => {
    for (const line of [
      'import { STORED } from "./a.schema.ts"',
      'import { STORED as A } from "./a.schema.ts"',
      'import * as a from "./a.schema.ts"',
      'export * from "./a.schema.ts"',
      'const a = await import("./a.schema.ts")',
      "  STORED,",
      "readFileSync(join(root, STORED.path))",
    ]) {
      assert.equal(storedUses("skills/orch/scripts/a.ts", line).length, 1, line)
    }
    const schema = 'export const STORED = {\n  path: "store/a.json",\n}\n'
    assert.deepEqual(storedUses("a.schema.ts", schema), [])
    assert.equal(storedUses("a.schema.ts", `${schema}export const file = STORED.path\n`).length, 1)
    assert.deepEqual(storedUses("skills/orch/scripts/a.ts", '// STORED 설명\nimport { parseA, type A } from "./a.schema.ts"\n'), [])
  })
})

describe("검사가 잡는 것", () => {
  test("schema 파일 없이 상태 파일 이름을 더하면 실패하고, 만들 파일과 돌릴 명령을 알린다", async () => {
    const defined = (await loadSchemas(ROOT)).map(({ stored }) => (stored as Stored).path)
    const added = { ...STATE_FOLDERS, notices: [...STATE_FOLDERS.notices, "brand-new.json", "brand-new.lock"] }
    const problems = backlogProblems(statePaths(added), defined, statePaths(JSON.parse(read(BACKLOG))))
    assert.equal(problems.length, 1)
    assert.match(problems[0], /^store\/notices\/brand-new\.json: .*<이름>\.schema\.ts.*render-schema-index\.ts/)
  })

  test("옮긴 이름이나 없어진 이름이 목록에 남아 있으면 실패한다", () => {
    assert.match(backlogProblems(["store/a.json"], ["store/a.json"], ["store/a.json"]).join("\n"), /^store\/a\.json: schema 파일로 옮겼다/)
    assert.match(backlogProblems([], [], ["store/gone.json"]).join("\n"), /^store\/gone\.json: .*STATE_FOLDERS 에 없다/)
  })

  test("옮길 목록의 한 폴더를 비워도 다른 폴더의 줄은 바뀌지 않는다", () => {
    const folders = ["loop", "merge"]
    assert.equal(formatBacklog(folders, { loop: ["a", "b"], merge: ["c"] }), '{\n  "loop": [\n    "a",\n    "b"\n  ],\n  "merge": [\n    "c"\n  ]\n}\n')
    assert.equal(formatBacklog(folders, { loop: [], merge: ["c"] }), '{\n  "loop": [\n  ],\n  "merge": [\n    "c"\n  ]\n}\n')
  })

  test("STATE_FOLDERS 에 없는 경로를 정의하면 실패하고, 머신 폴더의 경로는 보지 않는다", () => {
    const states = ["store/notices/a.json"]
    assert.match(backlogProblems(states, ["store/notices/a.json", "store/notice/a.json"], []).join("\n"), /^store\/notice\/a\.json: .*STORED\.path 를 고치거나/)
    assert.deepEqual(backlogProblems(states, ["store/notices/a.json", "~/.cache/orch/b.json"], []), [])
  })

  test("폴더를 정하지 못한 파일을 두는 폴더는 STATE_FOLDERS 에 없어도 정의할 수 있고, 이름이 비슷한 폴더는 잡는다", () => {
    assert.deepEqual(backlogProblems([], ["store/unknown/"], []), [])
    assert.equal(backlogProblems([], ["store/unknowns/"], []).length, 1)
  })

  test("형식이 여럿인 폴더를 일부만 옮기면 폴더 줄을 남은 파일의 줄로 바꾸게 한다", () => {
    const states = ["store/board/handoffs"]
    const seen = ["store/board/handoffs/seen.json"]
    assert.match(backlogProblems(states, seen, states).join("\n"), /^store\/board\/handoffs: .*<폴더>\/<파일> 줄로 바꾼다/)
    assert.deepEqual(backlogProblems(states, seen, ["store/board/handoffs/<인계 번호>.json"]), [])
    assert.deepEqual(backlogProblems(states, [...seen, "store/board/handoffs/<인계 번호>.json"], []), [])
    assert.equal(backlogProblems(states, seen, seen).length, 1)
  })

  test("잠금은 정의가 없어도 되고, 정의하면 있는 이름인지 본다", () => {
    const states = ["store/notices/orphans.lock", "store/board/approvals.json"]
    const approvals = "store/board/approvals.json"
    assert.deepEqual(backlogProblems(states, [approvals], []), [])
    assert.deepEqual(backlogProblems(states, [approvals, "store/notices/orphans.lock", "store/board/approvals.json.lock"], []), [])
    assert.equal(backlogProblems(states, [approvals, "store/notices/none.lock"], []).length, 1)
  })

  test("폴더 전체가 상태 하나인 gh 도 남은 파일을 목록에 적으면 옮긴 것을 알아본다", () => {
    const left = statePaths({ gh: ["gh/cache/<키>.json", "gh/rate-limit.json"] })
    assert.deepEqual(left, ["store/gh/cache/<키>.json", "store/gh/rate-limit.json"])
    assert.match(backlogProblems(["store/gh"], ["store/gh/cache/<키>.json"], left).join("\n"), /^store\/gh\/cache\/<키>\.json: schema 파일로 옮겼다[^\n]*$/)
  })

  test("이름 앞부분만 같은 경로는 그 폴더의 것으로 보지 않는다", () => {
    assert.equal(backlogProblems(["store/merge/bot-prs", "store/merge/bot-prs.json"], ["store/merge/bot-prs.json"], []).length, 1)
    assert.deepEqual(statePaths({ gh: ["gh"], notices: ["orphans.json", "orphans.lock"] }), ["store/gh", "store/notices/orphans.json", "store/notices/orphans.lock"])
  })

  test("파일을 다루는 모듈과 다른 모듈을 거친 zod 를 잡고, 타입만 가져오는 import 는 허용한다", () => {
    const files: Record<string, string> = {
      "a/bad.schema.ts": 'import { readFileSync } from "node:fs"\nimport {\n  x,\n} from "../b/mid.ts"\n',
      "b/mid.ts": 'export { y } from "./deep.ts"\n',
      "b/deep.ts": 'import * as z from "zod"\n',
      "a/good.schema.ts": 'import type { StateFile } from "../lib/fs.ts"\nimport type { Z } from "zod"\n',
    }
    const problems = importProblems("a/bad.schema.ts", (path) => files[path])
    assert.equal(problems.length, 2)
    assert.match(problems[0], /node:fs/)
    assert.match(problems[1], /zod 를 불러온다\(b\/deep\.ts\)/)
    assert.deepEqual(
      importProblems("a/good.schema.ts", (path) => files[path]),
      [],
    )
  })

  test("이름 뒤의 주석에 따옴표나 백틱이 있어도 import 를 잡는다", () => {
    for (const comment of ["// `x` 만 쓴다", "// don't", "// a; b", "/* it's */", "/* https://a.test/b */", "/* 설명\n  https://a.test/b */", "/* 설명\n  src/*/"])
      assert.equal(importProblems("a/bad.schema.ts", () => `import {\n  readFileSync, ${comment}${comment.startsWith("//") ? "\n" : " "}} from "node:fs" /* 끝 */\n`).length, 1, comment)
  })
})
