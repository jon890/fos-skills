import assert from "node:assert/strict"
import { mkdtempSync, rmSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { fakeCommand, fakeCommandRules, test } from "../../../tests/helpers/command-test.ts"
import { UNBOUND } from "./newest-dispatches.ts"
import { WorkerRunCache } from "./worker-run-cache.ts"
import { allWorkerHandles, APPROVAL_STATES, LIVE_STATES, lookupWorkerTerminals } from "./worker-terminal.ts"
const envelope = (result: unknown) => JSON.stringify({ ok: true, result })
const rows = (handles: string[], scope = "all", next: string | null = null) =>
  envelope({ workers: handles.map((agentTerminalHandle) => ({ agentTerminalHandle, dispatchId: "d" })), scope: { source: scope }, page: { nextCursor: next } })
test("approval 은 released 를 읽고 hook 상태 목록은 읽지 않는다", async () => {
  const dir = mkdtempSync(join(tmpdir(), "worker-terminal-"))
  const old = process.env.ORCA
  const fake = fakeCommandRules(dir, "orca", [{ args: ["released"], stdout: rows(["term_w"]) }, { stdout: rows([]) }])
  process.env.ORCA = fake.path
  try {
    const hook = await lookupWorkerTerminals(["term_w"], { states: LIVE_STATES })
    assert.ok(hook.ok && !hook.found.has("term_w"))
    const approval = await lookupWorkerTerminals(["term_w"], { states: APPROVAL_STATES })
    assert.ok(approval.ok && approval.found.has("term_w"))
  } finally {
    if (old === undefined) delete process.env.ORCA
    else process.env.ORCA = old
    rmSync(dir, { recursive: true, force: true })
  }
})
test("bound 조회는 다른 Run 의 모든 상태와 페이지를 읽는다", async () => {
  const dir = mkdtempSync(join(tmpdir(), "worker-terminal-"))
  const old = process.env.ORCA
  const fake = fakeCommandRules(dir, "orca", [
    { args: ["run-list"], stdout: envelope({ runs: [{ id: "other" }], nextCursor: null }) },
    { args: ["--run", "other", "--cursor", "next"], stdout: rows(["term_w"], "flag") },
    { args: ["--run", "other"], stdout: rows([], "flag", "next") },
    { stdout: rows([], "bound") },
  ])
  process.env.ORCA = fake.path
  try {
    const result = await lookupWorkerTerminals(["term_w"], { states: LIVE_STATES })
    assert.ok(result.ok && result.found.has("term_w"))
    assert.ok(fake.calls().some((c) => c.argv.includes("other") && !c.argv.includes("--terminal-state")))
    fake.setRules([{ code: 1, stderr: "fail" }])
    assert.equal((await lookupWorkerTerminals(["term_w"], { states: APPROVAL_STATES })).ok, false)
    const timed = await lookupWorkerTerminals(["term_w"], { states: APPROVAL_STATES, deadline: Date.now() - 1 })
    assert.ok(!timed.ok && timed.timeout)
    fake.setRules([{ stdout: envelope({ workers: {} }) }])
    assert.equal((await lookupWorkerTerminals(["term_w"], { states: APPROVAL_STATES })).ok, false)
    process.env.ORCA = fakeCommand(join(dir, "slow-orca"), () => ({ code: 124, timedOut: true }))
    const slow = await lookupWorkerTerminals(["term_w"], { states: APPROVAL_STATES, deadline: Date.now() + 100 })
    assert.ok(!slow.ok && slow.timeout)
  } finally {
    if (old === undefined) delete process.env.ORCA
    else process.env.ORCA = old
    rmSync(dir, { recursive: true, force: true })
  }
})

// 끝난 Run 하나를 표식과 함께 저장해 두고, 모든 Run 의 최신 목록으로 확인하는 경로를 본다
const old = "2000-01-01T00:00:00Z"
const done = (id: string, runId = "run_a") => ({ dispatchId: `ctx_${id}`, runId, agentTerminalHandle: `term_${id}`, dispatchStatus: "completed", workerState: "succeeded" })
const newestRow = done("mark", "run_other")
type Listed = { all: unknown[]; run: unknown[]; source?: string }
async function withCache(body: (fake: ReturnType<typeof fakeCommandRules>, rules: (listed: Listed) => Parameters<typeof fakeCommandRules>[2]) => Promise<void>) {
  const dir = mkdtempSync(join(tmpdir(), "worker-terminal-"))
  const previous = { ORCA: process.env.ORCA, ORCH_MACHINE_DIR: process.env.ORCH_MACHINE_DIR }
  const rules = ({ all, run, source = "all" }: Listed) => [
    { args: ["run-list"], stdout: envelope({ runs: [{ id: "run_a", updated_at: old }], nextCursor: null }) },
    { args: ["worker-list", "--run", "run_a"], stdout: envelope({ workers: run, scope: { source: "flag" }, page: { nextCursor: null, total: run.length } }) },
    { args: ["--terminal-state"], stdout: rows([], "bound") },
    { args: ["worker-list"], stdout: envelope({ workers: all, scope: { source }, page: { nextCursor: null } }) },
  ]
  const fake = fakeCommandRules(dir, "orca", [], { recordEnv: Object.keys(UNBOUND.env) })
  process.env.ORCA = fake.path
  process.env.ORCH_MACHINE_DIR = join(dir, "machine")
  try {
    new WorkerRunCache().remember({ id: "run_a", updated_at: old }, [done("old")], "ctx_mark")
    await body(fake, rules)
  } finally {
    for (const [key, value] of Object.entries(previous)) {
      if (value === undefined) delete process.env[key]
      else process.env[key] = value
    }
    rmSync(dir, { recursive: true, force: true })
  }
}
const lookup = (handle: string) => lookupWorkerTerminals([handle], { states: LIVE_STATES })

test("저장한 뒤 새 작업이 없으면 끝난 Run 을 따로 묻지 않고, 전체 목록은 터미널 변수 없이 / 에서 부른다", () =>
  withCache(async (fake, rules) => {
    process.env.ORCA_TERMINAL_HANDLE ??= "term_me"
    fake.setRules(rules({ all: [newestRow, done("old")], run: [done("old")] }))
    const result = await lookup("term_none")
    assert.ok(result.ok && result.found.size === 0)
    assert.equal(fake.calls().filter((c) => c.argv.includes("--run")).length, 0)
    const newest = fake.calls().filter((c) => c.argv.includes("worker-list") && !c.argv.includes("--terminal-state"))
    assert.equal(newest.length, 1)
    assert.equal(newest[0].cwd, "/")
    assert.ok(Object.values(newest[0].env).every((value) => value === null))
  }))

test("저장한 뒤 그 Run 에 생긴 worker 의 터미널은 저장분으로 건너뛰지 않고 찾는다", () =>
  withCache(async (fake, rules) => {
    fake.setRules(rules({ all: [done("new"), newestRow, done("old")], run: [done("new"), done("old")] }))
    const result = await lookup("term_new")
    assert.ok(result.ok && result.found.has("term_new"))
  }))

test("Run 을 읽는 사이에 생긴 worker 는 저장분에 없어도 다음 확인이 찾는다", () =>
  withCache(async (fake, rules) => {
    // 저장분이 없어 그 Run 을 처음 읽는다. 행을 읽을 때까지는 새 작업이 없다
    rmSync(join(String(process.env.ORCH_MACHINE_DIR), "worker-runs"), { recursive: true })
    const quiet = rules({ all: [newestRow, done("old")], run: [done("old")] })
    fake.setRules(quiet)
    // 그 뒤로 다른 Run 의 작업이 한 쪽을 채워, 최신 목록의 첫 쪽만으로는 새 작업이 보이지 않는다
    const others = Array.from({ length: 100 }, (_, i) => done(`other_${i}`, "run_other"))
    const loud = rules({ all: others, run: [done("new"), done("old")] })
    // 그 Run 의 행을 읽은 뒤부터 새 작업이 보인다
    const swap = {
      args: ["worker-list", "--run", "run_a", "--limit", "100"],
      get stdout() {
        queueMicrotask(() => fake.setRules(loud))
        return quiet[1].stdout
      },
    }
    fake.setRules([swap, ...quiet])
    assert.ok((await lookup("term_none")).ok)
    assert.ok(fake.calls().some((c) => c.argv.includes("100") && c.argv.includes("--run")))
    const result = await lookup("term_new")
    assert.ok(result.ok && result.found.has("term_new"))
  }))

test("최신 목록을 받지 못하면 그 Run 에 직접 묻고, 저장해 둔 표식은 지우지 않는다", () =>
  withCache(async (fake, rules) => {
    fake.setRules(rules({ all: [], run: [done("old")], source: "bound" }))
    const result = await allWorkerHandles()
    assert.ok(result.ok && result.handles.has("term_old"))
    assert.equal(fake.calls().filter((c) => c.argv.includes("--run")).length, 1)
    const cache = new WorkerRunCache()
    const run = { id: "run_a", updated_at: old }
    assert.ok(cache.read(run, new Set()))
    assert.equal(cache.markOf(run), "ctx_mark")
  }))

test("최신 목록 조회만 멈추면 기한 안에 그 Run 에 직접 물어 답한다", () =>
  withCache(async (fake, rules) => {
    const listed = rules({ all: [], run: [done("old")] })
    const waits: number[] = []
    process.env.ORCA = fakeCommand(fake.path, (args, opts) => {
      if (args.includes("worker-list") && !args.includes("--run") && !args.includes("--terminal-state")) {
        waits.push(opts?.timeoutMs ?? 0)
        return { code: 124, timedOut: true }
      }
      const match = listed.find((rule) => rule.args.every((arg) => args.includes(arg)))
      return { stdout: match?.stdout ?? "" }
    })
    const result = await lookupWorkerTerminals(["term_none"], { states: LIVE_STATES, deadline: Date.now() + 10_000 })
    assert.ok(result.ok, "시간 초과로 끝나지 않는다")
    assert.equal(waits.length, 1)
    assert.ok(waits[0] > 0 && waits[0] <= 5_000, "남은 기한의 절반까지만 기다린다")
  }))

test("표식이 첫 쪽에 없으면 다음 쪽을 읽지 않고 그 Run 에 직접 묻는다", () =>
  withCache(async (fake, rules) => {
    const listed = rules({ all: [], run: [done("old")] })
    listed[3] = { args: ["worker-list"], stdout: envelope({ workers: [done("other", "run_other")], scope: { source: "all" }, page: { nextCursor: "next" } }) }
    fake.setRules(listed)
    assert.ok((await lookup("term_none")).ok)
    assert.equal(fake.calls().filter((c) => c.argv.includes("--cursor")).length, 0)
    assert.equal(fake.calls().filter((c) => c.argv.includes("--run")).length, 1)
  }))
