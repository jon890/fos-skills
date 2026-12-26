// 하위 명령별 확인 점검 명령(scripts/check-subcommand-tests)의 테스트. 진입점을 함수로 부르는 확인과 옮기는 중인 자식 프로세스 확인을 센다.
// 세는 규칙은 작은 명령 표를 넣은 순수 함수로 보고, 명령 경계는 임시 저장소를 --repo 로 주어 main 을 같은 프로세스에서 부른다. git 은 메모리 가짜다.

import assert from "node:assert/strict"
import { mkdirSync, writeFileSync } from "node:fs"
import { dirname, join } from "node:path"
import { describe, test } from "node:test"
import { MemoryGit } from "../../modules/testkit/git-memory.ts"
import { tempDir } from "../../modules/testkit/temp.ts"
import { countCoverage, main, render, scanCalls, scanLiterals, scanTest, scriptsBase, type Row } from "./check-subcommand-tests.ts"
import { useSpawn } from "../lib/spawn.ts"

// 명령을 같은 프로세스에서 부른다. 테스트 목록을 읽는 git ls-files 는 git 메모리 가짜가 답한다
const memory = new MemoryGit()

function gitSpawn(command: string, args: string[], opts?: { cwd?: string }) {
  assert.equal(command, "git")
  // 가짜는 짧은 옵션만 받는다. 같은 뜻으로 바꾼다
  const done = memory.run(
    args.map((a) => ({ "--cached": "-c", "--others": "-o" })[a] ?? a),
    { cwd: opts?.cwd },
  )
  return { status: done.code, stdout: done.stdout, stderr: done.stderr }
}

async function checker(args: string[]) {
  const out = { stdout: "", stderr: "" }
  const previous = useSpawn(gitSpawn as never)
  try {
    const code = await main(args, { stdout: (text) => void (out.stdout += text), stderr: (text) => void (out.stderr += text) })
    return { code, ...out }
  } finally {
    useSpawn(previous)
  }
}

const row = (group: string, verb: string | null, script: string, prepend: string[] = [], extra: Partial<Row> = {}): Row => ({ group, verb, script, prepend, legacy: null, ...extra })

const ROWS: Row[] = [
  row("demo", "set", "demo/demo-edit.ts", ["set"]),
  row("demo", "del", "demo/demo-edit.ts", ["del"]),
  row("demo", "sync", "demo/demo-sync.ts"),
  row("cycle", "start", "cycle/cycle-run.ts", ["--start"], { legacy: { name: "old-cycle", flags: ["--start"] } }),
  row("cycle", "status", "cycle/cycle-run.ts", ["--status"], { legacy: { name: "old-cycle", flags: ["--status"] } }),
  row("demo", "pick add", "demo/demo-pick.ts", ["add"]),
  row("demo", "pick list", "demo/demo-pick.ts", ["list"]),
  row("make", "tree", "make/make-tree.ts", [], { positional: { flag: "--repo" } }),
  row("make", "check", "make/make-tree.ts", [], { positional: { flag: "--check" } }),
  row("status", null, "status/status.ts"),
  row("old", null, "old/old-wait.ts", [], { retired: { since: "x" } }),
]
const SCRIPTS = new Set([...ROWS.map((r) => r.script), "tool/tool-helper.ts"])
// 명령 경계 고정 입력의 테스트 파일은 실제 테스트처럼 child_process 를 import 해야 옛 확인으로 센다
const IMPORT = "import { spawnSync } from 'node:child_process'\n"
const forms = (source: string) => [...scanTest(source, ROWS, SCRIPTS).rows].map((r) => `${r.group} ${r.verb}`).sort()

describe("문자열 리터럴", () => {
  test("주석 안의 문자열은 리터럴로 내지 않는다", () => {
    const source = ["import { x } from '../scripts/demo/demo-sync.ts'", "// 'demo', 'set'", "spawnSync(process.execPath, [ENTRY, 'demo', 'set', '--id', id])"].join("\n")
    assert.deepEqual(
      scanLiterals(source).map((lit) => lit.value),
      ["../scripts/demo/demo-sync.ts", "demo", "set", "--id"],
    )
  })

  test("${} 가 든 템플릿을 건너뛰고 그 뒤의 리터럴을 제대로 읽는다", () => {
    const source = "const a = `x ${f('in')} y`\nrun('set', 'z')"
    assert.deepEqual(
      scanLiterals(source).map((lit) => lit.value),
      ["in", "set", "z"],
    )
  })
})

