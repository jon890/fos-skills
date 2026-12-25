// WorktreeCreate 가 orch 저장소는 Orca 자리에, 그 밖은 Claude 기본 자리에 경로를 내는지 본다.
// orca 와 git worktree add 는 가짜가 답한다. 워크트리 디렉터리는 만들지 않는다.

import assert from "node:assert/strict"
import { mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { basename, join } from "node:path"
import { after, describe, test } from "node:test"
import { fileURLToPath } from "node:url"
import { reportFailure, type RunResult, type Runner } from "../scripts/lib/proc.ts"
import { inProcess } from "../tests/helpers/in-process.ts"
import { repoGit } from "../tests/helpers/repo-git.ts"
import { main } from "./worktree-create.ts"

const HOOKS_JSON = fileURLToPath(new URL("./hooks.json", import.meta.url))
const done = (code: number, stdout = "", stderr = "", timedOut = false): RunResult => ({ code, stdout, stderr, timedOut })

type Call = { argv: string[]; cwd?: string; timeoutMs?: number }
type Scene = {
  orca?: RunResult | ((argv: string[]) => RunResult)
  list?: RunResult
  symbolic?: RunResult
  showRef?: RunResult
  add?: RunResult
}

describe("worktree-create", () => {
  const trash: string[] = []
  after(() => {
    for (const dir of trash) rmSync(dir, { recursive: true, force: true })
  })

  function makeRepo(orch: boolean): string {
    const repo = realpathSync(mkdtempSync(join(tmpdir(), "hook-create-")))
    trash.push(repo)
    mkdirSync(join(repo, ".git"))
    if (orch) mkdirSync(join(repo, ".orch"))
    return repo
  }

  const orcaSlot = (repo: string, name: string) => join(repo, "worktrees", basename(repo), name)
  const claudeSlot = (repo: string, name: string) => join(repo, ".claude", "worktrees", name)

  function runnerFor(scene: Scene, calls: Call[]): Runner {
    return (argv, opts, refuse) => {
      calls.push({ argv: [...argv], cwd: opts.cwd, timeoutMs: opts.timeoutMs })
      if (argv[0] === "orca") {
        const answer = scene.orca
        return typeof answer === "function" ? answer(argv) : (answer ?? done(127))
      }
      if (argv[0] !== "git") return refuse(argv, opts)
      const args = argv.slice(argv.indexOf("-C") + 2)
      if (args[0] === "rev-parse") return repoGit(refuse)(argv, opts)
      if (args[0] === "symbolic-ref") return scene.symbolic ?? done(1)
      if (args[0] === "show-ref") return scene.showRef ?? done(1)
      if (args[0] === "worktree" && args[1] === "list") return scene.list ?? done(0, "")
      if (args[0] === "worktree") return scene.add ?? done(0)
      return refuse(argv, opts)
    }
  }

  async function run(repo: string, payload: unknown, scene: Scene = {}, env: Record<string, string> = {}) {
    const calls: Call[] = []
    const text = typeof payload === "string" ? payload : JSON.stringify(payload)
    const r = await inProcess(() => main(() => text), {
      cwd: repo,
      env: { ORCH_DIR: undefined, ...env },
      runner: runnerFor(scene, calls),
    })
    assert.deepEqual(r.spawned, [], r.spawned.map((argv) => argv.join(" ")).join("\n"))
    return { ...r, calls }
  }

  const gitArgs = (call: Call) => (call.argv[0] === "git" ? call.argv.slice(call.argv.indexOf("-C") + 2) : [])

  test("이름이 비거나 입력이 깨지면 경로를 내지 않고 끝난다", async () => {
    const repo = makeRepo(true)
    for (const payload of [{}, { name: "..." }, "{"]) {
      const r = await run(repo, payload)
      assert.equal(r.code, 1, JSON.stringify(payload))
      assert.equal(r.stdout, "")
      assert.match(r.stderr, /worktree-create:/)
      assert.deepEqual(r.calls, [])
    }
  })

  test("저장소가 아니면 만들지 않는다", async () => {
    const repo = realpathSync(mkdtempSync(join(tmpdir(), "hook-create-")))
    trash.push(repo)
    const r = await run(repo, { name: "probe", cwd: repo })
    assert.equal(r.code, 1)
    assert.match(r.stderr, /저장소를 찾지 못했다/)
    assert.equal(r.stdout, "")
  })

  test("등록된 워크트리만 다시 만들지 않고 그 경로를 낸다", async () => {
    const repo = makeRepo(true)
    const target = orcaSlot(repo, "probe")
    mkdirSync(target, { recursive: true })
    const listed = await run(repo, { name: "probe", cwd: repo }, { list: done(0, `worktree ${target}\n`) })
    assert.equal(listed.code, 0, listed.stderr)
    assert.equal(listed.stdout, `${target}\n`)
    assert.equal(listed.stderr, "")
    assert.deepEqual(
      listed.calls.filter((call) => call.argv[0] === "orca"),
      [],
    )
    assert.deepEqual(
      listed.calls.filter((call) => gitArgs(call)[0] === "worktree" && gitArgs(call)[1] === "add"),
      [],
    )

    const empty = await run(repo, { name: "fresh", cwd: repo }, { orca: done(127) })
    const fresh = orcaSlot(repo, "fresh")
    mkdirSync(fresh, { recursive: true })
    const again = await run(repo, { name: "fresh", cwd: repo }, { orca: done(127) })
    assert.equal(again.code, 0, again.stderr)
    assert.equal(again.stdout, `${fresh}\n`)
    assert.ok(again.calls.some((call) => gitArgs(call)[1] === "add"))
    assert.equal(empty.code, 0)
  })

  test("내용이 있는 다른 디렉터리는 만들지 않고 실패한다", async () => {
    const repo = makeRepo(true)
    const target = orcaSlot(repo, "probe")
    mkdirSync(target, { recursive: true })
    writeFileSync(join(target, "note"), "x")
    const r = await run(repo, { name: "probe", cwd: repo })
    assert.equal(r.code, 1)
    assert.equal(r.stdout, "")
    assert.match(r.stderr, /워크트리가 아닌 디렉터리다/)
    assert.deepEqual(
      r.calls.filter((call) => call.argv[0] === "orca" || gitArgs(call)[1] === "add"),
      [],
    )
  })

  test("orch 저장소는 orca 가 낸 자리가 맞으면 git worktree add 를 부르지 않는다", async () => {
    const repo = makeRepo(true)
    const target = orcaSlot(repo, "My-Worktree")
    const r = await run(repo, { name: "My Worktree!", cwd: repo }, { orca: done(0, JSON.stringify({ result: { worktree: { path: target } } })) })
    assert.equal(r.code, 0, r.stderr)
    assert.equal(r.stdout, `${target}\n`)
    assert.equal(r.stderr, "")
    const orca = r.calls.find((call) => call.argv[0] === "orca")
    assert.deepEqual(orca?.argv, ["orca", "worktree", "create", "--repo", `path:${repo}`, "--name", "My-Worktree", "--setup", "skip", "--no-parent", "--json"])
    assert.equal(orca?.cwd, repo)
    assert.equal(orca?.timeoutMs, 45_000)
    assert.deepEqual(
      r.calls.filter((call) => gitArgs(call)[0] === "worktree"),
      [],
    )
  })

  test("orca 가 실패하면 git worktree add -b 로 넘어가고 이유만 stderr 에 남긴다", async () => {
    const repo = makeRepo(true)
    const target = orcaSlot(repo, "probe")
    const r = await run(repo, { name: "probe", cwd: repo }, { orca: done(1, '{"result":{}}', "orca: 실패\n") })
    assert.equal(r.code, 0, r.stderr)
    assert.equal(r.stdout, `${target}\n`)
    assert.match(r.stderr, /orca: 실패/)
    assert.match(r.stderr, /orca 로 만들지 못해 git 으로 만든다 \(path=None\)/)
    const add = r.calls.find((call) => gitArgs(call)[0] === "worktree" && gitArgs(call)[1] === "add")
    assert.deepEqual(gitArgs(add ?? { argv: [] }), ["worktree", "add", "-b", "worktree-probe", target, "HEAD"])
  })

  test("orca 가 옵션을 거절하면 git 으로 만들고, 거절을 기록하지 못해도 결과가 같다", async () => {
    const message = "Unknown flag --no-parent for command: worktree create"
    const rejected = done(1, JSON.stringify({ ok: false, error: { code: "invalid_argument", message } }))
    // 실제로 띄운 orca 가 거절한 것과 같은 길로 결과를 낸다
    const orca = (argv: string[]) => reportFailure(argv, rejected, Infinity)
    const machine = realpathSync(mkdtempSync(join(tmpdir(), "hook-create-")))
    trash.push(machine)
    // 파일 아래에는 폴더를 만들 수 없다
    const blocked = join(machine, "blocked")
    writeFileSync(blocked, "")
    for (const folder of [machine, join(blocked, "machine")]) {
      const repo = makeRepo(true)
      const r = await run(repo, { name: "probe", cwd: repo }, { orca }, { ORCH_MACHINE_DIR: folder })
      assert.equal(r.code, 0, r.stderr)
      assert.equal(r.stdout, `${orcaSlot(repo, "probe")}\n`)
      assert.equal(r.stderr, "worktree-create: orca 로 만들지 못해 git 으로 만든다 (path=None)\n")
      assert.ok(r.calls.some((call) => gitArgs(call)[1] === "add"))
    }
    const rows = JSON.parse(readFileSync(join(machine, "orca-rejected-flags.json"), "utf8")) as { command: string; flag: string }[]
    assert.deepEqual(
      rows.map(({ command, flag }) => [command, flag]),
      [["worktree create", "--no-parent"]],
    )
    assert.equal(readFileSync(blocked, "utf8"), "")
  })

  test("orca 가 없거나 시간을 넘기면 메시지 없이 git 으로 넘어간다", async () => {
    const repo = makeRepo(true)
    for (const orca of [done(127, "", "not found\n"), done(124, "", "timed\n", true)]) {
      const r = await run(repo, { name: "probe", cwd: repo }, { orca })
      assert.equal(r.code, 0, r.stderr)
      assert.equal(r.stdout, `${orcaSlot(repo, "probe")}\n`)
      assert.equal(r.stderr, "")
      assert.ok(r.calls.some((call) => gitArgs(call)[0] === "worktree" && gitArgs(call)[1] === "add"))
    }
  })

  test("orca 가 다른 경로를 내도 등록된 워크트리면 git 을 부르지 않는다", async () => {
    const repo = makeRepo(true)
    const target = orcaSlot(repo, "probe")
    const r = await run(
      repo,
      { name: "probe", cwd: repo },
      {
        list: done(0, `worktree ${target}\n`),
        orca: () => {
          mkdirSync(target, { recursive: true })
          return done(1, JSON.stringify({ result: { worktree: { path: "/somewhere/else" } } }))
        },
      },
    )
    assert.equal(r.code, 0, r.stderr)
    assert.equal(r.stdout, `${target}\n`)
    assert.match(r.stderr, /path=\/somewhere\/else/)
    assert.deepEqual(
      r.calls.filter((call) => gitArgs(call)[1] === "add"),
      [],
    )
  })

  test("원격 기본 브랜치가 있고 로컬 브랜치가 있으면 그 브랜치로 붙인다", async () => {
    const repo = makeRepo(true)
    const target = orcaSlot(repo, "probe")
    const r = await run(repo, { name: "probe", cwd: repo }, { orca: done(127), symbolic: done(0, "origin/main\n"), showRef: done(0) })
    const add = r.calls.find((call) => gitArgs(call)[0] === "worktree" && gitArgs(call)[1] === "add")
    assert.deepEqual(gitArgs(add ?? { argv: [] }), ["worktree", "add", target, "worktree-probe"])
    assert.equal(r.stdout, `${target}\n`)
  })

  test("git worktree add 가 실패하면 경로를 내지 않는다", async () => {
    const repo = makeRepo(true)
    const r = await run(repo, { name: "probe", cwd: repo }, { orca: done(127), add: done(1, "", "fatal: add failed\n") })
    assert.equal(r.code, 1)
    assert.equal(r.stdout, "")
    assert.match(r.stderr, /fatal: add failed/)
  })

  test(".orch 가 없으면 Claude 기본 자리를 git 으로만 만든다", async () => {
    const repo = makeRepo(false)
    const target = claudeSlot(repo, "probe")
    const r = await run(repo, { name: "probe", cwd: repo }, { symbolic: done(0, "origin/main\n") })
    assert.equal(r.code, 0, r.stderr)
    assert.equal(r.stdout, `${target}\n`)
    assert.deepEqual(
      r.calls.filter((call) => call.argv[0] === "orca"),
      [],
    )
    const add = r.calls.find((call) => gitArgs(call)[0] === "worktree" && gitArgs(call)[1] === "add")
    assert.deepEqual(gitArgs(add ?? { argv: [] }), ["worktree", "add", "-b", "worktree-probe", target, "origin/main"])
  })

  test("저장소 밖 ORCH_DIR 은 Claude 기본 자리를 유지한다", async () => {
    const repo = makeRepo(false)
    const calls: Call[] = []
    const r = await inProcess(() => main(() => JSON.stringify({ name: "probe", cwd: repo })), {
      cwd: repo,
      env: { ORCH_DIR: "/tmp/other-orch" },
      runner: runnerFor({}, calls),
    })
    assert.equal(r.stdout, `${claudeSlot(repo, "probe")}\n`)
    assert.deepEqual(
      calls.filter((call) => call.argv[0] === "orca"),
      [],
    )
  })

  test("hooks.json 의 WorktreeCreate 가 이 파일을 60초로 부른다", () => {
    const config = JSON.parse(readFileSync(HOOKS_JSON, "utf8")) as {
      hooks: { WorktreeCreate?: { matcher?: string; hooks: { command: string; timeout: number }[] }[] }
    }
    const groups = config.hooks.WorktreeCreate ?? []
    assert.equal(groups.length, 1)
    assert.equal(groups[0].matcher, undefined)
    assert.equal(groups[0].hooks.length, 1)
    assert.equal(groups[0].hooks[0].timeout, 60)
    assert.equal(groups[0].hooks[0].command, 'node --disable-warning=ExperimentalWarning "${CLAUDE_PLUGIN_ROOT}/skills/orch/hooks/worktree-create.ts"')
  })
})
