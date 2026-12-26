// 이어 띄운 worker 의 같은 세션 확인(resume-twins.ts)을 임시 저장소와 가짜 orca, 가짜 ps 로 본다. 실제 터미널과 프로세스에는 닿지 않는다.
import assert from "node:assert/strict"
import { mkdirSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { basename, join } from "node:path"
import { test } from "node:test"
import type { TestContext } from "node:test"
import { inProcess } from "../../../tests/helpers/in-process.ts"
import { linkedWorktree, repoGit } from "../../../tests/helpers/repo-git.ts"
import { readLaunch, recordLaunch } from "../../lib/launch/launched.ts"
import type { Launch } from "../../lib/launch/launched-workers.schema.ts"
import type { RunOptions, RunResult, Runner } from "../../lib/proc.ts"
import { initialState } from "./context.ts"
import type { StepContext } from "./context.ts"
import { ENDING_WAIT_MS, settleResumeTwins, WATCH_MS } from "./resume-twins.ts"

type Json = Record<string, any>
const ok = (result: unknown): RunResult => ({ code: 0, stdout: JSON.stringify({ ok: true, result }), stderr: "", timedOut: false })
const failed = (message: string): RunResult => ({ code: 1, stdout: JSON.stringify({ ok: false, error: { code: "request_failed", message } }), stderr: "", timedOut: false })

// 옛 dispatch(ctx_old)를 ctx_kept 로 이어 띄웠고(term_kept), 후속 지시로 되살아난 ctx_twin 이 term_twin 에서 같은 세션을 도는 상태다
function world(t: TestContext) {
  const root = realpathSync(mkdtempSync(join(tmpdir(), "resume-twins-")))
  t.after(() => rmSync(root, { recursive: true, force: true }))
  const repo = join(root, "repo")
  mkdirSync(join(repo, ".git"), { recursive: true })
  const worktree = join(repo, "worktrees", "old")
  linkedWorktree(repo, worktree)
  const row = (dispatch: string, terminal: string, ownershipState: string): Json => ({
    dispatchId: dispatch,
    taskId: `task_${dispatch}`,
    dispatchStatus: "dispatched",
    workerState: "working",
    agentTerminalHandle: terminal,
    resource: { worktreeId: `ws::${worktree}`, ownershipState },
  })
  const terminal = (handle: string): Json => ({ handle, worktreePath: worktree, agentIdentity: "claude", connected: true })
  const w = {
    repo,
    worktree,
    rows: [row("ctx_kept", "term_kept", "external"), row("ctx_twin", "term_twin", "owned")],
    terminals: [terminal("term_kept"), terminal("term_twin")],
    followUpOf: "ctx_old" as string | null,
    ps: ["1 claude --model m --resume sess-1 ORCA_TERMINAL_HANDLE=term_kept SECRET=x", "2 claude --resume sess-1 ORCA_TERMINAL_HANDLE=term_twin SECRET=x"],
    fail: [] as string[],
    calls: [] as string[],
    sent: [] as { to: string; subject: string; body: string }[],
    output: "",
    closedSeen: false,
    // worker-stop 의 답. 실제 Orca 는 닫았으면 closed_agent_terminal, 이미 끝난 dispatch 면 alreadySettled 와 none 을 낸다
    stop: { state: "stopped", alreadySettled: false, processAction: "closed_agent_terminal" } as Json,
    // worker-show 가 답하는 터미널 자원
    twinResource: {} as Json,
    // worker-stop 바로 뒤에 루프가 죽은 것을 흉내 낸다
    dieAfterStop: false,
    // worker-stop 을 받은 순간의 상태 변화
    onStop: () => {},
    kept: (over: Partial<Launch["resumed"]> = {}): Launch => ({
      dispatch: "ctx_kept",
      task: "task_ctx_kept",
      terminal: "term_kept",
      worktree,
      branch: "feat/old",
      run: "run_a",
      spec: "/specs/old.md",
      resumed: { from: "ctx_old", session: "sess-1", at: new Date().toISOString(), ...over },
    }),
    async tick(before: () => void = () => {}): Promise<void> {
      w.calls.length = 0
      const done = await inProcess(
        async () => {
          before()
          const runs = [{ run: "run_a", specsDir: null }]
          const ctx = { repo, runs, primary: "run_a", previous: {}, lookup: { runs, rows: new Map([["run_a", { ok: true, rows: w.rows }]]) } } as unknown as StepContext
          assert.deepEqual(await settleResumeTwins(ctx, initialState()), {})
          w.closedSeen = !ctx.lookup.rows.has("run_a")
          return 0
        },
        { env: { ORCA: "orca", ORCH_DIR: undefined, ORCH_MACHINE_DIR: join(root, "machine"), HOME: root, ORCH_OUTPUT: undefined, ORCA_TERMINAL_HANDLE: undefined }, cwd: repo, runner },
      )
      assert.equal(done.code, 0, done.stderr)
      w.output += done.stdout + done.stderr
    },
    read: async (dispatch: string): Promise<Launch | null> => {
      let got: Launch | null = null
      await inProcess(
        () => {
          got = readLaunch(repo, dispatch)
          return 0
        },
        { env: { ORCH_DIR: undefined }, cwd: repo, runner },
      )
      return got
    },
    notices: () => w.sent.filter((m) => m.body.includes("ctx_kept") && !m.to.startsWith("dispatch:")),
    toWorker: () => w.sent.filter((m) => m.to === "dispatch:ctx_kept"),
    changes: () => w.calls.filter((name) => ["worker-stop", "worker-abandon", "task-update", "terminal close"].some((c) => name.startsWith(c))),
  }
  function runner(argv: string[], opts: RunOptions, refuse: Runner): RunResult {
    if (basename(argv[0]) === "ps") {
      w.calls.push("ps")
      return w.fail.includes("ps") ? { code: 1, stdout: "", stderr: "", timedOut: false } : { code: 0, stdout: `${w.ps.join("\n")}\n`, stderr: "", timedOut: false }
    }
    if (basename(argv[0]) !== "orca") return repoGit(refuse)(argv, opts)
    const args = argv.slice(1)
    const val = (name: string) => (args.includes(name) ? args[args.indexOf(name) + 1] : "")
    const name = args[0] === "orchestration" ? args[1] : `${args[0]} ${args[1]}`
    w.calls.push(`${name} ${val("--dispatch") || val("--id") || val("--terminal")}`.trim())
    if (name === "worker-stop") w.onStop()
    if (w.fail.includes(name)) return failed(`${name} 실패`)
    const found = w.rows.find((r) => r.dispatchId === val("--dispatch"))
    if (name === "terminal list") return ok({ terminals: w.terminals })
    if (name === "terminal read") return ok({ terminal: { tail: ["✻ Working… (12s · esc to interrupt)"] } })
    if (name === "worker-show") {
      const twin = found?.dispatchId === "ctx_twin"
      return ok({
        dispatch: { id: found?.dispatchId, status: found?.dispatchStatus, runId: "run_a", taskId: found?.taskId, followUpOf: twin ? w.followUpOf : null },
        worker: { agentTerminalHandle: found?.agentTerminalHandle, worktreeId: `ws::${worktree}`, state: found?.workerState },
        terminalResource: twin ? w.twinResource : null,
      })
    }
    if (name === "send") {
      w.sent.push({ to: val("--to"), subject: val("--subject"), body: val("--body") })
      return ok({ message: { id: `msg_${w.sent.length}` } })
    }
    if (name === "worker-stop") {
      if (!w.stop.alreadySettled && w.stop.processAction === "closed_agent_terminal") {
        Object.assign(found!, { dispatchStatus: "failed", workerState: "stopped" })
        w.terminals = w.terminals.filter((one) => one.handle !== found!.agentTerminalHandle)
      }
      if (w.dieAfterStop) throw new Error("루프가 죽었다")
      return ok(w.stop)
    }
    if (name === "task-update") return ok({})
    if (name === "run-current") return ok({ run: null })
    if (name === "check" || name === "inbox") return ok({ messages: [] })
    if (name === "worker-list") return ok({ workers: w.rows, page: {} })
    return refuse(argv, opts)
  }
  return w
}

test("이어 띄운 worker 가 없거나 오래됐으면 Orca 와 프로세스를 조회하지 않는다", async (t) => {
  const w = world(t)
  await w.tick()
  assert.deepEqual(w.calls, [])
  await w.tick(() => recordLaunch(w.repo, w.kept({ at: new Date(Date.now() - WATCH_MS - 1000).toISOString() })))
  assert.deepEqual(w.calls, [])
})

test("같은 워크트리에 다른 터미널이 없으면 터미널 목록만 한 번 읽는다", async (t) => {
  const w = world(t)
  w.terminals.pop()
  await w.tick(() => recordLaunch(w.repo, w.kept()))
  assert.deepEqual(w.calls, ["terminal list"])
})

test("늦게 되살아난 터미널은 닫고 Task 와 기록을 정리한 뒤, 받았던 지시서를 원래 Task 의 worker 에게 전한다", async (t) => {
  const w = world(t)
  await w.tick(() => {
    recordLaunch(w.repo, w.kept())
    recordLaunch(w.repo, { ...w.kept(), dispatch: "ctx_twin", terminal: "term_twin", spec: "/specs/next.md", resumed: undefined })
  })
  assert.deepEqual(w.changes(), ["worker-stop ctx_twin", "task-update task_ctx_twin"])
  assert.equal(await w.read("ctx_twin"), null)
  assert.equal(w.toWorker().length, 1, w.output)
  assert.match(w.toWorker()[0].body, /\/specs\/next\.md/)
  assert.deepEqual(w.notices(), [])
  assert.match(w.output, /RESUME-TWIN-CLOSED term_twin ctx_twin 남긴 쪽 term_kept ctx_kept/)
  assert.doesNotMatch(w.output, /SECRET/)
})

test("닫은 쪽의 지시서를 모르면 전하지 못했다고 메인에 알린다", async (t) => {
  const w = world(t)
  await w.tick(() => recordLaunch(w.repo, w.kept()))
  assert.deepEqual(w.changes(), ["worker-stop ctx_twin", "task-update task_ctx_twin"])
  assert.deepEqual(w.toWorker(), [])
  assert.equal(w.notices().length, 1)
  assert.match(w.notices()[0].body, /전하지 못했다/)
})

test("닫은 뒤 지시서 전달과 알림이 모두 실패하면 기록에 남겨 다음 틱에 전한다", async (t) => {
  const w = world(t)
  w.fail.push("send")
  await w.tick(() => {
    recordLaunch(w.repo, w.kept())
    recordLaunch(w.repo, { ...w.kept(), dispatch: "ctx_twin", terminal: "term_twin", spec: "/specs/next.md", resumed: undefined })
  })
  assert.equal(w.closedSeen, true, "뒤 단계가 worker 목록을 다시 읽는다")
  assert.deepEqual((await w.read("ctx_kept"))!.undelivered, [{ dispatch: "ctx_twin", task: "task_ctx_twin", terminal: "term_twin", spec: "/specs/next.md" }])
  w.fail.length = 0
  w.rows.pop()
  w.terminals.pop()
  await w.tick()
  assert.equal(w.toWorker().length, 1, w.output)
  assert.match(w.toWorker()[0].body, /\/specs\/next\.md/)
  assert.equal((await w.read("ctx_kept"))!.undelivered, undefined)
  await w.tick()
  assert.equal(w.toWorker().length, 1)
})

test("전할 지시가 남은 채 남긴 worker 도 끝나면 지시서 경로를 메인에 한 번 알린다", async (t) => {
  const w = world(t)
  w.rows = [{ ...w.rows[0], dispatchStatus: "completed", workerState: "succeeded" }]
  await w.tick(() => recordLaunch(w.repo, { ...w.kept(), undelivered: [{ dispatch: "ctx_twin", task: "task_ctx_twin", terminal: "term_twin", spec: "/specs/next.md" }] }))
  await w.tick()
  assert.deepEqual(w.toWorker(), [])
  assert.equal(w.notices().length, 1, w.output)
  assert.match(w.notices()[0].body, /이어받을 살아 있는 worker 가 없다.*\/specs\/next\.md/)
})

test("조회 실패를 알린 뒤에도 사용자가 연 터미널의 실제 중복은 새로 알린다", async (t) => {
  const w = world(t)
  w.rows.pop()
  w.fail.push("ps")
  await w.tick(() => recordLaunch(w.repo, w.kept()))
  w.fail.length = 0
  await w.tick()
  await w.tick()
  assert.equal(w.notices().length, 2, w.output)
  assert.match(w.notices()[1].body, /같은 세션이 term_twin 에서도 돌지만/)
})

const twinLaunch = (w: World): Launch => ({ ...w.kept(), dispatch: "ctx_twin", task: "task_ctx_twin", terminal: "term_twin", spec: "/specs/next.md", resumed: undefined })

test("터미널을 닫은 직후 루프가 죽으면 다음 틱이 Task 취소, 기록 정리와 지시 전달을 이어서 한다", async (t) => {
  const w = world(t)
  w.dieAfterStop = true
  await w.tick(() => {
    recordLaunch(w.repo, w.kept())
    recordLaunch(w.repo, twinLaunch(w))
  })
  assert.deepEqual(w.changes(), ["worker-stop ctx_twin"])
  w.dieAfterStop = false
  await w.tick()
  assert.deepEqual(w.changes(), ["task-update task_ctx_twin"], w.output)
  assert.equal(await w.read("ctx_twin"), null)
  assert.match(w.output, /RESUME-TWIN-CLOSED term_twin ctx_twin 남긴 쪽 term_kept ctx_kept/)
  assert.equal(w.toWorker().length, 1)
  assert.match(w.toWorker()[0].body, /\/specs\/next\.md/)
  await w.tick()
  assert.deepEqual([w.changes(), w.toWorker().length, w.notices()], [[], 1, []])
})

test("닫으려는 사이 후속이 스스로 끝났으면 닫았다고 남기지 않고 Task 결과와 기록을 그대로 둔다", async (t) => {
  const w = world(t)
  w.stop = { state: "succeeded", alreadySettled: true, processAction: "none" }
  await w.tick(() => {
    recordLaunch(w.repo, w.kept())
    recordLaunch(w.repo, twinLaunch(w))
  })
  assert.deepEqual(w.changes(), ["worker-stop ctx_twin"])
  assert.doesNotMatch(w.output, /RESUME-TWIN-CLOSED/)
  assert.equal((await w.read("ctx_twin"))!.spec, "/specs/next.md")
  assert.deepEqual(w.sent, [])
  assert.equal((await w.read("ctx_kept"))!.undelivered, undefined)
})

test("Orca 가 닫았다고 답하지 않으면 Task 를 취소하지 않고 지시서 경로와 함께 알린다", async (t) => {
  const w = world(t)
  w.stop = { state: "stopped", alreadySettled: false, processAction: "none" }
  await w.tick(() => {
    recordLaunch(w.repo, w.kept())
    recordLaunch(w.repo, twinLaunch(w))
  })
  assert.deepEqual(w.changes(), ["worker-stop ctx_twin"])
  assert.doesNotMatch(w.output, /RESUME-TWIN-CLOSED/)
  assert.equal(w.notices().length, 1)
  assert.match(w.notices()[0].body, /닫지 못했다.*\/specs\/next\.md/)
})

// worker-stop 도중에 루프가 죽어 worker 가 그 상태로 남았고 터미널은 이미 닫혔다. Orca 는 이 동안 dispatch 상태를 dispatched 로 둔다
function halfStopped(w: World, workerState: string): void {
  w.rows[1].workerState = workerState
  w.terminals = w.terminals.filter((one) => one.handle !== "term_twin")
  w.ps = w.ps.filter((line) => !line.includes("term_twin"))
}

const ending = (w: World): Launch => ({ ...w.kept(), undelivered: [{ dispatch: "ctx_twin", task: "task_ctx_twin", terminal: "term_twin", spec: "/specs/next.md", ending: "close" }] })

// 처음 모르는 상태로 본 시각을 한도보다 앞으로 옮긴다
const longAgo = (w: World) => {
  const now = readLaunch(w.repo, "ctx_kept")!
  recordLaunch(w.repo, { ...now, undelivered: now.undelivered!.map((entry) => ({ ...entry, since: new Date(Date.now() - ENDING_WAIT_MS - 1000).toISOString() })) })
}

for (const state of ["stopping", "stop_unknown"]) {
  test(`멈추다 끊긴 worker 가 ${state} 면 지시를 지우지 않고 기다렸다가, 끝난 것이 확인되면 전한다`, async (t) => {
    const w = world(t)
    halfStopped(w, state)
    await w.tick(() => {
      recordLaunch(w.repo, ending(w))
      recordLaunch(w.repo, twinLaunch(w))
    })
    await w.tick()
    assert.deepEqual([w.changes(), w.sent], [[], []], w.output)
    assert.equal((await w.read("ctx_kept"))!.undelivered?.[0].spec, "/specs/next.md")
    Object.assign(w.rows[1], { dispatchStatus: "failed", workerState: "stopped" })
    await w.tick()
    assert.deepEqual(w.changes(), ["task-update task_ctx_twin"], w.output)
    assert.equal(w.toWorker().length, 1)
    assert.match(w.toWorker()[0].body, /\/specs\/next\.md/)
    assert.equal((await w.read("ctx_kept"))!.undelivered, undefined)
  })

  test(`${state} 가 한도를 넘게 그대로면 메인에 한 번만 알리고, 지시는 계속 남겨 둔다`, async (t) => {
    const w = world(t)
    halfStopped(w, state)
    await w.tick(() => recordLaunch(w.repo, ending(w)))
    assert.deepEqual(w.sent, [])
    await w.tick(() => longAgo(w))
    await w.tick()
    assert.equal(w.notices().length, 1, w.output)
    assert.match(w.notices()[0].body, /끝났는지 확인하지 못했다.*\/specs\/next\.md/)
    assert.equal((await w.read("ctx_kept"))!.undelivered!.length, 1)
  })
}

test("멈추는 중에는 다시 멈추거나 알리지 않고, 다시 일하는 상태로 돌아오면 남긴 지시를 지운다", async (t) => {
  const w = world(t)
  w.rows[1].workerState = "stopping"
  await w.tick(() => recordLaunch(w.repo, ending(w)))
  assert.deepEqual([w.changes(), w.sent], [[], []])
  halfStopped(w, "ready")
  await w.tick()
  assert.deepEqual(w.sent, [])
  assert.equal((await w.read("ctx_kept"))!.undelivered, undefined)
})

test("멈춤 명령이 결과를 모른다고 끝나면 지시를 남기고 다음 틱에 다시 확인한다", async (t) => {
  const w = world(t)
  w.fail.push("worker-stop")
  w.onStop = () => halfStopped(w, "stop_unknown")
  await w.tick(() => {
    recordLaunch(w.repo, w.kept())
    recordLaunch(w.repo, twinLaunch(w))
  })
  assert.deepEqual(w.sent, [])
  assert.equal((await w.read("ctx_kept"))!.undelivered?.[0].spec, "/specs/next.md")
  Object.assign(w.rows[1], { dispatchStatus: "failed", workerState: "stopped" })
  await w.tick()
  assert.equal(w.toWorker().length, 1, w.output)
})

for (const [name, lost] of [
  ["worker 는 멈췄으면", false],
  ["상태도 읽지 못하면", true],
] as const)
  test(`멈춤 명령이 실패로 답했지만 ${name} 지시를 남겼다가, 다음 틱에 정리하고 전한다`, async (t) => {
    const w = world(t)
    w.fail.push("worker-stop")
    w.onStop = () => {
      halfStopped(w, "stopped")
      w.rows[1].dispatchStatus = "failed"
      if (lost) w.fail.push("worker-show")
    }
    await w.tick(() => {
      recordLaunch(w.repo, w.kept())
      recordLaunch(w.repo, twinLaunch(w))
    })
    if (lost) await w.tick()
    assert.deepEqual(w.sent, [], w.output)
    w.fail.length = 0
    await w.tick()
    assert.deepEqual(w.changes(), ["task-update task_ctx_twin"], w.output)
    assert.equal(w.toWorker().length, 1, w.output)
    assert.deepEqual(w.notices(), [])
    assert.equal(await w.read("ctx_twin"), null)
  })

test("끝내던 worker 의 상태를 한도를 넘게 읽지 못하면 메인에 한 번만 알린다", async (t) => {
  const w = world(t)
  halfStopped(w, "stopped")
  w.fail.push("worker-show")
  await w.tick(() => recordLaunch(w.repo, ending(w)))
  assert.deepEqual(w.sent, [])
  await w.tick(() => longAgo(w))
  await w.tick()
  assert.equal(w.notices().length, 1, w.output)
  assert.equal((await w.read("ctx_kept"))!.undelivered!.length, 1)
})

// 이어 띄우기가 후속 dispatch(ctx_twin)를 끝낸 뒤 죽어 옛 dispatch(ctx_old)의 기록에 지시가 남은 상태다
function interrupted(w: World): void {
  w.rows = [
    { ...w.rows[0], dispatchId: "ctx_old", dispatchStatus: "failed", workerState: "abandoned", taskId: "task_a" },
    { ...w.rows[1], dispatchStatus: "failed", workerState: "abandoned" },
  ]
}

const leftover = (w: World): Launch => ({
  ...w.kept(),
  dispatch: "ctx_old",
  task: "task_a",
  terminal: null,
  resumed: undefined,
  undelivered: [{ dispatch: "ctx_twin", task: "task_ctx_twin", terminal: "term_twin", spec: "/specs/next.md", ending: "keep" }],
})

test("이어 띄우기가 지시를 전하기 전에 죽었으면 같은 Task 의 살아 있는 worker 에게 전하고, 없으면 메인에 한 번 알린다", async (t) => {
  const w = world(t)
  interrupted(w)
  const heir = { ...w.rows[0], dispatchId: "ctx_kept", dispatchStatus: "dispatched", workerState: "working" }
  w.rows.push(heir)
  await w.tick(() => recordLaunch(w.repo, leftover(w)))
  assert.deepEqual(w.changes(), ["task-update task_ctx_twin"], w.output)
  assert.equal(w.toWorker().length, 1, w.output)
  assert.equal((await w.read("ctx_old"))!.undelivered, undefined)

  w.sent.length = 0
  w.rows.pop()
  await w.tick(() => recordLaunch(w.repo, leftover(w)))
  await w.tick()
  assert.equal(w.sent.length, 1, w.output)
  assert.match(w.sent[0].body, /이어받을 살아 있는 worker 가 없다.*\/specs\/next\.md/)
})

test("이어 띄우기가 아직 돌고 있으면 그 실행이 전할 지시를 루프가 먼저 전하지 않는다", async (t) => {
  const w = world(t)
  interrupted(w)
  const dir = join(w.repo, ".orch", "state", "resume", "ctx_old")
  mkdirSync(dir, { recursive: true })
  writeFileSync(join(dir, "lock"), JSON.stringify({ pid: process.pid, terminal: null }))
  await w.tick(() => recordLaunch(w.repo, leftover(w)))
  assert.deepEqual([w.calls, w.sent], [[], []])
  assert.equal((await w.read("ctx_old"))!.undelivered!.length, 1)
})

type World = ReturnType<typeof world>
const keeps: [string, (w: World) => void][] = [
  ["프로세스를 조회하지 못하면", (w) => w.fail.push("ps")],
  ["그 터미널의 dispatch 를 읽지 못하면", (w) => w.fail.push("worker-show")],
  ["옛 dispatch 의 후속이 아니면", (w) => (w.followUpOf = null)],
  ["Orca 가 연 터미널이 아니면", (w) => (w.rows[1].resource.ownershipState = "external")],
  ["dispatch 없이 사용자가 연 터미널이면", (w) => w.rows.pop()],
  ["이어 띄운 터미널이 그 세션을 도는지 모르면", (w) => w.ps.shift()],
  ["닫기가 실패하면", (w) => w.fail.push("worker-stop")],
  ["사용자가 열어 두기로 한 터미널이면", (w) => (w.twinResource = { ownershipState: "owned", releaseState: "retained", retainedReason: "user_requested" })],
]
for (const [name, prepare] of keeps)
  test(`${name} 닫지 않고 두 터미널과 고를 명령을 메인에 한 번만 알린다`, async (t) => {
    const w = world(t)
    prepare(w)
    await w.tick(() => recordLaunch(w.repo, w.kept()))
    await w.tick()
    assert.deepEqual(
      w.changes().filter((call) => call !== "worker-stop ctx_twin" || !w.fail.includes("worker-stop")),
      [],
    )
    assert.equal(w.notices().length, 1, w.output)
    const { body } = w.notices()[0]
    for (const handle of ["term_kept", "term_twin"]) assert.ok(body.includes(`orca terminal close --terminal ${handle}`), body)
    assert.equal((await w.read("ctx_kept"))!.resumed!.notified!.length, 1)
    assert.equal((await w.read("ctx_kept"))!.undelivered, undefined)
  })

const ignored: [string, (w: World) => void][] = [
  ["세션 id 가 다르면", (w) => ((w.ps[1] = "2 claude --resume sess-2 ORCA_TERMINAL_HANDLE=term_twin"), w.rows.pop())],
  ["워크트리가 다르면", (w) => ((w.terminals[1].worktreePath = "/elsewhere"), (w.rows[1].resource.worktreeId = "ws::/elsewhere"))],
]
for (const [name, prepare] of ignored)
  test(`${name} 닫지도 알리지도 않는다`, async (t) => {
    const w = world(t)
    prepare(w)
    await w.tick(() => recordLaunch(w.repo, w.kept()))
    assert.deepEqual([w.changes(), w.sent], [[], []])
  })

test("터미널 목록을 읽지 못한 틱은 건너뛰고 다음 틱에 다시 본다", async (t) => {
  const w = world(t)
  w.fail.push("terminal list")
  await w.tick(() => recordLaunch(w.repo, w.kept()))
  assert.deepEqual([w.changes(), w.sent], [[], []])
  assert.match(w.output, /RESUME-TWIN-FAIL ctx_kept/)
  w.fail.length = 0
  await w.tick()
  assert.ok(w.changes().includes("worker-stop ctx_twin"))
})
