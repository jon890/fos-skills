// Codex 주간 상한 단계(codex-cap.ts)를 임시 저장소와 가짜 orca 로 본다. relaunch 는 가짜가 답한다. 실제 worker, Orca, 사용량 조회를 부르지 않는다.
// 커밋 안 된 변경이 남는지는 실제 relaunch 코드를 도는 worker/relaunch-worker.spec.ts 가 본다.
import assert from "node:assert/strict"
import { mkdirSync, mkdtempSync, realpathSync, rmSync } from "node:fs"
import { tmpdir } from "node:os"
import { basename, join } from "node:path"
import { test, type TestContext } from "node:test"
import { codexWeekly } from "../../../tests/fixtures/codex-cap.ts"
import { inProcess } from "../../../tests/helpers/in-process.ts"
import { linkedWorktree, repoGit } from "../../../tests/helpers/repo-git.ts"
import { recordLaunch } from "../../lib/launch/launched.ts"
import { holdRelaunch, relaunchHoldAt } from "../../lib/launch/relaunch-hold.ts"
import { writePause } from "../../lib/worker/pause.ts"
import type { RunOptions, RunResult, Runner } from "../../lib/proc.ts"
import { noteCapRefusal, sendToWorker, takeCapRefusals } from "../../worker/send-to-worker.ts"
import { moveRefusedCodex } from "./codex-cap-refused.ts"
import { enforceCodexCap, runningCommand } from "./codex-cap.ts"
import { initialState, type StepContext, type StepState } from "./context.ts"

type Json = Record<string, any>
const result = (code: number, stdout = ""): RunResult => ({ code, stdout, stderr: "", timedOut: false })
const ok = (value: unknown) => result(0, JSON.stringify({ ok: true, result: value }))

const WORKING = ["• 테스트를 고친다.", "• Working (12s • esc to interrupt)", "› Ask Codex to do anything"]
const running = (command: string) => ["• 검사를 돌린다.", `• Running ${command}`, "• Working (12s • esc to interrupt)", "› Ask Codex to do anything"]
const IDLE = ["• 준비됨을 보냈다.", "› Ask Codex to do anything"]
const NO_PROVIDER = "USAGE-LIMIT 한도: claude 주간 100%, 2026-12-30T00:00:00.000Z\nRELAUNCH-REFUSED 지금 띄울 수 있는 제공자가 없다. 위 한도 안내와 풀리는 시각을 사용자에게 알린다\n"

