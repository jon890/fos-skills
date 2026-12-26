// 인덱스의 변경 조각과 코드로 커밋 허용 여부를 판단한다.
import assert from "node:assert/strict"
import type { spawnSync } from "node:child_process"
import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs"
import { createRequire } from "node:module"
import { dirname, join } from "node:path"
import { beforeEach, describe, test } from "node:test"
import { captureOutput } from "../modules/testkit/capture.ts"
import { MemoryGit } from "../modules/testkit/git-memory.ts"
import { inProcessSpawn, type Command } from "../modules/testkit/inproc.ts"
import { tempDir } from "../modules/testkit/temp.ts"
import { layoutPluginRoots, main } from "./pre-commit.ts"

const FRAGMENT = "skills/example/changes/update.patch.md"
let repo = ""
let memory: MemoryGit
let tool: "oxlint" | "oxfmt" | "layout" | undefined
let layoutRuns: string[][] = []
let oxlintBroken = false

function git(args: string[], cwd = repo): string {
  const done = memory.run(args, { cwd })
  assert.equal(done.code, 0, done.stderr)
  return done.stdout
}

function write(path: string, content: string, root = repo) {
  const full = join(root, path)
  mkdirSync(dirname(full), { recursive: true })
  writeFileSync(full, content)
  git(["add", path], root)
}

const oxlint: Command = (args, { cwd }) => {
  if (args[0] === "--version") return { status: 0, stdout: "Version: 1.97.0\n" }
  assert.deepEqual(args.slice(2), ["--deny-warnings", "--", "nested/has space.ts"])
  const source = readFileSync(join(cwd, args[4]), "utf8")
  if (source === "경고가 있는 내용\n") return { status: 1, stderr: "스테이징된 파일에 경고가 있다\n" }
  return { status: 0 }
}

const oxfmt: Command = (args, { cwd }) => {
  if (args[0] === "--version") return { status: 0, stdout: "Version: 0.82.0\n" }
  assert.deepEqual(args, ["--config", ".oxfmtrc.json", "--check", "--no-error-on-unmatched-pattern", "--", "./nested/has space.mjs"])
  assert.equal(JSON.parse(readFileSync(join(cwd, args[1]), "utf8")).semi, false)
  const source = readFileSync(join(cwd, args[5]), "utf8")
  if (source === "export const value=1;\n") return { status: 1, stderr: "스테이징된 파일의 포맷이 맞지 않는다\n" }
  return { status: 0 }
}

const LAYOUT = ".oxlintrc.layout.json"
const PLUGIN = "@stylistic/eslint-plugin"
const RULE = "stylistic/padding-line-between-statements"
// 최상위 함수 선언 앞뒤에 빈 줄을 요구하는 설정
const LAYOUT_JSON = JSON.stringify({
  categories: { correctness: "off" },
  jsPlugins: [{ name: "stylistic", specifier: PLUGIN }],
  rules: { [RULE]: ["error", { blankLine: "always", prev: "function", next: "*" }, { blankLine: "always", prev: "*", next: "function" }] },
})
const TIGHT = "function a() {}\nfunction b() {}\n"
const SPACED = "function a() {}\n\nfunction b() {}\n"
const FIX = "npx -y oxlint@1.97.0 -c .oxlintrc.layout.json --fix"

function installPlugin(root: string) {
  const dir = join(root, "node_modules", PLUGIN)
  mkdirSync(dir, { recursive: true })
  writeFileSync(join(dir, "package.json"), JSON.stringify({ name: PLUGIN, main: "index.js" }))
  writeFileSync(join(dir, "index.js"), "")
}

