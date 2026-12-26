import assert from "node:assert/strict"
import type { TestContext } from "node:test"
import { fakeCommand, test } from "../../../tests/helpers/command-test.ts"
import { existsSync, mkdirSync, readFileSync, realpathSync, renameSync, writeFileSync } from "node:fs"
import { join } from "node:path"
import { tempDir } from "../../../../../modules/testkit/temp.ts"
import { fakeCommandRules, type FakeRule } from "../../../tests/fixtures/fake-bin.ts"
import { currentRunner } from "../proc.ts"
import { watchLost } from "./lost-workers.ts"
const env = { ...process.env }

// 기록이 있는 Run 으로 만든다. 기록이 없으면 첫 판정이라 알리지 않는다.
function seen(repo: string) {
  mkdirSync(join(repo, ".orch", "state"), { recursive: true })
  writeFileSync(join(repo, ".orch", "state", "wait-important-lost.json"), '{"R":{}}\n')
}

const sends = (bin: { calls(): { argv: string[] }[] }) => bin.calls().filter((c) => c.argv.includes("send"))
test("끊긴 worker 는 한 번 알리고 일부러 종료하거나 다른 dispatch 로 재시도한 작업은 뺀다", async (t) => {
  t.after(() => {
    for (const k of Object.keys(process.env)) if (!(k in env)) delete process.env[k]
    Object.assign(process.env, env)
  })
  const repo = tempDir("lost-workers-", t)
  process.env.ORCH_DIR = join(repo, ".orch")
  process.env.GIT_CEILING_DIRECTORIES = repo
  const rows = [
    { dispatchId: "lost", taskId: "t", dispatchStatus: "failed", workerState: "terminal_missing" },
    { dispatchId: "closed", taskId: "c", dispatchStatus: "failed", workerState: "terminal_missing" },
    { dispatchId: "retry", taskId: "r", dispatchStatus: "failed" },
    { dispatchId: "live", taskId: "r", dispatchStatus: "running" },
  ]
  const json = (v: unknown) => JSON.stringify({ ok: true, result: v })
  const bin = fakeCommandRules(repo, "orca", [
    { args: ["worker-list"], stdout: json({ workers: rows, page: {} }) },
    {
      args: ["task-list"],
      stdout: json({
        tasks: [
          { id: "t", status: "running" },
          { id: "c", status: "running" },
        ],
      }),
    },
    { args: ["dispatch-show", "t"], stdout: json({ dispatch: { id: "lost" } }) },
    { args: ["dispatch-show", "c"], stdout: json({ dispatch: { id: "closed", terminationReason: "operator_close" } }) },
    { args: ["send"], stdout: json({ message: { id: "notice" } }) },
  ])
  process.env.ORCA = bin.path
  seen(repo)
  await watchLost(repo, "R", "main")
  await watchLost(repo, "R", "main")
  assert.equal(sends(bin).length, 1)
  const state = JSON.parse(readFileSync(join(repo, ".orch", "state", "wait-important-lost.json"), "utf8"))
  assert.match(state.R.lost, /^lost /)
  assert.match(state.R.closed, /^operator_close /)
})

test("전송 실패는 기록하지 않고 다음 틱에 다시 보내며 이벤트 예외는 재전송하지 않는다", async (t) => {
  t.after(() => {
    for (const k of Object.keys(process.env)) if (!(k in env)) delete process.env[k]
    Object.assign(process.env, env)
  })
  const repo = tempDir("lost-retry-", t)
  process.env.ORCH_DIR = join(repo, ".orch")
  process.env.GIT_CEILING_DIRECTORIES = repo
  const json = (result: unknown) => JSON.stringify({ ok: true, result })
  const common = [
    { args: ["worker-list"], stdout: json({ workers: [{ dispatchId: "d", taskId: "t", dispatchStatus: "failed" }], page: {} }) },
    { args: ["task-list"], stdout: json({ tasks: [{ id: "t", status: "running" }] }) },
    { args: ["dispatch-show"], stdout: json({ dispatch: { id: "d" } }) },
  ]
  const bin = fakeCommandRules(repo, "orca", [...common, { args: ["send"], code: 1, stderr: "offline" }])
  process.env.ORCA = bin.path
  seen(repo)
  await assert.rejects(watchLost(repo, "R", "main"), /NOTICE-FAIL/)
  bin.setRules([...common, { args: ["send"], stdout: json({ message: { id: "notice" } }) }])
  mkdirSync(join(repo, ".orch"), { recursive: true })
  writeFileSync(join(repo, ".orch", "config.json"), "{")
  await watchLost(repo, "R", "main")
  await watchLost(repo, "R", "main")
  assert.equal(sends(bin).length, 2)
})

