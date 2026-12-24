import assert from "node:assert/strict"
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { test } from "node:test"
import type { TestContext } from "node:test"
import { GITHUB_PR_FILES_MAX } from "../lib/pr/pr-files.ts"
import { orderedMigrations } from "./steps/migrations.ts"
import { identity } from "../lib/process.ts"
import { withRun } from "../lib/proc.ts"
import type { RunResult } from "../lib/proc.ts"
import { FAKE_GIT } from "../../tests/fixtures/queue-fake-git.ts"
import { runBody } from "../../tests/fixtures/node-body.ts"
import { fakePs } from "../../tests/helpers/fake-ps.ts"
import { gateIn, queueIn, shell } from "../../tests/helpers/queue-world.ts"
import type { Bins } from "../../tests/helpers/queue-world.ts"

// 머지 큐와 머지 전 검사는 메모리 모델과 가짜 git 으로 테스트 프로세스 안에서 돈다(tests/helpers/queue-world.ts)
const migration = (version: number, module = "app") => ({ module, version: [version], label: `V${version}`, path: `${module}/V${version}__x.sql` })
const item = (pr: number, version: number) => ({ pr, readyAt: new Date(pr).toISOString(), migrations: [migration(version)] })

test("번호로 만든 묶음과 수동 묶음이 모순되면 거절한다", () => {
  assert.throws(() => orderedMigrations([item(1, 8), item(2, 7)], [[1, 2]]), /--chain.*모순/)
})

test("수동 묶음과 자동 묶음이 이어지면 하나로 합쳐 선행 PR 을 기다린다", () => {
  const result = orderedMigrations([item(1, 8), item(2, 7), { pr: 3, readyAt: new Date(3).toISOString(), migrations: [] }], [[3, 2]])
  assert.deepEqual(result, { order: [3, 2, 1], chains: [[3, 2, 1]] })
})

test("모듈 둘을 바꾸는 PR 과 수동 묶음이 자동 묶음들을 하나로 합친다", () => {
  const mixed = { pr: 2, readyAt: new Date(2).toISOString(), migrations: [migration(8), migration(2, "audit")] }
  const audit = { pr: 3, readyAt: new Date(3).toISOString(), migrations: [migration(3, "audit")] }
  assert.deepEqual(orderedMigrations([audit, mixed, item(1, 7)], []), { order: [1, 2, 3], chains: [[1, 2, 3]] })
  const separate = [item(1, 7), item(2, 8), { ...audit, migrations: [migration(2, "audit")] }, { ...audit, pr: 4 }]
  assert.deepEqual(orderedMigrations(separate, [[2, 3]]), { order: [1, 2, 3, 4], chains: [[1, 2, 3, 4]] })
})

function setup(t: TestContext, configured = true) {
  const dir = mkdtempSync(join(tmpdir(), "queue-migrations-"))
  t.after(() => rmSync(dir, { recursive: true, force: true }))
  mkdirSync(join(dir, ".orch"))
  if (configured) writeFileSync(join(dir, ".orch", "config.json"), JSON.stringify({ migrations: { dirs: { app: "app" } } }))
  const stateFile = join(dir, "state.json")
  const log = join(dir, "calls.txt")
  const env: NodeJS.ProcessEnv = {
    ...process.env,
    FAKE_STATE: stateFile,
    FAKE_LOG: log,
    FAKE_REMOTE_HEAD: "abc",
    MERGE_QUEUE_FAKE_GIT: "1",
    MERGE_QUEUE_SLEEP_SCALE: "0",
    ORCH_GH_CACHE: "0",
  }
  delete env.ORCH_DIR
  delete env.GH
  const pr = (version: number) => ({
    state: "OPEN",
    headRefOid: "abc",
    headRefName: "feat",
    baseRefName: "main",
    url: "https://git.example.com/owner/repo/pull/1",
    isCrossRepository: false,
    mergeable: "MERGEABLE",
    statusCheckRollup: [{ name: "Tests", status: "COMPLETED", conclusion: "SUCCESS" }],
    files: [{ path: `app/V${version}__x.sql`, changeType: "ADDED" }],
  })
  const write = (state: object) => writeFileSync(stateFile, JSON.stringify(state))
  const args = ["--repo", dir, "--threads-cmd", "echo 0", "--no-sweep", "--keep-branch"]
  const bins: Bins = { git: FAKE_GIT, bash: shell() }
  return { dir, env, bins, pr, write, args, log: () => (existsSync(log) ? readFileSync(log, "utf8") : ""), run: (...items: string[]) => queueIn([...args, ...items], env, bins) }
}