function world(t: TestContext, cap: Parameters<typeof codexWeekly>[1] = {}) {
  const root = realpathSync(mkdtempSync(join(tmpdir(), "codex-cap-step-")))
  t.after(() => rmSync(root, { recursive: true, force: true }))
  const repo = join(root, "repo")
  mkdirSync(join(repo, ".git"), { recursive: true })
  const env = {
    ORCA: "orca",
    ORCH_DIR: undefined,
    ORCH_MACHINE_DIR: join(root, "machine"),
    ORCH_MACHINE_CONFIG: join(root, "config.json"),
    HOME: root,
    ORCH_OUTPUT: undefined,
    ORCA_TERMINAL_HANDLE: undefined,
  }
  codexWeekly(env, cap)
  const w = {
    repo,
    env,
    rows: [] as Json[],
    screens: {} as Record<string, string[]>,
    previous: {} as Record<string, unknown>,
    // dispatch 마다 relaunch 가 낼 답. 없으면 <dispatch>_new 로 뜬다
    relaunches: {} as Record<string, RunResult>,
    relaunched: [] as string[][],
    calls: [] as string[],
    sent: [] as { to: string; subject: string; body: string }[],
    stopFails: false,
    output: "",
    worktree: (dispatch: string) => join(repo, "worktrees", dispatch),
    async add(dispatch: string, screen: string[], over: Json = {}): Promise<void> {
      linkedWorktree(repo, w.worktree(dispatch))
      w.screens[dispatch] = screen
      w.rows.push({
        dispatchId: dispatch,
        taskId: `task_${dispatch}`,
        dispatchStatus: "running",
        workerState: "working",
        agentTerminalHandle: `term_${dispatch}`,
        projection: { provider: { id: "codex" } },
        resource: { worktreeId: `ws::${w.worktree(dispatch)}`, ownershipState: "owned" },
        ...over,
      })
      await w.within(() =>
        recordLaunch(repo, {
          dispatch,
          task: `task_${dispatch}`,
          terminal: `term_${dispatch}`,
          worktree: w.worktree(dispatch),
          branch: dispatch,
          run: "run_a",
          spec: `/specs/${dispatch}.md`,
          agent: "codex",
        }),
      )
    },
    async within<T>(action: () => T | Promise<T>): Promise<T> {
      let got: { value: T } | undefined
      const done = await inProcess(
        async () => {
          got = { value: await action() }
          return 0
        },
        { env, cwd: repo, runner },
      )
      assert.equal(done.code, 0, done.stderr)
      assert.deepEqual(done.spawned, [], "가짜가 모르는 명령")
      w.output += done.stdout
      return got!.value
    },
    // 틱 하나. between 은 두 단계 사이에서 루프의 다른 단계가 하는 일이다
    async tick(between: (state: StepState) => Promise<unknown> | void = () => {}, primary: string | null = "run_a", prepare: (state: StepState) => void = () => {}): Promise<void> {
      await w.within(async () => {
        const runs = [{ run: "run_a", specsDir: null }]
        const ctx = { repo, runs, primary, previous: w.previous, lookup: { runs, rows: new Map([["run_a", { ok: true, rows: w.rows }]]) } } as unknown as StepContext
        const state = initialState()
        for (const [dispatch, screen] of Object.entries(w.screens)) state.tails.set(dispatch, screen)
        prepare(state)
        takeCapRefusals()
        Object.assign(state.errors, (await enforceCodexCap(ctx, state)).errors)
        await between(state)
        Object.assign(state.errors, (await moveRefusedCodex(ctx, state)).errors)
        w.previous = { ...w.previous, ...state.errors }
      })
    },
    notices: () => w.sent.filter((m) => m.to === "run:run_a").map((m) => `${m.subject}\n${m.body}`),
    kinds: () => w.sent.filter((m) => m.to === "run:run_a").map((m) => /CODEX-CAP-[A-Z]+/.exec(`${m.subject}\n${m.body}`)?.[0]),
    toWorker: () => w.sent.filter((m) => m.to.startsWith("dispatch:")),
  }
  function runner(argv: string[], opts: RunOptions, refuse: Runner): RunResult {
    const script = argv.findIndex((arg) => arg.endsWith("/relaunch-worker.ts"))
    if (script > 0) {
      const args = argv.slice(script + 1)
      const dispatch = args[args.indexOf("--dispatch") + 1]
      w.relaunched.push(args)
      const answer = w.relaunches[dispatch]
      if (answer) return answer
      const fresh = `${dispatch}_new`
      w.rows = w.rows.filter((row) => row.dispatchId !== dispatch)
      w.rows.push({
        dispatchId: fresh,
        dispatchStatus: "running",
        agentTerminalHandle: `term_${fresh}`,
        projection: { provider: { id: "claude" } },
        resource: { worktreeId: `ws::${w.worktree(dispatch)}`, ownershipState: "owned" },
      })
      return result(0, `LAUNCHED ${fresh}\nRELAUNCHED ${dispatch} ${fresh}\n`)
    }
    if (basename(argv[0]) !== "orca") return repoGit(refuse)(argv, opts)
    const args = argv.slice(1)
    const val = (name: string) => (args.includes(name) ? args[args.indexOf(name) + 1] : "")
    const name = args[0] === "orchestration" ? args[1] : `${args[0]} ${args[1]}`
    w.calls.push(`${name} ${val("--dispatch")}`.trim())
    const row = w.rows.find((one) => one.dispatchId === val("--dispatch"))
    if (name === "worker-show")
      return ok({
        dispatch: { id: val("--dispatch"), status: row?.dispatchStatus, runId: "run_a", taskId: row?.taskId },
        worker: { agentTerminalHandle: row?.agentTerminalHandle, worktreeId: row?.resource.worktreeId, startOptions: { agent: row?.projection.provider.id } },
      })
    if (name === "worker-stop") {
      if (w.stopFails) return result(1, JSON.stringify({ ok: false, error: { code: "x", message: "멈추지 못했다" } }))
      row!.dispatchStatus = "failed"
      return ok({ state: "stopped" })
    }
    if (name === "send") {
      w.sent.push({ to: val("--to"), subject: val("--subject"), body: val("--body") })
      return ok({ message: { id: `msg_${w.sent.length}` } })
    }
    if (name === "worker-list") return ok({ workers: w.rows, page: {} })
    if (name === "terminal read") return ok({ terminal: { tail: IDLE } })
    if (name === "run-current") return ok({ run: null })
    if (name === "check" || name === "inbox") return ok({ messages: [] })
    return refuse(argv, opts)
  }
  return w
}

