import assert from "node:assert/strict"
import { mkdirSync, realpathSync, rmSync, symlinkSync, writeFileSync } from "node:fs"
import { dirname, join } from "node:path"
import { beforeEach, describe, test } from "node:test"
import { MemoryGit } from "../../../../../modules/testkit/git-memory.ts"
import { tempDir } from "../../../../../modules/testkit/temp.ts"
import { orphanGit } from "../../../tests/fixtures/orphan-git.ts"
import { withRun } from "../proc.ts"
import { classifyIgnored, COMPARE_MAX_FILES, inScratch, ORCH_SPEC, type Ignored } from "./disposable.ts"

test("버릴 지시서 사본과 남길 scratch 를 두 폴더 이름에서 모두 알아본다", () => {
  const expected = /^\.(?:orch|foreman)\/worker-specs\/(?:spec-common\.md$|[0-9a-f]{12}\/)/
  assert.equal(ORCH_SPEC.source, expected.source)
  assert.equal(ORCH_SPEC.flags, expected.flags)
  assert.equal(inScratch(".orch/scratch"), true)
  assert.equal(inScratch(".orch/scratch/a"), true)
  assert.equal(inScratch(".foreman/scratch/build/a"), true)
  assert.equal(inScratch(".foremen/scratch"), false)
})

let root = ""
let main = ""
let tree = ""
let git: MemoryGit
let broken = false

function write(base: string, rel: string, text: string): void {
  mkdirSync(dirname(join(base, rel)), { recursive: true })
  writeFileSync(join(base, rel), text)
}

function run(rebuildable: string[] = []): Ignored {
  return withRun(
    (argv) => {
      if (broken && argv.includes("--ignored")) return { code: 128, stdout: "", stderr: "fatal: index file corrupt", timedOut: false }
      return { ...git.run(argv.slice(1)), timedOut: false }
    },
    () => classifyIgnored({ worktree: tree, main, rebuildable }),
  )
}

const keep = (rebuildable: string[] = []): string[] => {
  const done = run(rebuildable)
  assert.ok(done.ok, done.ok ? "" : done.reason)
  return done.keep
}