test("뒤바뀐 두 PR 은 번호가 낮은 것부터 실제 머지한다", async (t) => {
  const c = setup(t)
  c.write({ 1: c.pr(8), 2: c.pr(7) })
  const result = await c.run("1:echo high", "2:echo low")
  assert.equal(result.code, 0, result.stdout + result.stderr)
  assert.match(result.stdout, /QUEUE-ORDER 2 1/)
  assert.deepEqual(c.log().match(/^pulls\.merge \d+/gm), ["pulls.merge 2", "pulls.merge 1"])
  assert.match(result.stdout, /머지 전 명령: echo low/)
})

test("낮은 번호 PR 이 보류되면 높은 번호 PR 도 머지하지 않는다", async (t) => {
  const c = setup(t)
  c.write({ 1: c.pr(8), 2: { ...c.pr(7), mergeable: "CONFLICTING" } })
  const result = await c.run("1", "2")
  assert.equal(result.code, 1)
  assert.match(result.stdout, /SKIP 1 묶음의 앞 PR 2/)
  assert.doesNotMatch(c.log(), /^pulls\.merge /m)
})

test("수동 순서와 번호 순서가 모순되면 머지 전에 거절하고 잠금을 푼다", async (t) => {
  const c = setup(t)
  c.write({ 1: c.pr(8), 2: c.pr(7) })
  const result = await c.run("--chain", "1,2", "1", "2")
  assert.equal(result.code, 2, result.stdout + result.stderr)
  assert.match(result.stderr, /--chain.*모순/)
  assert.doesNotMatch(c.log(), /^pulls\.merge /m)
  assert.equal(existsSync(join(c.dir, ".orch", "state", "merge-queue.lock")), false)
})

test("죽은 큐가 남긴 잠금은 다음 큐가 회수하고 머지한다", async (t) => {
  const c = setup(t, false)
  c.write({ 1: c.pr(7) })
  const ended = { pid: deadPid() }
  const state = join(c.dir, ".orch", "state")
  mkdirSync(state)
  writeFileSync(join(state, "merge-queue.lock"), JSON.stringify({ pid: ended.pid, identity: "끝난 큐" }))
  const result = await c.run("1")
  assert.equal(result.code, 0, result.stdout + result.stderr)
  assert.match(c.log(), /^pulls\.merge 1 /m)
})

test("프로세스 목록 조회 실패는 중복 큐와 구분하고 잠금을 남기지 않는다", async (t) => {
  const c = setup(t, false)
  c.write({ 1: c.pr(7) })
  // 프로세스 목록(ps -Ao)만 실패하고 pid 하나의 조회(ps -p)는 답한다
  const refuse = (argv: string[]): RunResult => ({ code: 127, stdout: "", stderr: `모르는 ps: ${argv.join(" ")}\n`, timedOut: false })
  let lists = 0
  c.bins.ps = (argv, opts) => {
    if (!argv.includes("-Ao")) return fakePs(refuse)(argv, opts)
    lists += 1
    return { code: 1, stdout: "", stderr: "", timedOut: false }
  }
  const result = await c.run("1")
  assert.equal(result.code, 2, result.stdout + result.stderr)
  assert.equal(lists, 6, "이어서 6번 실패하면 끝낸다")
  assert.match(result.stderr, /QUEUE-CHECK-FAILED.*프로세스 목록/)
  assert.doesNotMatch(result.stderr, /QUEUE-BUSY/)
  assert.equal(existsSync(join(c.dir, ".orch", "state", "merge-queue.lock")), false)
  assert.doesNotMatch(c.log(), /^pulls\.merge /m)
})

