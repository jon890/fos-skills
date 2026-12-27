// scripts/test-runner/test-select.ts 의 경로 후보 모으기, 역방향 그래프, 고르기 규칙을 순수 함수와 임시 저장소로 본다.
// 프로세스를 띄우지 않는다. 저장소의 git 은 git 메모리 가짜이고, 명령이 부르는 git 도 scripts/lib/spawn.ts 의 useSpawn 으로 같은 가짜에 보낸다.

import assert from "node:assert/strict"
import { cpSync, globSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, statSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { dirname, join, relative } from "node:path"
import { after, before, describe, test } from "node:test"
import { fileURLToPath } from "node:url"
import { MemoryGit } from "../../modules/testkit/git-memory.ts"
import { checkScripts } from "../../skills/orch/scripts/doctor/orch-doctor.ts"
import { COMMANDS, isGroup, SCRIPTS_DIR } from "../../skills/orch/scripts/lib/commands.ts"
import { helpDoc } from "../../skills/orch/scripts/lib/help/index.ts"
import { RECORDED_DIR } from "../../skills/orch/tests/fixtures/github-record.ts"
import { useSpawn } from "../lib/spawn.ts"
import { readDocs } from "../repo-checks/long-blocks.ts"
import { changedAction, parseArgs } from "../run-tests.ts"
import { exportedList } from "../team-export/neutral-wording.ts"
import { excluded } from "../team-export/team-skill-content.ts"
import { ALLOWLIST } from "./no-process-allowlist.ts"
import { loadShardTimes } from "./shard-times.ts"
import {
  areaOf,
  areaTests,
  changedFiles,
  extractRefs,
  headline,
  importedFiles,
  isRuntime,
  isTestSide,
  knownFiles,
  needsHeavy,
  QUICK_TEST_SEC,
  select,
  SELECT_HEAVY_MIN,
  selectInRepo,
  TEST_FILE,
  type Selection,
} from "./test-select.ts"

const roots: string[] = []
after(() => {
  for (const root of roots) rmSync(root, { recursive: true, force: true })
})

const memory = new MemoryGit()

// 명령의 git 호출을 가짜로 보낸다. 이 파일의 모든 테스트가 쓴다
before(() => {
  useSpawn(((command: string, args: string[], opts?: { cwd?: string }) => {
    assert.equal(command, "git")
    const done = memory.run(args, { cwd: opts?.cwd })
    return { status: done.code, stdout: done.stdout, stderr: done.stderr }
  }) as never)
})
after(() => useSpawn(undefined))

function git(cwd: string, ...args: string[]) {
  const done = memory.run(args, { cwd })
  assert.equal(done.code, 0, done.stderr)
  return done.stdout.trim()
}

function write(root: string, file: string, body: string) {
  mkdirSync(dirname(join(root, file)), { recursive: true })
  writeFileSync(join(root, file), body)
}

// 파일을 두고 첫 커밋을 만든다. 커밋 해시를 기준으로 돌려준다.
function repo(files: Record<string, string>) {
  const root = mkdtempSync(join(tmpdir(), "test-select-spec-"))
  roots.push(root)
  git(root, "init", "-q")
  for (const [file, body] of Object.entries(files)) write(root, file, body)
  git(root, "add", "-A")
  git(root, "commit", "-qm", "init")
  return { root, base: git(root, "rev-parse", "HEAD") }
}

function testsOf(root: string) {
  return knownFiles(root).filter((file) => TEST_FILE.test(file))
}

function pick(root: string, base: string) {
  return selectInRepo(root, base, testsOf(root))
}

// 실제 저장소 꼴을 줄인 사례. a 스킬과 b 스킬이 따로 있다.
const FILES = {
  "package.json": "{}\n",
  "skills/a/scripts/lib/util.ts": "export const x = 1;\n",
  "skills/a/scripts/tool.ts": 'import { x } from "./lib/util.ts";\nexport const y = x;\n',
  "skills/a/scripts/cli.ts": "console.log('cli');\n",
  "skills/a/scripts/preview/generate.ts": "export {};\n",
  "skills/a/references/rules.md": "# rules\n",
  "skills/a/tests/tool.spec.ts": 'import { y } from "../scripts/tool.ts";\n',
  "skills/a/tests/cli.spec.ts": 'const CLI = new URL("../scripts/cli.ts", import.meta.url);\n',
  "skills/a/tests/doc.spec.ts": 'const ROOT = "x";\nreadFileSync(join(ROOT, "skills", "a", "references", "rules.md"));\n',
  "skills/a/tests/preview.spec.ts": 'const SCRIPTS = "s";\nspawn(join(SCRIPTS, "preview", "generate.ts"));\n',
  "skills/b/scripts/other.ts": "export const z = 2;\n",
  "skills/b/tests/other.spec.ts": 'import { z } from "../scripts/other.ts";\n',
}

describe("extractRefs", () => {
  test("import, export from, 동적 import, new URL 의 문자열을 경로 후보로 낸다", () => {
    const refs = extractRefs(['import a from "./a.ts";', "export { b } from '../b.ts';", 'const c = await import("./c.ts");', 'const d = new URL("../scripts/d.ts", import.meta.url);'].join("\n")).map(
      (ref) => ref.text,
    )
    for (const want of ["./a.ts", "../b.ts", "./c.ts", "../scripts/d.ts"]) assert.ok(refs.includes(want), `${want} 가 없다: ${refs}`)
  })

  test("같은 호출 안의 문자열 조각을 / 로 이어 하나 더 낸다", () => {
    const refs = extractRefs('join(ROOT, "skills", "orch", "SKILL.md")')
    assert.ok(
      refs.some((ref) => ref.kind === "joined" && ref.text === "skills/orch/SKILL.md"),
      JSON.stringify(refs),
    )
  })

  test("안쪽 호출이 있어도 바깥 호출의 조각만 잇는다", () => {
    const refs = extractRefs('join(dirname(fileURLToPath(import.meta.url)), "..", "fixtures", "a.json")')
    assert.ok(
      refs.some((ref) => ref.kind === "joined" && ref.text === "../fixtures/a.json"),
      JSON.stringify(refs),
    )
  })

  test("템플릿 문자열은 식이 없으면 그대로, 있으면 마지막 / 까지의 앞부분을 폴더 후보로 낸다", () => {
    const refs = extractRefs("const a = `../x/y.ts`;\nconst b = `../scripts/${name}.ts`;\nconst c = `${ROOT}/z`;")
    assert.deepEqual(
      refs.map((ref) => [ref.kind, ref.text]),
      [
        ["literal", "../x/y.ts"],
        ["prefix", "../scripts/"],
      ],
    )
  })

  test("템플릿의 ${...} 식 안에 있는 문자열과 호출 조각도 낸다", () => {
    const refs = extractRefs("const env = { NODE_OPTIONS: `--import=${join(here, 'fixed-clock.ts')}` };").map((ref) => ref.text)
    assert.ok(refs.includes("fixed-clock.ts"), JSON.stringify(refs))
  })

  test("백틱이 든 정규식 리터럴을 템플릿으로 읽지 않아 뒤 문자열을 잃지 않는다", () => {
    const refs = extractRefs('const re = /`([^`]+)`/g;\nconst n = a / 2 / b;\nconst f = "scripts/repo-checks/runtime-policy.json";').map((ref) => ref.text)
    assert.deepEqual(refs, ["scripts/repo-checks/runtime-policy.json"])
  })

  test("템플릿 식 안에 짝이 맞지 않는 중괄호가 글자로 들어 있어도 뒤 문자열을 잃지 않는다", () => {
    const refs = extractRefs("const a = `${xs.map((x) => `}${x}`)}`;\nconst b = `${'{'}`;\nconst c = `${/* } */ f({ k: 1 })} end`;\nimport \"./real.ts\";").map((ref) => ref.text)
    assert.ok(refs.includes("./real.ts"), JSON.stringify(refs))
  })

  test("앞에 정규식, 나눗셈, 이스케이프한 따옴표와 백틱, 달러 기호가 있어도 같은 줄에 적은 경로를 잃지 않는다", () => {
    const rows = [
      String.raw`{ path: /[^/"]+\.ts$/, tests: ["./real.ts"] }`,
      `{ path: /^"/, tests: ["./real.ts"] }`,
      String.raw`text.replace(/\/"/g, "./real.ts")`,
      `split(text, /"/, "./real.ts")`,
      `const quote = /"/; const file = "./real.ts"`,
      `rows.map((row) => /"/.test(row) ? "./real.ts" : row)`,
      `return /"/.test(row) ? "./real.ts" : row`,
      `const half = total / 2; const file = "./real.ts"`,
      String.raw`const said = "\""; const file = "./real.ts"`,
      "const quote = `\\`\"`; const file = './real.ts'",
      "const price = `$5`; const file = './real.ts'",
    ]
    for (const row of rows) {
      assert.ok(
        extractRefs(row).some((ref) => ref.text === "./real.ts"),
        row,
      )
    }
  })

  test("템플릿의 식 뒤에 경로가 더 이어져도 식 앞의 폴더만 낸다", () => {
    assert.deepEqual(extractRefs("const file = `../steps/${name}/run.ts`"), [{ text: "../steps/", kind: "prefix" }])
  })

  test("조각이 둘이면 잇고, 하나뿐이면 이은 경로로 내지 않는다", () => {
    const joined = (source: string) =>
      extractRefs(source)
        .filter((ref) => ref.kind === "joined")
        .map((ref) => ref.text)
    assert.deepEqual(joined('join(ROOT, ".claude-plugin", "plugin.json")'), [".claude-plugin/plugin.json"])
    assert.deepEqual(joined('join(ROOT, "scripts")'), [])
  })

  test("주석 안의 경로는 내지 않는다", () => {
    const refs = extractRefs('// "./line.ts"\n/* "./block.ts" */\nconst s = "a//b"; const t = "./real.ts";').map((ref) => ref.text)
    assert.deepEqual(refs, ["a//b", "./real.ts"])
  })
})

describe("select", { concurrency: true }, () => {
  test("간접 import: lib/util.ts 를 고치면 그것을 쓰는 tool.ts 를 거쳐 tool.spec.ts 만 고른다", () => {
    const { root, base } = repo(FILES)
    write(root, "skills/a/scripts/lib/util.ts", "export const x = 2;\n")
    const s = pick(root, base)
    assert.equal(s.full, false)
    assert.deepEqual(s.tests, ["skills/a/tests/tool.spec.ts"])
    assert.deepEqual(s.directTests, [])
    assert.equal(s.tsc, true)
    assert.equal(s.plugin, false)
  })

  test("경로 참조: new URL 로 띄우는 스크립트를 고치면 그 테스트를 고른다", () => {
    const { root, base } = repo(FILES)
    write(root, "skills/a/scripts/cli.ts", "console.log('cli2');\n")
    assert.deepEqual(pick(root, base).tests, ["skills/a/tests/cli.spec.ts"])
  })

  test("조각 경로: join 조각으로 루트 기준 문서를 읽는 테스트를 문서 변경에 고르고, tsc 는 돌지 않는다", () => {
    const { root, base } = repo(FILES)
    write(root, "skills/a/references/rules.md", "# rules 2\n")
    const s = pick(root, base)
    assert.deepEqual(s.tests, ["skills/a/tests/doc.spec.ts"])
    assert.equal(s.tsc, false)
  })

  test("앞 조각이 변수인 조각 경로는 같은 스킬 안에서 끝이 같은 파일로 맞춘다", () => {
    const { root, base } = repo(FILES)
    write(root, "skills/a/scripts/preview/generate.ts", "export const g = 1;\n")
    assert.deepEqual(pick(root, base).tests, ["skills/a/tests/preview.spec.ts"])
  })

  test("폴더가 변수라 파일 이름만 적은 경로는 같은 스킬에 그 이름이 하나뿐일 때 그 파일로 맞춘다", () => {
    const { root, base } = repo({
      "skills/o/SKILL.md": "# o\n",
      "skills/o/scripts/one/run.ts": "export {};\n",
      "skills/o/scripts/two/run.ts": "export {};\n",
      "skills/p/SKILL.md": "# p\n",
      "skills/o/tests/doc.spec.ts": 'readFileSync(join(SKILL, "SKILL.md"));\n',
      "skills/o/tests/many.spec.ts": 'spawn(join(FOLDER, "run.ts"));\n',
      "skills/o/scripts/names.ts": 'export const NAMES = ["SKILL.md"];\n',
      "skills/o/tests/names.spec.ts": 'import "../scripts/names.ts";\n',
    })
    write(root, "skills/o/SKILL.md", "# o 2\n")
    assert.deepEqual(pick(root, base).tests, ["skills/o/tests/doc.spec.ts"])
    git(root, "checkout", "-q", "--", ".")
    write(root, "skills/p/SKILL.md", "# p 2\n")
    assert.deepEqual(pick(root, base).tests, [])
    git(root, "checkout", "-q", "--", ".")
    write(root, "skills/o/scripts/one/run.ts", "export const r = 1;\n")
    assert.deepEqual(pick(root, base).tests, [])
  })

  test("변수 폴더에서 .. 로 올라가는 조각 경로는 저장소 루트 기준이나 하나뿐인 끝으로 맞춘다", () => {
    const { root, base } = repo({
      "docs/features/x/flow.md": "# x\n",
      "skills/q/references/finish.md": "# q\n",
      "skills/o/tests/structure/flow.spec.ts": 'readFileSync(join(ORCH, "..", "..", "docs", "features", "x", "flow.md"));\n',
      "skills/o/tests/structure/finish.spec.ts": 'readFileSync(join(ORCH, "..", "q", "references", "finish.md"));\n',
    })
    write(root, "docs/features/x/flow.md", "# x 2\n")
    assert.deepEqual(pick(root, base).tests, ["skills/o/tests/structure/flow.spec.ts"])
    git(root, "checkout", "-q", "--", ".")
    write(root, "skills/q/references/finish.md", "# q 2\n")
    assert.deepEqual(pick(root, base).tests, ["skills/o/tests/structure/finish.spec.ts"])
  })

  test("쿼리를 붙여 새로 불러오는 모듈을 고치면 그 테스트를 고른다", () => {
    const files: Record<string, string> = {
      "ext/board/hooks/register.js": "export const a = 1\n",
      "ext/board/tests/schedules.spec.ts": 'const module = await import("../hooks/register.js?test=" + ++index)\n',
      "ext/board/tests/other.spec.ts": "export {}\n",
    }
    const known = Object.keys(files)
    const s = select({ changes: { changed: ["ext/board/hooks/register.js"], deleted: [] }, known, tests: known.filter((file) => TEST_FILE.test(file)), read: (file) => files[file] })
    assert.deepEqual(s.directTests, ["ext/board/tests/schedules.spec.ts"])
  })

  test("지운 파일: 지운 스크립트를 옛 경로로 가리키던 테스트를 고르고 tsc 를 돈다", () => {
    const { root, base } = repo(FILES)
    rmSync(join(root, "skills/b/scripts/other.ts"))
    const s = pick(root, base)
    assert.deepEqual(s.tests, ["skills/b/tests/other.spec.ts"])
    assert.equal(s.tsc, true)
    assert.equal(s.changed, 1, "지운 파일 하나를 두 번 세지 않는다")
  })

  test("코드, 스킬 문서, 다른 문서를 함께 고쳐도 타입 검사와 플러그인 테스트를 빠뜨리지 않는다", () => {
    const changed = ["docs/notes.md", "skills/a/SKILL.md", "skills/a/scripts/cli.ts"]
    const s = select({ changes: { changed, deleted: [] }, known: changed, tests: [], read: () => "" })
    assert.deepEqual([s.tsc, s.plugin], [true, true])
  })

  test("고친 테스트 자신을 직접 관련 테스트로 고른다", () => {
    const { root, base } = repo(FILES)
    write(root, "skills/b/tests/other.spec.ts", "export {};\n")
    assert.deepEqual(pick(root, base).directTests, ["skills/b/tests/other.spec.ts"])
  })

  test("이름을 바꾼 스크립트는 옛 경로를 지운 것으로도 세어, 옛 경로를 가리키는 테스트를 고른다", () => {
    const { root, base } = repo(FILES)
    git(root, "mv", "skills/b/scripts/other.ts", "skills/b/scripts/renamed.ts")
    git(root, "commit", "-qm", "rename")
    assert.deepEqual(changedFiles(root, base), { changed: ["skills/b/scripts/other.ts", "skills/b/scripts/renamed.ts"], deleted: ["skills/b/scripts/other.ts"] })
    assert.deepEqual(pick(root, base).tests, ["skills/b/tests/other.spec.ts"])
  })

  test("커밋한 변경과 추적하지 않는 새 테스트도 바뀐 파일로 세고, 바뀐 테스트 자신을 고른다", () => {
    const { root, base } = repo(FILES)
    write(root, "skills/b/scripts/other.ts", "export const z = 3;\n")
    git(root, "commit", "-qam", "change")
    write(root, "skills/b/tests/new.spec.ts", "export {};\n")
    const changes = changedFiles(root, base)
    assert.deepEqual(changes.changed, ["skills/b/scripts/other.ts", "skills/b/tests/new.spec.ts"])
    assert.deepEqual(pick(root, base).tests, ["skills/b/tests/new.spec.ts", "skills/b/tests/other.spec.ts"])
  })

  test("실행 설정(package.json, tsconfig*.json)이 바뀌면 전체를 고르고 까닭에 그 파일을 적는다", () => {
    const { root, base } = repo(FILES)
    write(root, "tsconfig.build.json", "{}\n")
    write(root, "package.json", '{"x":1}\n')
    const s = pick(root, base)
    assert.equal(s.full, true)
    assert.deepEqual(s.tests, testsOf(root))
    assert.equal(s.tsc, true)
    assert.match(headline(s), /실행 설정이 바뀌었다\(package\.json, tsconfig\.build\.json\)\. 전체를 돈다/)
  })

  for (const file of ["extensions/work-board/tests/pane.test.ts", ".claude-plugin/plugin.json"]) {
    test(`플러그인 테스트나 매니페스트만 바뀌어도 플러그인 테스트를 고른다: ${file}`, () => {
      const selection = select({ changes: { changed: [file], deleted: [] }, known: [file], tests: [], read: () => "" })
      assert.equal(selection.plugin, true)
      assert.deepEqual(selection.tests, [])
    })
  }

  test("SKILL.md 나 .claude-plugin/ 이 바뀌면 플러그인 테스트를 돌고, 고른 테스트가 0 개여도 할 일이 있다", () => {
    const { root, base } = repo({ ...FILES, "skills/a/SKILL.md": "# a\n", ".claude-plugin/plugin.json": "{}\n" })
    write(root, "skills/a/SKILL.md", "# a 2\n")
    const s = pick(root, base)
    assert.equal(s.plugin, true)
    assert.deepEqual(s.tests, [])
    assert.equal(needsHeavy(s), true)
    assert.match(headline(s), /고른 테스트 0개$/)
  })

  test("아무 테스트도 닿지 않는 변경은 고른 테스트 0개이고 CI 에 맡긴다고 쓴다", () => {
    const { root, base } = repo({ ...FILES, "docs/notes.md": "x\n" })
    write(root, "docs/notes.md", "y\n")
    const s = pick(root, base)
    assert.deepEqual(s.tests, [])
    assert.equal(headline(s), "골라 돌리기: 고른 테스트 0개, CI 에 맡긴다")
  })

  test("파일을 읽다 실패하면 전체로 바꾸고 까닭을 낸다", () => {
    const s = select({
      changes: { changed: ["a/x.ts"], deleted: [] },
      known: ["a/x.ts", "a/tests/x.spec.ts"],
      tests: ["a/tests/x.spec.ts"],
      read: () => {
        throw new Error("읽기 실패")
      },
    })
    assert.equal(s.full, true)
    assert.deepEqual(s.tests, ["a/tests/x.spec.ts"])
    assert.match(s.reason ?? "", /영향 계산이 실패했다\(읽기 실패\)/)
    // 대표만 고르면 까닭 없이 나머지를 빼고 돈다
    assert.equal(s.quickTests, undefined)
    // hooks 모듈에 닿는지 알지 못한 채 빼면 플러그인 테스트만의 실패를 놓친다
    assert.equal(s.plugin, true)
  })

  test("tests/ 폴더 테스트와 스크립트 옆 테스트가 함께 있으면 바뀐 스크립트를 쓰는 테스트를 둘 다 고른다", () => {
    const { root, base } = repo({
      "skills/a/scripts/lib/util.ts": "export const x = 1;\n",
      "skills/a/scripts/tool.ts": 'import { x } from "./lib/util.ts";\nexport const y = x;\n',
      "skills/a/scripts/tool.spec.ts": 'import { y } from "./tool.ts";\n',
      "skills/a/tests/tool.spec.ts": 'import { y } from "../scripts/tool.ts";\n',
      "skills/a/scripts/other.ts": "export const z = 1;\n",
      "skills/a/scripts/other.spec.ts": 'import { z } from "./other.ts";\n',
    })
    write(root, "skills/a/scripts/lib/util.ts", "export const x = 2;\n")
    assert.deepEqual(pick(root, base).tests, ["skills/a/scripts/tool.spec.ts", "skills/a/tests/tool.spec.ts"])
  })

  test("바뀐 <이름>.ts 옆의 <이름>.spec.ts 는 경로 참조가 없어도 직접 테스트로 고른다", () => {
    const { root, base } = repo({
      "scripts/release/bump.ts": "export {};\n",
      "scripts/release/bump.spec.ts": "const COMMAND = ['node', 'x'];\n",
      "scripts/release/other.spec.ts": "const COMMAND = ['node', 'y'];\n",
    })
    write(root, "scripts/release/bump.ts", "export const b = 1;\n")
    const s = pick(root, base)
    assert.deepEqual(s.tests, ["scripts/release/bump.spec.ts"])
    assert.deepEqual(s.directTests, ["scripts/release/bump.spec.ts"])
  })

  test("스크립트 옆 테스트도 테스트 쪽 파일이라 템플릿 앞부분 폴더 참조를 센다", () => {
    const { root, base } = repo({
      "skills/o/scripts/steps/one.ts": "export {};\n",
      "skills/o/scripts/loop.spec.ts": "const f = (n) => new URL(`./steps/${n}.ts`, import.meta.url);\n",
    })
    write(root, "skills/o/scripts/steps/one.ts", "export const o = 1;\n")
    assert.deepEqual(pick(root, base).tests, ["skills/o/scripts/loop.spec.ts"])
    assert.equal(isTestSide("skills/o/scripts/loop.spec.ts"), true)
    assert.equal(isTestSide("skills/o/tests/fixtures/world.ts"), true)
    assert.equal(isTestSide("skills/o/scripts/steps/one.ts"), false)
  })

  test("제품 모듈이 늘어놓은 스크립트 이름은 끝 맞추기로 잇지 않는다(명령 표가 모든 테스트를 묶지 않게)", () => {
    const { root, base } = repo({
      "skills/o/scripts/lib/commands.ts": 'export const table = [{ script: "doctor/run.ts" }];\n',
      "skills/o/scripts/lib/config.ts": 'import "./commands.ts";\n',
      "skills/o/scripts/doctor/run.ts": "export {};\n",
      "skills/o/tests/config.spec.ts": 'import "../scripts/lib/config.ts";\n',
    })
    write(root, "skills/o/scripts/doctor/run.ts", "export const r = 1;\n")
    assert.deepEqual(pick(root, base).tests, [])
  })

  test("배포하는 제품 모듈이 루트 기준으로 늘어놓은 문서 이름으로는 고르지 않고, 문서를 읽는 테스트와 저장소 도구의 테스트는 고른다", () => {
    const { root, base } = repo({
      "docs/guide.md": "# guide\n",
      "skills/o/references/own.md": "# own\n",
      "skills/o/scripts/lib/names.ts": 'export const READ_FIRST = ["README.md", "docs/guide.md"];\n',
      "skills/o/scripts/lib/names.spec.ts": 'import "./names.ts";\n',
      "skills/o/scripts/lib/own.ts": 'const OWN = new URL("../../references/own.md", import.meta.url);\n',
      "skills/o/scripts/lib/own.spec.ts": 'import "./own.ts";\n',
      "scripts/docs/check.ts": 'const GUIDE = "docs/guide.md";\n',
      "scripts/docs/check.spec.ts": 'import "./check.ts";\n',
      "skills/o/tests/reader.spec.ts": 'readFileSync("docs/guide.md");\n',
    })
    write(root, "docs/guide.md", "# guide 2\n")
    assert.deepEqual(pick(root, base).tests, ["scripts/docs/check.spec.ts", "skills/o/tests/reader.spec.ts"])
    git(root, "checkout", "-q", "--", ".")
    write(root, "skills/o/references/own.md", "# own 2\n")
    assert.deepEqual(pick(root, base).tests, ["skills/o/scripts/lib/own.spec.ts"])
    git(root, "checkout", "-q", "--", ".")
    write(root, "skills/o/scripts/lib/names.ts", "export const READ_FIRST = [];\n")
    assert.deepEqual(pick(root, base).tests, ["skills/o/scripts/lib/names.spec.ts"])
  })

  test("문서에서 출발하면 문서를 읽는 테스트에서 멈추고, 코드가 함께 바뀌면 코드 쪽은 그대로 고른다", () => {
    const { root, base } = repo({
      "docs/guide.md": "# guide\n",
      "skills/o/tests/helpers/doc.ts": 'readFileSync("docs/guide.md");\n',
      "skills/o/tests/reader.spec.ts": 'import "./helpers/doc.ts";\n',
      "scripts/runner.ts": 'const HEAVY = ["skills/o/tests/reader.spec.ts"];\n',
      "scripts/runner.spec.ts": 'import "./runner.ts";\n',
    })
    write(root, "docs/guide.md", "# guide 2\n")
    assert.deepEqual(pick(root, base).tests, ["skills/o/tests/reader.spec.ts"])
    write(root, "skills/o/tests/helpers/doc.ts", 'readFileSync("docs/guide.md");\nexport {};\n')
    assert.deepEqual(pick(root, base).tests, ["scripts/runner.spec.ts", "skills/o/tests/reader.spec.ts"])
  })

  test("테스트의 템플릿 앞부분 폴더 참조는 그 폴더 아래 변경에 고르고, 조상 폴더(..)는 참조로 치지 않는다", () => {
    const { root, base } = repo({
      "skills/o/scripts/steps/one.ts": "export {};\n",
      "skills/o/scripts/top.ts": "export {};\n",
      "skills/o/tests/steps.spec.ts": "const f = (n) => new URL(`../scripts/steps/${n}.ts`, import.meta.url);\nconst up = `../${n}`;\n",
    })
    write(root, "skills/o/scripts/steps/one.ts", "export const o = 1;\n")
    assert.deepEqual(pick(root, base).tests, ["skills/o/tests/steps.spec.ts"])
    git(root, "checkout", "-q", "--", ".")
    write(root, "skills/o/scripts/top.ts", "export const t = 1;\n")
    assert.deepEqual(pick(root, base).tests, [])
  })

  test("템플릿 식 안에서 쓰는 fixture 를 고치면 그 fixture 를 import 하는 테스트를 고른다", () => {
    const { root, base } = repo({
      "skills/o/tests/fixtures/fixed-clock.ts": "export {};\n",
      "skills/o/tests/fixtures/run.ts": "const env = { NODE_OPTIONS: `--import=${join(here, 'fixed-clock.ts')}` };\n",
      "skills/o/tests/golden.spec.ts": 'import "./fixtures/run.ts";\n',
    })
    write(root, "skills/o/tests/fixtures/fixed-clock.ts", "export const now = 1;\n")
    assert.deepEqual(pick(root, base).tests, ["skills/o/tests/golden.spec.ts"])
  })

  test("기준 REF 가 없으면 changedFiles 가 던진다", () => {
    const { root } = repo(FILES)
    assert.throws(() => changedFiles(root, "origin/nope"), /git merge-base/)
  })
})

describe("경로 후보를 파일과 폴더에 맞추기", () => {
  // files 가운데 changed 만 바뀌었을 때 고른 테스트
  const chosen = (files: Record<string, string>, changed: string) => {
    assert.ok(changed in files, changed)
    const known = Object.keys(files)
    return select({ changes: { changed: [changed], deleted: [] }, known, tests: known.filter((file) => TEST_FILE.test(file)), read: (file) => files[file] }).tests
  }

  test("테스트가 경로로 읽는 확장자 없는 실행 파일을 고치면 그 테스트를 고른다", () => {
    const files = { "skills/o/scripts/guard/gh": "", "skills/o/scripts/guard/wrap.spec.ts": 'readFileSync("skills/o/scripts/guard/gh")\n' }
    assert.deepEqual(chosen(files, "skills/o/scripts/guard/gh"), ["skills/o/scripts/guard/wrap.spec.ts"])
  })

  test("배포하는 제품 모듈이 루트 기준으로 읽는 파일이 문서가 아니면 그 모듈의 테스트를 고른다", () => {
    const files = {
      "catalog/plugin.json": "{}",
      "skills/o/scripts/lib/version.ts": 'const MANIFEST = "catalog/plugin.json"\n',
      "skills/o/tests/version.spec.ts": 'import "../scripts/lib/version.ts"\n',
    }
    assert.deepEqual(chosen(files, "catalog/plugin.json"), ["skills/o/tests/version.spec.ts"])
  })

  test("내보내기 전용 스킬의 제품 모듈이 루트 기준으로 적은 문서 이름으로는 고르지 않는다", () => {
    const files = {
      "docs/guide.md": "",
      "export-only-skills/e/scripts/names.ts": 'const READ_FIRST = "docs/guide.md"\n',
      "export-only-skills/e/tests/names.spec.ts": 'import "../scripts/names.ts"\n',
    }
    assert.deepEqual(chosen(files, "docs/guide.md"), [])
  })

  test("앞 조각이 변수인 폴더를 훑는 테스트는 같은 스킬의 그 폴더 아래 파일이 바뀔 때만 고른다", () => {
    const files = {
      "skills/o/tests/fixtures/pages/one.html": "",
      "skills/p/tests/fixtures/pages/two.html": "",
      "skills/o/tests/view/pages.spec.ts": 'readdirSync(join(HERE, "fixtures", "pages"))\n',
    }
    assert.deepEqual(chosen(files, "skills/o/tests/fixtures/pages/one.html"), ["skills/o/tests/view/pages.spec.ts"])
    assert.deepEqual(chosen(files, "skills/p/tests/fixtures/pages/two.html"), [])
  })

  test("폴더를 훑는 테스트는 직접 관련 테스트로, 폴더를 훑는 도우미를 불러오는 테스트는 간접으로 고른다", () => {
    const files: Record<string, string> = {
      "skills/o/scripts/steps/one.ts": "",
      "skills/o/tests/steps.spec.ts": "const step = (name) => new URL(`../scripts/steps/${name}.ts`, import.meta.url)\n",
      "skills/o/tests/helpers/steps.ts": "export const step = (name) => new URL(`../../scripts/steps/${name}.ts`, import.meta.url)\n",
      "skills/o/tests/helped.spec.ts": 'import "./helpers/steps.ts"\n',
    }
    const known = Object.keys(files)
    const s = select({ changes: { changed: ["skills/o/scripts/steps/one.ts"], deleted: [] }, known, tests: known.filter((file) => TEST_FILE.test(file)), read: (file) => files[file] })
    assert.deepEqual(s.directTests, ["skills/o/tests/steps.spec.ts"])
    assert.deepEqual(s.tests, ["skills/o/tests/helped.spec.ts", "skills/o/tests/steps.spec.ts"])
  })

  test("문서가 스크립트 이름을 적었다고 그 문서를 읽는 테스트를 스크립트 변경에 고르지 않는다", () => {
    const files = {
      "skills/o/scripts/run.ts": "",
      "docs/list.md": 'node "skills/o/scripts/run.ts"\n',
      "scripts/docs/list.spec.ts": 'readFileSync("docs/list.md")\n',
    }
    assert.deepEqual(chosen(files, "skills/o/scripts/run.ts"), [])
  })

  test("앞 조각이 변수인 파일은 끝이 같아도 다른 스킬의 파일이면 고르지 않는다", () => {
    const files = { "skills/p/scripts/lib/io.ts": "", "skills/o/tests/io.spec.ts": 'spawn(join(SCRIPTS, "lib", "io.ts"))\n' }
    assert.deepEqual(chosen(files, "skills/p/scripts/lib/io.ts"), [])
  })

  test("저장소 루트 기준으로 찾은 파일이 있으면 같은 스킬의 끝이 같은 파일로는 고르지 않는다", () => {
    const files = { "scripts/run.ts": "", "skills/o/scripts/run.ts": "", "skills/o/tests/run.spec.ts": 'spawn("scripts/run.ts")\n' }
    assert.deepEqual(chosen(files, "scripts/run.ts"), ["skills/o/tests/run.spec.ts"])
    assert.deepEqual(chosen(files, "skills/o/scripts/run.ts"), [])
  })

  test("테스트가 자기를 담은 스킬 폴더나 낱말 하나뿐인 폴더 이름을 적어도 그 아래 모든 변경에 고르지 않는다", () => {
    const files = {
      "skills/o/scripts/other.ts": "",
      ".claude/skills/r/notes.txt": "",
      "skills/o/tests/names.spec.ts": 'const NAMES = ["skills/o/", ".claude"]\n',
    }
    assert.deepEqual(chosen(files, "skills/o/scripts/other.ts"), [])
    assert.deepEqual(chosen(files, ".claude/skills/r/notes.txt"), [])
  })

  test("제품 모듈이 늘어놓은 폴더 이름으로는 그 모듈의 테스트를 고르지 않는다", () => {
    const files = {
      "skills/p/scripts/one.ts": "",
      "scripts/export/list.ts": 'export const SHARED = ["skills/p/"]\n',
      "scripts/export/users.spec.ts": 'import "./list.ts"\n',
    }
    assert.deepEqual(chosen(files, "skills/p/scripts/one.ts"), [])
  })
})

describe("폴더를 훑는 검사 선택", () => {
  const noProcess = "scripts/test-runner/check-no-process-tests.spec.ts"

  test("새 spec 파일 하나만 추가하면 --changed --list 에 프로세스 금지 검사가 나온다", () => {
    const added = "skills/a/scripts/new.spec.ts"
    const tests = [added, noProcess]
    const selection = select({ changes: { changed: [added], deleted: [] }, known: tests, tests, read: () => "" })
    const action = changedAction(selection, parseArgs(["--changed", "--list"], 1), {})
    assert.equal(action.kind, "list")
    assert.deepEqual(action.lines.slice(1), [noProcess, added, "tsc"])
  })

  test("테스트 도우미를 바꾸면 프로세스 금지 검사를 직접 검사로 고른다", () => {
    const helper = "skills/a/test/helpers/process.mjs"
    const tests = [noProcess]
    const selection = select({ changes: { changed: [helper], deleted: [] }, known: [helper, ...tests], tests, read: () => "" })
    assert.deepEqual(selection.directTests, [noProcess])
  })

  for (const file of ["no-process-allowlist.txt", "no-process-allowlist.ts"].map((name) => `scripts/test-runner/${name}`)) {
    test(`프로세스 금지 검사가 읽는 허용 목록을 바꾸면 그 검사를 직접 검사로 고른다: ${file}`, () => {
      const tests = [noProcess]
      const selection = select({ changes: { changed: [file], deleted: [] }, known: [file, ...tests], tests, read: () => "" })
      assert.deepEqual(selection.directTests, [noProcess])
    })
  }

  const runtime = "scripts/repo-checks/runtime-policy.spec.ts"
  const core = "skills/orch/tests/structure/core-boundary.spec.ts"
  const steps = "skills/orch/tests/structure/loop-steps.spec.ts"
  const folders = "skills/orch/tests/structure/script-folders.spec.ts"
  const wording = "scripts/team-export/exported-neutral-wording.spec.ts"
  const dependency = "skills/orch/tests/sample.spec.ts"
  const guard = "skills/machine-cleanup/tests/rm-guard.spec.ts"
  const docs = "scripts/docs/doc-script-refs.spec.ts"
  const tests = [wording, folders, steps, core, runtime, dependency, guard, docs]
  const cases = [
    { name: "내보내는 스킬의 진입 스크립트를 고치면 실행 정책과 중립 문구를 검사한다", changed: ["skills/plan/scripts/plan.ts"], expected: [runtime, wording, folders] },
    { name: "내보내는 스킬에 중첩 스크립트를 추가하면 실행 정책과 중립 문구를 검사한다", changed: ["skills/plan/scripts/lib/nested/new.ts"], expected: [runtime, wording, folders] },
    { name: "orch 코어 스크립트를 지우면 문서의 참조 경로와 실행 정책과 코어 경계를 검사한다", deleted: ["skills/orch/scripts/core/old.ts"], expected: [docs, runtime, core, folders] },
    {
      name: "루프 단계를 옮기면 문서의 참조 경로와 실행 정책과 단계 순서와 파일 배치를 검사한다",
      changed: ["skills/orch/scripts/loop/steps/new.ts"],
      deleted: ["skills/orch/scripts/loop/steps/old.ts"],
      expected: [docs, runtime, steps, folders],
    },
    { name: "내보내는 스킬의 문서를 고치면 중립 문구를 검사한다", changed: ["skills/plan/references/guide.md"], expected: [docs, runtime, wording, folders] },
    { name: "내보내기 전용 스킬의 문서를 지워도 중립 문구를 검사한다", deleted: ["export-only-skills/korean-check/README.md"], expected: [docs, runtime, wording, folders] },
    { name: "정리 스킬에서 중첩 문서를 지우면 삭제 명령 검사도 고른다", deleted: ["skills/machine-cleanup/references/nested/guide.md"], expected: [docs, runtime, wording, guard, folders] },
    { name: "기여 문서를 바꾸면 참조 경로와 스크립트 설명을 검사한다", changed: ["docs/contributing.md"], expected: [docs, runtime, folders] },
    {
      name: "이름이 비슷해도 검사 경로 밖의 파일이면 저장소 전체를 훑는 검사만 고른다",
      changed: ["misc/guide.md", "skills/orch/scripts/loop-backup/README.txt", "skills/orch/scripts/core-backup/README.txt", "skills/orch/references/example.ts"],
      expected: [runtime, folders],
    },
  ]
  const skillDocs = "scripts/release/check-skill-docs.spec.ts"
  const manifest = "scripts/repo-checks/plugin-manifest.spec.ts"
  const schemas = "scripts/repo-checks/stored-schemas.spec.ts"
  const repoWide = [
    { changed: "scripts/new.py", expected: [runtime] },
    { changed: "docs/tool.sh", expected: [runtime] },
    { changed: "scripts/new.ts", expected: [runtime, schemas] },
    { changed: "skills/plan/README.md", expected: [skillDocs, runtime] },
    { changed: "skills/browser/browser-driver/README.md", expected: [skillDocs, runtime] },
    { changed: "extensions/work-board/CHANGELOG.md", expected: [skillDocs, runtime] },
    { changed: "skills/new/SKILL.md", expected: [skillDocs, manifest, runtime] },
    { changed: "skills/orch/scripts/loop/steps/new.schema.ts", expected: [runtime, schemas] },
    { changed: "skills/plan/references/guide.md", expected: [runtime] },
  ]
  for (const { changed, expected } of repoWide) {
    test(`저장소를 훑는 실행 정책, 스킬 문서, 매니페스트, 저장 형식 검사: ${changed}`, () => {
      const available = [skillDocs, manifest, runtime, schemas]
      const s = select({ changes: { changed: [changed], deleted: [] }, known: [...available, changed], tests: available, read: () => "" })
      assert.deepEqual(s.directTests, expected)
    })
  }

  // 폴더를 훑거나 다른 폴더의 파일을 실행해 이름을 직접 적지 않는 검사. 왼쪽 파일을 깨뜨리면 오른쪽 검사가 실패한다.
  const rules = "export-only-skills/korean-check/references/korean-style.md"
  const checker = "export-only-skills/korean-check/scripts/check.ts"
  const breaks: [string, string][] = [
    ["githooks/commit-msg.ts", "scripts/repo-checks/kit-copies.spec.ts"],
    ["githooks/commit-msg.ts", "scripts/repo-checks/stored-schemas.spec.ts"],
    ["githooks/new-hook", "scripts/repo-checks/runtime-policy.spec.ts"],
    ["githooks/post-commit", "githooks/install.spec.ts"],
    ["skills/plan/references/guide.md", "scripts/repo-checks/runtime-policy.spec.ts"],
    ["skills/orch/scripts/session/remaining.ts", "skills/orch/scripts/lib/bundle.spec.ts"],
    ["skills/orch/scripts/board/auto-check.ts", "skills/orch/scripts/lib/spec/spec.spec.ts"],
    ["skills/orch/scripts/wait/user-active.ts", "skills/orch/scripts/lib/commands.spec.ts"],
    ["skills/orch/scripts/lib/guard/gh", "skills/orch/scripts/lib/guard/guard.spec.ts"],
    ["skills/orch/scripts/board/auto-check.ts", "skills/orch/scripts/lib/state-layout.spec.ts"],
    ["skills/a/scripts/new.spec.ts", "skills/orch/tests/helpers/session-home.spec.ts"],
    ["extensions/work-board/bin/approvals.ts", "skills/orch/tests/helpers/session-home.spec.ts"],
    ["extensions/work-board/bin/approvals.ts", "skills/orch/scripts/lib/state-layout.spec.ts"],
    ["skills/orch/hooks/new-hook.ts", "skills/orch/hooks/coordinator-hooks.spec.ts"],
    ["skills/orch/hooks/new-rule.ts", "skills/orch/hooks/bash-gate.spec.ts"],
    ["skills/orch/hooks/new-hook.ts", "skills/orch/tests/structure/github-port-static.spec.ts"],
    ["skills/orch/hooks/lib/new-rule.ts", "skills/orch/tests/structure/github-port-static.spec.ts"],
    ["skills/orch/hooks/new-hook.ts", "skills/orch/tests/structure/help-limits.spec.ts"],
    ["skills/orch/hooks/hooks.json", "scripts/repo-checks/plugin-manifest.spec.ts"],
    ["skills/orch/SKILL.md", "skills/orch/tests/structure/docs-size.spec.ts"],
    ["bin/new-entry", "scripts/repo-checks/plugin-manifest.spec.ts"],
    ["export-only-skills/korean-check/references/korean-core.md", "skills/report/tests/skill-doc.spec.ts"],
    ["skills/report/tests/skill-doc.spec.ts", "skills/harness-cleanup/tests/find-test-requirements.spec.ts"],
    ["skills/spec/SKILL.md", "skills/orch/tests/structure/script-folders.spec.ts"],
    ["skills/orch/templates/independent-review.md", "skills/orch/tests/structure/docs-contract.spec.ts"],
    ["skills/plan/references/plan-lifecycle.md", "skills/orch/tests/structure/docs-contract.spec.ts"],
    ["docs/contributing.md", "export-only-skills/korean-check/tests/check-diff.spec.ts"],
    ["skills/machine-cleanup/SKILL.md", "skills/machine-cleanup/tests/server-boundary.spec.ts"],
    ["skills/machine-cleanup/references/targets.md", "skills/machine-cleanup/tests/delete-commands-doc.spec.ts"],
    [checker, "skills/report/scripts/check-report.spec.ts"],
    ...["dooray-preview", "github-preview", "preview-output", "style-check"].map((name): [string, string] => [checker, `export-only-skills/content-preview/tests/${name}.spec.ts`]),
    [rules, "githooks/commit-msg.spec.ts"],
    [rules, "skills/presentation/tests/check-deck.spec.ts"],
    [rules, "skills/report/tests/check-report.spec.ts"],
    ["skills/plan/assets/new.html", "scripts/repo-checks/public-names.spec.ts"],
    ["skills/plan/scripts/new.ts", "scripts/repo-checks/kit-copies.spec.ts"],
    ["export-only-skills/korean-check/scripts/new.ts", "scripts/repo-checks/kit-copies.spec.ts"],
    [".claude/skills/docs-refresh/scripts/new.ts", "scripts/repo-checks/kit-copies.spec.ts"],
    ["extensions/work-board/hooks/new.js", "scripts/repo-checks/stored-schemas.spec.ts"],
    ["modules/work-board/new.ts", "scripts/repo-checks/stored-schemas.spec.ts"],
    ["skills/orch/githooks/new.mjs", "scripts/repo-checks/stored-schemas.spec.ts"],
    ["export-only-skills/korean-check/CHANGELOG.md", "scripts/release/check-skill-docs.spec.ts"],
    ["skills/plan/changes/new.minor.md", "scripts/release/check-skill-docs.spec.ts"],
    ["skills/plan/hooks/hooks.json", "scripts/repo-checks/plugin-manifest.spec.ts"],
    ["export-only-skills/new/SKILL.md", "scripts/repo-checks/plugin-manifest.spec.ts"],
    ["skills/orch/scripts/core/new/rule.ts", "skills/orch/tests/structure/core-boundary.spec.ts"],
    ["modules/work-board/new.ts", "skills/orch/scripts/lib/state-layout.spec.ts"],
    ["scripts/release/new.ts", "skills/orch/scripts/lib/state-layout.spec.ts"],
    ["extensions/work-board/hooks/new.js", "skills/orch/scripts/lib/state-layout.spec.ts"],
    ["skills/orch/githooks/new.mjs", "skills/orch/scripts/lib/state-layout.spec.ts"],
    ["modules/kit/new.spec.ts", "skills/orch/tests/helpers/session-home.spec.ts"],
    ["scripts/docs/new.spec.ts", "skills/orch/tests/helpers/session-home.spec.ts"],
    ["skills/machine-cleanup/scripts/remote.ts", "skills/machine-cleanup/tests/server-boundary.spec.ts"],
    ["README.md", "scripts/docs/doc-script-refs.spec.ts"],
    ["extensions/work-board/README.md", "scripts/docs/doc-script-refs.spec.ts"],
    ["skills/report/SKILL.md", "skills/report/tests/skill-doc.spec.ts"],
    ["skills/browser/tests/skill-doc.spec.ts", "skills/harness-cleanup/tests/find-test-requirements.spec.ts"],
    ["extensions/work-board/hooks/new.js", "skills/orch/tests/structure/script-folders.spec.ts"],
    ["skills/plan/hooks/hooks.json", "skills/orch/tests/structure/script-folders.spec.ts"],
    [".github/workflows/ci.yml", "skills/orch/tests/structure/script-folders.spec.ts"],
    ["scripts/docs/board-shot/pty_bridge.py", "skills/orch/tests/structure/script-folders.spec.ts"],
    // 새 알림 이름을 쓰거나 명령 이름을 바꾸면 실패하는 검사(PR #1908 의 남은 범위)
    ["skills/orch/scripts/queue/gate.ts", "skills/orch/scripts/lib/help/notices.spec.ts"],
    ["skills/orch/scripts/lib/commands.ts", "scripts/docs/doc-script-refs.spec.ts"],
    ["skills/orch/scripts/queue/gate.ts", "skills/orch/scripts/core/config-schema.spec.ts"],
    ["skills/orch/scripts/queue/gate.ts", "skills/orch/scripts/queue/merge-queue.spec.ts"],
    ["docs/features/new.md", "scripts/repo-checks/long-blocks.spec.ts"],
    ["skills/orch/tests/fixtures/github-recorded/new.json", "skills/orch/scripts/lib/github/github-contract.spec.ts"],
    ["skills/orch/tests/golden/gate/ok/result.json", "skills/orch/tests/cli/state-layouts.spec.ts"],
    ["skills/orch/tests/fixtures/new.ts", "skills/orch/tests/helpers/session-env.spec.ts"],
    ["export-only-skills/content-preview/scripts/new.ts", "scripts/team-export/exported-imports.spec.ts"],
    ["skills/pr-review/scripts/new.ts", "scripts/team-export/exported-neutral-wording.spec.ts"],
    // 진입점에서 이름으로 부르는 명령과 도움말. 테스트의 import 에는 나오지 않는다
    ...["queue", "records", "knowledge", "worker", "config", "index", "format", "next"].map((name): [string, string] => [
      `skills/orch/scripts/lib/help/${name}.ts`,
      "skills/orch/scripts/lib/spec/template-script-path.spec.ts",
    ]),
    ...["board-edit-next", "board-edit-step", "board-follow"].map((name): [string, string] => ["skills/orch/scripts/board/board-edit.ts", `skills/orch/scripts/board/${name}.spec.ts`]),
    ["skills/orch/scripts/board/board-follow.ts", "skills/orch/scripts/loop/steps/board-path-callers.spec.ts"],
    ["skills/orch/scripts/board/board-approval.ts", "skills/orch/scripts/lib/approval-cmd/approval-cmd.spec.ts"],
    ["skills/orch/scripts/config/orch-config.ts", "skills/orch/scripts/lib/machine/machine-config.spec.ts"],
    ...["launch-worker", "launch-worker-checks", "relaunch-worker", "resume-worker"].map((name): [string, string] => [
      "skills/orch/scripts/core/model-table.ts",
      `skills/orch/scripts/worker/${name}.spec.ts`,
    ]),
  ]
  for (const [changed, expected] of breaks) {
    test(`${changed} 이 바뀌면 ${expected} 를 직접 관련 테스트로 고른다`, () => {
      const s = select({ changes: { changed: [changed], deleted: [] }, known: [expected, changed], tests: [expected], read: () => "" })
      assert.deepEqual(s.directTests, [expected])
    })
  }

  for (const { name, changed = [], deleted = [], expected } of cases) {
    test(name, () => {
      const s = select({ changes: { changed, deleted }, known: [...tests, ...changed], tests, read: () => "" })
      assert.equal(s.full, false)
      assert.deepEqual(s.tests, expected)
    })
  }

  test("orch 스크립트를 고치면 스크립트 폴더 전체를 훑는 구조 검사를 모두 고른다", () => {
    const dir = fileURLToPath(new URL("../../skills/orch/tests/structure/", import.meta.url))
    const changed = "skills/orch/scripts/lib/help/board.ts"
    const available = readdirSync(dir).filter((name) => name.endsWith(".spec.ts"))
    // 새 검사를 만들고 등록을 빠뜨리면 여기서 걸린다. scripts/ 를 재귀로 훑는지는 소스로 가린다
    const scanning = available.filter((name) => {
      const source = readFileSync(join(dir, name), "utf8")
      return /readdirSync\([^)]*(?:withFileTypes|recursive)/.test(source) || /readdirSync\(dir\)\.flatMap/.test(source)
    })
    const all = available.map((name) => `skills/orch/tests/structure/${name}`)
    const s = select({ changes: { changed: [changed], deleted: [] }, known: [...all, changed], tests: all, read: () => "" })
    // core/ 만 훑는 검사는 따로 등록돼 있다
    const elsewhere = ["core-boundary.spec.ts"]
    assert.deepEqual(
      s.directTests,
      scanning.filter((name) => !elsewhere.includes(name)).map((name) => `skills/orch/tests/structure/${name}`),
    )
  })

  test("orch 훅을 고치거나 더하면 훅 폴더를 훑는 구조 검사를 모두 고른다", () => {
    const root = fileURLToPath(new URL("../../", import.meta.url))
    const read = (file: string) => (file.endsWith(".spec.ts") ? readFileSync(join(root, file), "utf8") : "")
    // 폴더를 훑는 검사 가운데 hooks 로 끝나는 폴더 이름을 적은 것. 새 검사를 만들고 등록을 빠뜨리면 여기서 걸린다
    const scanning = globSync("skills/orch/tests/structure/*.spec.ts", { cwd: root })
      .filter((file) => /readdirSync\(/.test(read(file)) && /(["'])(?:[^"'\n]*\/)?hooks\1/.test(read(file)))
      .sort()
    assert.ok(scanning.length > 1, `훅 폴더를 훑는 검사를 찾지 못했다: ${scanning}`)
    for (const changed of [...globSync("skills/orch/hooks/**/*.ts", { cwd: root }).filter((file) => !TEST_FILE.test(file)), "skills/orch/hooks/new-hook.ts"]) {
      const s = select({ changes: { changed: [changed], deleted: [] }, known: [...scanning, changed], tests: scanning, read })
      assert.deepEqual(s.directTests, scanning, changed)
    }
  })

  test("orch 스크립트를 고치면 스크립트 옆에서 스크립트 폴더를 훑는 검사를 모두 고르고, 테스트를 고치면 테스트를 빼고 읽는 검사를 고르지 않는다", () => {
    const root = fileURLToPath(new URL("../../", import.meta.url))
    // 스크립트를 훑는 코드는 테스트를 빼고 읽으므로(docs/contributing.md 의 「orch 테스트 자리」) 그 조건을 적은 검사를 찾는다. 새 검사를 만들고 등록을 빠뜨리면 여기서 걸린다
    const scanning = globSync("skills/orch/scripts/**/*.spec.ts", { cwd: root })
      .filter((file) => {
        const source = readFileSync(join(root, file), "utf8")
        return /(?:readdirSync|globSync)\(/.test(source) && /\.endsWith\((["'])\.spec\.ts\1\)/.test(source)
      })
      // 큐의 단계 폴더(queue/steps/)만 읽는다
      .filter((file) => file !== "skills/orch/scripts/queue/merge-queue-runner.spec.ts")
      .sort()
    const notices = "skills/orch/scripts/lib/help/notices.spec.ts"
    assert.ok(scanning.includes(notices), `알림 이름을 찾는 검사가 없다: ${scanning}`)
    const chosen = (changed: string) => select({ changes: { changed: [changed], deleted: [] }, known: [...scanning, changed], tests: scanning, read: () => "" }).directTests
    for (const changed of ["skills/orch/scripts/queue/gate.ts", "skills/orch/scripts/lib/new/new.ts"]) assert.deepEqual(chosen(changed), scanning, changed)
    assert.ok(!chosen("skills/orch/scripts/queue/gate.spec.ts")?.includes(notices))
  })

  test("문서의 명령을 푸는 표를 고치면 문서가 부르는 명령을 보는 검사를 고른다", () => {
    const doctor = "skills/orch/scripts/doctor/orch-doctor.ts"
    // 표를 다른 파일로 옮기고 등록을 빠뜨리면 여기서 걸린다. checkScripts 가 묶음 이름을 확인하는 함수를 어디서 가져오는지 본다
    const from = /^import \{[^}]*\bisGroup\b[^}]*\} from "([^"]+)"/m.exec(readFileSync(new URL(`../../${doctor}`, import.meta.url), "utf8"))
    assert.ok(from, "명령 표를 불러오는 줄을 찾지 못했다")
    const table = join(dirname(doctor), from[1])
    const s = select({ changes: { changed: [table], deleted: [] }, known: [docs, table], tests: [docs], read: () => "" })
    assert.deepEqual(s.directTests, [docs], table)
  })

  describe("이 저장소에서 폴더째로 읽는 파일", () => {
    const root = fileURLToPath(new URL("../../", import.meta.url))
    const list = (pattern: string) =>
      globSync(pattern, { cwd: root, withFileTypes: true, exclude: (entry) => entry.name === "node_modules" }).flatMap((entry) =>
        entry.isFile() ? [relative(root, join(entry.parentPath, entry.name))] : [],
      )
    const exported = exportedList(root).folders.flatMap((folder) => list(`${folder}/**/*`).filter((file) => !excluded(relative(folder, file))))
    const code = /\.[cm]?[tj]s$/
    // 검사가 읽는 파일을 검사가 쓰는 목록이나 실제 폴더에서 모은다. 읽는 폴더가 늘고 등록을 빠뜨리면 여기서 걸린다
    const reads: [string, string[]][] = [
      ["scripts/repo-checks/long-blocks.spec.ts", readDocs().map(({ path }) => path)],
      ["skills/orch/scripts/lib/github/github-contract.spec.ts", list(`${relative(root, RECORDED_DIR)}/*.json`)],
      ["skills/orch/tests/cli/state-layouts.spec.ts", list("skills/orch/tests/{golden,loop-order}/**/*")],
      ["skills/orch/tests/helpers/session-env.spec.ts", list("skills/orch/tests/{fixtures,helpers}/*.ts").filter((file) => !TEST_FILE.test(file))],
      ["scripts/team-export/exported-neutral-wording.spec.ts", exported],
      ["scripts/team-export/exported-imports.spec.ts", exported.filter((file) => code.test(file))],
    ]
    for (const [spec, files] of reads) {
      test(`${spec} 가 읽는 파일을 하나만 고쳐도 그 검사를 직접 관련 테스트로 고른다`, () => {
        assert.ok(files.length > 10, `읽는 파일을 찾지 못했다: ${files}`)
        const missed = files.filter((file) => !select({ changes: { changed: [file], deleted: [] }, known: [spec, file], tests: [spec], read: () => "{}" }).directTests?.includes(spec))
        assert.deepEqual(missed, [])
      })
    }
  })

  test("스킬 문서가 가리키는 스크립트를 지우면 그 문서를 보는 검사를 직접 관련 테스트로 고르고, 고치기만 하면 고르지 않는다", (t) => {
    const root = fileURLToPath(new URL("../../", import.meta.url))
    // 스크립트 없이 문서만 옮긴 폴더에서 검사를 돌리면 문서가 가리키는 스크립트가 모두 없다고 나온다
    const copy = mkdtempSync(join(tmpdir(), "test-select-docs-"))
    t.after(() => rmSync(copy, { recursive: true, force: true }))
    const referred = new Set<string>()
    for (const top of ["skills", "export-only-skills"]) {
      cpSync(join(root, top), join(copy, top), { recursive: true, filter: (from) => !from.includes("node_modules") && (from.endsWith(".md") || statSync(from).isDirectory()) })
    }
    for (const skill of globSync("{skills,export-only-skills}/*/SKILL.md", { cwd: copy }).map((file) => dirname(file))) {
      const { lines } = checkScripts(join(copy, skill), (path) => {
        referred.add(join("skills/orch/scripts", relative(SCRIPTS_DIR, path)))
        return true
      })
      for (const line of lines) {
        const missing = /^MISSING (.+):\d+ (\S+)$/.exec(line)
        if (!missing) continue
        // 출력의 스크립트 경로는 문서를 담은 폴더 가운데 하나를 기준으로 적힌다
        for (let dir = dirname(join(skill, missing[1])); ; dir = dirname(dir)) {
          const file = join(dir, missing[2])
          if (globSync(file, { cwd: root }).length > 0) referred.add(file)
          if (dir === ".") break
        }
      }
    }
    // 폴더 경로로 적으면 이 테스트가 그 스킬의 모든 변경에 골라진다
    for (const skill of ["plan", "machine-cleanup", "orch", "content-preview"]) {
      assert.ok(
        [...referred].some((file) => file.split("/")[1] === skill),
        `${skill} 의 문서가 가리키는 스크립트를 찾지 못했다`,
      )
    }
    const chosen = (file: string, deleted: string[]) => select({ changes: { changed: [file], deleted }, known: [docs], tests: [docs], read: () => "" }).directTests
    assert.deepEqual(
      [...referred].filter((file) => !chosen(file, [file])?.includes(docs)),
      [],
    )
    assert.deepEqual(
      [...referred].filter((file) => chosen(file, [])?.includes(docs)),
      [],
    )
  })

  test("구조 검사와 직접 참조한 테스트를 함께 고르고 같은 검사는 한 번만 넣는다", () => {
    const changed = "skills/orch/scripts/core/sample.ts"
    const available = [dependency, core]
    const s = select({
      changes: { changed: [changed], deleted: [] },
      known: [...available, changed],
      tests: available,
      read: (file) => (available.includes(file) ? 'import "../scripts/core/sample.ts";' : ""),
    })
    assert.deepEqual(s.tests, [dependency, core])
    assert.deepEqual(s.directTests, [dependency, core])
  })
})

describe("실행 중에 명령을 찾는 테스트 선택", () => {
  const golden = "skills/orch/tests/cli/golden.spec.ts"
  const template = "skills/orch/scripts/lib/spec/template-script-path.spec.ts"
  const loopOrder = "skills/orch/tests/cli/loop-order.spec.ts"
  const mainGuard = "skills/orch/scripts/lib/coordinator/main-guard.spec.ts"
  const boardEdit = "skills/orch/scripts/board/board-edit-repo.spec.ts"
  const config = "skills/orch/scripts/config/config-reference.spec.ts"
  const launchQueue = "skills/orch/scripts/loop/steps/launch-queue.spec.ts"
  const tests = [golden, template, loopOrder, mainGuard, boardEdit, config, launchQueue]

  // 고정 출력 검사는 기록의 script 칸에 적힌 명령에서 import 를 따라가 고르므로 기록과 명령의 내용을 준다
  const sources: Record<string, string> = {
    "skills/orch/tests/golden/gate/ok/input.json": JSON.stringify({ script: "queue/gate.ts" }),
    "skills/orch/tests/golden/loop/ok/input.json": JSON.stringify({ script: "loop/orch-loop.ts" }),
    "skills/orch/tests/loop-order/ok/input.json": JSON.stringify({ script: "loop/orch-loop.ts" }),
    "skills/orch/scripts/queue/gate.ts": 'import { help } from "../lib/help/queue.ts"\nimport type { Shape } from "../lib/shape.ts"\n',
    "skills/orch/scripts/lib/help/queue.ts": "export const help = 1\n",
    "skills/orch/scripts/lib/shape.ts": "export type Shape = 1\n",
    "skills/orch/scripts/loop/orch-loop.ts": 'export { step } from "./steps/step.ts"\n',
    "skills/orch/scripts/loop/steps/step.ts": 'export const step = () => import("../../lib/github/new/call.ts")\n',
    "skills/orch/scripts/lib/github/new/call.ts": "export const call = 1\n",
  }
  const pick = (changed: string[], deleted: string[] = []) =>
    select({
      changes: { changed, deleted },
      known: [...new Set([...tests, ...Object.keys(sources), ...changed])].filter((file) => !deleted.includes(file)),
      tests,
      read: (file) => sources[file] ?? "",
    })

  test("PR #1391 처럼 queue 출력과 도움말을 고치면 부하가 높아도 고정 입력과 공통 지시서 검사를 실제로 돌린다", () => {
    const selection = pick(["skills/orch/scripts/queue/gate.ts", "skills/orch/scripts/lib/help/queue.ts", "skills/orch/scripts/queue/finish-pr.ts"])
    assert.deepEqual(selection.tests, [mainGuard, template, golden].sort())
    const action = changedAction(selection, parseArgs(["--changed"]), {}, 1)
    assert.equal(action.kind, "staged")
    assert.deepEqual(action.targets.node, selection.tests)
  })

  test("명령 파일을 지워도 그 명령을 부르는 고정 입력과 공통 지시서 검사를 고른다", () => {
    const selection = pick([], ["skills/orch/scripts/queue/gate.ts"])
    assert.deepEqual(selection.directTests, [template, golden].sort())
  })

  test("명령 파일을 지웠을 때 없는 파일을 읽으려다 전체 실행으로 바뀌지 않는다", () => {
    const gone = "skills/orch/scripts/queue/gate.ts"
    const known = [...tests, ...Object.keys(sources)].filter((file) => file !== gone)
    const selection = select({
      changes: { changed: [gone], deleted: [gone] },
      known,
      tests,
      read: (file) => {
        if (!known.includes(file)) throw new Error(`ENOENT ${file}`)
        return sources[file] ?? ""
      },
    })
    assert.equal(selection.full, false, selection.reason)
    assert.ok(selection.directTests?.includes(golden))
  })

  test("고정 출력 검사를 기록과 함께 지우면 없어진 검사를 고르지 않는다", () => {
    const deleted = [golden, "skills/orch/tests/golden/gate/ok/input.json"]
    const selection = select({ changes: { changed: deleted, deleted }, known: [template], tests: [template], read: () => "" })
    assert.deepEqual(selection.tests, [])
  })

  test("고정 출력 검사가 도우미를 거쳐 불러오는 파일을 고쳐도 직접 관련 테스트로 고른다", () => {
    const helper = "skills/orch/tests/fixtures/golden-run.ts"
    const deep = "skills/orch/tests/fixtures/fake-world.ts"
    const files: Record<string, string> = { [golden]: 'import "../fixtures/golden-run.ts"\n', [helper]: 'import "./fake-world.ts"\n', [deep]: "" }
    const selection = select({ changes: { changed: [deep], deleted: [] }, known: Object.keys(files), tests: [golden], read: (file) => files[file] })
    assert.deepEqual(selection.directTests, [golden])
  })

  test("관계없는 문서나 명령을 바꾸면 실행 중에 다른 명령을 부르는 검사를 고르지 않는다", () => {
    for (const file of ["docs/adr/028-orch-core-layer.md", "skills/orch/scripts/doctor/install-cli.ts", "skills/plan/scripts/plan.ts", "skills/orch/scripts/queue/gate.spec.ts"]) {
      assert.deepEqual(pick([file]).tests, [], file)
    }
  })

  test("명령이 여러 단계를 거쳐 import 하는 파일을 고치거나 지우면 처음 보는 폴더라도 고정 출력 검사를 고른다", () => {
    const deep = "skills/orch/scripts/lib/github/new/call.ts"
    assert.deepEqual(pick([deep]).directTests, [golden, loopOrder].sort())
    assert.deepEqual(pick([], [deep]).directTests, [golden, loopOrder].sort())
  })

  test("기록 파일을 고치면 그 기록을 쓰는 고정 출력 검사만 고른다", () => {
    assert.deepEqual(pick(["skills/orch/tests/golden/gate/ok/result.json"]).directTests, [golden])
    assert.deepEqual(pick(["skills/orch/tests/loop-order/ok/result.json"]).directTests, [loopOrder])
  })

  test("명령이 타입만 가져오는 파일을 고치면 출력이 그대로라 고정 출력 검사를 직접 고르지 않는다", () => {
    assert.deepEqual(pick(["skills/orch/scripts/lib/shape.ts"]).directTests, [])
  })

  test("다른 스킬의 표기 검사기를 경로로 불러 실행하는 테스트를 고른다", () => {
    const tests = ["skills/presentation/tests/check-deck.spec.ts", "skills/report/tests/check-report.spec.ts"]
    const file = "export-only-skills/korean-check/scripts/korean-style-check.ts"
    const selection = select({ changes: { changed: [file], deleted: [] }, known: [file, ...tests], tests, read: () => "" })
    assert.deepEqual(selection.directTests, tests)
  })

  test("보드와 설정의 공용 도우미, 루프가 실행하는 대기 명령의 검사도 직접 관련 테스트로 고른다", () => {
    assert.deepEqual(pick(["skills/orch/scripts/board/board-edit.ts"]).directTests, [boardEdit, mainGuard].sort())
    assert.deepEqual(pick(["skills/orch/scripts/config/orch-config.ts"]).directTests, [config, template].sort())
    assert.deepEqual(pick(["skills/orch/scripts/worker/launch-wait.ts"]).directTests, [launchQueue])
    assert.deepEqual(pick(["skills/orch/scripts/loop/orch-loop.ts"]).directTests, [golden, loopOrder].sort())
  })
})

describe("이 저장소의 테스트가 진입점에서 이름으로 부르는 명령", () => {
  const read = (file: string) => readFileSync(new URL(`../../${file}`, import.meta.url), "utf8")
  // 명령 이름을 테스트의 원문에서 읽는다. 명령을 더 부르게 고치고 등록을 빠뜨리면 여기서 걸린다
  const template = { spec: "skills/orch/scripts/lib/spec/template-script-path.spec.ts", call: /(?:^ {2}\["[\w-]+", |orchCommand\(\[)"([\w-]+)(?: |", ")([\w-]+)"/gm }
  const callers = [{ spec: "skills/orch/scripts/lib/coordinator/main-guard.spec.ts", call: /\bcli\(\["([\w-]+)", "([\w-]+)"/g }, template]
  const missedBy = (spec: string, files: string[]) =>
    files.filter((file) => !select({ changes: { changed: [file], deleted: [] }, known: [spec, file], tests: [spec], read: () => "" }).directTests?.includes(spec))
  for (const { spec, call } of callers) {
    test(`${spec} 가 부르는 명령의 스크립트를 고치면 그 테스트를 직접 관련 테스트로 고른다`, () => {
      const scripts = new Set<string>()
      for (const [, group, verb] of read(spec).matchAll(call)) {
        // 옛 이름(board-edit set)은 새 꼴로도 부르므로 건너뛴다
        if (!isGroup(group)) continue
        // 동작이 두 낱말인 명령(board approval add)은 첫 낱말로 찾는다
        const row = COMMANDS.find((c) => c.group === group && (c.verb === verb || c.verb?.startsWith(`${verb} `)))
        assert.ok(row, `${group} ${verb} 를 명령 표에서 찾지 못했다`)
        scripts.add(`skills/orch/scripts/${row.script}`)
      }
      assert.ok(scripts.size > 5, `부르는 명령을 찾지 못했다: ${[...scripts]}`)
      assert.deepEqual(missedBy(spec, [...scripts]), [])
    })
  }

  test("공통 지시서 검사가 부르는 명령의 도움말을 고치면 그 검사를 직접 관련 테스트로 고른다", async () => {
    const folder = "skills/orch/scripts/lib/help"
    const files = globSync(`${folder}/*.ts`, { cwd: fileURLToPath(new URL("../../", import.meta.url)) }).filter((file) => !TEST_FILE.test(file))
    // 도움말 글을 내보내는 파일을 글 객체로 찾는다. 이름으로 짝지으면 `feedback add` 가 records.ts 에 있는 것을 놓친다
    const exported = new Map<string, unknown[]>()
    for (const file of files) {
      const values = Object.values((await import(new URL(`../../${file}`, import.meta.url).href)) as Record<string, unknown>)
      exported.set(file, [...values, ...values.flatMap((value) => (value && typeof value === "object" ? Object.values(value) : []))])
    }
    const owners = new Set<string>()
    for (const [, group, verb] of read(template.spec).matchAll(template.call)) {
      const doc = helpDoc(group, verb)
      assert.ok(doc, `${group} ${verb} 의 도움말이 없다`)
      const found = files.filter((file) => file !== `${folder}/index.ts` && exported.get(file)?.includes(doc))
      assert.ok(found.length > 0, `${group} ${verb} 의 도움말을 둔 파일을 찾지 못했다`)
      for (const file of found) owners.add(file)
    }
    const used = importedFiles([...owners], new Set(files), read)
    assert.deepEqual(missedBy(template.spec, [...used]), [])
  })
})

describe("이 저장소의 파일로 보는 고정 출력 검사 선택", () => {
  const root = fileURLToPath(new URL("../../", import.meta.url))
  const golden = "skills/orch/tests/cli/golden.spec.ts"
  const loopOrder = "skills/orch/tests/cli/loop-order.spec.ts"
  const tests = [golden, loopOrder]
  // 두 PR 의 코드와 고정 출력 검사가 있는 폴더만 읽는다. 그래프를 만드는 시간이 파일 수만큼 늘고, 두 검사가 아닌 테스트는 여기서 보지 않는다
  const known = globSync("{skills/orch,modules}/**/*.{ts,js,json}", { cwd: root }).filter((file) => !TEST_FILE.test(file) || tests.includes(file))
  const read = (file: string) => readFileSync(join(root, file), "utf8")
  const direct = (changed: string[]) => {
    const present = new Set(known)
    const selection = select({ changes: { changed, deleted: changed.filter((file) => !present.has(file)) }, known, tests, read })
    assert.equal(selection.full, false, selection.reason)
    return selection.directTests
  }

  // 두 PR 에서 바뀐 파일 가운데 고정 출력 기록과 테스트를 뺀 것이다. 기록은 CI 가 실패한 뒤에야 고쳤다
  const pulls = [
    {
      name: "PR #1419",
      changed: [
        "docs/data-schema.md",
        "docs/features/github-port/design.md",
        "skills/orch/changes/gh-calls-cleanup.patch.md",
        "skills/orch/references/gh-call-budget.md",
        "skills/orch/scripts/lib/github/gh-budget.ts",
        "skills/orch/scripts/lib/github/gh-port.ts",
        "skills/orch/scripts/lib/github/gh-rate-limit.ts",
        "skills/orch/scripts/lib/github/gh.ts",
        "skills/orch/scripts/lib/github/types.ts",
        "skills/orch/scripts/lib/usage/routing-follow-up.ts",
        "skills/orch/scripts/lib/usage/routing-log.ts",
        "skills/orch/tests/fixtures/github-memory-model.ts",
      ],
    },
    {
      name: "PR #1436",
      changed: [
        "docs/data-schema.md",
        "skills/orch/changes/gh-cache-scope.patch.md",
        "skills/orch/references/gh-call-budget.md",
        "skills/orch/scripts/lib/github/gh-budget.ts",
        "skills/orch/scripts/lib/github/gh-call.ts",
        "skills/orch/scripts/lib/github/gh-rate-limit.ts",
        "skills/orch/scripts/lib/github/gh-scope.ts",
        "skills/orch/scripts/lib/github/gh.ts",
      ],
    },
  ]
  for (const { name, changed } of pulls) {
    test(`${name} 의 바뀐 파일이면 기록을 고치기 전에도 고정 출력 검사를 직접 관련 테스트로 고른다`, () => {
      assert.deepEqual(direct(changed), tests)
    })
  }

  test("고정 출력 검사가 돌리지 않는 문서, 스크립트, 테스트를 바꾸면 고르지 않는다", () => {
    const unrelated = [
      "docs/contributing.md",
      "skills/orch/references/gh-call-budget.md",
      "skills/orch/scripts/doctor/install-cli.ts",
      "skills/orch/scripts/queue/reserve-migration.ts",
      "skills/orch/scripts/lib/github/gh.spec.ts",
      "scripts/docs/doc-script-refs.spec.ts",
    ]
    assert.deepEqual(direct(unrelated), [])
  })

  test("import 문장의 여러 꼴을 따라가고 타입만 가져오는 문장과 패키지 이름은 따라가지 않는다", () => {
    const sources: Record<string, string> = {
      "a/start.ts": [
        'import one, { x } from "./one.ts"',
        "import {\n  y,\n  type Z,\n} from '../b/two.ts'",
        'import "./three.ts"',
        'export * as four from "./four.ts"',
        'const five = await import("./five.ts")',
        'export type Local = { a: string }\nexport { six } from "./six.ts"',
        'import type { T } from "./type-only.ts"',
        'import { z } from "zod"',
      ].join("\n"),
    }
    const found = ["a/one.ts", "b/two.ts", "a/three.ts", "a/four.ts", "a/five.ts", "a/six.ts"]
    const files = new Set(["a/start.ts", "a/type-only.ts", ...found])
    assert.deepEqual([...importedFiles(["a/start.ts"], files, (file) => sources[file] ?? "")].sort(), ["a/start.ts", ...found].sort())
  })
})

describe("needsHeavy", () => {
  const base: Selection = { full: false, changed: 1, tests: [], tsc: false, plugin: false }
  test("전체, 플러그인 테스트, 고른 수가 기준 이상이면 대기열을 거친다", () => {
    assert.equal(needsHeavy({ ...base, tests: Array.from({ length: SELECT_HEAVY_MIN - 1 }, (_, i) => `t${i}`) }), false)
    assert.equal(needsHeavy({ ...base, tests: Array.from({ length: SELECT_HEAVY_MIN }, (_, i) => `t${i}`) }), true)
    const structure = ["skills/orch/tests/structure/a.spec.ts", "skills/orch/tests/structure/b.spec.ts"]
    assert.equal(needsHeavy({ ...base, tests: [...Array.from({ length: SELECT_HEAVY_MIN - 1 }, (_, i) => `t${i}`), ...structure] }), false)
    assert.equal(needsHeavy({ ...base, full: true, reason: "x" }), true)
    assert.equal(needsHeavy({ ...base, plugin: true }), true)
  })
})

test("고른 테스트가 있거나 타입 검사만 돌 때 첫 줄에 CI 에 맡긴다고 쓰지 않는다", () => {
  const base: Selection = { full: false, changed: 1, tests: [], tsc: false, plugin: false }
  assert.equal(headline({ ...base, tests: ["skills/a/tests/doc.spec.ts"] }), "골라 돌리기: 바뀐 파일 1개, 고른 테스트 1개")
  assert.equal(headline({ ...base, tsc: true }), "골라 돌리기: 바뀐 파일 1개, 고른 테스트 0개")
})

test("실행기와 고르기 모듈 자신, lock 파일, 루트의 tsconfig 는 실행 설정이고 하위 폴더의 같은 이름은 아니다", () => {
  for (const file of ["scripts/run-tests.ts", "scripts/test-runner/run-tests-reporter.ts", "scripts/test-runner/test-select.ts", "package-lock.json", "tsconfig.json"]) {
    assert.equal(isRuntime(file), true, file)
  }
  assert.equal(isRuntime("bin/package.json"), false)
  assert.equal(isRuntime("extensions/x/tsconfig.json"), false)
})

test("테스트마다 불러오는 리포터와 프로세스 막이가 쓰는 파일은 모두 실행 설정이다", () => {
  const root = fileURLToPath(new URL("../../", import.meta.url))
  const starts = ["scripts/test-runner/run-tests-reporter.ts", "scripts/test-runner/no-process-preload.ts"]
  const known = new Set(globSync("{scripts,modules}/**/*.ts", { cwd: root }))
  const loaded = importedFiles(starts, known, (file) => readFileSync(join(root, file), "utf8"))
  assert.ok(loaded.size > starts.length, "불러오는 파일을 따라가지 못했다")
  assert.deepEqual(
    [...loaded, ALLOWLIST].filter((file) => !isRuntime(file)),
    [],
  )
})

test("이름이 spec.ts 로 끝나도 점이 없으면 테스트 파일로 세지 않는다", () => {
  for (const file of ["skills/orch/scripts/lib/spec/spec.ts", "skills/orch/scripts/lib/review/review-spec.ts"]) assert.equal(isTestSide(file), false, file)
})

describe("영역 대표 테스트", () => {
  const files: Record<string, string> = {
    "skills/a/scripts/one.ts": "",
    "skills/a/scripts/two.ts": 'import "./one.ts"\n',
    "skills/a/tests/helper.ts": "",
    "skills/a/tests/narrow.spec.ts": 'import "../scripts/one.ts"\nimport "./helper.ts"\n',
    "skills/a/tests/wide.spec.ts": 'import "../scripts/two.ts"\n',
    "skills/a/tests/slow.spec.ts": 'import "../scripts/two.ts"\nimport "../../b/scripts/b.ts"\n',
    "skills/a/tests/new.spec.ts": 'import "../scripts/two.ts"\nimport "../../b/scripts/b.ts"\n',
    "skills/b/scripts/b.ts": "",
    "skills/b/tests/slow.spec.ts": 'import "../scripts/b.ts"\n',
    "skills/b/tests/slower.spec.ts": 'import "../scripts/b.ts"\nimport "../../a/scripts/two.ts"\n',
    "modules/kit/new.spec.ts": "",
  }
  const known = Object.keys(files).sort()
  const tests = known.filter((file) => TEST_FILE.test(file))
  const times = { "skills/a/tests/narrow.spec.ts": 0.1, "skills/a/tests/wide.spec.ts": 1.9, "skills/a/tests/slow.spec.ts": 30, "skills/b/tests/slow.spec.ts": 5, "skills/b/tests/slower.spec.ts": 9 }
  const read = (file: string) => files[file]

  test("영역은 orch 스크립트의 하위 폴더, 스킬과 확장 하나, 나머지는 맨 위 폴더다", () => {
    const cases: [string, string][] = [
      ["skills/orch/scripts/board/board-edit.spec.ts", "skills/orch/scripts/board/"],
      ["skills/orch/scripts/lib/spec/spec.spec.ts", "skills/orch/scripts/lib/"],
      ["skills/orch/scripts/top.spec.ts", "skills/orch/"],
      ["skills/orch/hooks/bash-gate.spec.ts", "skills/orch/"],
      ["skills/plan/tests/a.spec.ts", "skills/plan/"],
      ["export-only-skills/korean-check/tests/check.spec.ts", "export-only-skills/korean-check/"],
      ["extensions/work-board/tests/a.spec.ts", "extensions/work-board/"],
      ["modules/kit/a.spec.ts", "modules/"],
      ["scripts/run-tests.spec.ts", "scripts/"],
      ["githooks/install.spec.ts", "githooks/"],
    ]
    for (const [file, area] of cases) assert.equal(areaOf(file), area, file)
  })

  test("빠른 테스트 가운데 제품 코드를 가장 많이 import 하는 것을, 빠른 것이 없으면 가장 빠른 것을 고르고, 기록 없는 테스트는 그것뿐일 때만 고른다", () => {
    assert.deepEqual(areaTests(tests, known, times, read), ["modules/kit/new.spec.ts", "skills/a/tests/wide.spec.ts", "skills/b/tests/slow.spec.ts"])
  })

  test("시간이 상한과 같은 테스트까지 빠른 것으로 보고, import 수가 같거나 빠른 것이 없으면 이름과 관계없이 더 빠른 것을 고른다", () => {
    const pair = ["skills/a/tests/narrow.spec.ts", "skills/a/tests/wide.spec.ts"]
    assert.deepEqual(areaTests(pair, known, { [pair[0]]: 0.1, [pair[1]]: QUICK_TEST_SEC }, read), [pair[1]])
    const same = ["modules/kit/a.spec.ts", "modules/kit/b.spec.ts"]
    for (const [first, second] of [
      [1.5, 0.5],
      [30, 20],
    ]) {
      assert.deepEqual(
        areaTests(same, same, { [same[0]]: first, [same[1]]: second }, () => ""),
        [same[1]],
      )
    }
  })

  test("시간 기록이 하나도 없어도 영역마다 하나를 고른다", () => {
    assert.deepEqual(areaTests(tests, known, {}, read).map(areaOf), ["modules/", "skills/a/", "skills/b/"])
  })

  test("실행 설정을 바꾸면 대표를 함께 고르고, 다른 파일만 바꾸면 고르지 않는다", () => {
    const pick = (changed: string[], reader = read) => select({ changes: { changed, deleted: [] }, known, tests, read: reader, times })
    assert.deepEqual(pick(["package.json"]).quickTests, areaTests(tests, known, times, read))
    assert.equal(pick(["skills/a/scripts/one.ts"]).quickTests, undefined)
    // 그래프를 만들지 못해도 실행 설정이 바뀌었으면 대표를 고른다
    const broken = (unreadable: string) =>
      pick(["package.json"], (file) => {
        if (file === unreadable) throw new Error("읽기 실패")
        return files[file]
      })
    assert.match(broken("skills/b/scripts/b.ts").reason ?? "", /영향 계산이 실패했다/)
    assert.deepEqual(broken("skills/b/scripts/b.ts").quickTests, areaTests(tests, known, times, read))
    // 대표를 고르느라 읽는 파일을 읽지 못해도 영역을 빠뜨리지 않는다
    assert.deepEqual(broken("skills/a/scripts/two.ts").quickTests?.map(areaOf), ["modules/", "skills/a/", "skills/b/"])
  })

  // 폴더를 새로 만들어 대표가 빠지면 여기서 걸린다. 대표의 시간은 보지 않는다
  test("이 저장소에서 실행 설정만 바꾸면 테스트가 있는 모든 영역의 대표와 타입 검사가 선택된다", () => {
    const root = fileURLToPath(new URL("../../", import.meta.url))
    const all = globSync("{.claude,skills,export-only-skills,extensions,modules,scripts,githooks}/**/*.{ts,js,json}", { cwd: root, exclude: (name) => name.includes("node_modules") })
    const specs = all.filter((file) => TEST_FILE.test(file))
    const areas = new Set(specs.map(areaOf))
    for (const area of ["skills/orch/scripts/core/", "skills/plan/", "extensions/work-board/", "modules/", "scripts/", "githooks/"]) assert.ok(areas.has(area), area)
    const selection = select({ changes: { changed: ["package.json"], deleted: [] }, known: all, tests: specs, read: (file) => readFileSync(join(root, file), "utf8"), times: loadShardTimes(root) })
    for (const load of [0, 10]) {
      const action = changedAction(selection, parseArgs(["--changed"], 1), {}, load)
      assert.equal(action.kind, "staged")
      assert.equal(action.targets.tsc, true)
      const covered = new Set(action.targets.node.map(areaOf))
      assert.deepEqual(
        [...areas].filter((area) => !covered.has(area)),
        [],
      )
    }
    assert.equal(selection.quickTests?.length, areas.size)
  })
})

describe("hooks 모듈이 불러오는 파일과 플러그인 테스트", () => {
  // 프로세스 없이 select 에 메모리 파일을 준다. hooks 모듈은 플러그인 테스트에서만 읽혀 node: import 문제가 거기서만 드러난다(PR #1164)
  const files: Record<string, string> = {
    "ext/board/hooks/hooks.json": '{"description":"board","modules":["./register.js"]}\n',
    "ext/board/hooks/register.js": "import { ask } from '../../../skills/a/scripts/lib/questions.ts'\n",
    "skills/a/scripts/lib/questions.ts": "import { team } from './workers.ts'\nexport const ask = team\n",
    "skills/a/scripts/lib/workers.ts": "export const team = 1\n",
    "skills/a/scripts/lib/alone.ts": "export const alone = 1\n",
    "skills/a/hooks/hooks.json": '{"hooks":{"PreToolUse":[]}}\n',
  }
  const run = (changed: string[]) => select({ changes: { changed, deleted: [] }, known: Object.keys(files).sort(), tests: [], read: (file) => files[file] })

  test("hooks 모듈이 거슬러 불러오는 core 파일이 바뀌면 플러그인 테스트를 고른다", () => {
    assert.equal(run(["skills/a/scripts/lib/workers.ts"]).plugin, true)
  })

  test("실행 설정이 함께 바뀌어 전체를 돌아도 hooks 모듈이 불러오는 파일이 바뀌었으면 플러그인 테스트를 고른다", () => {
    const both = run(["package.json", "skills/a/scripts/lib/workers.ts"])
    assert.deepEqual([both.full, both.plugin], [true, true])
    assert.equal(run(["package.json", "skills/a/scripts/lib/alone.ts"]).plugin, false)
  })

  test("hooks 모듈 진입점과 hooks.json 이 바뀌어도 플러그인 테스트를 고른다", () => {
    assert.equal(run(["ext/board/hooks/register.js"]).plugin, true)
    assert.equal(run(["skills/a/hooks/hooks.json"]).plugin, true)
  })

  test("깨진 hooks.json 과 modules 가 없는 hooks.json 이 앞에 있어도 다른 hooks 모듈이 불러오는 파일의 변경을 놓치지 않는다", () => {
    const more: Record<string, string> = { ...files, "ext/a/hooks/hooks.json": "{", "ext/b/hooks/hooks.json": '{"hooks":{}}' }
    const picked = select({ changes: { changed: ["skills/a/scripts/lib/workers.ts"], deleted: [] }, known: Object.keys(more).sort(), tests: [], read: (file) => more[file] })
    assert.equal(picked.plugin, true)
  })

  test("hooks 모듈이 불러오지 않는 파일만 바뀌면 플러그인 테스트를 고르지 않는다", () => {
    assert.equal(run(["skills/a/scripts/lib/alone.ts"]).plugin, false)
  })
})