test("상한에 이르면 일하는 Codex worker 를 다른 제공자로 이어 띄우고, 이어받은 일이라고 알린다", async (t) => {
  const w = world(t)
  await w.add("ctx_a", WORKING)
  await w.tick()
  const [args] = w.relaunched
  assert.deepEqual(args.slice(0, 4), ["--dispatch", "ctx_a", "--run", "run_a"])
  // 커밋 안 된 변경이 있어도 거절되지 않고 새 worker 가 이어받는다
  assert.ok(args.includes("--dirty-ack") && args.includes("--working-ack"))
  assert.ok(!args.includes("--limited"), "설정 상한을 제공자의 소진으로 적지 않는다")
  assert.deepEqual(w.kinds(), ["CODEX-CAP-REACHED", "CODEX-CAP-MOVED"])
  assert.equal(w.toWorker()[0]?.to, "dispatch:ctx_a_new")
  assert.match(w.toWorker()[0].body, /이 worker 가 이어받았다/)
  await w.tick()
  assert.equal(w.relaunched.length, 1, "다른 제공자로 뜬 worker 는 건드리지 않는다")
})

test("화면이 없는 worker 는 Orca 가 작업 중이라고 답할 때만 바꾼다", async (t) => {
  const w = world(t)
  await w.add("ctx_busy", [], { projection: { provider: { id: "codex" }, stage: { activity: "working" } } })
  await w.add("ctx_rest", [], { projection: { provider: { id: "codex" }, stage: { activity: "done" } } })
  w.screens = {}
  await w.tick()
  assert.deepEqual(
    w.relaunched.map((args) => args[1]),
    ["ctx_busy"],
  )
})

test("할 일을 마치고 쉬는 worker, 일시 중지한 worker, 사용자가 맡은 터미널, 다른 제공자의 worker 는 건드리지 않는다", async (t) => {
  const w = world(t)
  await w.add("ctx_idle", IDLE)
  await w.add("ctx_paused", WORKING)
  await w.add("ctx_user", WORKING, { resource: { worktreeId: `ws::${w.worktree("ctx_user")}`, ownershipState: "user_owned" } })
  await w.add("ctx_claude", WORKING, { projection: { provider: { id: "claude" } } })
  await w.within(() => writePause({ dispatch: "ctx_paused", run: "run_a", repo: w.repo, reason: "x", at: new Date().toISOString() }))
  await w.tick()
  assert.deepEqual([w.relaunched, w.toWorker(), w.calls.filter((c) => c.startsWith("worker-stop"))], [[], [], []])
})

test("명령을 실행하는 중이면 그 명령이 끝날 때까지만 기다리고, 다른 명령이 돌아도 바꾼다", async (t) => {
  const w = world(t)
  await w.add("ctx_a", running("npm test"))
  await w.tick()
  await w.tick()
  assert.deepEqual(w.relaunched, [])
  w.screens.ctx_a = running("git status")
  await w.tick()
  assert.equal(w.relaunched.length, 1)
})

test("같은 명령이 10분 넘게 돌면 끝나지 않았어도 바꾼다", async (t) => {
  t.mock.timers.enable({ apis: ["Date"], now: Date.now() })
  const w = world(t)
  await w.add("ctx_a", running("npm test"))
  await w.tick()
  t.mock.timers.tick(9 * 60_000)
  codexWeekly(w.env)
  await w.tick()
  assert.deepEqual(w.relaunched, [])
  t.mock.timers.tick(60_000)
  await w.tick()
  assert.equal(w.relaunched.length, 1)
})

test("Codex 화면에서 도는 명령만 읽고, 끝난 명령과 백그라운드 대기와 답을 기다리는 orch worker ask 는 기다리지 않는다", () => {
  assert.equal(runningCommand(running("npm test")), "• Running npm test")
  assert.equal(runningCommand(["• Ran npm test", "• Working (3s • esc to interrupt)"]), null)
  assert.equal(runningCommand(["• Running npm test", "• Waiting for background terminal (12s • esc to interrupt)"]), null)
  assert.equal(runningCommand(running("orch worker ask --body '어느 쪽인가'")), null)
  assert.equal(runningCommand(running("node bin/orch.ts worker ask --body x")), null)
})