test("프로세스 목록 조회가 한 번 실패하면 잡은 잠금을 풀고 다시 확인해 머지한다", async (t) => {
  const c = setup(t, false)
  c.write({ 1: c.pr(7) })
  const lock = join(c.dir, ".orch", "state", "merge-queue.lock")
  const locked: boolean[] = []
  let failed = false
  const ps = fakePs((argv) => assert.fail(`모르는 ps: ${argv.join(" ")}`))
  c.bins.ps = (argv, opts) => {
    if (!argv.includes("-Ao")) {
      locked.push(existsSync(lock))
      return ps(argv, opts)
    }
    if (failed) return { code: 0, stdout: "", stderr: "", timedOut: false }
    failed = true
    locked.length = 0
    return { code: 1, stdout: "", stderr: "", timedOut: false }
  }
  const result = await c.run("1")
  assert.equal(result.code, 0, result.stdout + result.stderr)
  assert.equal(locked[0], false, "실패한 뒤 다시 잡기 전에 잠금을 풀었다")
  assert.match(c.log(), /^pulls\.merge 1 /m)
  assert.equal(existsSync(lock), false)
})

test("base 최고 이하인 번호는 머지하지 않고 gate 에도 새 번호 안내를 낸다", async (t) => {
  const c = setup(t)
  for (const version of [7, 8]) {
    c.write({ 1: c.pr(7), _tree_paths: [`app/V${version}__base.sql`] })
    const result = await c.run("1")
    assert.equal(result.code, 1, result.stdout + result.stderr)
    assert.match(result.stdout, /base 최고 V[78] 이하.*orch queue reserve .*--again/)
    assert.match(result.stdout, /worker 에게 알리지 않는다\(Run 모름\)/)
    assert.doesNotMatch(c.log(), /^pulls\.merge /m)
  }
  const ghCalls = join(c.dir, "gh-calls.txt")
  const result = await gateIn([...c.args.filter((arg) => !["--no-sweep", "--keep-branch"].includes(arg)), "1"], { ...c.env, FAKE_GH_CALLS: ghCalls }, c.bins)
  assert.equal(result.code, 1, result.stdout + result.stderr)
  assert.equal(existsSync(ghCalls) ? readFileSync(ghCalls, "utf8") : "", "", "머지 전 검사가 gh 실행 파일을 띄웠다")
  assert.match(result.stdout, /--again/)
})

test("base 파일을 읽지 못하면 번호 검사를 건너뛰지 않고 보류한다", async (t) => {
  const c = setup(t)
  c.write({ 1: c.pr(7), _tree_fails: true })
  const result = await c.run("1")
  assert.equal(result.code, 1, result.stdout + result.stderr)
  assert.match(result.stdout, /base 마이그레이션 파일 조회 실패/)
  assert.doesNotMatch(c.log(), /^pulls\.merge /m)
})

test("머지 전 검사는 워크트리의 SSH 명령을 쓰고 fetch의 오류 이유를 보인다", async (t) => {
  const c = setup(t)
  const worker = join(c.dir, "worker")
  const command = "ssh -o IdentityAgent=/tmp/worker.sock"
  mkdirSync(join(c.dir, ".git"))
  mkdirSync(worker)
  writeFileSync(join(worker, ".git"), "gitdir: ../.git/worktrees/worker\n")
  delete c.env.GIT_SSH_COMMAND
  c.env.GATE_REAL_GIT = "1"
  c.write({ 1: c.pr(7) })
  const calls: (string | undefined)[] = []
  const reply = (code: number, stdout = "", stderr = "") => ({ code, stdout, stderr, timedOut: false })
  c.bins.git = (argv, opts) => {
    const [, ...args] = argv
    if (args.includes("--git-common-dir")) return reply(0, join(c.dir, ".git") + "\n")
    if (args.includes("core.sshCommand")) return reply(0, command + "\n")
    if (args.includes("fetch")) {
      calls.push(opts.env?.GIT_SSH_COMMAND)
      return reply(128, "", "Permission denied (publickey).\nfatal: Could not read from remote repository.\n")
    }
    return runBody(FAKE_GIT, argv, opts)
  }
  const result = await gateIn(["--repo", c.dir, "--threads-cmd", "echo 0", "1"], c.env, c.bins, { cwd: worker })
  assert.equal(result.code, 1, result.stdout + result.stderr)
  assert.match(result.stdout, /fetch 실패.*Permission denied \(publickey\)/u)
  assert.deepEqual(calls, [command])
})

