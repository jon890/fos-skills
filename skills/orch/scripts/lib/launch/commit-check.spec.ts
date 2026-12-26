// lib/launch/commit-check.ts 가 워크트리에 훅 폴더를 걸고 푸는 판단을 git 메모리 가짜로 본다. git 을 띄우지 않는다(사용자 결정 2026-12-14).
// 걸린 훅이 커밋 때 무엇을 하는지는 githooks/dispatch.spec.ts 가, 검사기 사본의 뜻은 korean-check 와 private-words 테스트가 본다.

import assert from "node:assert/strict"
import fs, { existsSync, lstatSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, realpathSync, rmSync, writeFileSync } from "node:fs"
import { syncBuiltinESMExports } from "node:module"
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
// 이 답이 있는 git 호출은 가짜 저장소 대신 이 답을 받는다
let answer: (args: string[]) => Partial<RunResult> | null = () => null

function runner(argv: string[], opts: RunOptions = {}): RunResult {
  if (argv[0] !== "git") throw new Error(`git 밖의 명령을 불렀다: ${argv.join(" ")}`)
  const args = argv.slice(1)
  const writes = args.includes("config") && !args.includes("--get")
  if (locked && writes) return { code: 255, stdout: "", stderr: `error: could not lock config file ${proj}/.git/config: File exists\n`, timedOut: false }
  const given = answer(args)
  return given ? { code: 0, stdout: "", stderr: "", timedOut: false, ...given } : mem.run(args, { cwd: opts.cwd })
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
  answer = () => null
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
    // 앞서 끊긴 걸기가 남긴 폴더. 그 안의 파일이 새 훅 폴더에 섞이지 않는다
    for (const left of [`${hooks}.tmp-${process.pid}`, `${hooks}.old-${process.pid}`]) {
      mkdirSync(left)
      writeFileSync(join(left, "left.txt"), "")
    }
    assert.deepEqual(install(wt), { status: "set", hooks })
    assert.ok(existsSync(join(hooks, "korean-check", "references", "korean-style.md")))
    assert.deepEqual(
      readdirSync(join(hooks, "..")).filter((name) => name.startsWith("orch-hooks")),
      ["orch-hooks"],
    )
    assert.equal(existsSync(join(hooks, "left.txt")), false)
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

  test("git 폴더 안이거나 git 폴더 위치를 읽지 못하면 훅 폴더를 만들지 않고 조용히 건너뛴다", () => {
    for (const [flag, stdout] of [
      ["--is-inside-work-tree", "false\n"],
      ["--git-dir", ""],
      ["--git-common-dir", ""],
    ]) {
      answer = (args) => (args.includes(flag) ? { stdout } : null)
      assert.deepEqual(install(wt), { status: "skipped", reason: "git 작업 트리가 아니다", quiet: true }, flag)
    }
    assert.equal(existsSync(hooksOf(wt)), false)
  })

  test("검사기나 훅 본체 번들이 없으면 알리고 설정을 건드리지 않는다", () => {
    for (const source of [{ checker: join(tmp, "none") }, { dispatch: join(tmp, "none.mjs") }]) {
      const r = install(wt, source)
      assert.equal(r.status, "skipped")
      assert.equal(r.status === "skipped" && r.quiet, false)
      assert.match(r.status === "skipped" ? r.reason : "", /한국어 검사기 번들이 없다/)
    }
    assert.equal(g(wt, "config", "--get", "core.hooksPath").code, 1)
    assert.equal(g(proj, "config", "--local", "--get", "extensions.worktreeConfig").code, 1)
  })

  // 뒤의 두 경로는 이 모듈이 두는 값과 한 부분만 같다
  for (const mine of ["/elsewhere", "/elsewhere/orch-hooks", "/elsewhere/worktrees/wt/hooks"]) {
    test(`워크트리에 사용자가 둔 core.hooksPath(${mine})는 덮지도 풀지도 않는다`, () => {
      g(proj, "config", "--local", "extensions.worktreeConfig", "true")
      g(wt, "config", "--worktree", "core.hooksPath", mine)
      assert.deepEqual(install(wt), { status: "skipped", reason: `워크트리에 core.hooksPath 가 이미 있다: ${mine}`, quiet: false })
      assert.deepEqual(remove(wt), { status: "none" })
      assert.equal(g(wt, "config", "--worktree", "--get", "core.hooksPath").stdout.trim(), mine)
    })
  }

  test("워크트리 단위 설정을 켤 수 없는 저장소는 이유를 알리고 걸지 않는다", () => {
    answer = (args) => (args.includes("core.worktree") ? { stdout: `${proj}\n` } : null)
    const r = install(wt)
    assert.equal(r.status, "skipped")
    assert.match(r.status === "skipped" ? r.reason : "", /core\.worktree 가 있어/)
    assert.equal(existsSync(hooksOf(wt)), false)
    assert.equal(g(wt, "config", "--get", "core.hooksPath").code, 1)
  })

  test("훅 폴더를 만들었어도 core.hooksPath 를 쓰지 못하면 걸렸다고 하지 않는다", () => {
    answer = (args) => (args.includes("core.hooksPath") && !args.includes("--get") ? { code: 4, stderr: "error: 쓰기 실패\n" } : null)
    assert.deepEqual(install(wt), { status: "failed", reason: "core.hooksPath 를 쓰지 못했다: error: 쓰기 실패" })
  })

  // 관리자 권한으로 도는 CI 에서는 쓰기 금지 폴더로 실패를 만들 수 없어 파일 호출 하나만 바꾼다
  for (const [name, call] of [
    ["새 폴더로 바꾸지", "renameSync"],
    ["새 폴더를 만들지", "mkdirSync"],
  ] as const) {
    test(`${name} 못하면 실패로 알리고, 걸려 있던 훅 폴더를 그대로 두며 임시 폴더를 남기지 않는다`, (t) => {
      install(wt)
      const hooks = hooksOf(wt)
      const original = fs[call] as (...args: unknown[]) => unknown
      t.after(() => {
        Object.assign(fs, { [call]: original })
        syncBuiltinESMExports()
      })
      Object.assign(fs, {
        [call]: (...args: unknown[]) => {
          if (String(args[0]).startsWith(`${hooks}.tmp-`)) throw new Error("ENOSPC")
          return original(...args)
        },
      })
      syncBuiltinESMExports()
      assert.deepEqual(install(wt), { status: "failed", reason: "훅 폴더를 만들지 못했다: ENOSPC" })
      assert.ok(existsSync(join(hooks, "dispatch.mjs")))
      assert.deepEqual(
        readdirSync(dirname(hooks)).filter((file) => file.startsWith("orch-hooks")),
        ["orch-hooks"],
      )
    })
  }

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
    assert.match(r.status === "failed" ? r.reason : "", /extensions\.worktreeConfig 를 켜지 못했다: .*could not lock config file/)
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

  test("주 checkout 에 같은 꼴의 값이 있어도 풀지 않는다", () => {
    install(wt)
    const hooks = hooksOf(wt)
    g(proj, "config", "--worktree", "core.hooksPath", hooks)
    assert.deepEqual(remove(proj), { status: "none" })
    assert.equal(g(proj, "config", "--worktree", "--get", "core.hooksPath").stdout.trim(), hooks)
  })

  test("git 폴더 위치를 읽지 못하면 아무것도 풀지 않는다", () => {
    install(wt)
    for (const flag of ["--git-dir", "--git-common-dir"]) {
      answer = (args) => (args.includes(flag) ? { code: 128 } : null)
      assert.deepEqual(remove(wt), { status: "none" }, flag)
    }
    assert.ok(existsSync(hooksOf(wt)))
    assert.equal(g(wt, "config", "--worktree", "--get", "core.hooksPath").code, 0)
  })

  test("설정을 풀지 못하면 실패로 알리고 훅 폴더를 남기며, 훅 폴더가 먼저 없어졌어도 설정은 푼다", () => {
    install(wt)
    const hooks = hooksOf(wt)
    answer = (args) => (args.includes("--unset") ? { code: 4, stderr: "error: 쓰기 실패\n" } : null)
    assert.deepEqual(remove(wt), { status: "failed", reason: "error: 쓰기 실패" })
    assert.ok(existsSync(hooks))
    answer = () => null
    rmSync(hooks, { recursive: true })
    assert.deepEqual(remove(wt), { status: "removed" })
    assert.equal(g(wt, "config", "--worktree", "--get", "core.hooksPath").code, 1)
  })
})