test("대신 띄울 제공자가 없으면 워크트리를 남기고 멈춘 뒤 이유와 다시 띄울 명령을 알린다", async (t) => {
  const w = world(t)
  await w.add("ctx_a", WORKING)
  w.relaunches.ctx_a = result(3, NO_PROVIDER)
  await w.tick()
  assert.ok(w.calls.includes("worker-stop ctx_a"))
  assert.equal((await w.within(() => relaunchHoldAt(w.repo, w.worktree("ctx_a"))))?.dispatch, "ctx_a", "정리가 워크트리를 지우지 못하게 표시한다")
  const stopped = w.notices().find((text) => text.includes("CODEX-CAP-STOPPED")) ?? ""
  assert.match(stopped, /USAGE-LIMIT 한도: claude 주간 100%/)
  assert.match(stopped, /worker relaunch --dispatch ctx_a --dirty-ack/)
})

test("다른 실행이 그 worker 를 다시 띄우는 중이면 멈추지 않는다", async (t) => {
  const w = world(t)
  await w.add("ctx_a", WORKING)
  w.relaunches.ctx_a = result(3, "RELAUNCH-REFUSED 같은 dispatch 를 다시 띄우는 다른 실행(pid 12)이 돌고 있다\n")
  await w.tick()
  assert.ok(!w.calls.includes("worker-stop ctx_a"))
  assert.deepEqual(w.kinds(), ["CODEX-CAP-REACHED"])
})

test("바꾸지도 멈추지도 못하면 틱마다 다시 하되 알림은 한 번만 보낸다", async (t) => {
  const w = world(t)
  await w.add("ctx_a", WORKING)
  w.relaunches.ctx_a = result(3, NO_PROVIDER)
  w.stopFails = true
  await w.tick()
  await w.tick()
  assert.equal(w.relaunched.length, 2)
  assert.deepEqual(w.kinds(), ["CODEX-CAP-REACHED", "CODEX-CAP-FAIL"])
})

test("relaunch 가 옛 worker 를 끝낸 뒤 실패하면 다음 틱에 같은 relaunch 를 다시 부르고, 새로 뜨면 그만 부른다", async (t) => {
  const w = world(t)
  await w.add("ctx_a", WORKING)
  w.relaunches.ctx_a = result(1, "RELAUNCH-FAIL launch launch-worker 가 종료 코드 1 로 끝나 새 worker 를 띄우지 못했다 NEXT orch worker relaunch --dispatch ctx_a\n")
  await w.tick()
  // 실제 relaunch 는 dispatch 를 abandon 하고 보존 표시를 남긴다
  w.rows[0].dispatchStatus = "abandoned"
  await w.within(() => holdRelaunch(w.repo, { dispatch: "ctx_a", worktree: w.worktree("ctx_a"), spec: "/specs/ctx_a.md" }))
  w.relaunches.ctx_a = result(3, NO_PROVIDER)
  await w.tick()
  assert.equal(w.relaunched.length, 2)
  assert.ok(!w.calls.includes("worker-stop ctx_a"), "이미 끝난 worker 는 멈추지 않는다")
  delete w.relaunches.ctx_a
  await w.tick()
  assert.equal(w.relaunched.length, 3)
  await w.tick()
  assert.equal(w.relaunched.length, 3)
  assert.deepEqual(w.kinds(), ["CODEX-CAP-REACHED", "CODEX-CAP-FAIL", "CODEX-CAP-MOVED"])
})

for (const [label, change] of [
  ["사용량이 상한 아래로 내려와도", (w) => codexWeekly(w.env, { used: 5 })],
  ["상한 설정을 지워도", (w) => codexWeekly(w.env, { cap: null })],
  ["같은 워크트리에 다른 보존 표시가 있어도", (w) => holdRelaunch(w.repo, { dispatch: "a_other", worktree: w.worktree("ctx_a"), spec: "/specs/ctx_a.md" })],
] as [string, (w: ReturnType<typeof world>) => void][])
  test(`옛 worker 를 끝낸 뒤 실패한 일은 ${label} 다시 띄운다`, async (t) => {
    const w = world(t)
    await w.add("ctx_a", WORKING)
    w.relaunches.ctx_a = result(1, "RELAUNCH-FAIL launch 띄우지 못했다 NEXT x\n")
    await w.tick()
    w.rows[0].dispatchStatus = "abandoned"
    await w.within(() => {
      holdRelaunch(w.repo, { dispatch: "ctx_a", worktree: w.worktree("ctx_a"), spec: "/specs/ctx_a.md" })
      change(w)
    })
    delete w.relaunches.ctx_a
    await w.tick()
    assert.equal(w.relaunched.length, 2)
    assert.equal(w.kinds().at(-1), "CODEX-CAP-MOVED")
  })