test("끊김 알림에 그 워크트리를 작업 폴더로 둔 부모 없는 프로세스의 PID, 명령줄, kill 명령을 붙인다", async (t) => {
  t.after(() => {
    for (const k of Object.keys(process.env)) if (!(k in env)) delete process.env[k]
    Object.assign(process.env, env)
  })
  const repo = tempDir("lost-orphans-", t)
  process.env.ORCH_DIR = join(repo, ".orch")
  process.env.GIT_CEILING_DIRECTORIES = repo
  const wt = join(repo, "wt")
  mkdirSync(wt)
  const json = (result: unknown) => JSON.stringify({ ok: true, result })
  const bin = fakeCommandRules(repo, "orca", [
    {
      args: ["worker-list"],
      stdout: json({ workers: [{ dispatchId: "d", taskId: "t", dispatchStatus: "failed", projection: { stage: { detail: "process_exited" } }, resource: { worktreeId: `repo::${wt}` } }], page: {} }),
    },
    { args: ["task-list"], stdout: json({ tasks: [{ id: "t", status: "running" }] }) },
    { args: ["dispatch-show"], stdout: json({ dispatch: { id: "d" } }) },
    { args: ["send"], stdout: json({ message: { id: "notice" } }) },
  ])
  process.env.ORCA = bin.path
  seen(repo)
  process.env.PS = fakeCommandRules(repo, "ps", [{ stdout: "  77     1 node vitest --watch\n  78   900 zsh\n" }]).path
  const lsof = fakeCommandRules(repo, "lsof", [{ stdout: `p77\nfcwd\nn${realpathSync(wt)}/pkg\n` }])
  process.env.LSOF = lsof.path
  await watchLost(repo, "R", "main")
  const sent = bin.calls().find((c) => c.argv.includes("send"))
  assert.ok(sent)
  const text = sent.argv.join(" ")
  assert.match(text, /WORKER-LOST/)
  assert.match(text, /77 node vitest --watch \(끄기: kill 77\)/)
  assert.deepEqual(lsof.calls()[0]?.argv.slice(-1), ["77"])
})

const lostRow = (dispatch: string, task: string, extra: Record<string, unknown> = {}) => ({
  dispatchId: dispatch,
  taskId: task,
  dispatchStatus: "failed",
  projection: { stage: { detail: "process_exited" } },
  ...extra,
})

test("Run 기록이 없으면 이미 끊긴 dispatch 는 알리지 않고 history 로만 남긴다", async (t) => {
  t.after(() => {
    for (const k of Object.keys(process.env)) if (!(k in env)) delete process.env[k]
    Object.assign(process.env, env)
  })
  const repo = tempDir("lost-first-", t)
  process.env.ORCH_DIR = join(repo, ".orch")
  process.env.GIT_CEILING_DIRECTORIES = repo
  const json = (result: unknown) => JSON.stringify({ ok: true, result })
  const rows = [
    lostRow("exited", "t1", { projection: { stage: { detail: "process_exited" } } }),
    lostRow("stopped", "t2", { projection: { stage: { detail: "process_stopped" } } }),
    lostRow("missing", "t3", { workerState: "terminal_missing", projection: { stage: { detail: "terminal_missing" } } }),
  ]
  const bin = fakeCommandRules(repo, "orca", [
    { args: ["worker-list"], stdout: json({ workers: rows, page: {} }) },
    {
      args: ["task-list"],
      stdout: json({
        tasks: [
          { id: "t1", status: "running" },
          { id: "t2", status: "running" },
          { id: "t3", status: "running" },
        ],
      }),
    },
    { args: ["dispatch-show", "t1"], stdout: json({ dispatch: { id: "exited" } }) },
    { args: ["dispatch-show", "t2"], stdout: json({ dispatch: { id: "stopped" } }) },
    { args: ["dispatch-show", "t3"], stdout: json({ dispatch: { id: "missing" } }) },
    { args: ["send"], stdout: json({ message: { id: "notice" } }) },
  ])
  process.env.ORCA = bin.path
  await watchLost(repo, "R", "main")
  assert.equal(sends(bin).length, 0)
  const state = JSON.parse(readFileSync(join(repo, ".orch", "state", "wait-important-lost.json"), "utf8"))
  assert.match(state.R.exited, /^history /)
  assert.match(state.R.stopped, /^history /)
  assert.match(state.R.missing, /^history /)
  await watchLost(repo, "R", "main")
  assert.equal(sends(bin).length, 0)
})