describe("정규식 리터럴", () => {
  test("백틱이나 따옴표가 든 정규식 리터럴을 건너뛰고 뒤의 리터럴을 제대로 읽는다", () => {
    const source = "const re = /a`b'c/g\nspawnSync(process.execPath, [ENTRY, 'demo', 'set'])"
    assert.deepEqual(
      scanLiterals(source).map((lit) => lit.value),
      ["demo", "set"],
    )
  })

  test("나눗셈의 / 는 정규식으로 보지 않는다", () => {
    const source = "const half = total / 2 / count\nrun('set')"
    assert.deepEqual(
      scanLiterals(source).map((lit) => lit.value),
      ["set"],
    )
  })

  test("return 뒤와 템플릿 식 안의 정규식도 건너뛴다", () => {
    const source = "function f(s) { return /`/.test(s) }\nconst t = `${s.replace(/`/g, '')} x`\nrun('del')"
    assert.deepEqual(
      scanLiterals(source).map((lit) => lit.value),
      ["", "del"],
    )
  })
})

describe("하위 명령 세기", () => {
  test("경로 상수로 띄운 스크립트는 앞 인자가 없는 행을 그것만으로 센다", () => {
    const source = "const SCRIPT = fileURLToPath(new URL('../scripts/demo/demo-sync.ts', import.meta.url))\nspawnSync(process.execPath, [SCRIPT])"
    assert.deepEqual(forms(source), ["demo sync"])
  })

  test("같은 스크립트의 여러 행 가운데 문자열 묶음 첫 낱말이 앞 인자와 같은 행만 센다", () => {
    const source = "const SCRIPT = '../scripts/demo/demo-edit.ts'\nconst run = (...a) => spawnSync(process.execPath, [SCRIPT, ...a])\nrun('set', '--id', 'x')"
    assert.deepEqual(forms(source), ["demo set"])
  })

  test("경로 바로 뒤 낱말과 join 으로 나눈 경로도 센다", () => {
    const source = "spawnSync(process.execPath, [join(SCRIPTS, 'cycle', 'cycle-run.ts'), '--status'])"
    assert.deepEqual(forms(source), ["cycle status"])
  })

  test("진입점에 묶음과 동작을 넘긴 호출을 센다(두 낱말 동작 포함)", () => {
    const source =
      "const ENTRY = fileURLToPath(new URL('../bin/orch.ts', import.meta.url))\nspawnSync(process.execPath, [ENTRY, 'demo', 'del', '--id', 'x'])\nspawnSync(process.execPath, [ENTRY, 'demo', 'pick', 'list'])"
    assert.deepEqual(forms(source), ["demo del", "demo pick list"])
  })

  test("진입점에 묶음만 넣고 동작은 도우미 호출에서 주는 모양을 센다", () => {
    const source = "const ENTRY = '../bin/orch.ts'\nconst orch = (args) => spawnSync(process.execPath, [ENTRY, 'demo', ...args])\norch(['set', '--id', 'x'])"
    assert.deepEqual(forms(source), ["demo set"])
  })

  test("옛 이름 호출을 행의 legacy 로 풀어 센다", () => {
    const source = "spawnSync('sh', ['-c', 'node /p/skills/orch/bin/orch.ts old-cycle --start'])"
    assert.deepEqual(forms(source), ["cycle start"])
  })

  test("import 만 하거나 자식 프로세스 호출이 없는 파일은 세지 않는다", () => {
    assert.deepEqual(forms("import { main } from '../scripts/demo/demo-sync.ts'\nspawnSync('git', ['init'])"), [])
    assert.deepEqual(forms("const p = '../scripts/demo/demo-sync.ts'\nreadFileSync(p, 'utf8')"), [])
  })

  test("도우미에 넘긴 인자를 변수, 배열을 만드는 함수, 객체 안 도우미로 따라간다", () => {
    const source = [
      "const SCRIPT = fileURLToPath(new URL('../scripts/demo/demo-edit.ts', import.meta.url))",
      "function edit(args: string[]): { code: number } {",
      "  return spawnSync(process.execPath, [SCRIPT, ...args, '--repo', repo])",
      "}",
      "const delArgs = ['del', '--id', 'x']",
      "edit(delArgs)",
      "const ctx = { run: (args) => { return spawnSync(process.execPath, ['../scripts/cycle/cycle-run.ts', ...args]) } }",
      "const status = (id: string) => ['--status', '--id', id]",
      "ctx.run(status('a'))",
    ].join("\n")
    assert.deepEqual(forms(source), ["cycle status", "demo del"])
  })

  test("도우미 호출 결과를 담은 변수는 경로 변수로 보지 않는다", () => {
    const source = "const read = cli('../scripts/demo/demo-edit.ts', ['set'])\nfunction cli(script, args) { return spawnSync(process.execPath, [script, ...args]) }\nassert.equal(read.code, 0)"
    assert.deepEqual(forms(source), ["demo set"])
  })

  test("스크립트를 부르지 않는 곳의 문자열은 앞 인자로 세지 않는다", () => {
    const source = [
      "const SCRIPT = '../scripts/demo/demo-edit.ts'",
      "spawnSync(process.execPath, [SCRIPT, 'set'])",
      "spawnSync('git', ['-C', repo, 'del', '.'])",
      "assert.equal(call.argv[1], 'del')",
    ].join("\n")
    assert.deepEqual(forms(source), ["demo set"])
  })

  test("진입점 경로가 문자열 데이터에만 있으면 다른 호출의 낱말을 동작 없는 명령으로 세지 않는다", () => {
    const source = "const ps = [{ command: 'node /x/bin/orch.ts' }]\nspawnSync('git', ['status', '--short'])"
    assert.deepEqual(forms(source), [])
  })

  test("앞 인자 없는 행이 여럿인 스크립트는 위치 인자 옵션으로 행을 고른다", () => {
    const source = "spawnSync(process.execPath, ['../scripts/make/make-tree.ts', '--repo', repo])"
    assert.deepEqual(forms(source), ["make tree"])
  })

  test("명령 표에 없는 진입 스크립트를 띄우면 UNMAPPED 로 내고, 은퇴한 행의 스크립트는 내지 않는다", () => {
    const source = "spawnSync(process.execPath, ['../scripts/tool/tool-helper.ts'])\nspawnSync(process.execPath, ['../scripts/old/old-wait.ts'])"
    const hit = scanTest(source, ROWS, SCRIPTS)
    assert.deepEqual([...hit.unmapped], ["tool/tool-helper.ts"])
    assert.deepEqual([...hit.rows], [])
  })

  test("스크립트 옆에 둔 테스트는 ./, ../ 경로를 자기 폴더에서 풀어 tests/ 폴더 테스트와 같은 행으로 센다", () => {
    const near = { path: "skills/orch/scripts/demo/demo-sync.spec.ts", source: "spawnSync(process.execPath, ['./demo-sync.ts'])\nspawnSync(process.execPath, ['../demo/demo-edit.ts', 'set'])" }
    const old = { path: "skills/orch/tests/demo.spec.ts", source: "spawnSync(process.execPath, ['../scripts/demo/demo-sync.ts'])" }
    const coverage = countCoverage([near, old], ROWS, SCRIPTS)
    assert.deepEqual(coverage.counts.get("orch demo sync"), [near.path, old.path])
    assert.deepEqual(coverage.counts.get("orch demo set"), [near.path])
    assert.deepEqual([...coverage.unmapped], [])
    assert.equal(scriptsBase(near.path), "demo")
    assert.equal(scriptsBase(old.path), null)
  })

  test("git.run( 이나 /re/.exec( 같은 메서드 호출만 있는 파일은 옛 확인으로 세지 않는다", () => {
    assert.deepEqual(forms("const SCRIPT = '../scripts/demo/demo-sync.ts'\nawait git.run(['status'])\n/x/.exec(SCRIPT)"), [])
    assert.deepEqual(forms("const SCRIPT = '../scripts/demo/demo-sync.ts'\nrun(SCRIPT)"), ["demo sync"])
  })

  test("프로세스를 띄우는 import 가 없는 파일(spawning 밖)은 옛 확인으로 세지 않는다", () => {
    const moved = { path: "tests/moved.spec.ts", source: "spawnSync(process.execPath, ['../scripts/demo/demo-sync.ts'])" }
    const spawns = { path: "tests/spawns.spec.ts", source: "spawnSync(process.execPath, ['../scripts/demo/demo-edit.ts', 'set'])" }
    const coverage = countCoverage([moved, spawns], ROWS, SCRIPTS, new Set([spawns.path]))
    assert.deepEqual(coverage.counts.get("orch demo sync"), [])
    assert.deepEqual(coverage.counts.get("orch demo set"), [spawns.path])
  })

  test("확인이 0 개인 하위 명령을 ZERO 줄로 내고 은퇴한 행은 목록에 넣지 않는다", () => {
    const files = [{ path: "tests/a.spec.ts", source: "spawnSync(process.execPath, ['../scripts/demo/demo-sync.ts'])" }]
    const { lines, zero, processOnly } = render(countCoverage(files, ROWS, SCRIPTS))
    assert.deepEqual(zero, ["orch demo set", "orch demo del", "orch cycle start", "orch cycle status", "orch demo pick add", "orch demo pick list", "orch make tree", "orch make check", "orch status"])
    assert.deepEqual(processOnly, ["orch demo sync"])
    assert.match(lines.at(-1) as string, /^결과: 하위 명령 10개 가운데 확인이 0개인 것 9개, 자식 프로세스 확인만 있는 것 1개, 명령 표에 없는 스크립트 0개$/)
  })
})

