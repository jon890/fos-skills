// 이어 띄운 worker 의 같은 세션 확인(resume-twins.ts)을 임시 저장소와 가짜 orca, 가짜 ps 로 본다. 실제 터미널과 프로세스에는 닿지 않는다.
import assert from "node:assert/strict"
import { mkdirSync, mkdtempSync, realpathSync, rmSync } from "node:fs"
import { tmpdir } from "node:os"
import { basename, join } from "node:path"
import { test } from "node:test"
import type { TestContext } from "node:test"
import { inProcess } from "../../../tests/helpers/in-process.ts"
import { linkedWorktree, repoGit } from "../../../tests/helpers/repo-git.ts"
import { readLaunch, recordLaunch } from "../../lib/launch/launched.ts"
import type { Launch } from "../../lib/launch/launched.ts"
import type { RunOptions, RunResult, Runner } from "../../lib/proc.ts"
import { initialState } from "./context.ts"
import type { StepContext } from "./context.ts"
import { settleResumeTwins, WATCH_MS } from "./resume-twins.ts"

type Json = Record<string, any>
const ok = (result: unknown): RunResult => ({ code: 0, stdout: JSON.stringify({ ok: true, result }), stderr: "", timedOut: false })
const failed = (message: string): RunResult => ({ code: 1, stdout: JSON.stringify({ ok: false, error: { code: "broken", message } }), stderr: "", timedOut: false })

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
    if (w.fail.includes(name)) return failed(`${name} 실패`)
    const found = w.rows.find((r) => r.dispatchId === val("--dispatch"))
    if (name === "terminal list") return ok({ terminals: w.terminals })
    if (name === "terminal read") return ok({ terminal: { tail: ["✻ Working… (12s · esc to interrupt)"] } })
    if (name === "worker-show") {
      const twin = found?.dispatchId === "ctx_twin"
      return ok({
        dispatch: { id: found?.dispatchId, status: found?.dispatchStatus, runId: "run_a", taskId: found?.taskId, followUpOf: twin ? w.followUpOf : null },
        worker: { agentTerminalHandle: found?.agentTerminalHandle, worktreeId: `ws::${worktree}` },
      })
    }
    if (name === "send") {
      w.sent.push({ to: val("--to"), subject: val("--subject"), body: val("--body") })
      return ok({ message: { id: `msg_${w.sent.length}` } })
    }
    if (name === "worker-stop" || name === "task-update") return ok({})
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
  assert.deepEqual((await w.read("ctx_kept"))!.resumed!.pending, [{ dispatch: "ctx_twin", spec: "/specs/next.md" }])
  w.fail.length = 0
  w.rows.pop()
  w.terminals.pop()
  await w.tick()
  assert.equal(w.toWorker().length, 1, w.output)
  assert.match(w.toWorker()[0].body, /\/specs\/next\.md/)
  assert.equal((await w.read("ctx_kept"))!.resumed!.pending, undefined)
  await w.tick()
  assert.equal(w.toWorker().length, 1)
})

test("전할 지시가 남은 채 남긴 worker 도 끝나면 지시서 경로를 메인에 한 번 알린다", async (t) => {
  const w = world(t)
  w.rows = [{ ...w.rows[0], dispatchStatus: "completed", workerState: "succeeded" }]
  await w.tick(() => recordLaunch(w.repo, w.kept({ pending: [{ dispatch: "ctx_twin", spec: "/specs/next.md" }] })))
  await w.tick()
  assert.deepEqual(w.toWorker(), [])
  assert.equal(w.notices().length, 1, w.output)
  assert.match(w.notices()[0].body, /남긴 worker 도 끝났다.*\/specs\/next\.md/)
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

type World = ReturnType<typeof world>
const keeps: [string, (w: World) => void][] = [
  ["프로세스를 조회하지 못하면", (w) => w.fail.push("ps")],
  ["그 터미널의 dispatch 를 읽지 못하면", (w) => w.fail.push("worker-show")],
  ["옛 dispatch 의 후속이 아니면", (w) => (w.followUpOf = null)],
  ["Orca 가 연 터미널이 아니면", (w) => (w.rows[1].resource.ownershipState = "external")],
  ["dispatch 없이 사용자가 연 터미널이면", (w) => w.rows.pop()],
  ["이어 띄운 터미널이 그 세션을 도는지 모르면", (w) => w.ps.shift()],
  ["닫기가 실패하면", (w) => w.fail.push("worker-stop")],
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
    assert.equal((await w.read("ctx_kept"))!.resumed!.pending, undefined)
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