test("첫 기록 뒤에 새로 끊긴 dispatch 만 한 번 알리고 이미 기록한 이력은 다시 보내지 않는다", async (t) => {
  t.after(() => {
    for (const k of Object.keys(process.env)) if (!(k in env)) delete process.env[k]
    Object.assign(process.env, env)
  })
  const repo = tempDir("lost-next-", t)
  process.env.ORCH_DIR = join(repo, ".orch")
  process.env.GIT_CEILING_DIRECTORIES = repo
  const json = (result: unknown) => JSON.stringify({ ok: true, result })
  const rules = (rows: ReturnType<typeof lostRow>[]) => [
    { args: ["worker-list"], stdout: json({ workers: rows, page: {} }) },
    { args: ["task-list"], stdout: json({ tasks: rows.map((row) => ({ id: row.taskId, status: "running" })) }) },
    ...rows.map((row) => ({ args: ["dispatch-show", String(row.taskId)], stdout: json({ dispatch: { id: row.dispatchId } }) })),
    { args: ["send"], stdout: json({ message: { id: "notice" } }) },
  ]
  const old = lostRow("old", "t-old")
  const bin = fakeCommandRules(repo, "orca", rules([old]))
  process.env.ORCA = bin.path
  await watchLost(repo, "R", "main")
  assert.equal(sends(bin).length, 0)
  const fresh = lostRow("fresh", "t-fresh")
  bin.setRules(rules([old, fresh]))
  await watchLost(repo, "R", "main")
  assert.equal(sends(bin).length, 1)
  const text = sends(bin)[0].argv.join(" ")
  assert.match(text, /fresh/)
  assert.doesNotMatch(text, /old/)
  await watchLost(repo, "R", "main")
  assert.equal(sends(bin).length, 1)
})

test("끝난 task 와 해제된 dispatch 는 알리지 않고, 끝나지 않은 task 의 끊김만 본문에 담는다", async (t) => {
  t.after(() => {
    for (const k of Object.keys(process.env)) if (!(k in env)) delete process.env[k]
    Object.assign(process.env, env)
  })
  const repo = tempDir("lost-settled-", t)
  process.env.ORCH_DIR = join(repo, ".orch")
  process.env.GIT_CEILING_DIRECTORIES = repo
  const json = (result: unknown) => JSON.stringify({ ok: true, result })
  const rows = [
    lostRow("done-task", "t-done"),
    lostRow("fail-task", "t-fail"),
    lostRow("cancel-task", "t-cancel"),
    lostRow("us-cancel", "t-us"),
    lostRow("term-rel", "t-rel", { terminalState: "released" }),
    lostRow("own-rel", "t-own", { resource: { ownershipState: "released" } }),
    lostRow("res-rel", "t-res", { resource: { releaseState: "released" } }),
    lostRow("status-rel", "t-status", { dispatchStatus: "released" }),
    lostRow("inactive", "t-off", { dispatchStatus: "dispatch_inactive" }),
    lostRow("real", "t-real"),
  ]
  const bin = fakeCommandRules(repo, "orca", [
    { args: ["worker-list"], stdout: json({ workers: rows, page: {} }) },
    {
      args: ["task-list"],
      stdout: json({
        tasks: [
          { id: "t-done", status: "completed" },
          { id: "t-fail", status: "failed" },
          { id: "t-cancel", status: "cancelled" },
          { id: "t-us", status: "canceled" },
          { id: "t-rel", status: "running" },
          { id: "t-own", status: "running" },
          { id: "t-res", status: "running" },
          { id: "t-status", status: "running" },
          { id: "t-off", status: "running" },
          { id: "t-real", status: "running" },
        ],
      }),
    },
    { args: ["dispatch-show", "t-real"], stdout: json({ dispatch: { id: "real" } }) },
    { args: ["send"], stdout: json({ message: { id: "notice" } }) },
  ])
  process.env.ORCA = bin.path
  seen(repo)
  await watchLost(repo, "R", "main")
  assert.equal(sends(bin).length, 1)
  const text = sends(bin)[0].argv.join(" ")
  assert.match(text, /WORKER-LOST/)
  assert.match(text, /real/)
  for (const id of ["done-task", "fail-task", "cancel-task", "us-cancel", "term-rel", "own-rel", "res-rel", "status-rel", "inactive"]) {
    assert.doesNotMatch(text, new RegExp(id))
  }
})