describe("진입점을 함수로 부르는 확인 세기", () => {
  const called = (source: string) => [...scanCalls(source, ROWS)].map((r) => `${r.group} ${r.verb}`).sort()

  test("진입점 모듈에서 import 한 함수에 묶음과 동작을 넘긴 호출을 센다", () => {
    const source = "import { dispatch } from '../../bin/orch.ts'\nawait dispatch(['demo', 'set', '--id', 'x'])\nawait dispatch(['demo', 'pick', 'list'])"
    assert.deepEqual(called(source), ["demo pick list", "demo set"])
  })

  test("모듈 객체(* as), 이름을 바꾼 import, 동적 import 로 받은 함수도 센다", () => {
    assert.deepEqual(called("import * as entry from '../bin/orch.ts'\nawait entry.main(['demo', 'sync'])"), ["demo sync"])
    assert.deepEqual(called("import { main as orch } from '../bin/orch.ts'\nawait orch(['status'])"), ["status null"])
    assert.deepEqual(called("const { main } = await import('../bin/orch.ts')\nawait main(['demo', 'del'])"), ["demo del"])
  })

  test("주석 안의 호출은 세지 않고, 주석이 끼어 있는 import 로 받은 함수는 센다", () => {
    const entry = "import { main } from '../bin/orch.ts'\n"
    assert.deepEqual(called(`${entry}const args = ['demo', 'set']\n// await main(args)`), [])
    assert.deepEqual(called(`${entry}/* main( */ const args = ['demo', 'set']`), [])
    assert.deepEqual(called("import {\n  // 진입점\n  main,\n} from '../bin/orch.ts'\nmain(['demo', 'set'])"), ["demo set"])
    assert.deepEqual(forms("// spawnSync( 은 쓰지 않는다\nconst S = '../scripts/demo/demo-sync.ts'\nassert.ok(S)"), [])
  })

  test("도우미에 넘긴 동작과 옛 이름 호출을 따라가 센다", () => {
    const source = "import { main } from '../bin/orch.ts'\nconst orch = (...args) => main(['demo', ...args])\nawait orch('sync')\nawait main(['old-cycle', '--start'])"
    assert.deepEqual(called(source), ["cycle start", "demo sync"])
  })

  test("진입점이 아닌 모듈의 같은 이름 함수, 타입 import, 은퇴한 행은 세지 않는다", () => {
    assert.deepEqual(called("import { dispatch } from '../scripts/demo/demo-sync.ts'\ndispatch(['demo', 'set'])"), [])
    assert.deepEqual(called("import type { Main } from '../bin/orch.ts'\nMain(['demo', 'set'])"), [])
    assert.deepEqual(called("import { main } from '../bin/orch.ts'\nmain(['old'])"), [])
  })

  test("함수 확인이 있으면 자식 프로세스 확인이 없어도 ZERO 도 PROCESS-ONLY 도 아니다", () => {
    const files = [
      { path: "tests/a.spec.ts", source: "import { main } from '../bin/orch.ts'\nawait main(['demo', 'sync'])" },
      { path: "tests/b.spec.ts", source: "spawnSync(process.execPath, ['../scripts/demo/demo-edit.ts', 'set'])" },
    ]
    const coverage = countCoverage(files, ROWS, SCRIPTS)
    assert.deepEqual(coverage.calls.get("orch demo sync"), ["tests/a.spec.ts"])
    const { zero, processOnly } = render(coverage)
    assert.equal(zero.includes("orch demo sync"), false)
    assert.deepEqual(processOnly, ["orch demo set"])
  })
})