test("머지 전 명령이 실행되는 동안 base 가 바뀌어도 다시 번호를 확인한다", async (t) => {
  const c = setup(t)
  c.write({ 1: c.pr(7) })
  // 머지 전 명령(move-base)이 가짜 상태의 base 파일 목록을 바꾼다
  c.bins.bash = shell({
    "move-base": (env) => {
      const f = env.FAKE_STATE!
      const s = JSON.parse(readFileSync(f, "utf8"))
      s._tree_paths = ["app/V8__base.sql"]
      writeFileSync(f, JSON.stringify(s))
    },
  })
  const result = await c.run("1:move-base")
  assert.equal(result.code, 1, result.stdout + result.stderr)
  assert.match(result.stdout, /--again/)
  assert.doesNotMatch(c.log(), /^pulls\.merge /m)
})

test("migrations 설정이 없으면 입력 순서를 유지하고 파일 조회도 더하지 않는다", async (t) => {
  const c = setup(t, false)
  c.write({ 1: c.pr(8), 2: c.pr(7) })
  const result = await c.run("1", "2")
  assert.equal(result.code, 0, result.stdout + result.stderr)
  assert.deepEqual(c.log().match(/^pulls\.merge \d+/gm), ["pulls.merge 1", "pulls.merge 2"])
  assert.doesNotMatch(c.log(), /--json files|ls-tree|^pulls\.view \d+ files/m)
})

function notes(count: number): { path: string; changeType: string }[] {
  return Array.from({ length: count }, (_, i) => ({ path: `notes/${i}.md`, changeType: "ADDED" }))
}

function restNotes(count: number): { filename: string; status: string }[] {
  return [...Array.from({ length: count }, (_, i) => ({ filename: `notes/${i}.md`, status: "added" })), { filename: "app/V3__hidden.sql", status: "added" }]
}

test("PR 파일이 100개로 잘리고 101번째가 더 낮은 번호면 그 번호부터 머지한다", async (t) => {
  const c = setup(t)
  c.write({ 1: { ...c.pr(8), files: notes(100), files_rest: restNotes(100) }, 2: c.pr(8) })
  const result = await c.run("2", "1")
  assert.equal(result.code, 0, result.stdout + result.stderr)
  assert.match(result.stdout, /QUEUE-ORDER 1 2/)
  assert.deepEqual(c.log().match(/^pulls\.merge \d+/gm), ["pulls.merge 1", "pulls.merge 2"])
  assert.match(c.log(), /^pulls\.files \S+ 1 all /m)
})

test("PR 파일이 99개면 잘린 뒤 번호를 만들지 않고 파일 목록을 다시 읽지 않는다", async (t) => {
  const c = setup(t)
  c.write({ 1: { ...c.pr(8), files: notes(99), files_rest: restNotes(99) }, 2: c.pr(8) })
  const result = await c.run("2", "1")
  assert.equal(result.code, 0, result.stdout + result.stderr)
  assert.doesNotMatch(result.stdout, /QUEUE-ORDER/)
  assert.deepEqual(c.log().match(/^pulls\.merge \d+/gm), ["pulls.merge 2", "pulls.merge 1"])
  assert.doesNotMatch(c.log(), /^pulls\.files \S+ 1 all /m)
})

function cappedRest(count: number): { filename: string; status: string }[] {
  return Array.from({ length: count }, (_, i) => ({ filename: `notes/${i}.md`, status: "added" }))
}

