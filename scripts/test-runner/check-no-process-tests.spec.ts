// 테스트에서 프로세스를 띄우지 않는다는 규칙의 검사(check-no-process-tests)를 본다.
// 판정은 가짜 파일 목록을 넣은 함수로 보고, 저장소 전체는 같은 함수를 허용 목록과 대조한다. 이 파일도 프로세스를 띄우지 않는다.

import assert from "node:assert/strict"
import { mkdirSync, readFileSync, writeFileSync } from "node:fs"
import { dirname, join } from "node:path"
import { describe, test } from "node:test"
import { tempDir } from "../../modules/testkit/temp.ts"
import { REPO_ROOT } from "../lib/boundary.ts"
import { ALLOWLIST, compare, directReasons, findSpawning, isHelper, listSources, localImports, parseAllowlist, pruneAllowlist, render } from "./check-no-process-tests.ts"

describe("직접 띄우는지", () => {
  test("node:child_process 를 값으로 import 하거나 require 하면 띄운다고 본다", () => {
    assert.deepEqual(directReasons("import { spawnSync } from 'node:child_process'"), ["node:child_process"])
    assert.deepEqual(directReasons("import * as cp from 'child_process'"), ["node:child_process"])
    assert.deepEqual(directReasons("const { execFileSync } = require('node:child_process')"), ["node:child_process"])
  })

  test("process.getBuiltinModule 로 child_process 를 얻으면 프로세스를 띄운다고 본다", () => {
    assert.deepEqual(directReasons("process.getBuiltinModule('node:child_process')"), ["node:child_process"])
    assert.deepEqual(directReasons('process.getBuiltinModule( "child_process" )'), ["node:child_process"])
    assert.deepEqual(directReasons("process.getBuiltinModule('node:fs')"), [])
    assert.deepEqual(directReasons("// process.getBuiltinModule('node:child_process')"), [])
  })

  test("실행을 가로채는 테스트 파일에서만 getBuiltinModule 을 예외로 본다", () => {
    const source = "process.getBuiltinModule('node:child_process')"
    assert.deepEqual(directReasons(source, "skills/orch/tests/helpers/in-process.ts"), ["node:child_process"])
    assert.deepEqual(directReasons(source, "skills/orch/tests/helpers/in-process.spec.ts"), [])
    assert.deepEqual(directReasons(source, "other/tests/helpers/in-process.ts"), ["node:child_process"])
  })

  test("타입만 import 하면 띄우지 않는다고 본다", () => {
    assert.deepEqual(directReasons("import type { ChildProcess } from 'node:child_process'"), [])
    assert.deepEqual(directReasons("import { type ChildProcess } from 'node:child_process'"), [])
  })

  test("타입 위치의 import 표현식은 프로세스를 띄우지 않는다고 본다", () => {
    assert.deepEqual(directReasons("type Child = import('node:child_process').ChildProcess"), [])
    assert.deepEqual(directReasons("type Run = typeof import('node:child_process').spawn"), [])
    assert.deepEqual(localImports("a.spec.ts", "type Run = typeof import('./helper.ts').run"), [])
  })

  test("실행 중 동적 import 는 typeof 안에서도 프로세스를 띄운다고 본다", () => {
    assert.deepEqual(directReasons("const cp = await import('node:child_process')"), ["node:child_process"])
    assert.deepEqual(directReasons("const value = typeof import('node:child_process')"), ["node:child_process"])
  })

  test("이름이 많거나 주석이 끼거나 앞에 다른 export 가 있는 import 도 센다", () => {
    const many = Array.from({ length: 30 }, (_, i) => `  spawnSync as aliasNumber${i},`).join("\n")
    const sources = [
      `import {\n${many}\n} from "node:child_process"`,
      'import {\n  spawnSync, // don\'t mock; "real"\n} from "node:child_process"',
      'export type Opts = { cwd: string }\nimport { spawnSync } from "node:child_process"',
      'export type { A } from "./a.ts"\n/* x */ export { spawnSync } from "node:child_process"',
      'export * from "node:child_process"',
      'import 가, { spawn } from "node:child_process"',
      'import type from "node:child_process"',
      'import * as 가 from "node:child_process"',
    ]
    for (const source of sources) assert.deepEqual(directReasons(source), ["node:child_process"], source)
    assert.deepEqual(directReasons('import {\n  run, // 가짜\n  runProcess,\n} from "../lib/proc.ts"'), ["proc.ts runProcess"])
    assert.deepEqual(directReasons('export type Opts = { cwd: string }\nimport type { SpawnOptions } from "node:child_process"'), [])
  })

  test("문자열 안에 든 import 문은 세지 않는다", () => {
    assert.deepEqual(directReasons("const code = `import { spawnSync } from 'node:child_process'`"), [])
  })

  test("proc.ts 에서 늘 띄우는 함수만 세고 가짜를 넣을 수 있는 run, runAsync 는 세지 않는다", () => {
    assert.deepEqual(directReasons("import { run, runProcess, withRun } from '../lib/proc.ts'"), ["proc.ts runProcess"])
    assert.deepEqual(directReasons("import { run, runAsync } from '../lib/proc.ts'"), [])
    assert.deepEqual(directReasons("import type { runGroup } from '../lib/proc.ts'"), [])
  })

  test("lib 폴더 안의 테스트가 ./proc.ts, ../proc.ts 로 import 해도 파일 자리에서 풀어 센다", () => {
    assert.deepEqual(directReasons("import { runProcess } from './proc.ts'", "skills/orch/scripts/lib/new.spec.ts"), ["proc.ts runProcess"])
    assert.deepEqual(directReasons("import { runGroup } from '../proc.ts'", "skills/orch/scripts/lib/github/gh-tick.spec.ts"), ["proc.ts runGroup"])
    assert.deepEqual(directReasons("import { runProcess } from './proc.ts'", "skills/orch/scripts/queue/a.spec.ts"), [])
  })
})

