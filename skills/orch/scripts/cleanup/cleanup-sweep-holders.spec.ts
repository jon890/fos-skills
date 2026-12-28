// cleanup-sweep.ts 테스트 가운데 반납 뒤 빈 셸과 경로를 쥔 프로세스(--kill-holders)을 본다.
// 가짜 실행 파일, 상태와 공통 도우미는 fixtures/cleanup-sweep.ts 가 소유한다.

import assert from "node:assert/strict"
import { existsSync, mkdirSync, readFileSync, symlinkSync, writeFileSync } from "node:fs"
import { join } from "node:path"
import { describe, test } from "node:test"
import {
  branches,
  calls,
  deadTab,
  exists,
  freshGoneBranch,
  fx,
  git,
  gone,
  handedOver,
  has,
  HOOK,
  hook,
  idleShell,
  inWorld,
  lacks,
  mergedWorkerWithTerminal,
  revive,
  runSweep,
  squashMerge,
  sweepCalls,
  worktree,
  type Proc,
  type Row,
} from "../../tests/fixtures/cleanup-sweep.ts"
import { recordLaunch } from "../lib/launch/launched.ts"
import { withRun } from "../lib/proc.ts"
import { liveTerminals, terminalsAt } from "./steps/terminals.ts"

function releasedWorkerWithShell(name: string, child = false): string {
  const path = worktree(name)
  squashMerge(name, path)
  fx.workers = [{ dispatchId: "ctx_w", workerState: "succeeded", resource: { worktreeId: `x::${path}`, releaseState: "retained" } }]
  fx.spawnOnRelease = idleShell(path, "term_shell", child)
  return path
}

// 코디네이터가 끝난 worker 터미널을 닫자 Orca 가 그 탭에 빈 셸을 다시 열었다. 모든 Run 범위는 읽지 못한다.
function reopenedShell(name: string, opts: { child?: boolean; agent?: string; scope?: string } = {}): string {
  const path = worktree(name)
  squashMerge(name, path)
  fx.workers = [{ dispatchId: "ctx_w", workerState: "succeeded", dispatchStatus: "completed", agentTerminalHandle: "term_gone", resource: { worktreeId: `x::${path}` } }]
  const shell = idleShell(path)
  fx.terminals = [{ handle: "term_shell", worktreePath: path, ...(opts.agent ? { agentIdentity: opts.agent } : {}) }]
  fx.processes = [...shell.processes, ...(opts.child ? [{ pid: 502, ppid: 501, cwd: path, command: "sleep 100" }] : [])]
  fx.scope = opts.scope ?? "bound"
  return path
}

// 지금 Run 에는 worker 행이 없고 띄우기 기록만 남은 머지된 워크트리
function launchedByOld(name: string): string {
  const path = worktree(name)
  squashMerge(name, path)
  inWorld(() => recordLaunch(fx.repo, { dispatch: "ctx_old", branch: name, worktree: path, run: "old", terminal: null }))
  fx.runs = { current: [] }
  return path
}