test("같은 틱에 새로 끊긴 dispatch 여러 건은 WORKER-LOST 메시지 하나로 보낸다", async (t) => {
  t.after(() => {
    for (const k of Object.keys(process.env)) if (!(k in env)) delete process.env[k]
    Object.assign(process.env, env)
  })
  const repo = tempDir("lost-bundle-", t)
  process.env.ORCH_DIR = join(repo, ".orch")
  process.env.GIT_CEILING_DIRECTORIES = repo
  const json = (result: unknown) => JSON.stringify({ ok: true, result })
  const rows = [lostRow("one", "t-one"), lostRow("two", "t-two", { projection: { stage: { detail: "terminal_missing" } } })]
  const bin = fakeCommandRules(repo, "orca", [
    { args: ["worker-list"], stdout: json({ workers: rows, page: {} }) },
    {
      args: ["task-list"],
      stdout: json({
        tasks: [
          { id: "t-one", status: "running" },
          { id: "t-two", status: "running" },
        ],
      }),
    },
    { args: ["dispatch-show", "t-one"], stdout: json({ dispatch: { id: "one" } }) },
    { args: ["dispatch-show", "t-two"], stdout: json({ dispatch: { id: "two" } }) },
    { args: ["send"], stdout: json({ message: { id: "notice" } }) },
  ])
  process.env.ORCA = bin.path
  seen(repo)
  await watchLost(repo, "R", "main")
  assert.equal(sends(bin).length, 1)
  const text = sends(bin)[0].argv.join(" ")
  assert.match(text, /one/)
  assert.match(text, /two/)
  await watchLost(repo, "R", "main")
  assert.equal(sends(bin).length, 1)
})

// 임시 저장소와 가짜 orca 하나로 틱을 여러 번 돌린다. 규칙은 틱 사이에 orca 로 바꾼다
function scene(t: TestContext, state: string | null = '{"R":{}}') {
  t.after(() => {
    for (const k of Object.keys(process.env)) if (!(k in env)) delete process.env[k]
    Object.assign(process.env, env)
  })
  const repo = tempDir("lost-scene-", t)
  process.env.ORCH_DIR = join(repo, ".orch")
  process.env.GIT_CEILING_DIRECTORIES = repo
  const file = join(repo, ".orch", "state", "wait-important-lost.json")
  mkdirSync(join(repo, ".orch", "state"), { recursive: true })
  if (state !== null) writeFileSync(file, state)
  const bin = fakeCommandRules(repo, "orca", [])
  process.env.ORCA = bin.path
  return {
    repo,
    file,
    orca: (...rules: FakeRule[]) => bin.setRules([...rules, { args: ["send"], stdout: ok({ message: { id: "notice" } }) }]),
    tick: () => watchLost(repo, "R", "main"),
    sent: () => sends(bin).map((call) => call.argv.join(" ")),
    recorded: () => JSON.parse(readFileSync(file, "utf8")),
  }
}

const ok = (result: unknown) => JSON.stringify({ ok: true, result })
const workersRule = (...rows: unknown[]): FakeRule => ({ args: ["worker-list"], stdout: ok({ workers: rows, page: {} }) })
const tasksRule = (...ids: string[]): FakeRule => ({ args: ["task-list"], stdout: ok({ tasks: ids.map((id) => ({ id, status: "running" })) }) })
const latestRule = (id: string): FakeRule => ({ args: ["dispatch-show"], stdout: ok({ dispatch: { id } }) })
const refused = (command: string): FakeRule => ({ args: [command], code: 1, stdout: JSON.stringify({ ok: false, error: { code: "runtime_unavailable", message: "Orca 가 답하지 않는다" } }) })
const screenRule = (handle: string, ...tail: string[]): FakeRule => ({ args: ["terminal", "read", handle], stdout: ok({ terminal: { tail } }) })

