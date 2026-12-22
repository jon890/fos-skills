// lib/launch/commit-check.ts 가 워크트리에 훅 폴더를 걸고 푸는 판단을 git 메모리 가짜로 본다. git 을 띄우지 않는다(사용자 결정 2026-12-14).
// 걸린 훅이 커밋 때 무엇을 하는지는 githooks/dispatch.spec.ts 가, 검사기 사본의 뜻은 korean-check 와 private-words 테스트가 본다.

import assert from "node:assert/strict"
import { existsSync, lstatSync, mkdtempSync, readdirSync, readFileSync, realpathSync, rmSync } from "node:fs"
import { tmpdir } from "node:os"
import { dirname, join } from "node:path"
import { afterEach, beforeEach, describe, test } from "node:test"
import { MemoryGit } from "../../../../../modules/testkit/git-memory.ts"
import { withRun, type RunOptions, type RunResult } from "../proc.ts"
import { HOOK_NAMES, installCommitCheck, removeCommitCheck } from "./commit-check.ts"

let tmp: string
let proj: string
let wt: string
let mem: MemoryGit
// 켜면 공유 설정 쓰기가 실제 git 처럼 잠금 실패로 끝난다
let locked = false

function runner(argv: string[], opts: RunOptions = {}): RunResult {
  if (argv[0] !== "git") throw new Error(`git 밖의 명령을 불렀다: ${argv.join(" ")}`)
  const args = argv.slice(1)
  const writes = args.includes("config") && !args.includes("--get")
  if (locked && writes) return { code: 255, stdout: "", stderr: `error: could not lock config file ${proj}/.git/config: File exists\n`, timedOut: false }
  return mem.run(args, { cwd: opts.cwd })
}

function g(cwd: string, ...args: string[]) {
  return mem.run(["-C", cwd, ...args])
}

const install = (...args: Parameters<typeof installCommitCheck>) => withRun(runner, () => installCommitCheck(...args))
const remove = (worktree: string) => withRun(runner, () => removeCommitCheck(worktree))
const hooksOf = (worktree: string) => join(g(worktree, "rev-parse", "--path-format=absolute", "--git-dir").stdout.trim(), "orch-hooks")

function addWorktree(name: string, branch: string): string {
  const path = join(tmp, name)
  assert.equal(g(proj, "worktree", "add", "-q", "-b", branch, path).code, 0)
  return path
}

beforeEach(() => {
  tmp = realpathSync(mkdtempSync(join(tmpdir(), "commit-check-")))
  proj = join(tmp, "proj")
  mem = new MemoryGit()
  locked = false
  assert.equal(mem.run(["init", "-q", "-b", "main", proj]).code, 0)
  assert.equal(g(proj, "commit", "-q", "--allow-empty", "-m", "init").code, 0)
  wt = addWorktree("wt", "feature/x")
})
afterEach(() => rmSync(tmp, { recursive: true, force: true }))