describe("Orca 가 worker 반납 뒤 띄운 빈 셸", () => {
  test("반납 뒤 남은 빈 셸 터미널을 닫고 worktree 를 지운다", async () => {
    const path = releasedWorkerWithShell("feat-o")
    // 삭제 직전 새 Run 도 확인할 수 있도록 실제 Orca 처럼 Run 목록을 제공한다.
    fx.runs = { run_x: fx.workers }
    const out = await runSweep(["--run", "run_x", "--apply"])
    gone(path, out)
    assert.ok(!branches().has("feat-o"))
    has(calls(), "orca terminal close --terminal term_shell")
  })

  test("프로세스가 빠지기를 기다리는 사이 사용자가 넘겨받았으면 빈 셸 터미널을 닫지 않고 남긴다", async () => {
    const path = releasedWorkerWithShell("feat-taken")
    fx.runs = { run_x: fx.workers }
    // 반납하고 셸이 뜬 뒤 그 터미널을 사용자가 쓰기 시작한다
    let released = false
    fx.answers.set(join(fx.bin, "orca"), (args) => {
      const file = join(fx.tmp, "state.json")
      if (args[1] === "worker-list" && released) {
        const state = JSON.parse(readFileSync(file, "utf8"))
        state.runs.run_x[0].agentTerminalHandle = "term_shell"
        state.runs.run_x[0].resource = { worktreeId: `x::${path}`, terminalHandle: "term_shell", ownershipState: "user_owned" }
        writeFileSync(file, JSON.stringify(state))
      }
      if (args[1] === "worker-release") released = true
      return null
    })
    const out = await runSweep(["--run", "run_x", "--apply"])
    has(out, `남김: 사용자 보유 터미널 (${path})`)
    exists(path, out)
    lacks(calls(), "terminal close")
  })

  for (const [name, lingers] of [
    ["첫 셸이 끝나 쓰는 프로세스가 없어져도 지우지", false],
    ["첫 셸의 프로세스가 남아 있으면 --kill-holders 로 끄지도 지우지도", true],
  ] as const)
    test(`빈 셸을 닫는 동안 뒤 탭의 셸이 다시 열렸으면 ${name} 않고 이유를 적는다`, async () => {
      const path = releasedWorkerWithShell("feat-revived")
      fx.runs = { run_x: fx.workers }
      fx.spawnOnRelease = null
      const processes = idleShell(path, "term_shell").processes.map((one) => (lingers ? { ...one, terminal: undefined } : one))
      const file = join(fx.tmp, "state.json")
      // 반납하면 Orca 가 빈 셸과 끝난 탭을 남긴다. 셸을 닫는 동안 그 탭에서 다른 폴더의 셸이 다시 열린다
      fx.answers.set(join(fx.bin, "orca"), (args) => {
        const state = JSON.parse(readFileSync(file, "utf8"))
        if (args[1] === "worker-release") Object.assign(state, { terminals: [{ handle: "term_shell", worktreePath: path }, deadTab(path)], processes })
        else if (args[1] === "close") revive(state)
        else return null
        writeFileSync(file, JSON.stringify(state))
        return null
      })
      const out = await runSweep(["--run", "run_x", "--kill-holders", "--apply"])
      exists(path, out)
      has(out, `남김 ${path}: 확인하는 사이 끝난 탭에서 셸이 다시 열렸다(터미널 term_dead)`)
      assert.deepEqual(
        sweepCalls("terminal close").map((call) => /--terminal (\S+)/.exec(call)?.[1]),
        ["term_shell"],
      )
      assert.deepEqual(killCalls(), [])
    })

  test("전체 worker 목록은 함께 쓰되 삭제 후보마다 끝난 Run 의 소유를 새로 읽는다", async () => {
    const paths = ["feat-once-a", "feat-once-b"].map((name) => {
      const path = worktree(name)
      squashMerge(name, path, false)
      return path
    })
    fx.terminals = paths.map((path, index) => ({ handle: `term_once_${index}`, worktreePath: path }))
    fx.runs = {
      run_x: [],
      run_finished: paths.map((path, index) => ({
        runId: "run_finished",
        dispatchId: `ctx_once_${index}`,
        dispatchStatus: "completed",
        workerState: "succeeded",
        terminalState: "released",
        agentTerminalHandle: `term_once_${index}`,
        resource: { terminalHandle: `term_once_${index}`, ownershipState: "owned", worktreeId: `x::${path}` },
      })),
    }
    const out = await runSweep(["--run", "run_finished", "--apply"])
    for (const path of paths) gone(path, out)
    assert.equal(sweepCalls("worker-list").filter((line) => line.includes("--run run_finished")).length, 1 + paths.length, calls())
    for (let index = 0; index < paths.length; index++) has(calls(), `terminal close --terminal term_once_${index}`)
  })

  test("자식이 도는 셸은 닫지 않는다", async () => {
    const path = releasedWorkerWithShell("feat-p", true)
    const out = await runSweep(["--run", "run_x", "--apply"])
    exists(path, out)
    lacks(calls(), "terminal close")
    has(out, "다음 실행에서 다시 시도")
  })

  test("다른 프로세스는 빈 셸로 보지 않는다", async () => {
    const path = worktree("feat-q")
    squashMerge("feat-q", path)
    fx.terminals = [{ handle: "term_q", worktreePath: path }]
    fx.processes = [{ pid: 601, ppid: 1, cwd: path, command: "node server.js" }]
    const out = await runSweep(["--apply"])
    exists(path, out)
    assert.equal(sweepCalls("terminal close").length, 1, calls())
    has(out, "다음 실행에서 다시 시도")
  })

  test("Orca 터미널 없는 빈 셸은 그대로 둔다", async () => {
    const path = worktree("feat-r")
    squashMerge("feat-r", path)
    fx.processes = idleShell(path).processes
    const out = await runSweep(["--apply"])
    exists(path, out)
    lacks(calls(), "terminal close")
  })

  test("다시 열린 빈 셸도 모든 Run 을 읽지 못하면 남긴다", async () => {
    const path = reopenedShell("feat-s1")
    const out = await runSweep(["--run", "run_x", "--apply"])
    exists(path, out)
    has(out, "터미널 소유 상태 조회 실패")
    lacks(calls(), "terminal close")
  })

  test("자식 프로세스가 있는 다시 열린 셸은 건너뛴다", async () => {
    const path = reopenedShell("feat-s2", { child: true })
    const out = await runSweep(["--run", "run_x", "--apply"])
    exists(path, out)
    has(out, "터미널 소유 상태 조회 실패")
    lacks(calls(), "terminal close")
  })

  test("에이전트가 있거나 다른 Run 의 터미널은 건너뛴다", async () => {
    const path = reopenedShell("feat-s3", { agent: "claude" })
    const out = await runSweep(["--run", "run_x", "--apply"])
    exists(path, out)
    lacks(calls(), "terminal close")
    const other = reopenedShell("feat-s4", { scope: "all" })
    fx.allWorkers = [{ runId: "run_other", dispatchId: "ctx_o", agentTerminalHandle: "term_shell" }]
    const again = await runSweep(["--run", "run_x", "--apply"])
    exists(other, again)
    has(again, "다른 Run 의 worker 터미널 term_shell")
    lacks(calls(), "terminal close")
  })

  for (const [what, make, scope] of [["끝난 Run 이 띄운 워크트리", () => launchedByOld("feat-s7"), ["--run", "current"]]] as const) {
    test(`${what}에 정리하는 사이 열린 빈 셸은 닫지 않고 남긴다`, async () => {
      const path = make()
      // 저장소 핸들러는 열린 터미널이 없는 것을 확인한 뒤 불린다. 그때 사용자가 셸을 연다
      hook("before-cleanup", 0)
      const file = join(fx.tmp, "state.json")
      fx.answers.set(join(fx.bin, "lsof"), () => {
        if (!existsSync(fx.hookLog)) return null
        const state = JSON.parse(readFileSync(file, "utf8"))
        writeFileSync(file, JSON.stringify({ ...state, terminals: [{ handle: "term_shell", worktreePath: path }], processes: idleShell(path).processes }))
        return null
      })
      const out = await runSweep([...scope, "--apply"])
      exists(path, out)
      has(out, "다음 실행에서 다시 시도")
      lacks(calls(), "terminal close")
    })
  }

  test("--apply 가 없으면 다시 열린 셸을 닫지 않는다", async () => {
    const path = reopenedShell("feat-s5")
    const out = await runSweep(["--run", "run_x"])
    exists(path, out)
    has(out, "터미널 소유 상태 조회 실패")
    lacks(calls(), "terminal close")
  })
})