const BUSY = "✻ Thinking… (esc to interrupt)"
const ASKING = "Do you want to proceed?"
// 프로세스가 끝났다는 판정만 온 열린 dispatch. 행만으로는 살아 있다
const exited = { dispatchStatus: "dispatched", workerState: "ready", projection: { liveness: { verdict: "exited" } } }
for (const [name, row, handle, line] of [
  ["닫힌 dispatch 의 에이전트 터미널이 작업 중이면", { agentTerminalHandle: "term_a" }, "term_a", BUSY],
  ["닫힌 dispatch 의 자원 터미널에서만 작업 중이면", { resource: { terminalHandle: "term_r" } }, "term_r", BUSY],
  ["닫힌 dispatch 의 터미널이 권한 확인을 기다리면", { agentTerminalHandle: "term_a" }, "term_a", ASKING],
  ["프로세스가 끝났다는 열린 dispatch 의 화면이 작업 중이면", { ...exited, agentTerminalHandle: "term_a" }, "term_a", BUSY],
  ["프로세스가 끝났다는 열린 dispatch 의 화면이 권한 확인을 기다리면", { ...exited, agentTerminalHandle: "term_a" }, "term_a", ASKING],
] as const)
  test(`${name} 살아 있는 worker 를 끊겼다고 알리지 않고, 화면이 멈춘 다음 틱에 알린다`, async (t) => {
    const s = scene(t)
    const rules = [workersRule(lostRow("d", "t", row)), tasksRule("t"), latestRule("d")]
    s.orca(...rules, screenRule(handle, line))
    await s.tick()
    assert.deepEqual(s.sent(), [])
    assert.deepEqual(s.recorded().R, {}, "알리지 않은 dispatch 를 처리했다고 적으면 정말 끊겨도 알리지 않는다")
    s.orca(...rules, screenRule(handle, "❯ "))
    await s.tick()
    assert.equal(s.sent().length, 1)
    assert.match(s.sent()[0], /WORKER-LOST.* d stage=/s)
  })

test("프로세스가 끝났다는 열린 dispatch 는 화면을 읽지 못해도 끊긴 worker 로 알린다", async (t) => {
  const s = scene(t)
  s.orca(workersRule(lostRow("d", "t", { ...exited, agentTerminalHandle: "term_a" })), tasksRule("t"), latestRule("d"), refused("terminal"))
  await s.tick()
  assert.equal(s.sent().length, 1)
  assert.match(s.sent()[0], /d stage=liveness_exited/)
})

// Orca 는 화면을 그리지 못해도 성공으로 답한다. 지나간 출력은 바뀌지 않아 작업 중으로 읽으면 끊긴 worker 를 계속 알리지 않는다
for (const [name, row] of [
  ["닫힌 dispatch", { agentTerminalHandle: "term_a" }],
  ["프로세스가 끝났다는 열린 dispatch", { ...exited, agentTerminalHandle: "term_a" }],
] as const)
  for (const [place, screen] of [
    ["terminal 의 source 가 stream 인", { terminal: { tail: [BUSY], source: "stream" } }],
    ["source 가 screen-unavailable 인", { terminal: { tail: [ASKING] }, source: "screen-unavailable" }],
  ] as const)
    test(`${name} 의 화면 대신 ${place} 지나간 출력이 오면 작업 중으로 읽지 않고 끊긴 worker 로 한 번 알린다`, async (t) => {
      const s = scene(t)
      s.orca(workersRule(lostRow("d", "t", row)), tasksRule("t"), latestRule("d"), { args: ["terminal", "read", "term_a"], stdout: ok(screen) })
      await s.tick()
      await s.tick()
      assert.equal(s.sent().length, 1)
      assert.match(s.sent()[0], /WORKER-LOST.* d stage=/s)
      assert.match(s.recorded().R.d, /^lost /)
    })

for (const [name, tasks, latest] of [
  ["worker 목록에 없는 새 dispatch 가 같은 Task 를 이어받았으면", ["t"], "newer"],
  ["그 Run 의 Task 목록에 없는 dispatch 면", ["other"], "d"],
] as const)
  test(`${name} 옛 dispatch 를 끊긴 worker 로 알리지 않는다`, async (t) => {
    const s = scene(t)
    s.orca(workersRule(lostRow("d", "t")), tasksRule(...tasks), latestRule(latest))
    await s.tick()
    assert.deepEqual(s.sent(), [])
    assert.deepEqual(s.recorded().R, {})
  })