test("실패한 띄우기가 새 dispatch 를 남겼으면 그 dispatch 로 이어서 다시 띄운다", async (t) => {
  const w = world(t)
  await w.add("ctx_a", WORKING)
  w.relaunches.ctx_a = result(1, "RELAUNCH-FAIL launch 띄우지 못했다 NEXT x\n")
  await w.tick()
  w.rows[0].dispatchStatus = "abandoned"
  await w.within(() => holdRelaunch(w.repo, { dispatch: "ctx_a", worktree: w.worktree("ctx_a"), spec: "/specs/ctx_a.md" }))
  w.relaunches.ctx_a = result(3, "RELAUNCH-REFUSED 같은 Task 에 더 새 dispatch ctx_b 가 있다. 그 dispatch 로 다시 부른다\n")
  w.relaunches.ctx_b = result(1, "RELAUNCH-FAIL launch 띄우지 못했다 NEXT x\n")
  await w.tick()
  await w.tick()
  assert.deepEqual(
    w.relaunched.map((args) => args[1]),
    ["ctx_a", "ctx_a", "ctx_b", "ctx_a", "ctx_b"],
  )
  assert.equal(w.kinds().filter((kind) => kind === "CODEX-CAP-FAIL").length, 1)
})

test("쉬는 Codex worker 에게 루프가 고칠 일을 보내면 보내지 않고 다른 제공자로 바꾼다", async (t) => {
  const w = world(t)
  await w.add("ctx_a", IDLE)
  let code = 0
  await w.tick(async () => {
    code = (await sendToWorker(["--dispatch", "ctx_a", "--run", "run_a", "--no-reply", "--body", "PR 의 체크가 실패했다"], { cwd: w.repo, timeoutMs: 60_000 })).code
  })
  assert.equal(code, 6)
  assert.equal(w.sent.filter((m) => m.to === "dispatch:ctx_a").length, 0, "Codex 를 깨우지 않는다")
  assert.deepEqual(
    w.relaunched.map((args) => args[1]),
    ["ctx_a"],
  )
})

test("쉬는 Codex worker 에게 머지를 알리다 거절되면 고칠 일이 없으므로 바꾸지 않는다", async (t) => {
  const w = world(t)
  await w.add("ctx_a", IDLE)
  await w.tick(() => sendToWorker(["--dispatch", "ctx_a", "--run", "run_a", "--no-reply", "--body", "머지됐다"], { cwd: w.repo, timeoutMs: 60_000, settled: true }))
  assert.deepEqual([w.relaunched, w.toWorker()], [[], []])
})

test("상한보다 10%p 아래에 오면 worker 를 두고 한 번만 알린다", async (t) => {
  const w = world(t, { used: 61 })
  await w.add("ctx_a", WORKING)
  await w.tick()
  await w.tick()
  assert.deepEqual(w.relaunched, [])
  assert.deepEqual(w.kinds(), ["CODEX-CAP-NEAR"])
})

test("한 번 상한에 이르렀으면 이번에 사용량을 읽지 못했어도 도는 worker 를 바꾼다", async (t) => {
  const w = world(t, { state: { error: "offline" } })
  await w.add("ctx_a", WORKING)
  await w.tick()
  assert.equal(w.relaunched.length, 1)
  assert.deepEqual(w.kinds(), ["CODEX-CAP-REACHED", "CODEX-CAP-MOVED"])
})

test("상한에 이른 적이 없고 사용량을 읽지 못하면 도는 worker 를 멈추지 않고 한 번 알린다", async (t) => {
  const w = world(t, { state: { error: "offline", reading: null } })
  await w.add("ctx_a", WORKING)
  await w.tick()
  await w.tick()
  assert.deepEqual(w.relaunched, [])
  assert.deepEqual(w.kinds(), ["CODEX-CAP-UNKNOWN"])
})