function finishedWorkerWithHolders(name: string, state = "succeeded"): string {
  const path = worktree(name)
  squashMerge(name, path)
  fx.workers = [{ dispatchId: "ctx_k", workerState: state, agentTerminalHandle: "term_gone", resource: { worktreeId: `x::${path}`, releaseState: "released" } }]
  mkdirSync(join(path, "sub"))
  fx.processes = [
    { pid: 900_000_701, ppid: 1, cwd: path, command: "claude --resume" },
    { pid: 900_000_702, ppid: 1, cwd: join(path, "sub"), command: "-/bin/zsh -l", ignores: ["TERM"] },
    { pid: 900_000_703, ppid: 1, cwd: path, command: "node plugin.js" },
    { pid: 900_000_709, ppid: 1, cwd: `${path}-other`, command: "-/bin/zsh -l" },
  ]
  return path
}

function killCalls(): string[] {
  return calls()
    .split("\n")
    .filter((line) => line.startsWith("kill "))
}

function remainingPids(): Set<unknown> {
  const st = JSON.parse(readFileSync(join(fx.tmp, "state.json"), "utf8")) as { processes: Proc[] }
  return new Set(st.processes.map((q) => q.pid))
}

describe("worker 가 끝난 뒤에도 경로를 쥔 프로세스 (--kill-holders)", () => {
  test("끝난 worker 의 프로세스를 끄고 worktree 를 지운다", async () => {
    const path = finishedWorkerWithHolders("feat-k1")
    const out = await runSweep(["--run", "run_x", "--kill-holders", "--apply"])
    gone(path, out)
    assert.ok(!branches().has("feat-k1"))
    // TERM 을 무시한 로그인 셸에만 HUP 을 보낸다. 이름이 비슷한 다른 경로의 셸은 건드리지 않는다
    assert.deepEqual(killCalls(), ["kill -TERM 900000701 900000702 900000703", "kill -HUP 900000702"])
    assert.deepEqual(remainingPids(), new Set([900_000_709]))
  })

  test("TERM 과 HUP 을 무시하면 KILL 까지 보낸다", async () => {
    const path = finishedWorkerWithHolders("feat-k2")
    fx.processes[0].ignores = ["TERM", "HUP"]
    const out = await runSweep(["--run", "run_x", "--kill-holders", "--apply"])
    gone(path, out)
    assert.deepEqual(killCalls(), ["kill -TERM 900000701 900000702 900000703", "kill -HUP 900000701 900000702", "kill -KILL 900000701"])
  })

  test("터미널이 많아 기본 목록에서 잘려도 그 경로의 터미널을 찾아 닫고, 셸을 바로 끄지 않는다", async () => {
    const path = worktree("feat-k9")
    squashMerge("feat-k9", path)
    const resource = { worktreeId: `x::${path}`, terminalHandle: "term_z", ownershipState: "owned", releaseState: "retained" }
    fx.workers = [{ dispatchId: "ctx_k", workerState: "succeeded", dispatchStatus: "completed", agentTerminalHandle: "term_z", resource }]
    fx.terminals = [
      { handle: "other", worktreePath: "/other" },
      { handle: "term_z", worktreePath: path, agentIdentity: "claude" },
    ]
    fx.processes = [
      { pid: 900_000_800, ppid: 1, cwd: "/", command: "/Applications/Orca.app/Contents/MacOS/Orca" },
      { pid: 900_000_803, ppid: 900_000_800, cwd: path, command: "-/bin/zsh -l", terminal: "term_z" },
    ]
    // --limit 을 주지 않으면 첫 하나만 내는 Orca
    fx.answers.set(join(fx.bin, "orca"), ((args: string[]) => {
      if (args[0] !== "terminal" || args[1] !== "list" || args.includes("--limit")) return null
      const { terminals } = JSON.parse(readFileSync(join(fx.tmp, "state.json"), "utf8")) as { terminals: unknown[] }
      return { code: 0, stdout: JSON.stringify({ ok: true, result: { terminals: terminals.slice(0, 1), truncated: terminals.length > 1 } }), stderr: "", timedOut: false }
    }) as never)
    const out = await runSweep(["--run", "run_x", "--kill-holders", "--apply"])
    has(calls(), "orca terminal close --terminal term_z")
    assert.deepEqual(killCalls(), [], out)
    gone(path, out)
  })

  test("터미널 목록이 잘렸거나 응답이 실패거나 목록이 없으면 읽지 못한 것이다", () => {
    const answer = (body: object) => withRun(() => ({ code: 0, stdout: JSON.stringify(body), stderr: "", timedOut: false }), liveTerminals)
    assert.deepEqual(answer({ ok: true, result: { terminals: [{ handle: "t" }] } }), [{ handle: "t" }])
    assert.equal(answer({ ok: true, result: { terminals: [{ handle: "t" }], truncated: true } }), null)
    assert.equal(answer({ ok: false, result: { terminals: [] } }), null)
    assert.equal(answer({ ok: true, result: {} }), null)
  })

  test("다른 폴더의 창을 품은 tmux 서버는 끄지 않고, 창이 모두 그 경로에 있으면 끈다", async () => {
    const path = finishedWorkerWithHolders("feat-k10")
    const server = { pid: 900_000_900, ppid: 1, cwd: path, command: "tmux new -s work" }
    const mine = { pid: 900_000_901, ppid: 900_000_900, cwd: path, command: "-zsh" }
    fx.processes = [server, mine, { pid: 900_000_902, ppid: 900_000_900, cwd: "/other-repo", command: "-zsh" }, { pid: 900_000_903, ppid: 900_000_902, cwd: "/other-repo", command: "claude" }]
    const out = await runSweep(["--run", "run_x", "--kill-holders", "--apply"])
    exists(path, out)
    assert.ok(remainingPids().has(900_000_900) && remainingPids().has(900_000_903), out)
    fx.processes = [server, mine]
    const again = await runSweep(["--run", "run_x", "--kill-holders", "--apply"])
    gone(path, again)
  })

  test("Orca 가 띄운 프로세스만 끈다", async () => {
    const path = finishedWorkerWithHolders("feat-k7")
    const helper = "/Applications/Orca.app/Contents/Frameworks/Orca Helper.app/Contents/MacOS/Orca Helper"
    fx.processes = [
      // Orca 터미널: Orca Helper → login → 로그인 셸 → claude
      { pid: 900_000_800, ppid: 1, cwd: "/", command: "/Applications/Orca.app/Contents/MacOS/Orca" },
      { pid: 900_000_801, ppid: 900_000_800, cwd: "/", command: helper },
      { pid: 900_000_802, ppid: 900_000_801, cwd: "/", command: "/usr/bin/login -fpl user /bin/zsh" },
      { pid: 900_000_803, ppid: 900_000_802, cwd: path, command: "-/bin/zsh -l" },
      { pid: 900_000_804, ppid: 900_000_803, cwd: path, command: "claude" },
      // iTerm 에서 그 폴더로 들어간 사용자 셸과, 편집기가 띄운 language server
      { pid: 900_000_810, ppid: 1, cwd: "/", command: "/Applications/iTerm.app/Contents/MacOS/iTerm2" },
      { pid: 900_000_811, ppid: 900_000_810, cwd: "/", command: "/usr/bin/login -fpl user /bin/zsh" },
      { pid: 900_000_812, ppid: 900_000_811, cwd: path, command: "-/bin/zsh -l" },
      { pid: 900_000_820, ppid: 1, cwd: "/", command: "/Applications/Code.app/Contents/MacOS/Code" },
      { pid: 900_000_821, ppid: 900_000_820, cwd: path, command: "node tsserver.js" },
    ]
    const out = await runSweep(["--run", "run_x", "--kill-holders", "--apply"])
    exists(path, out)
    assert.deepEqual(killCalls(), ["kill -TERM 900000803 900000804"])
    has(out, "Orca 밖에서 띄웠거나")
    const left = remainingPids()
    assert.ok(left.has(900_000_812) && left.has(900_000_821), `900000812 와 900000821 이 남아야 한다: ${[...left].join(", ")}`)
  })

  test("이 명령 자신과 안쪽 워크트리를 쓰는 프로세스는 끄지 않는다", async () => {
    const path = worktree("feat-k8")
    writeFileSync(join(path, ".gitignore"), "nested/\n")
    git("-C", path, "add", "-A")
    git("-C", path, "commit", "-q", "-m", "ignore nested")
    git("-C", path, "push", "-q")
    squashMerge("feat-k8", path)
    git("-C", fx.repo, "worktree", "add", "-q", "-b", "other-k8", join(path, "nested"), "origin/main")
    fx.workers = [{ dispatchId: "ctx_k", workerState: "succeeded", agentTerminalHandle: "term_gone", resource: { worktreeId: `x::${path}`, releaseState: "released" } }]
    fx.processes = [
      { pid: "SWEEP", ppid: 1, cwd: path, command: "node cleanup-sweep.ts" },
      { pid: 900_000_851, ppid: 1, cwd: join(path, "nested"), command: "claude" },
      { pid: 900_000_852, ppid: 1, cwd: path, command: "node plugin.js" },
      { pid: 900_000_853, ppid: 1, cwd: path, command: "tmux new -s nested" },
      { pid: 900_000_854, ppid: 900_000_853, cwd: join(path, "nested"), command: "-zsh" },
    ]
    const out = await runSweep(["--run", "run_x", "--kill-holders", "--apply"])
    exists(path, out)
    assert.deepEqual(killCalls(), ["kill -TERM 900000852"], "안쪽 워크트리의 창을 품은 tmux 서버도 끄지 않는다")
    assert.ok(remainingPids().has(900_000_851))
    has(out, "다음 실행에서 다시 시도")
  })

  test("OMC session-end hook 만 남으면 remove-worktree 에 넘긴다", async () => {
    // 건너뛰지 않고 remove-worktree.ts 에 넘긴다. 그 명령이 hook 이 끝날 때까지 기다린다
    const path = worktree("feat-h1")
    squashMerge("feat-h1", path)
    fx.processes = [{ pid: 861, ppid: 1, cwd: path, command: HOOK }]
    fx.env.ORCH_HOOK_WAIT = "0"
    const out = await runSweep(["--apply"])
    exists(path, out)
    has(out, "OMC session-end hook 861 은 끄지 않는다")
    has(out, "session-end hook 861 는 스스로 끝난다")
    lacks(out, "다음 실행에서 다시 시도")
  })

  test("--kill-holders 도 session-end hook 은 끄지 않는다", async () => {
    const path = finishedWorkerWithHolders("feat-h2")
    fx.processes.push({ pid: 862, ppid: 1, cwd: path, command: HOOK })
    fx.env.ORCH_HOOK_WAIT = "0"
    const out = await runSweep(["--run", "run_x", "--kill-holders", "--apply"])
    exists(path, out)
    assert.ok(
      killCalls().every((line) => !line.includes("862")),
      killCalls().join("\n"),
    )
    assert.ok(remainingPids().has(862))
  })

  test("옵션이 없으면 끄지 않는다", async () => {
    const path = finishedWorkerWithHolders("feat-k3")
    const out = await runSweep(["--run", "run_x", "--apply"])
    exists(path, out)
    assert.deepEqual(killCalls(), [])
    has(out, "다음 실행에서 다시 시도")
  })

  test("끝난 dispatch 를 모르면 끄지 않는다", async () => {
    const path = finishedWorkerWithHolders("feat-k4")
    const out = await runSweep(["--kill-holders", "--apply"])
    exists(path, out)
    has(out, "그 경로의 dispatch 를 모른다")
    // 반납되지 않은 채 끊긴 dispatch 는 끝났는지 몰라 끄지 않는다
    fx.workers[0].dispatchStatus = "dispatched"
    fx.workers[0].workerState = "abandoned"
    fx.workers[0].resource = { worktreeId: (fx.workers[0].resource as Row).worktreeId }
    const again = await runSweep(["--run", "run_x", "--kill-holders", "--apply"])
    exists(path, again)
    has(again, "끝나지 않은 dispatch ctx_k")
    assert.deepEqual(killCalls(), [])
  })

  test("failed 나 반납된 dispatch 는 끝난 것으로 보고 끈다", async () => {
    for (const state of ["failed", "abandoned"]) {
      const path = finishedWorkerWithHolders(`feat-k4-${state}`)
      fx.workers[0].workerState = state
      const out = await runSweep(["--run", "run_x", "--kill-holders", "--apply"])
      has(out, "TERM 를 보낸다")
      gone(path, out)
    }
  })

  test("그 경로에 Orca 터미널이 남아 있으면 끄지 않는다", async () => {
    const path = finishedWorkerWithHolders("feat-k5")
    // 닫기 명령이 성공을 돌려줘도 터미널이 남은 경우를 흉내 낸다
    fx.terminals = [{ handle: "term_stuck", worktreePath: path }]
    fx.closeNoop = true
    const out = await runSweep(["--run", "run_x", "--kill-holders", "--apply"])
    exists(path, out)
    has(out, "Orca 터미널이 남아 있거나")
    assert.deepEqual(killCalls(), [])
  })

  test("PR 이 MERGED 인지 모르는 채 머지로 판정한 워크트리의 프로세스는 끄지 않는다", async () => {
    // 막 만든 브랜치도 커밋이 없고 upstream 이 사라지면 머지된 것으로 판정된다. 그 안의 세션은 일하는 중일 수 있다
    const path = freshGoneBranch("feat-k11")
    fx.processes = [{ pid: 900_000_711, ppid: 1, cwd: path, command: "claude --resume" }]
    handedOver(path, await runSweep(["--kill-holders", "--apply"]))
    assert.deepEqual(killCalls(), [])
  })

  test("프로세스를 끄기 직전에 터미널 목록을 읽지 못하면 끄지 않는다", async () => {
    const path = finishedWorkerWithHolders("feat-k12")
    // 저장소 핸들러는 끄기 직전에 불린다. 그 뒤부터 Orca 가 터미널 목록에 답하지 못한다
    hook("before-cleanup", 0)
    fx.answers.set(join(fx.bin, "orca"), (args) =>
      args[0] === "terminal" && args[1] === "list" && existsSync(fx.hookLog) ? { code: 1, stdout: "", stderr: "orca: 응답 없음\n", timedOut: false } : null,
    )
    const out = await runSweep(["--run", "run_x", "--kill-holders", "--apply"])
    exists(path, out)
    has(out, "남은 프로세스를 끄지 않는다: 그 경로에 Orca 터미널이 남아 있거나 터미널 목록을 읽지 못했다")
    assert.deepEqual(killCalls(), [])
  })

  test("dry-run 은 신호를 보내지 않는다", async () => {
    const path = finishedWorkerWithHolders("feat-k6")
    // 실제 실행은 MERGED 면 이 터미널을 먼저 닫으므로 dry-run 도 끈다고 낸다
    fx.terminals = [{ handle: "term_k6", worktreePath: path }]
    const out = await runSweep(["--run", "run_x", "--kill-holders"])
    exists(path, out)
    has(out, "TERM, HUP, KILL 순으로 끈다")
    assert.deepEqual(killCalls(), [])
  })
})

