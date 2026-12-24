// 저장 파일의 형식이 코드 옆 schema 파일(*.schema.ts) 하나에만 정의돼 있는지 본다. 규칙은 docs/data-schema.md 의 「관리 원칙」 이다.
//
// stored-schemas-backlog.json 은 아직 schema 파일로 옮기지 않은 상태 파일의 경로다. 옮긴 PR 이 그 줄을 지운다.
// 새 상태 파일은 여기에 더하지 않고 schema 파일을 만든다.

import assert from "node:assert/strict"
import { readFileSync } from "node:fs"
import { dirname, join } from "node:path"
import { describe, test } from "node:test"
import { isWholeFolder, STATE_FOLDERS } from "../../skills/orch/scripts/lib/state-folders.ts"
import { COMMAND, DOC, loadSchemas, renderIndex, replaceIndex, schemaFiles, schemaProblems, type Stored } from "../docs/render-schema-index.ts"

const ROOT = join(import.meta.dirname, "..", "..")
const BACKLOG = "scripts/repo-checks/stored-schemas-backlog.json"
const FOLDERS = "skills/orch/scripts/lib/state-folders.ts"

const read = (path: string): string => readFileSync(join(ROOT, path), "utf8")

// 잠금을 뺀 상태 이름의 새 배치 경로. 형식을 정의할 대상이다
function statePaths(folders: Record<string, readonly string[]>): string[] {
  return Object.entries(folders).flatMap(([folder, names]) => names.filter((name) => !name.endsWith(".lock")).map((name) => (isWholeFolder(name) ? `store/${name}` : `store/${folder}/${name}`)))
}

// states 는 상태 파일이나 폴더의 경로, defined 는 schema 파일이 정의한 경로다. 폴더는 안의 파일 하나라도 정의했으면 옮긴 것으로 본다
function backlogProblems(states: readonly string[], defined: readonly string[], backlog: readonly string[]): string[] {
  const moved = (state: string) => defined.some((path) => path === state || path.startsWith(`${state}/`))
  return [
    ...states
      .filter((state) => !moved(state) && !backlog.includes(state))
      .map((state) => `${state}: 형식 정의가 없다. 이 파일을 쓰는 코드 옆에 <이름>.schema.ts 를 만들고 ${COMMAND} 를 돌린다. ${BACKLOG} 에는 더하지 않는다`),
    ...backlog.filter(moved).map((state) => `${state}: schema 파일로 옮겼다. ${BACKLOG} 에서 이 줄을 지운다`),
    ...backlog.filter((state) => !states.includes(state)).map((state) => `${state}: ${FOLDERS} 의 STATE_FOLDERS 에 없다. ${BACKLOG} 에서 이 줄을 지운다`),
  ]
}

// 실행할 때 불러오는 모듈 이름. `import type` 은 실행할 때 사라져 세지 않는다
function runtimeImports(text: string): string[] {
  return [...text.matchAll(/^(?:import|export)\s+(?!type\b)(?:[^"'`;]*?\bfrom\s+)?["']([^"']+)["']/gm)].map((m) => m[1])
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
    assert.deepEqual(backlogProblems(statePaths(STATE_FOLDERS), defined, JSON.parse(read(BACKLOG))), [])
  })

  test("schema 파일은 파일을 읽거나 쓰는 모듈과 zod 를 불러오지 않는다", () => {
    assert.deepEqual(
      schemaFiles(ROOT).flatMap((file) => importProblems(file, read)),
      [],
    )
  })
})

describe("검사가 잡는 것", () => {
  test("schema 파일 없이 상태 파일 이름을 더하면 실패하고, 만들 파일과 돌릴 명령을 알린다", async () => {
    const defined = (await loadSchemas(ROOT)).map(({ stored }) => (stored as Stored).path)
    const added = { ...STATE_FOLDERS, notices: [...STATE_FOLDERS.notices, "brand-new.json", "brand-new.lock"] }
    const problems = backlogProblems(statePaths(added), defined, JSON.parse(read(BACKLOG)))
    assert.equal(problems.length, 1)
    assert.match(problems[0], /^store\/notices\/brand-new\.json: .*<이름>\.schema\.ts.*render-schema-index\.ts/)
  })

  test("옮긴 이름이나 없어진 이름이 목록에 남아 있으면 실패한다", () => {
    assert.match(backlogProblems(["store/a.json"], ["store/a.json"], ["store/a.json"]).join("\n"), /^store\/a\.json: schema 파일로 옮겼다/)
    assert.match(backlogProblems([], [], ["store/gone.json"]).join("\n"), /^store\/gone\.json: .*STATE_FOLDERS 에 없다/)
  })

  test("폴더는 안의 파일을 정의하면 옮긴 것이고, 이름 앞부분만 같은 것은 아니다", () => {
    assert.deepEqual(backlogProblems(["store/board/requests"], ["store/board/requests/R<n>.json"], []), [])
    assert.equal(backlogProblems(["store/merge/bot-prs"], ["store/merge/bot-prs.json"], []).length, 1)
    assert.deepEqual(statePaths({ gh: ["gh"], notices: ["orphans.json", "orphans.lock"] }), ["store/gh", "store/notices/orphans.json"])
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
})