for (const [label, answer] of [
  ["Orca 조회가 실패해 거절되면", result(3, "RELAUNCH-REFUSED orca orchestration worker-show 를 읽지 못했다: offline\n")],
  ["옛 worker 가 끝났는지 확인하지 못하고 실패하면", result(1, "RELAUNCH-FAIL abandon 옛 dispatch 를 abandon 하지 못했다: offline. dispatch 상태 확인 못 함. 워크트리 보존 표시는 남겼다 NEXT x\n")],
  ["결과 줄 없이 실패하면", result(1, "NOT-MAIN 이 세션은 메인이 아니다\n")],
] as const)
  test(`relaunch 가 ${label} 다음 틱에 다시 하고, 세 틱 이어지면 worker 를 멈추고 알린다`, async (t) => {
    const w = world(t)
    await w.add("ctx_a", WORKING)
    w.relaunches.ctx_a = answer
    await w.tick()
    await w.tick()
    assert.ok(!w.calls.includes("worker-stop ctx_a"))
    await w.tick()
    assert.equal(w.relaunched.length, 3)
    assert.ok(w.calls.includes("worker-stop ctx_a"))
    assert.deepEqual(w.kinds(), ["CODEX-CAP-REACHED", "CODEX-CAP-FAIL", "CODEX-CAP-STOPPED"])
  })

test("잠깐 실패한 뒤 바뀌면 worker 를 멈추지 않는다", async (t) => {
  const w = world(t)
  await w.add("ctx_a", WORKING)
  w.relaunches.ctx_a = result(3, "RELAUNCH-REFUSED orca orchestration worker-show 를 읽지 못했다: offline\n")
  await w.tick()
  delete w.relaunches.ctx_a
  await w.tick()
  assert.ok(!w.calls.includes("worker-stop ctx_a"))
  assert.equal(w.kinds().at(-1), "CODEX-CAP-MOVED")
})

test("옛 worker 를 끝낸 뒤의 재시도도 횟수를 다하면 알리고 그만둔다", async (t) => {
  const w = world(t)
  await w.add("ctx_a", WORKING)
  w.relaunches.ctx_a = result(1, "RELAUNCH-FAIL launch 띄우지 못했다 NEXT x\n")
  await w.tick()
  w.rows[0].dispatchStatus = "abandoned"
  await w.within(() => holdRelaunch(w.repo, { dispatch: "ctx_a", worktree: w.worktree("ctx_a"), spec: "/specs/ctx_a.md" }))
  for (let n = 0; n < 15; n++) await w.tick()
  assert.equal(w.relaunched.length, 12)
  assert.ok(!w.calls.includes("worker-stop ctx_a"))
  assert.deepEqual(w.kinds(), ["CODEX-CAP-REACHED", "CODEX-CAP-FAIL", "CODEX-CAP-STOPPED"])
})

for (const [label, screen, prepare] of [
  ["명령이 끝나기를 기다리는", running("npm test"), () => {}],
  ["한도 화면에 멈춘", IDLE, (state) => state.limited.add("ctx_a")],
  ["일시 중지한", IDLE, () => writePause({ dispatch: "ctx_a", run: "run_a", repo: "/r", reason: "x", at: new Date().toISOString() })],
] as [string, string[], (state: StepState) => void][])
  test(`${label} worker 는 루프가 보낸 일이 거절돼도 바꾸지 않는다`, async (t) => {
    const w = world(t)
    await w.add("ctx_a", screen)
    await w.tick(() => void noteCapRefusal("ctx_a"), "run_a", prepare)
    assert.deepEqual(w.relaunched, [])
  })

test("메인 Run 이 없는 루프는 알림을 보낸 것으로 적지 않아 다른 루프가 알린다", async (t) => {
  const w = world(t)
  await w.tick(undefined, null)
  assert.deepEqual(w.kinds(), [])
  await w.tick()
  assert.deepEqual(w.kinds(), ["CODEX-CAP-REACHED"])
})

test("상한을 정하지 않은 컴퓨터에서는 아무것도 부르지 않고 결과도 바꾸지 않는다", async (t) => {
  const w = world(t, { cap: null, used: 99 })
  await w.add("ctx_a", WORKING)
  w.calls.length = 0
  await w.tick()
  assert.deepEqual([w.relaunched, w.calls, w.previous], [[], [], {}])
})