// 빈 줄 규칙을 돌리는 Oxlint 를 흉내 낸다. 플러그인은 실제처럼 설정 파일의 자리부터 찾고, 출력의 꼴은 1.97.0 을 실제로 돌려 받은 것이다
const layoutOxlint: Command = (args, { cwd }) => {
  if (oxlintBroken) return { status: 3, stderr: "깨진 설치\n" }
  if (args[0] === "--version") return { status: 0, stdout: "Version: 1.97.0\n" }
  if (args[1] !== LAYOUT) return { status: 0 }
  assert.deepEqual(args.slice(0, 7), ["--config", LAYOUT, "--format", "json", "--deny-warnings", "--no-error-on-unmatched-pattern", "--"])
  layoutRuns.push(args.slice(7))
  const config = JSON.parse(readFileSync(join(cwd, LAYOUT), "utf8"))
  assert.ok(config.rules[RULE])
  try {
    createRequire(join(cwd, LAYOUT)).resolve(config.jsPlugins[0].specifier)
  } catch {
    return { status: 1, stdout: `Failed to parse oxlint configuration file.\n\n  x Failed to load JS plugin: ${PLUGIN}\n` }
  }
  const diagnostics = args.slice(7).flatMap((filename): object[] => {
    const lines = readFileSync(join(cwd, filename), "utf8").split("\n")
    if (lines.includes("// 규칙이 죽는 내용")) return [{ message: "Error running JS plugin.", severity: "error", filename, labels: [] }]
    const tight = lines.flatMap((line, i) => (i > 0 && line.startsWith("function ") && lines[i - 1] !== "" ? [i + 1] : []))
    const code = "stylistic(padding-line-between-statements)"
    return tight.map((line) => ({ message: "Expected blank line before this statement.", code, severity: "error", filename, labels: [{ span: { line, column: 1 } }] }))
  })
  return { status: diagnostics.length ? 1 : 0, stdout: JSON.stringify({ diagnostics }) }
}

// 워크트리 cwd 에서 커밋한다. 훅은 원본 체크아웃 repo 의 것으로 보고, pluginRoots 가 null 이면 훅의 기본값을 쓴다
function checkCommit(cwd = repo, pluginRoots: string[] | null = [cwd, repo]) {
  const commands: Record<string, Command> = {
    git(args) {
      if (args[0] === "diff") {
        assert.deepEqual(args, ["diff", "--cached", "--raw", "--no-renames", "--diff-filter=AMT", "-z"])
        // 메모리 git 이 읽은 인덱스 경로를 일반 파일 추가의 --raw 형식으로 전달한다.
        const paths = git(["diff", "--cached", "--name-only", "--diff-filter=AMT", "-z"], cwd).split("\0").filter(Boolean)
        const added = ":000000 100644 0000000 1234567 A"
        return { status: 0, stdout: paths.map((path) => `${added}\0${path}\0`).join("") }
      }
      const done = memory.run(args, { cwd })
      assert.notEqual(done.code, 129, done.stderr)
      return { status: done.code, stdout: done.stdout, stderr: done.stderr }
    },
  }
  if (tool === "layout") commands.oxlint = layoutOxlint
  else if (tool) commands[tool] = tool === "oxlint" ? oxlint : oxfmt
  const run = inProcessSpawn(commands) as typeof spawnSync
  return captureOutput(() => main([], run, pluginRoots ?? undefined))
}