describe("도우미를 거쳐 띄우는지", () => {
  test("테스트 도우미는 tests, fixtures, helpers, testkit 폴더 아래의 테스트가 아닌 코드 파일이다", () => {
    assert.equal(isHelper("skills/orch/tests/helpers/world.ts"), true)
    assert.equal(isHelper("modules/testkit/git.ts"), true)
    assert.equal(isHelper("skills/orch/tests/a.spec.ts"), false)
    assert.equal(isHelper("skills/orch/scripts/lib/proc.ts"), false)
  })

  test("상대 경로 import 를 저장소 경로로 풀고 타입만 받는 import 는 뺀다", () => {
    const source = "import { a } from '../helpers/world.ts'\nimport type { B } from './types.ts'\nexport * from './more.ts'\nimport '../setup.ts'\nimport x from 'node:fs'"
    assert.deepEqual(localImports("skills/orch/tests/flows/a.spec.ts", source), ["skills/orch/tests/helpers/world.ts", "skills/orch/tests/flows/more.ts", "skills/orch/tests/setup.ts"])
  })

  test("띄우는 도우미를 import 한 테스트와 도우미를 그 도우미 경로와 함께 낸다", () => {
    const found = findSpawning([
      { path: "x/tests/inner.ts", source: "import { spawnSync } from 'node:child_process'" },
      { path: "x/tests/outer.ts", source: "import { f } from './inner.ts'" },
      { path: "x/tests/a.spec.ts", source: "import { g } from './outer.ts'" },
      { path: "x/tests/clean.spec.ts", source: "import { h } from './pure.ts'" },
      { path: "x/tests/pure.ts", source: "export const h = 1" },
    ])
    assert.deepEqual(
      [...found],
      [
        ["x/tests/inner.ts", ["node:child_process"]],
        ["x/tests/outer.ts", ["x/tests/inner.ts"]],
        ["x/tests/a.spec.ts", ["x/tests/outer.ts"]],
      ],
    )
  })

  test("제품 코드를 거쳐 띄우는 것은 따라가지 않는다", () => {
    const found = findSpawning([
      { path: "x/scripts/lib/proc.ts", source: "import { spawnSync } from 'node:child_process'" },
      { path: "x/scripts/a.spec.ts", source: "import { runProcess } from './lib/proc.ts'" },
    ])
    assert.deepEqual([...found], [["x/scripts/a.spec.ts", ["proc.ts runProcess"]]])
  })

  test("도우미끼리 서로 import 해도 끝난다", () => {
    const found = findSpawning([
      { path: "x/tests/a.ts", source: "import './b.ts'\nimport 'node:child_process'" },
      { path: "x/tests/b.ts", source: "import './a.ts'" },
    ])
    assert.deepEqual([...found.keys()], ["x/tests/a.ts", "x/tests/b.ts"])
  })
})