describe("걸기", () => {
  test("그 워크트리의 git 관리 폴더 아래 훅 폴더를 걸고 주 checkout 과 다른 워크트리는 그대로다", () => {
    const other = addWorktree("other", "feature/y")
    const hooks = join(proj, ".git", "worktrees", "wt", "orch-hooks")
    assert.deepEqual(install(wt), { status: "set", hooks })
    assert.equal(g(wt, "config", "--worktree", "--get", "core.hooksPath").stdout.trim(), hooks)
    assert.equal(g(proj, "config", "--get", "core.hooksPath").code, 1)
    assert.equal(g(other, "config", "--get", "core.hooksPath").code, 1)
    assert.equal(g(proj, "config", "--local", "--type=bool", "--get", "extensions.worktreeConfig").stdout.trim(), "true")
  })

  test("훅 폴더에 본체, 모듈 종류 표시, 훅 이름 링크, 검사기 사본이 있고 작업 트리는 깨끗하다", () => {
    install(wt)
    const hooks = hooksOf(wt)
    assert.ok(lstatSync(join(hooks, "dispatch.mjs")).mode & 0o100)
    assert.deepEqual(JSON.parse(readFileSync(join(hooks, "package.json"), "utf8")), { type: "module" })
    for (const name of HOOK_NAMES) assert.ok(lstatSync(join(hooks, name)).isSymbolicLink(), name)
    assert.ok(existsSync(join(hooks, "korean-check", "scripts", "check.ts")))
    assert.ok(existsSync(join(hooks, "korean-check", "scripts", "kit", "py.ts")))
    assert.ok(existsSync(join(hooks, "korean-check", "references", "korean-style.md")))
    assert.ok(existsSync(join(hooks, "private-words.ts")))
    assert.ok(existsSync(join(hooks, "plan", "plan_folders.ts")))
    assert.ok(existsSync(join(hooks, "plan", "kit", "py.ts")))
    assert.equal(g(wt, "status", "--porcelain").stdout, "")
  })

  test("복사한 검사기가 상대 경로로 import 하는 파일도 훅 폴더에 있다", () => {
    install(wt)
    const hooks = hooksOf(wt)
    const files = readdirSync(hooks, { recursive: true, encoding: "utf8" }).filter((file) => file.endsWith(".ts"))
    const missing = files.flatMap((file) => {
      const text = readFileSync(join(hooks, file), "utf8")
      const imports = [...text.matchAll(/^(?:import|export)\b[^'"]*?\sfrom\s+"(\.[^"]+)"/gm)].map((m) => join(hooks, dirname(file), m[1]))
      return imports.filter((path) => !existsSync(path)).map((path) => `${file} -> ${path}`)
    })
    assert.ok(files.includes(join("plan", "kit", "io.ts")))
    assert.deepEqual(missing, [])
  })

  test("두 번 걸어도 같고, 망가진 훅 폴더는 다시 걸면 복구되며 임시 폴더가 남지 않는다", () => {
    install(wt)
    const hooks = hooksOf(wt)
    rmSync(join(hooks, "korean-check", "references", "korean-style.md"))
    assert.deepEqual(install(wt), { status: "set", hooks })
    assert.ok(existsSync(join(hooks, "korean-check", "references", "korean-style.md")))
    assert.deepEqual(
      readdirSync(join(hooks, "..")).filter((name) => name.startsWith("orch-hooks")),
      ["orch-hooks"],
    )
  })
})

describe("건너뜀과 실패", () => {
  test("주 checkout 은 걸지 않고 알린다", () => {
    assert.deepEqual(install(proj), { status: "skipped", reason: "주 checkout 이라 걸지 않는다", quiet: false })
    assert.equal(g(proj, "config", "--get", "core.hooksPath").code, 1)
    assert.equal(g(proj, "config", "--local", "--get", "extensions.worktreeConfig").code, 1)
  })

  test("git 작업 트리가 아니면 조용히 건너뛴다", () => {
    const r = install(tmp)
    assert.equal(r.status, "skipped")
    assert.equal(r.status === "skipped" && r.quiet, true)
  })

  test("검사기 번들이 없으면 알리고 설정을 건드리지 않는다", () => {
    const r = install(wt, { checker: join(tmp, "none") })
    assert.equal(r.status, "skipped")
    assert.equal(r.status === "skipped" && r.quiet, false)
    assert.match(r.status === "skipped" ? r.reason : "", /한국어 검사기 번들이 없다/)
    assert.equal(g(wt, "config", "--get", "core.hooksPath").code, 1)
    assert.equal(g(proj, "config", "--local", "--get", "extensions.worktreeConfig").code, 1)
  })

  test("워크트리에 사용자가 둔 core.hooksPath 는 덮지 않는다", () => {
    g(proj, "config", "--local", "extensions.worktreeConfig", "true")
    g(wt, "config", "--worktree", "core.hooksPath", "/elsewhere")
    assert.deepEqual(install(wt), { status: "skipped", reason: "워크트리에 core.hooksPath 가 이미 있다: /elsewhere", quiet: false })
    assert.equal(g(wt, "config", "--worktree", "--get", "core.hooksPath").stdout.trim(), "/elsewhere")
  })

  test("앞서 둔 값이 옛 경로를 가리키면 지금 훅 폴더로 바꾼다", () => {
    g(proj, "config", "--local", "extensions.worktreeConfig", "true")
    g(wt, "config", "--worktree", "core.hooksPath", "/moved/away/.git/worktrees/wt/orch-hooks")
    const hooks = hooksOf(wt)
    assert.deepEqual(install(wt), { status: "set", hooks })
    assert.equal(g(wt, "config", "--worktree", "--get", "core.hooksPath").stdout.trim(), hooks)
  })

  test("공유 설정의 잠금이 풀리지 않으면 실패로 알리고, 풀리면 걸린다", () => {
    locked = true
    const r = install(wt)
    assert.equal(r.status, "failed")
    assert.match(r.status === "failed" ? r.reason : "", /could not lock config file/)
    locked = false
    assert.equal(install(wt).status, "set")
  })
})

describe("풀기", () => {
  test("이 모듈이 건 값과 훅 폴더를 지우고, 사용자가 둔 값과 주 checkout 은 건드리지 않는다", () => {
    install(wt)
    const hooks = hooksOf(wt)
    assert.deepEqual(remove(wt), { status: "removed" })
    assert.equal(g(wt, "config", "--worktree", "--get", "core.hooksPath").code, 1)
    assert.equal(existsSync(hooks), false)
    assert.deepEqual(remove(wt), { status: "none" })
    g(wt, "config", "--worktree", "core.hooksPath", "/elsewhere")
    assert.deepEqual(remove(wt), { status: "none" })
    assert.equal(g(wt, "config", "--worktree", "--get", "core.hooksPath").stdout.trim(), "/elsewhere")
    assert.deepEqual(remove(proj), { status: "none" })
  })
})