describe("pre-commit 훅", () => {
  beforeEach(() => {
    repo = tempDir("pre-commit-")
    memory = new MemoryGit()
    tool = undefined
    layoutRuns = []
    oxlintBroken = false
    git(["init", "-q", "-b", "main"])
    write("base.txt", "base\n")
    git(["commit", "-q", "-m", "init"])
  })

  test("잘못된 조각을 스테이징하면 이유를 내고 커밋을 막는다", () => {
    write(FRAGMENT, "이것은 목록 항목이 아니다\n")
    const done = checkCommit()
    assert.equal(done.result, 1)
    assert.match(done.stderr, new RegExp(`${FRAGMENT}: 목록 항목`))
  })

  test("맞는 조각은 커밋한다", () => {
    write(FRAGMENT, "- 형식이 맞는 조각이다\n")
    const done = checkCommit()
    assert.equal(done.result, 0, done.stderr)
  })

  test("변경 조각이 없으면 커밋한다", () => {
    write("plain.txt", "일반 파일\n")
    const done = checkCommit()
    assert.equal(done.result, 0, done.stderr)
  })

  test("작업 트리 내용 대신 인덱스의 blob 을 검사한다", () => {
    write(FRAGMENT, "목록이 아닌 스테이징 내용\n")
    writeFileSync(join(repo, FRAGMENT), "- 작업 트리의 올바른 내용\n")
    const done = checkCommit()
    assert.equal(done.result, 1)
    assert.match(done.stderr, new RegExp(`${FRAGMENT}: 목록 항목`))
  })

  test("전역 Oxlint도 npx도 없으면 설치 안내 한 줄을 내고 커밋한다", () => {
    write("example.ts", "export const value = 1\n")
    const done = checkCommit()
    assert.equal(done.result, 0, done.stderr)
    assert.match(done.stderr, /npm install -g oxlint@1\.97\.0/)
    assert.equal(done.stderr.trim().split("\n").length, 1)
  })

  test("Oxlint는 스테이징된 TypeScript 경고를 보고 커밋을 막는다", () => {
    tool = "oxlint"
    write("nested/has space.ts", "경고가 있는 내용\n")
    writeFileSync(join(repo, "nested/has space.ts"), "수정한 내용\n")
    write("notes.md", "스테이징된 문서\n")
    const done = checkCommit()
    assert.equal(done.result, 1)
    assert.match(done.stderr, /스테이징된 파일에 경고가 있다/)
  })

  test("스테이징한 TypeScript가 검사에 통과하면 작업 트리에 경고가 있어도 커밋한다", () => {
    tool = "oxlint"
    write("nested/has space.ts", "수정한 내용\n")
    writeFileSync(join(repo, "nested/has space.ts"), "경고가 있는 내용\n")
    writeFileSync(join(repo, "unstaged.ts"), "경고가 있는 내용\n")
    const done = checkCommit()
    assert.equal(done.result, 0, done.stderr)
  })

  test("Oxfmt가 없으면 설치 안내 한 줄을 내고 커밋한다", () => {
    write(".oxfmtrc.json", '{"semi":false}\n')
    write("example.mjs", "export const value = 1\n")
    const done = checkCommit()
    assert.equal(done.result, 0, done.stderr)
    assert.match(done.stderr, /npm install -g oxfmt@0\.82\.0/)
    assert.equal(done.stderr.trim().split("\n").length, 1)
  })

  test("Oxfmt는 작업 트리에 고쳐 둔 파일도 인덱스에서 읽어 포맷이 다르면 커밋을 막는다", () => {
    tool = "oxfmt"
    write(".oxfmtrc.json", '{"semi":false}\n')
    write("nested/has space.mjs", "export const value=1;\n")
    writeFileSync(join(repo, "nested/has space.mjs"), "export const value = 1\n")
    const done = checkCommit()
    assert.equal(done.result, 1)
    assert.match(done.stderr, /스테이징된 파일의 포맷이 맞지 않는다/)
  })

  test("Oxfmt는 스테이징된 포맷 설정과 파일을 검사해 작업 트리의 수정과 상관없이 커밋한다", () => {
    tool = "oxfmt"
    write(".oxfmtrc.json", '{"semi":false}\n')
    write("nested/has space.mjs", "export const value = 1\n")
    write("notes.md", "스테이징된 문서\n")
    writeFileSync(join(repo, ".oxfmtrc.json"), '{"semi":true}\n')
    writeFileSync(join(repo, "nested/has space.mjs"), "export const value=1;\n")
    writeFileSync(join(repo, "unstaged.mjs"), "export const value=1;\n")
    const done = checkCommit()
    assert.equal(done.result, 0, done.stderr)
  })

  describe("빈 줄 규칙", () => {
    // 설정을 커밋한 워크트리를 만든다. 원본 체크아웃 repo 의 인덱스에는 설정이 없다
    function worktree(): string {
      const tree = tempDir("pre-commit-tree-")
      git(["worktree", "add", "-q", "-b", "feat/layout", tree])
      write(LAYOUT, LAYOUT_JSON, tree)
      return tree
    }

    beforeEach(() => {
      tool = "layout"
    })

    test("인덱스에 설정이 없는 브랜치는 어긴 파일도 전과 같이 커밋한다", () => {
      installPlugin(repo)
      writeFileSync(join(repo, LAYOUT), LAYOUT_JSON)
      write("example.ts", TIGHT)
      const done = checkCommit()
      assert.equal(done.result, 0, done.stderr)
      assert.equal(done.stderr, "")
      assert.deepEqual(layoutRuns, [])
    })

    test("어긴 파일을 스테이징하면 위치와 고칠 명령 한 줄을 내고 커밋을 막는다", () => {
      installPlugin(repo)
      write(LAYOUT, LAYOUT_JSON)
      write("nested/it's bad.ts", TIGHT)
      write("bad.mjs", TIGHT)
      write("good.ts", SPACED)
      writeFileSync(join(repo, "bad.mjs"), SPACED)
      const done = checkCommit()
      assert.equal(done.result, 1)
      const lines = done.stderr.trim().split("\n")
      assert.equal(lines.length, 3)
      assert.equal(lines[0], "bad.mjs:2:1: Expected blank line before this statement. stylistic(padding-line-between-statements)")
      assert.ok(lines[2].endsWith(`: ${FIX} bad.mjs 'nested/it'\\''s bad.ts'`), lines[2])
    })

    test("지킨 파일은 출력 없이 커밋하고, 플러그인 폴더를 지우지 않는다", () => {
      installPlugin(repo)
      write(LAYOUT, LAYOUT_JSON)
      write("good.ts", SPACED)
      writeFileSync(join(repo, "good.ts"), TIGHT)
      const done = checkCommit()
      assert.equal(done.result, 0, done.stderr)
      assert.equal(done.stderr, "")
      assert.deepEqual(layoutRuns, [["good.ts"]])
      assert.ok(existsSync(join(repo, "node_modules", PLUGIN, "index.js")))
    })

    test("플러그인이 설치되지 않은 체크아웃은 npm ci 를 안내하고 커밋한다", () => {
      write(LAYOUT, LAYOUT_JSON)
      write("bad.ts", TIGHT)
      const done = checkCommit()
      assert.equal(done.result, 0, done.stderr)
      assert.match(done.stderr, /^pre-commit: 빈 줄 규칙을 검사하지 못해 건너뛴다\. .*npm ci --ignore-scripts.*\n$/)
      assert.deepEqual(layoutRuns, [])
    })

    test("node_modules 가 없는 워크트리는 훅이 있는 체크아웃의 플러그인으로 검사하고 설치 명령을 함께 알린다", () => {
      installPlugin(repo)
      const tree = worktree()
      write("bad.ts", TIGHT, tree)
      const done = checkCommit(tree)
      assert.equal(done.result, 1)
      assert.ok(done.stderr.endsWith(`: npm ci --ignore-scripts && ${FIX} bad.ts\n`), done.stderr)
    })

    test("워크트리에 플러그인이 있으면 원본 체크아웃에 없어도 검사한다", () => {
      const tree = worktree()
      installPlugin(tree)
      write("bad.ts", TIGHT, tree)
      const done = checkCommit(tree)
      assert.equal(done.result, 1)
      assert.ok(done.stderr.endsWith(`: ${FIX} bad.ts\n`), done.stderr)
    })

    test("플러그인은 훅을 부른 워크트리, 훅이 있는 체크아웃 순서로 찾고, JavaScript 만 스테이징해도 검사한다", () => {
      installPlugin(repo)
      write(LAYOUT, LAYOUT_JSON)
      write("bad.mjs", TIGHT)
      const before = process.cwd()
      process.chdir(repo)
      try {
        assert.deepEqual(layoutPluginRoots(), [repo, dirname(import.meta.dirname)])
        const done = checkCommit(repo, null)
        assert.equal(done.result, 1)
        assert.ok(done.stderr.endsWith(`: ${FIX} bad.mjs\n`), done.stderr)
      } finally {
        process.chdir(before)
      }
    })

    test("Oxlint 가 고장 났으면 빈 줄 규칙에만 필요한 커밋은 이유를 알리고 커밋하고, TypeScript 커밋은 전과 같이 막는다", () => {
      installPlugin(repo)
      oxlintBroken = true
      write(LAYOUT, LAYOUT_JSON)
      write("bad.mjs", TIGHT)
      const script = checkCommit()
      assert.equal(script.result, 0, script.stderr)
      assert.equal(script.stderr, "pre-commit: 빈 줄 규칙을 검사하지 못해 건너뛴다. Oxlint 실행에 실패했다. 깨진 설치\n")
      write("good.ts", SPACED)
      const typescript = checkCommit()
      assert.equal(typescript.result, 1)
      assert.equal(typescript.stderr, "pre-commit: Oxlint 실행에 실패했다. 깨진 설치\n")
    })

    test("전역 Oxlint 도 npx 도 없으면 설정과 플러그인이 있어도 이유를 알리고 커밋한다", () => {
      tool = undefined
      installPlugin(repo)
      write(LAYOUT, LAYOUT_JSON)
      write("bad.mjs", TIGHT)
      const done = checkCommit()
      assert.equal(done.result, 0, done.stderr)
      assert.match(done.stderr, /^pre-commit: 빈 줄 규칙을 검사하지 못해 건너뛴다\. .*npx.*ENOENT.*\n$/)
    })

    test("node_modules/ 의 파일을 강제로 스테이징하면 이유를 알리고 이 검사만 건너뛴다", () => {
      installPlugin(repo)
      write(LAYOUT, LAYOUT_JSON)
      write("node_modules/forced/index.js", TIGHT)
      const done = checkCommit()
      assert.equal(done.result, 0, done.stderr)
      assert.equal(done.stderr, "pre-commit: 빈 줄 규칙을 검사하지 못해 건너뛴다. 스테이징한 파일에 node_modules/ 의 파일이 있다\n")
      assert.deepEqual(layoutRuns, [])
    })

    test("이름이 - 로 시작하는 파일은 옵션으로 읽히지 않게 ./ 를 붙여 고칠 명령을 낸다", () => {
      installPlugin(repo)
      write(LAYOUT, LAYOUT_JSON)
      write("./--bad.ts", TIGHT)
      const done = checkCommit()
      assert.equal(done.result, 1)
      assert.ok(done.stderr.endsWith(`: ${FIX} ./--bad.ts\n`), done.stderr)
    })

    test("플러그인을 읽지 못하거나 규칙이 실행 중에 죽으면 위반으로 보지 않고 이유를 알리고 커밋한다", () => {
      installPlugin(repo)
      write(LAYOUT, LAYOUT_JSON)
      write("example.ts", "// 규칙이 죽는 내용\n")
      const crashed = checkCommit()
      assert.equal(crashed.result, 0, crashed.stderr)
      assert.match(crashed.stderr, /건너뛴다[^]*example\.ts: Error running JS plugin/)
      writeFileSync(join(repo, "node_modules", PLUGIN, "package.json"), JSON.stringify({ name: PLUGIN, exports: {} }))
      const unloaded = checkCommit()
      assert.equal(unloaded.result, 0, unloaded.stderr)
      assert.match(unloaded.stderr, /건너뛴다[^]*Failed to load JS plugin/)
    })
  })

  // spawnSync 의 기본 maxBuffer 는 1MB 라, 파일 수천 개를 스테이징하면 목록이 잘려 커밋이 막혔다
  test("스테이징 목록이 1MB 를 넘어도 읽고, 읽지 못하면 오류를 이유로 낸다", () => {
    const calls: { args: readonly string[]; maxBuffer?: number }[] = []
    const run = ((_command: string, args: readonly string[], options: { maxBuffer?: number }) => {
      calls.push({ args, maxBuffer: options.maxBuffer })
      return { status: null, stdout: "", stderr: "", error: new Error("spawnSync git ENOBUFS") }
    }) as unknown as typeof spawnSync
    const done = captureOutput(() => main([], run))
    assert.equal(done.result, 1)
    assert.match(done.stderr, /ENOBUFS/)
    assert.equal(calls[0].args[0], "diff")
    assert.ok((calls[0].maxBuffer ?? 0) >= 64 * 1024 * 1024)
  })
})