function cappedDiff(count: number, extra: string): string {
  return [...Array.from({ length: count }, (_, i) => `M\tnotes/${i}.md`), extra].join("\n") + "\n"
}

test("PR 파일이 3000개에서 잘리고 diff 에만 더 낮은 번호가 있으면 그 번호부터 머지한다", async (t) => {
  const c = setup(t)
  c.write({
    1: { ...c.pr(8), files: notes(100), files_rest: cappedRest(GITHUB_PR_FILES_MAX) },
    2: c.pr(8),
    _name_status: cappedDiff(GITHUB_PR_FILES_MAX, "A\tapp/V3__hidden.sql"),
  })
  const result = await c.run("2", "1")
  assert.equal(result.code, 0, result.stdout + result.stderr)
  assert.match(result.stdout, /QUEUE-ORDER 1 2/)
  assert.deepEqual(c.log().match(/^pulls\.merge \d+/gm), ["pulls.merge 1", "pulls.merge 2"])
})

test("PR 파일이 3000개에서 git diff 를 구하지 못하면 머지하지 않는다", async (t) => {
  const c = setup(t)
  c.write({
    1: { ...c.pr(8), files: notes(100), files_rest: cappedRest(GITHUB_PR_FILES_MAX) },
    _name_status_code: 1,
  })
  const result = await c.run("1")
  assert.equal(result.code, 2, result.stdout + result.stderr)
  assert.match(result.stderr, /3000개에서 잘려/)
  assert.doesNotMatch(c.log(), /^pulls\.merge /m)
})

// 큐 잠금을 살아 있는 다른 큐가 쥐고 있으면 QUEUE-WAIT 를 내고 기다리다가, 잠금이 풀리면 머지한다.
// 두 큐 프로세스가 잠금을 다투는 것은 운영체제의 파일 잠금이 맡는다. 여기서는 큐가 잠금 주인의 생존을 보고 기다리는 판단만 본다.
// 루프가 쓰는 래퍼(merge-with-finish.ts)는 같은 merge_queue 를 머지 큐로 띄우므로 잠금 판단은 이 사례와 같다
test("살아 있는 큐가 잠금을 쥐면 두 번째 큐는 풀릴 때까지 기다렸다가 머지한다", async (t) => {
  const c = setup(t, false)
  c.write({ 1: c.pr(7) })
  const state = join(c.dir, ".orch", "state")
  mkdirSync(state)
  const lock = join(state, "merge-queue.lock")
  const refuse = (argv: string[]): RunResult => ({ code: 127, stdout: "", stderr: `모르는 명령: ${argv.join(" ")}\n`, timedOut: false })
  // 잠금 주인은 살아 있는 이 테스트 프로세스다. 가짜 ps 가 답하는 시작 시각과 명령줄로 같은 주인임을 적는다
  const own = withRun(fakePs(refuse), () => identity(process.pid))
  writeFileSync(lock, JSON.stringify({ pid: process.pid, identity: own }))
  let mergedWhileHeld = false
  const released = setTimeout(() => {
    mergedWhileHeld = /^pulls\.merge /m.test(c.log())
    rmSync(lock)
  }, 300)
  t.after(() => clearTimeout(released))
  const result = await c.run("1")
  assert.equal(result.code, 0, result.stdout + result.stderr)
  assert.match(result.stdout + result.stderr, /QUEUE-WAIT 같은 저장소의 머지 큐가 끝나기를 기다린다/)
  assert.equal(mergedWhileHeld, false, "두 번째 큐는 첫 큐가 끝날 때까지 머지하지 않아야 한다")
  assert.match(c.log(), /^pulls\.merge 1 /m)
  assert.ok(!existsSync(lock))
})

// 살아 있지 않은 pid. 잠금을 남기고 죽은 큐를 흉내 낸다
function deadPid(): number {
  for (let pid = 4_000_000; ; pid++) {
    try {
      process.kill(pid, 0)
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === "ESRCH") return pid
    }
  }
}