describe("링크를 거친 경로로 열린 터미널", () => {
  // 워크트리 폴더의 상위 폴더를 가리키는 링크를 거친 경로
  function linked(name: string): string {
    const alias = join(fx.tmp, "alias")
    if (!existsSync(alias)) symlinkSync(fx.wts, alias)
    return join(alias, name)
  }

  // 터미널이 없는 것을 확인한 뒤 불리는 저장소 핸들러 때 사용자가 링크를 거친 경로로 터미널을 연다
  function openLater(name: string, processes: Proc[]): void {
    hook("before-cleanup", 0)
    const file = join(fx.tmp, "state.json")
    let opened = false
    fx.answers.set(join(fx.bin, "lsof"), () => {
      if (opened || !existsSync(fx.hookLog)) return null
      opened = true
      const state = JSON.parse(readFileSync(file, "utf8"))
      writeFileSync(file, JSON.stringify({ ...state, terminals: [{ handle: "term_user", worktreePath: linked(name) }], processes }))
      return null
    })
  }

  for (const scope of [["--run", "run_x"], []]) {
    test(`worker 의 것이 아니면 머지된 워크트리여도 닫지 않고 모두 남긴다 (${scope.join(" ") || "--run 없음"})`, async () => {
      const path = mergedWorkerWithTerminal("feat-l1", "succeeded", "completed")
      fx.terminals.push({ handle: "term_user", worktreePath: linked("feat-l1") })
      for (const apply of [[], ["--apply"]]) {
        const out = await runSweep([...scope, ...apply])
        exists(path, out)
        has(out, `건너뜀 ${path}: 살아 있는 터미널이 있다`)
        has(out, "(term_user). 다음: 쓰지 않는 터미널이면 닫는다. 닫으면 다음 실행에서 다시 보고 치운다")
        lacks(calls(), "terminal close")
        lacks(calls(), "worker-release")
      }
    })
  }

  test("끝난 Run 이 띄운 워크트리를 남길 때도 닫으면 치운다고 안내하고, 같은 표기의 터미널이 함께 막으면 안내하지 않는다", async () => {
    const path = launchedByOld("feat-l6")
    fx.terminals = [{ handle: "term_user", worktreePath: linked("feat-l6") }]
    has(await runSweep(["--run", "current", "--apply"]), `건너뜀 ${path}: 살아 있는 터미널이 있다. 다음: 쓰지 않는 터미널이면 닫는다. 닫으면 다음 실행에서 다시 보고 치운다`)
    fx.terminals.push({ handle: "term_same", worktreePath: path })
    const out = await runSweep(["--run", "current", "--apply"])
    exists(path, out)
    lacks(out, "닫으면 다음 실행에서")
  })

  test("끝난 worker 의 것이면 닫고 치운다", async () => {
    const path = mergedWorkerWithTerminal("feat-l2", "succeeded", "completed")
    fx.terminals = [{ handle: "term_s", worktreePath: linked("feat-l2") }]
    const out = await runSweep(["--run", "run_x", "--apply"])
    gone(path, out)
    has(calls(), "orca terminal close --terminal term_s")
  })

  test("넘겨받은 worker 터미널은 --close-own-taken-over 를 줬을 때만 닫는다", async () => {
    const path = mergedWorkerWithTerminal("feat-l3", "succeeded", "completed")
    const resource = { worktreeId: `x::${path}`, terminalHandle: "term_s", ownershipState: "user_owned", retainedReason: "user_takeover" }
    fx.workers = [{ ...fx.workers[0], runId: "run_x", resource }]
    fx.allWorkers = fx.workers
    fx.terminals = [{ handle: "term_s", worktreePath: linked("feat-l3") }]
    fx.processes = idleShell(path, "term_s").processes
    const kept = await runSweep(["--run", "run_x", "--apply"])
    exists(path, kept)
    has(kept, "남김: 사용자 보유 터미널")
    lacks(calls(), "terminal close")
    const out = await runSweep(["--run", "run_x", "--close-own-taken-over", "--apply"])
    gone(path, out)
    has(calls(), "orca terminal close --terminal term_s")
  })

  test("정리하는 사이 사용자가 연 빈 셸은 닫지 않고 남긴다", async () => {
    const path = mergedWorkerWithTerminal("feat-l4", "succeeded", "completed")
    fx.terminals = []
    openLater("feat-l4", idleShell(path, "term_user").processes)
    const out = await runSweep(["--run", "run_x", "--apply"])
    exists(path, out)
    has(out, "worker 의 것인지 확인하지 못한 터미널 term_user")
    has(out, "다음 실행에서 다시 시도한다. 다음: 쓰지 않는 터미널이면 닫는다. 닫으면 다음 실행에서 다시 보고 치운다")
    lacks(calls(), "terminal close")
  })

  test("정리하는 사이 사용자가 연 터미널의 프로세스는 --kill-holders 여도 끄지 않는다", async () => {
    const path = mergedWorkerWithTerminal("feat-l5", "succeeded", "completed")
    fx.terminals = []
    openLater("feat-l5", [{ pid: 900_000_721, ppid: 1, cwd: path, command: "claude --resume" }])
    const out = await runSweep(["--run", "run_x", "--kill-holders", "--apply"])
    exists(path, out)
    has(out, "남은 프로세스를 끄지 않는다: 그 경로에 Orca 터미널이 남아 있거나")
  })
})