describe("명령 경계", () => {
  // 임시 git 저장소에 작은 명령 표와 테스트 파일을 둔다. 명령 표는 --repo 저장소의 것을 읽는다
  function repo(t: { after(fn: () => void): void }, tests: Record<string, string>): string {
    const root = tempDir("check-subcommand-", t)
    const files: Record<string, string> = {
      "skills/orch/scripts/lib/commands.ts": `export const COMMANDS = [
  { group: 'demo', verb: 'set', script: 'demo/demo-edit.ts', prepend: ['set'], legacy: null },
  { group: 'demo', verb: 'sync', script: 'demo/demo-sync.ts', prepend: [], legacy: null },
]\n`,
      "skills/orch/scripts/demo/demo-edit.ts": "main()\n",
      "skills/orch/scripts/demo/demo-sync.ts": "main()\n",
      "skills/orch/scripts/tool/tool-helper.ts": "#!/usr/bin/env node\n",
      ...tests,
    }
    for (const [path, text] of Object.entries(files)) {
      mkdirSync(dirname(join(root, path)), { recursive: true })
      writeFileSync(join(root, path), text)
    }
    assert.equal(memory.run(["init", "-q"], { cwd: root }).code, 0)
    return root
  }

  test("확인이 0 개인 하위 명령이 있으면 ZERO 와 UNMAPPED 줄, 요약을 내고 종료 코드 1 이다", async (t) => {
    const root = repo(t, { "skills/orch/tests/a.spec.ts": IMPORT + "spawnSync(process.execPath, ['../scripts/demo/demo-sync.ts'])\nspawnSync(process.execPath, ['../scripts/tool/tool-helper.ts'])\n" })
    const done = await checker(["--repo", root])
    assert.equal(done.code, 1, done.stderr)
    assert.equal(
      done.stdout,
      "ZERO orch demo set\nPROCESS-ONLY orch demo sync\nUNMAPPED tool/tool-helper.ts <- skills/orch/tests/a.spec.ts\n결과: 하위 명령 2개 가운데 확인이 0개인 것 1개, 자식 프로세스 확인만 있는 것 1개, 명령 표에 없는 스크립트 1개\n",
    )
    const json = await checker(["--repo", root, "--json"])
    assert.deepEqual(JSON.parse(json.stdout).unmapped, [{ script: "tool/tool-helper.ts", tests: ["skills/orch/tests/a.spec.ts"] }])
  })

  test("모든 하위 명령에 확인이 있으면 종료 코드 0 이고 --json 은 명령마다 테스트 경로를 낸다", async (t) => {
    const root = repo(t, {
      "skills/orch/tests/a.spec.ts": IMPORT + "const S = '../scripts/demo/demo-edit.ts'\nspawnSync(process.execPath, [S, 'set'])\nspawnSync(process.execPath, ['../scripts/demo/demo-sync.ts'])\n",
    })
    const done = await checker(["--repo", root, "--json"])
    assert.equal(done.code, 0, done.stderr)
    const out = JSON.parse(done.stdout)
    assert.deepEqual(out.zero, [])
    assert.deepEqual(out.processOnly, ["orch demo set", "orch demo sync"])
    assert.deepEqual(out.unmapped, [])
    assert.deepEqual(out.commands, [
      { command: "orch demo set", calls: [], processes: ["skills/orch/tests/a.spec.ts"] },
      { command: "orch demo sync", calls: [], processes: ["skills/orch/tests/a.spec.ts"] },
    ])
  })

  test("테스트 목록이 비면(git 이 무시하는 폴더 안의 복사본처럼) ZERO 를 내지 않고 이유와 함께 종료 코드 2 다", async (t) => {
    const root = repo(t, { ".gitignore": "copy/\n" })
    const copy = join(root, "copy")
    for (const [path, text] of Object.entries({
      "skills/orch/scripts/lib/commands.ts": "export const COMMANDS = [{ group: 'demo', verb: 'sync', script: 'demo/demo-sync.ts', prepend: [], legacy: null }]\n",
      "skills/orch/tests/a.spec.ts": IMPORT + "spawnSync(process.execPath, ['../scripts/demo/demo-sync.ts'])\n",
    })) {
      mkdirSync(dirname(join(copy, path)), { recursive: true })
      writeFileSync(join(copy, path), text)
    }
    const done = await checker(["--repo", copy])
    assert.equal(done.code, 2, done.stdout)
    assert.equal(done.stdout, "")
    assert.match(done.stderr, /테스트 목록이 비었다/)
  })

  test("하위 명령 목록(COMMANDS)이 비면 종료 코드 2 다", async (t) => {
    const root = repo(t, {
      "skills/orch/scripts/lib/commands.ts": "export const COMMANDS = []\n",
      "skills/orch/tests/a.spec.ts": IMPORT + "spawnSync(process.execPath, ['../scripts/demo/demo-sync.ts'])\n",
    })
    const done = await checker(["--repo", root])
    assert.equal(done.code, 2, done.stdout)
    assert.match(done.stderr, /하위 명령 목록이 비었다/)
  })

  test("모르는 옵션은 사용법을 내고 종료 코드 2 다", async () => {
    const done = await checker(["--nope"])
    assert.equal(done.code, 2)
    assert.match(done.stderr, /^사용: /)
  })
})