describe("무시 파일 분류", () => {
  beforeEach(() => {
    broken = false
    root = realpathSync(tempDir("disposable-"))
    main = join(root, "repo")
    tree = join(root, "tree")
    git = new MemoryGit()
    orphanGit(git)
    mkdirSync(main, { recursive: true })
    for (const args of [
      ["init", "-b", "main"],
      ["config", "user.email", "t@example.com"],
      ["config", "user.name", "t"],
    ])
      git.run(args, { cwd: main })
    write(main, ".gitignore", ".env*\nnode_modules/\ndist/\n*.env\n.claude/\n.orch/\n.turbo/\nlocal/\n*.log\n")
    git.run(["add", "."], { cwd: main })
    git.run(["commit", "-qm", "init"], { cwd: main })
    git.run(["worktree", "add", "-b", "feat/a", tree], { cwd: main })
  })

  test("다시 만들 수 있는 산출물 폴더와 파일은 남기지 않는다", () => {
    write(tree, "node_modules/a/index.js", "x")
    write(tree, "dist/out.js", "x")
    write(tree, ".DS_Store", "x")
    write(tree, ".gitignore", ".env*\nnode_modules/\ndist/\n.DS_Store\n*.pyc\n")
    write(tree, "cache.pyc", "x")
    assert.deepEqual(keep(), [])
  })

  test("주 checkout 과 내용이 같은 .env 는 버리고, 고친 .env.local 은 남긴다", () => {
    write(main, ".env", "A=1")
    write(tree, ".env", "A=1")
    write(main, ".env.local", "B=1")
    write(tree, ".env.local", "B=2")
    write(tree, ".env.new", "C=1")
    assert.deepEqual(keep(), [".env.local", ".env.new"])
  })

  test("이름이 build 여도 폴더 자체를 무시하지 않으면 안의 파일을 비교해 남긴다", () => {
    write(tree, "build/secret.env", "A=1")
    assert.deepEqual(keep(), ["build/secret.env"])
  })

  test("안의 파일만 무시하는 build/* 규칙이면 build 안의 파일을 버리지 않고 남긴다", () => {
    for (const [name, rule] of [
      ["build", "build/*"],
      ["out", "out/**"],
    ]) {
      writeFileSync(join(main, ".git", "info", "exclude"), `${rule}\n`, { flag: "a" })
      write(tree, `${name}/.env`, "SECRET=1")
    }
    assert.deepEqual(keep(), ["build/.env", "out/.env"])
  })

  test("안의 .gitignore 로 스스로를 무시하는 캐시 폴더는 버리고, 되살리는 줄이 있으면 남긴다", () => {
    // 가짜 git 은 안의 .gitignore 를 읽지 않는다. 루트에 안만 무시하는 규칙을 두면 `/` 없는 물음에 실제 git 처럼 1 을 낸다
    writeFileSync(join(main, ".git", "info", "exclude"), ".ruff_cache/*\n.venv/*\n", { flag: "a" })
    write(tree, ".ruff_cache/.gitignore", "# Automatically created by ruff.\n*\n")
    write(tree, ".ruff_cache/a", "x")
    write(tree, ".venv/.gitignore", "*\n!keep\n")
    write(tree, ".venv/keep", "x")
    assert.deepEqual(keep(), [".venv/.gitignore", ".venv/keep"])
  })

  test("추적 파일이 있는 폴더는 무시 규칙이 있어도 안의 무시 파일을 남긴다", () => {
    // out 은 스스로를 무시하는 폴더, dist 는 루트 규칙으로 무시하는 폴더다
    write(tree, "out/.gitignore", "*\n")
    write(tree, "out/tracked.txt", "x")
    write(tree, "dist/tracked.txt", "x")
    writeFileSync(join(main, ".git", "info", "exclude"), "out/*\n", { flag: "a" })
    git.run(["add", "-f", "out/tracked.txt", "dist/tracked.txt"], { cwd: tree })
    write(tree, "out/.env", "SECRET=1")
    write(tree, "dist/.env", "SECRET=1")
    assert.deepEqual(keep(), ["dist/.env", "out/.env", "out/.gitignore"])
  })

  test("안의 .gitignore 가 링크면 그 폴더를 스스로 무시한다고 보지 않는다", () => {
    writeFileSync(join(main, ".git", "info", "exclude"), "out/*\n", { flag: "a" })
    write(root, "rules", "*\n")
    mkdirSync(join(tree, "out"), { recursive: true })
    symlinkSync(join(root, "rules"), join(tree, "out", ".gitignore"))
    write(tree, "out/.env", "SECRET=1")
    assert.ok(keep().includes("out/.env"))
  })

  test(".orch/scratch 아래의 산출물 이름 폴더와 파일은 상위가 무시돼도 남긴다", () => {
    write(tree, ".orch/scratch/out/result.md", "r")
    write(tree, ".orch/scratch/.DS_Store", "r")
    assert.deepEqual(keep(), [".orch/scratch/.DS_Store", ".orch/scratch/out/result.md"])
  })

  test("워크트리의 폴더가 어느 이름이든 scratch 의 build 는 남기고 worker-specs 의 지시서 사본은 버린다", () => {
    writeFileSync(join(main, ".git", "info", "exclude"), "/.foreman/\n", { flag: "a" })
    for (const name of [".orch", ".foreman"]) {
      write(tree, `${name}/scratch/build/result.md`, "r")
      write(tree, `${name}/worker-specs/0123456789ab/spec.md`, "s")
      write(tree, `${name}/worker-specs/spec-common.md`, "s")
    }
    assert.deepEqual(keep(), [".foreman/scratch/build/result.md", ".orch/scratch/build/result.md"])
  })

  test("앞에 공백이 있거나 CR 이 붙은 * 는 스스로를 무시하는 규칙으로 보지 않는다", () => {
    writeFileSync(join(main, ".git", "info", "exclude"), "build/*\nout/*\n", { flag: "a" })
    write(tree, "build/.gitignore", " *\n")
    write(tree, "out/.gitignore", "*\r\n")
    assert.deepEqual(keep(), ["build/.gitignore", "out/.gitignore"])
  })

  test("이름으로 통째로 버리는 폴더를 함께 낸다", () => {
    write(tree, "node_modules/a/index.js", "x")
    write(tree, "dist/out.js", "x")
    const done = run()
    assert.ok(done.ok)
    assert.deepEqual(done.dropped, ["dist", "node_modules"])
  })

  test("주 checkout 의 폴더가 워크트리를 가리키는 링크면 그 파일을 남긴다", () => {
    write(main, ".git/info/exclude", "cfg\n")
    write(tree, "cfg/secret", "x")
    symlinkSync(join(tree, "cfg"), join(main, "cfg"))
    assert.deepEqual(keep(), ["cfg/secret"])
  })

  test("상위 폴더가 무시됐거나 규칙의 끝이 * 뿐이면 산출물 이름이어도 남긴다", () => {
    writeFileSync(join(main, ".git", "info", "exclude"), "data/\ncache/*\n", { flag: "a" })
    for (const rel of ["data/build/result.csv", "data/deep/out/result.csv", "cache/build/result.csv"]) write(tree, rel, "x")
    assert.deepEqual(keep().sort(), ["cache/build/result.csv", "data/build/result.csv", "data/deep/out/result.csv"])
  })

  test("규칙이 경로로 직접 가리킨 산출물 폴더는 안쪽에 있어도 버린다", () => {
    writeFileSync(join(main, ".git", "info", "exclude"), "app/build/\n", { flag: "a" })
    write(tree, "app/build/out.js", "x")
    write(tree, "packages/a/node_modules/b/index.js", "x")
    assert.deepEqual(keep(), [])
  })

  test("orch 가 건 설정 링크는 버리고, 그 자리가 실제 파일로 바뀌어 내용이 다르면 남긴다", () => {
    write(main, ".env.local", "A=1")
    write(main, "local/settings.json", "{}")
    symlinkSync(join(main, ".env.local"), join(tree, ".env.local"))
    symlinkSync(join(main, "local"), join(tree, "local"))
    writeFileSync(join(main, ".git", "info", "exclude"), "local\n", { flag: "a" })
    assert.deepEqual(keep(), [])
    rmSync(join(tree, ".env.local"))
    write(tree, ".env.local", "A=2")
    rmSync(join(tree, "local"))
    write(tree, "local/settings.json", '{"mine":1}')
    assert.deepEqual(keep(), [".env.local", "local/settings.json"])
  })

  test("설정에 더한 산출물 이름은 무시하는 폴더일 때 버린다", () => {
    write(tree, ".turbo/cache", "x")
    assert.deepEqual(keep(), [".turbo/cache"])
    assert.deepEqual(keep([".turbo"]), [])
  })

  test("orch 가 쓴 지시서는 버리고 .orch/scratch 는 비교해 남긴다", () => {
    write(tree, ".orch/worker-specs/spec-common.md", "x")
    write(tree, ".orch/worker-specs/0123456789ab/spec.md", "x")
    write(tree, ".orch/scratch/note.md", "x")
    assert.deepEqual(keep(), [".orch/scratch/note.md"])
  })

  test("worker 를 띄울 때 더한 권한 규칙과 주 checkout 의 값만 든 설정 파일은 버린다", () => {
    write(main, ".claude/settings.local.json", JSON.stringify({ permissions: { allow: ["Bash(ls:*)"] }, model: "a" }))
    write(tree, ".claude/settings.local.json", JSON.stringify({ permissions: { allow: ["Bash(ls:*)", "Bash(orch pr reply:*)"], deny: ["Bash(pkill:*)"] }, model: "a" }))
    assert.deepEqual(keep(), [])
  })

  test("주 checkout 에 없는 권한 규칙이 든 설정 파일은 남긴다", () => {
    write(tree, ".claude/settings.local.json", JSON.stringify({ permissions: { allow: ["Bash(rm:*)"] } }))
    assert.deepEqual(keep(), [".claude/settings.local.json"])
  })

  test("주 checkout 의 같은 파일을 가리키는 링크는 버리고 다른 곳을 가리키면 남긴다", () => {
    write(main, ".env", "A=1")
    write(root, "elsewhere.env", "A=2")
    symlinkSync(join(main, ".env"), join(tree, ".env"))
    symlinkSync(join(root, "elsewhere.env"), join(tree, "other.env"))
    assert.deepEqual(keep(), ["other.env"])
  })

  test("비교할 파일이 상한을 넘으면 그 폴더를 남긴다", () => {
    for (let i = 0; i <= COMPARE_MAX_FILES + 1; i++) {
      write(main, `local/${i}.log`, "x")
      write(tree, `local/${i}.log`, "x")
    }
    assert.ok(keep().length > 0)
  })

  test("무시 파일 목록을 읽지 못하면 버릴 수 있다고 보지 않는다", () => {
    broken = true
    const done = run()
    assert.equal(done.ok, false)
    assert.match(done.ok ? "" : done.reason, /무시 파일 목록을 읽지 못했다/)
  })
})