for (const command of ["worker-list", "task-list", "dispatch-show"])
  test(`처음 보는 Run 의 ${command} 조회가 실패하면 틱을 실패로 끝내고, 이미 끊긴 worker 를 다음 틱에 새 끊김으로 알리지 않는다`, async (t) => {
    const s = scene(t, null)
    const rules = [workersRule(lostRow("old", "t")), tasksRule("t"), latestRule("old")]
    s.orca(refused(command), ...rules)
    await assert.rejects(s.tick(), /Orca 가 답하지 않는다/)
    assert.equal(existsSync(s.file), false, "읽지 못한 틱을 첫 판정으로 적지 않는다")
    s.orca(...rules)
    await s.tick()
    assert.deepEqual(s.sent(), [])
    assert.match(s.recorded().R.old, /^history /)
  })

test("끊긴 worker 가 없던 첫 틱 뒤에 처음 끊긴 worker 를 이력으로 묻지 않고 알린다", async (t) => {
  const s = scene(t, null)
  s.orca(workersRule({ dispatchId: "d", taskId: "t", dispatchStatus: "running", workerState: "working" }), tasksRule("t"), latestRule("d"))
  await s.tick()
  assert.deepEqual(s.recorded(), { R: {} })
  s.orca(workersRule(lostRow("d", "t")), tasksRule("t"), latestRule("d"))
  await s.tick()
  assert.equal(s.sent().length, 1)
})

test("다른 Run 의 기록만 있으면 이 Run 의 이미 끊긴 worker 를 알리지 않고, 다른 Run 의 기록을 지우지 않는다", async (t) => {
  const s = scene(t, '{"OTHER":{"x":"lost 2026-11-01T00:00:00Z"}}')
  s.orca(workersRule(lostRow("d", "t")), tasksRule("t"), latestRule("d"))
  await s.tick()
  assert.deepEqual(s.sent(), [])
  assert.deepEqual(s.recorded().OTHER, { x: "lost 2026-11-01T00:00:00Z" })
  assert.match(s.recorded().R.d, /^history /)
})

for (const [name, command, dispatch, sent] of [
  ["첫 판정을", "task-list", {}, 0],
  ["일부러 끝낸 worker 를", "dispatch-show", { terminationReason: "operator_close" }, 0],
  ["알린 끊김을", "send", {}, 1],
] as const)
  test(`${name} 기록하지 못하면 조용히 넘어가지 않고 틱을 실패로 끝낸다`, async (t) => {
    const s = scene(t, name === "첫 판정을" ? null : '{"R":{}}')
    s.orca(workersRule(lostRow("d", "t")), tasksRule("t"), { args: ["dispatch-show"], stdout: ok({ dispatch: { id: "d", ...dispatch } }) })
    // 그 명령을 부른 때부터 기록 자리에 폴더가 있어 파일로 바꿔 쓰지 못한다
    const inner = process.env.ORCA!
    process.env.ORCA = fakeCommand(join(s.repo, "orca-then-block"), (args) => {
      if (args.includes(command)) {
        if (existsSync(s.file)) renameSync(s.file, `${s.file}.moved`)
        mkdirSync(s.file)
      }
      return currentRunner()([inner, ...args])
    })
    await assert.rejects(s.tick(), /끊김 기록 저장 실패/)
    assert.equal(s.sent().length, sent)
  })

test("워크트리를 모르는 끊긴 worker 의 알림에 루프 폴더의 프로세스를 끄라고 붙이지 않는다", async (t) => {
  const s = scene(t)
  process.env.PS = fakeCommandRules(s.repo, "ps", [{ stdout: "  77     1 node server.js\n" }]).path
  process.env.LSOF = fakeCommandRules(s.repo, "lsof", [{ stdout: `p77\nfcwd\nn${realpathSync(process.cwd())}\n` }]).path
  s.orca(workersRule(lostRow("d", "t")), tasksRule("t"), latestRule("d"))
  await s.tick()
  assert.equal(s.sent().length, 1)
  assert.doesNotMatch(s.sent()[0], /kill/)
})