describe("Orca 가 워크트리를 찾지 못해 경로를 빈 문자열로 답한 터미널", () => {
  const lost = { handle: "term_lost", worktreePath: "" }

  // 그 폴더에서 정리를 실행한 것처럼 만든다. 도우미가 정리 앞뒤로 작업 폴더를 정하므로 정리가 orca 를 부를 때 옮긴다.
  // 삭제 명령을 부르는 도우미는 작업 폴더로 되돌아가므로, 지우기 전 마지막인 닫기에서 밖으로 나온다
  function sweepFrom(path: string): void {
    fx.answers.set(join(fx.bin, "orca"), (args) => {
      if (existsSync(path)) process.chdir(args[1] === "close" ? fx.tmp : path)
      return null
    })
  }

  test("정리를 실행한 폴더의 터미널로 세지 않는다", () => {
    assert.deepEqual(terminalsAt([lost, { handle: "term_here", worktreePath: process.cwd() }], process.cwd()), ["term_here"])
  })

  test("정리를 실행한 폴더여도 끝난 Run 이 띄운 워크트리를 막지 않는다", async () => {
    const path = launchedByOld("feat-e1")
    fx.terminals = [lost]
    sweepFrom(path)
    const out = await runSweep(["--run", "current"])
    has(out, "worktree 와 로컬 브랜치를 지울 것 feat-e1")
    lacks(out, "살아 있는 터미널이 있다")
  })

  test("정리를 실행한 폴더에 남은 빈 셸은 닫고 경로가 빈 터미널은 닫지 않는다", async () => {
    const path = releasedWorkerWithShell("feat-e2")
    fx.runs = { run_x: fx.workers }
    fx.terminals = [lost]
    sweepFrom(path)
    const out = await runSweep(["--run", "run_x", "--apply"])
    gone(path, out)
    has(calls(), "orca terminal close --terminal term_shell")
    lacks(calls(), "terminal close --terminal term_lost")
  })
})