describe("허용 목록 대조", () => {
  test("목록에 없는 파일이 띄우면 NEW, 목록의 파일이 더는 띄우지 않으면 STALE 로 낸다", () => {
    const found = new Map([
      ["a.spec.ts", ["node:child_process"]],
      ["b.spec.ts", ["x/tests/h.ts"]],
    ])
    const allowed = parseAllowlist("# 주석\n\nb.spec.ts\ngone.spec.ts\n")
    const verdict = compare(found, allowed)
    assert.deepEqual(verdict, { added: [["a.spec.ts", ["node:child_process"]]], stale: ["gone.spec.ts"] })
    assert.deepEqual(render(found, allowed, verdict), [
      "NEW a.spec.ts (node:child_process) 새 테스트가 프로세스를 띄운다. 판단은 함수로 부르고 GitHub, git 은 메모리 가짜로 바꾼다",
      `STALE gone.spec.ts 더는 프로세스를 띄우지 않는다. ${ALLOWLIST} 에서 뺀다(--prune)`,
      "결과: 프로세스를 띄우는 테스트 파일 2개(허용 목록 2개), 새로 띄우는 파일 1개, 목록에서 뺄 파일 1개",
    ])
  })

  test("--prune 이 쓰는 글은 STALE 줄만 지우고 주석과 순서를 둔다", () => {
    assert.equal(pruneAllowlist("# 머리\nb.spec.ts\ngone.spec.ts\nc.spec.ts\n", ["gone.spec.ts"]), "# 머리\nb.spec.ts\nc.spec.ts\n")
  })

  test("파일을 찾을 때 다른 워크트리와 node_modules, .orch 를 건너뛰고 .claude 아래 테스트는 본다", (t) => {
    const root = tempDir("no-process-", t)
    const files: Record<string, string> = {
      "skills/a/tests/a.spec.ts": "import 'node:child_process'",
      ".claude/skills/b/tests/b.spec.ts": "import 'node:child_process'",
      "node_modules/x/tests/c.spec.ts": "import 'node:child_process'",
      ".orch/scratch/d.spec.ts": "import 'node:child_process'",
      "worktrees/other/.git": "gitdir: /x",
      "worktrees/other/e.spec.ts": "import 'node:child_process'",
      "skills/a/scripts/f.ts": "import 'node:child_process'",
    }
    for (const [path, text] of Object.entries(files)) {
      mkdirSync(dirname(join(root, path)), { recursive: true })
      writeFileSync(join(root, path), text)
    }
    assert.deepEqual(
      listSources(root).map((f) => f.path),
      [".claude/skills/b/tests/b.spec.ts", "skills/a/tests/a.spec.ts"],
    )
  })
})

describe("저장소", () => {
  test("프로세스를 띄우는 테스트 파일과 도우미가 허용 목록과 같다(새 파일은 띄우지 않고, 옮긴 파일은 목록에서 뺀다)", () => {
    const found = findSpawning(listSources(REPO_ROOT))
    const allowed = parseAllowlist(readFileSync(join(REPO_ROOT, ALLOWLIST), "utf8"))
    const verdict = compare(found, allowed)
    assert.deepEqual(verdict, { added: [], stale: [] }, render(found, allowed, verdict).join("\n"))
  })
})
