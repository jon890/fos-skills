import assert from "node:assert/strict"
import { mkdtempSync, rmSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { mock } from "node:test"
import { fakeCommand, fakeCommandRules, test } from "../../../tests/helpers/command-test.ts"
import { withRunAsync } from "../proc.ts"
import { UNBOUND } from "./newest-dispatches.ts"
import { WorkerRunCache } from "./worker-run-cache.ts"
import { activeWorkers, allWorkerHandles, APPROVAL_STATES, LIVE_STATES, lookupWorkerTerminals } from "./worker-terminal.ts"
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

// 저장분 없이 규칙대로 답하는 orca 로 조회한다
async function withOrca(rules: Parameters<typeof fakeCommandRules>[2], body: (fake: ReturnType<typeof fakeCommandRules>) => Promise<void>) {
  const dir = mkdtempSync(join(tmpdir(), "worker-terminal-"))
  const previous = { ORCA: process.env.ORCA, ORCH_MACHINE_DIR: process.env.ORCH_MACHINE_DIR }
  const fake = fakeCommandRules(dir, "orca", rules)
  process.env.ORCA = fake.path
  process.env.ORCH_MACHINE_DIR = join(dir, "machine")
  try {
    await body(fake)
  } finally {
    for (const [key, value] of Object.entries(previous)) {
      if (value === undefined) delete process.env[key]
      else process.env[key] = value
    }
    rmSync(dir, { recursive: true, force: true })
  }
}

// 답하지 않고 멈춘 조회를 실행기의 시간 제한까지 기다리지 않고 바로 실패로 낸다. 가짜 orca 는 바로 답하므로 이만큼 돌면 끝난 것이다
async function answered<T>(asked: Promise<T>): Promise<T> {
  const stuck = Symbol("stuck")
  const turns = async () => {
    for (let i = 0; i < 1_000; i++) await new Promise((resolve) => setImmediate(resolve))
    return stuck
  }
  const result = await Promise.race([asked, turns()])
  assert.notEqual(result, stuck, "조회가 답하지 않고 멈췄다")
  return result as T
}

const runList = (...ids: string[]) => ({ args: ["run-list"], stdout: envelope({ runs: ids.map((id) => ({ id })), nextCursor: null }) })

for (const state of LIVE_STATES)
  test(`승인을 확인할 때 아직 닫히지 않은 worker 터미널(${state})을 worker 가 아닌 것으로 보지 않는다`, () =>
    withOrca([{ args: ["--terminal-state", state], stdout: rows(["term_w"]) }, { stdout: rows([]) }], async () => {
      const result = await lookupWorkerTerminals(["term_w"], { states: APPROVAL_STATES })
      assert.ok(result.ok && result.found.has("term_w"))
    }))

test("여러 터미널 가운데 하나만 찾고 멈추지 않는다: 활성 목록의 다음 쪽", () =>
  withOrca(
    [{ args: ["--terminal-state", "active", "--cursor", "next"], stdout: rows(["term_b"]) }, { args: ["--terminal-state", "active"], stdout: rows(["term_a"], "all", "next") }, { stdout: rows([]) }],
    async () => {
      const result = await activeWorkers(["term_a", "term_b"])
      assert.ok(result.ok)
      assert.deepEqual([...result.found.keys()], ["term_a", "term_b"])
    },
  ))

test("여러 터미널 가운데 하나만 찾고 멈추지 않는다: 다른 상태의 다음 쪽", () =>
  withOrca(
    [
      { args: ["--terminal-state", "reclaimable"], stdout: rows(["term_a"]) },
      { args: ["--terminal-state", "retained", "--cursor", "next"], stdout: rows(["term_b"]) },
      { args: ["--terminal-state", "retained"], stdout: rows([], "all", "next") },
      { stdout: rows([]) },
    ],
    async () => {
      const result = await lookupWorkerTerminals(["term_a", "term_b"], { states: LIVE_STATES })
      assert.ok(result.ok)
      assert.deepEqual([...result.found.keys()].sort(), ["term_a", "term_b"])
    },
  ))

test("여러 터미널 가운데 하나만 찾고 멈추지 않는다: 다른 Run", () =>
  withOrca(
    [
      runList("run_a", "run_b"),
      { args: ["--run", "run_a"], stdout: rows(["term_a"], "flag") },
      { args: ["--run", "run_b", "--cursor", "next"], stdout: rows(["term_b"], "flag") },
      { args: ["--run", "run_b"], stdout: rows([], "flag", "next") },
      { stdout: rows([], "bound") },
    ],
    async () => {
      const result = await lookupWorkerTerminals(["term_a", "term_b"], { states: LIVE_STATES })
      assert.ok(result.ok)
      assert.deepEqual([...result.found.keys()].sort(), ["term_a", "term_b"])
    },
  ))

test("일하는 worker 와 일을 마친 worker 의 터미널을 함께 물으면 둘 다 찾는다", () =>
  withOrca([{ args: ["--terminal-state", "active"], stdout: rows(["term_a"]) }, { args: ["--terminal-state", "retained"], stdout: rows(["term_b"]) }, { stdout: rows([]) }], async () => {
    const result = await lookupWorkerTerminals(["term_a", "term_b"], { states: LIVE_STATES })
    assert.ok(result.ok)
    assert.deepEqual([...result.found.keys()].sort(), ["term_a", "term_b"])
  }))

test("세션 칸이 비거나 옛 값이어도 배정에 묶인 터미널로 worker 를 찾고 어느 작업인지 함께 낸다", () =>
  withOrca(
    [
      {
        stdout: envelope({
          workers: [{ agentTerminalHandle: null, resource: { terminalHandle: "term_w" }, dispatchId: "ctx_w", runId: "run_w" }],
          scope: { source: "all" },
          page: { nextCursor: null },
        }),
      },
    ],
    async () => {
      const result = await activeWorkers(["term_w"])
      assert.ok(result.ok)
      assert.deepEqual(result.found.get("term_w"), { handle: "term_w", dispatchId: "ctx_w", run: "run_w" })
    },
  ))

test("Run 하나를 읽지 못하면 worker 가 아니라고 답하지 않고 시간 초과가 아닌 실패로 끝난다", () =>
  withOrca([runList("run_a", "run_b"), { args: ["--run", "run_b"], code: 1, stderr: "fail" }, { args: ["--run", "run_a"], stdout: rows([], "flag") }, { stdout: rows([], "bound") }], async () => {
    for (const result of [await answered(lookupWorkerTerminals(["term_w"], { states: LIVE_STATES })), await answered(allWorkerHandles())]) {
      assert.ok(!result.ok)
      assert.equal(result.timeout, false)
      assert.match(result.error, /run_b/)
    }
  }))

test("명령이 실패로 끝났으면 출력이 빈 목록처럼 보여도 worker 가 없다고 답하지 않는다", () =>
  withOrca([{ code: 1, stdout: rows([]) }], async () => {
    assert.equal((await activeWorkers(["term_w"])).ok, false)
  }))

test("모든 worker 의 터미널을 모을 때 다음 쪽과 배정에 묶인 터미널까지 넣는다", () =>
  withOrca(
    [
      runList("run_a"),
      {
        args: ["--run", "run_a", "--cursor", "next"],
        stdout: envelope({ workers: [{ agentTerminalHandle: "term_b", resource: { terminalHandle: "term_c" }, dispatchId: "d" }], scope: { source: "flag" }, page: { nextCursor: null } }),
      },
      { args: ["--run", "run_a"], stdout: rows(["term_a"], "flag", "next") },
      { stdout: rows([]) },
    ],
    async () => {
      const result = await allWorkerHandles()
      assert.ok(result.ok)
      assert.deepEqual([...result.handles].sort(), ["term_a", "term_b", "term_c"])
    },
  ))

test("orca 가 끝나지 않아도 정한 기한에 시간 초과로 답한다", async () => {
  mock.timers.enable({ apis: ["setTimeout", "Date"], now: Date.parse("2026-12-26T00:00:00Z") })
  try {
    let limit = 0
    const asked = withRunAsync(
      (_argv, opts) => {
        limit = opts?.timeoutMs ?? 0
        return new Promise(() => {})
      },
      () => activeWorkers(["term_w"], { deadline: Date.now() + 5_000 }),
    )
    mock.timers.tick(5_000)
    const result = await answered(asked)
    assert.ok(!result.ok && result.timeout)
    assert.equal(limit, 5_000)
  } finally {
    mock.timers.reset()
  }
})

test("대상을 찾아 중간에 멈춘 Run 의 목록은 저장하지 않아 다음 조회가 뒤쪽 worker 를 찾는다", () =>
  withCache(async (fake, rules) => {
    rmSync(join(String(process.env.ORCH_MACHINE_DIR), "worker-runs"), { recursive: true })
    const page = (row: unknown, nextCursor: string | null) => envelope({ workers: [row], scope: { source: "flag" }, page: { nextCursor } })
    // 최신 목록의 첫 쪽에는 다른 Run 의 작업만 있어 그 Run 에 빠진 행이 있는지 알 수 없다
    fake.setRules([
      { args: ["--run", "run_a", "--cursor", "next"], stdout: page(done("second"), null) },
      { args: ["worker-list", "--run", "run_a"], stdout: page(done("first"), "next") },
      ...rules({ all: [newestRow], run: [] }),
    ])
    const first = await lookup("term_first")
    assert.ok(first.ok && first.found.has("term_first"))
    const second = await lookup("term_second")
    assert.ok(second.ok && second.found.has("term_second"))
  }))

test("저장분을 확인하는 조회만 실패하면 그 Run 을 끝까지 읽어 답한다", () =>
  withCache(async (fake, rules) => {
    fake.setRules([{ args: ["--run", "run_a", "--limit", "1"], code: 1, stderr: "fail" }, ...rules({ all: [], run: [done("new"), done("old")], source: "bound" })])
    const result = await lookup("term_new")
    assert.ok(result.ok && result.found.has("term_new"))
  }))

test("저장분을 확인하는 조회가 시간을 넘기면 답을 기다리게 두지 않고 시간 초과로 끝난다", () =>
  withCache(async (fake, rules) => {
    const listed = rules({ all: [], run: [], source: "bound" })
    process.env.ORCA = fakeCommand(fake.path, (args) =>
      args.includes("--run") ? { code: 124, timedOut: true } : { stdout: listed.find((rule) => rule.args.every((arg) => args.includes(arg)))?.stdout ?? "" },
    )
    const result = await answered(lookup("term_new"))
    assert.ok(!result.ok && result.timeout)
  }))

test("물은 터미널이 모두 일하는 worker 면 다른 상태와 Run 을 읽지 않고 찾았다고 답한다", () =>
  withOrca([{ args: ["--terminal-state", "active"], stdout: rows(["term_a", "term_b"], "bound") }], async (fake) => {
    const result = await lookupWorkerTerminals(["term_a", "term_b"], { states: LIVE_STATES })
    assert.ok(result.ok)
    assert.deepEqual([...result.found.keys()], ["term_a", "term_b"])
    assert.equal(fake.calls().length, 1)
  }))