test("worker-lost 핸들러를 부르지 못해도 나머지 끊긴 worker 의 이벤트를 내고, 이미 알린 틱을 실패로 끝내지 않는다", async (t) => {
  const s = scene(t)
  const errors = t.mock.method(console, "error", () => {})
  mkdirSync(join(s.repo, ".orch", "hooks"))
  writeFileSync(join(s.repo, ".orch", "hooks", "worker-lost.ts"), "")
  // 설정이 깨져 핸들러를 띄우기 전에 던진다
  writeFileSync(join(s.repo, ".orch", "config.json"), "{")
  const last = (id: string, task: string): FakeRule => ({ args: ["dispatch-show", task], stdout: ok({ dispatch: { id } }) })
  s.orca(workersRule(lostRow("d1", "t1"), lostRow("d2", "t2")), tasksRule("t1", "t2"), last("d1", "t1"), last("d2", "t2"))
  await s.tick()
  assert.equal(s.sent().length, 1)
  assert.equal(errors.mock.calls.filter((call) => /worker-lost 이벤트 실패/.test(String(call.arguments[0]))).length, 2)
})

for (const [name, broken] of [
  ["JSON 이 깨졌으면", '{"OTHER":{"x":"lost 2026-11-01T00:00:00Z"}'],
  ["비었으면", ""],
  ["객체가 아니면", "[]"],
] as const)
  test(`끊김 기록이 ${name} 새 끊김을 이력으로 묻지 않고 틱을 실패로 끝내며 파일을 덮지 않는다`, async (t) => {
    const s = scene(t, broken)
    s.orca(workersRule(lostRow("d", "t")), tasksRule("t"), latestRule("d"))
    for (let i = 0; i < 2; i++) await assert.rejects(s.tick(), /끊김 기록을 읽지 못했다: .*wait-important-lost\.json/)
    assert.deepEqual(s.sent(), [])
    assert.equal(readFileSync(s.file, "utf8"), broken)
    // 사람이 기록을 되돌리면 그때 끊겨 있던 worker 를 알린다
    writeFileSync(s.file, '{"R":{}}')
    await s.tick()
    assert.equal(s.sent().length, 1)
  })

test("끊김 기록이 있는데 읽지 못하면 없는 기록으로 보지 않고 틱을 실패로 끝낸다", async (t) => {
  const s = scene(t, null)
  // 폴더라서 읽기가 ENOENT 가 아닌 오류로 실패한다
  mkdirSync(s.file)
  s.orca(workersRule(lostRow("d", "t")), tasksRule("t"), latestRule("d"))
  await assert.rejects(s.tick(), /끊김 기록을 읽지 못했다: .*EISDIR/)
  assert.deepEqual(s.sent(), [])
})

test("알리는 사이에 끊김 기록이 깨지면 다른 Run 의 기록을 지우며 덮지 않는다", async (t) => {
  const s = scene(t)
  s.orca(workersRule(lostRow("d", "t")), tasksRule("t"), latestRule("d"))
  const inner = process.env.ORCA!
  process.env.ORCA = fakeCommand(join(s.repo, "orca-then-break"), (args) => {
    if (args.includes("send")) writeFileSync(s.file, '{"OTHER":')
    return currentRunner()([inner, ...args])
  })
  await assert.rejects(s.tick(), /끊김 기록 저장 실패/)
  assert.equal(readFileSync(s.file, "utf8"), '{"OTHER":')
})

test("상태를 옮기는 중이라 기록을 읽지 못하면 끊김 기록이 깨졌다고 하지 않고 옮기는 중이라고 알린다", async (t) => {
  const s = scene(t)
  // 진행 기록이 깨졌고 옮기던 폴더가 남아, 이어서 옮기지 못한다
  mkdirSync(join(s.repo, ".orch", "store-gate"))
  writeFileSync(join(s.repo, ".orch", "store-gate", "move.json"), "깨진 글")
  renameSync(join(s.repo, ".orch", "state"), join(s.repo, ".orch", "state.moving"))
  await assert.rejects(watchLost(s.repo, "R", "main", { ok: true, rows: [] }), (error: Error) => {
    assert.match(error.message, /^STATE-MOVING /)
    assert.doesNotMatch(error.message, /끊김 기록을 읽지 못했다/)
    return true
  })
})
