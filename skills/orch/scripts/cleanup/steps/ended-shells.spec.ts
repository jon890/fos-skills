// 끝난 worker 의 빈 터미널을 정리(--orphans)가 닫는지 본다. worker 행만으로 가르는 판정은 lib/cleanup/idle-shells.spec.ts 가 본다.
// 실제 Orca, 프로세스와 워크트리는 건드리지 않는다.

import assert from "node:assert/strict"
import { writeFileSync } from "node:fs"
import { join } from "node:path"
import { beforeEach, describe } from "node:test"
import { test } from "../../../tests/helpers/repo-path-test.ts"
import { exists, fx, has, idleShell, inWorld, lacks, runSweep, sweepCalls, worktree, type Row } from "../../../tests/fixtures/cleanup-sweep.ts"
import { orphanGit, type OrphanGit } from "../../../tests/fixtures/orphan-git.ts"
import { breakLaunch, orphanConfig, saveNow } from "../../../tests/fixtures/temp-worktrees.ts"
import { GRACE_MS, loadEntries, saveEntries } from "../../lib/cleanup/orphan-record.ts"
import { dedicatedFolder } from "../../lib/cleanup/orphan-repos.ts"
import { recordLaunch } from "../../lib/launch/launched.ts"
import { holdRelaunch } from "../../lib/launch/relaunch-hold.ts"
import { stateFile } from "../../lib/state-layout.ts"

const DAY_AGO = Date.now() - GRACE_MS - 60_000
// Orca 의 시각은 시간대 없는 UTC 다
const orcaTime = (ms: number) => new Date(ms).toISOString().slice(0, 19).replace("T", " ")
let world: OrphanGit
let path: string
let row: Row & { resource: Row }
// worker-show 가 답할 끝난 시각. null 이면 답에 없다
let completedAt: string | null

beforeEach(() => {
  world = orphanGit(fx.git)
  fx.wts = dedicatedFolder(fx.repo)
  fx.answers.set(join(fx.bin, "docker"), () => ({ code: 0, stdout: "", stderr: "", timedOut: false }))
  completedAt = orcaTime(DAY_AGO)
  fx.answers.set(join(fx.bin, "orca"), (args) =>
    args[1] === "worker-show" ? { code: 0, stdout: JSON.stringify({ ok: true, result: { dispatch: { completedAt } } }), stderr: "", timedOut: false } : null,
  )
  // PR 이 열려 있어 워크트리는 남는다
  path = worktree("ended")
  fx.prs.ended = ["OPEN", ""]
  row = {
    runId: "run_x",
    dispatchId: "ctx_1",
    dispatchStatus: "completed",
    workerState: "succeeded",
    agentTerminalHandle: "term_1",
    resource: { worktreeId: `r::${path}`, terminalHandle: "term_1", ownershipState: "owned" },
  }
  launch("ctx_1", "term_1")
  open("term_1")
  fx.runs = { run_x: [row] }
})

const launch = (dispatch: string, terminal: string | null) => inWorld(() => recordLaunch(fx.repo, { dispatch, terminal, worktree: path, run: "run_x", spec: null }))

function open(handle: string, over: Row = {}, child = false): void {
  fx.terminals.push({ handle, worktreePath: path, lastOutputAt: DAY_AGO, ...over })
  // idleShell 은 pid 가 늘 같아 터미널마다 다르게 준다
  const at = 100 * fx.terminals.length
  fx.processes.push(...idleShell(path, handle, child).processes.map((proc) => ({ ...proc, pid: Number(proc.pid) + at, ppid: proc.ppid === 1 ? 1 : proc.ppid! + at })))
}

const sweep = (...args: string[]) => runSweep(["--orphans", "--apply", ...args])
const closed = () => sweepCalls("terminal close").map((line) => /--terminal (\S+)/.exec(line)?.[1])

describe("끝난 일의 빈 터미널", () => {
  test("orch 가 띄운 worker 가 끝난 지 하루가 지난 빈 셸이면 닫고, 워크트리와 다른 터미널은 둔다", async () => {
    open("term_user", { agentIdentity: null })
    const out = await sweep()
    has(out, `빈 셸 터미널 닫음 term_1 (${path})`)
    assert.deepEqual(closed(), ["term_1"])
    exists(path, out)
  })

  test("미리 보기는 닫을 것만 낸다", async () => {
    has(await runSweep(["--orphans"]), `빈 셸 터미널을 닫을 것 term_1 (${path})`)
    assert.deepEqual(closed(), [])
  })

  const keeps: [string, () => void, string | null][] = [
    ["사람이 연 터미널이라 띄우기 기록이 없다", () => (fx.terminals[0].handle = "term_mine"), null],
    ["에이전트가 아직 있다", () => (fx.terminals[0].agentIdentity = { agent: "claude" }), null],
    ["하루 안에 출력이 있었다", () => (fx.terminals[0].lastOutputAt = Date.now() - GRACE_MS / 2), null],
    ["마지막 출력 시각을 모른다", () => delete fx.terminals[0].lastOutputAt, null],
    ["남김 표시를 했다", () => world.locks.set(path, "a"), null],
    ["삭제를 끈 저장소다", () => orphanConfig({ delete: false }), null],
    [
      "셸 안에서 프로세스가 돈다",
      () => {
        fx.processes = []
        fx.terminals = []
        open("term_1", {}, true)
      },
      "자식이 있는 셸",
    ],
    ["그 폴더를 쓰는 다른 프로세스가 있다", () => fx.processes.push({ pid: 900, cwd: join(path, "sub"), command: "node server.js" }), "프로세스"],
    ["끝난 뒤 사람이 입력했다", () => Object.assign(row.resource, { ownershipState: "user_owned", retainedReason: "user_takeover" }), "user_takeover"],
    ["사람이 입력했는지 알 수 없다", () => (row.resource.ownershipState = "external"), "external"],
    ["아직 일하는 dispatch 가 있다", () => Object.assign(row, { dispatchStatus: "running", workerState: "working" }), "살아 있는 dispatch (ctx_1)"],
    ["끝난 지 하루가 지나지 않았다", () => (completedAt = orcaTime(Date.now() - GRACE_MS + 60_000)), "하루가 지나지 않았다"],
    ["끝난 시각을 읽지 못했다", () => (completedAt = null), "끝난 시각을 읽지 못했다"],
    ["다시 띄우기를 기다린다", () => inWorld(() => holdRelaunch(fx.repo, { dispatch: "ctx_1", worktree: path, task: "task_1" } as Parameters<typeof holdRelaunch>[1])), "다시 띄우기를 기다리는 중"],
    ["읽지 못한 띄우기 기록이 있다", () => breakLaunch("ctx_broken"), "읽지 못한 기록"],
  ]
  for (const [name, change, why] of keeps) {
    test(`닫지 않는다: ${name}`, async () => {
      change()
      const out = await sweep()
      assert.deepEqual(closed(), [], out)
      if (why) has(out.split("\n").find((line) => line.includes("끝난 일의 터미널을 닫지 않는다 term_1")) ?? "", why)
      else lacks(out, "끝난 일의 터미널을 닫지 않는다")
      lacks(out, "빈 터미널 확인 건너뜀")
    })
  }

  test("늘 남는 터미널이 시간을 다 써도 여러 차례에 걸쳐 나머지를 닫는다", async () => {
    // 프로세스가 돌아 늘 남는 워크트리. 끝난 시각을 물을 때마다 시간이 다 간다
    const first = row
    path = worktree("serving")
    fx.prs.serving = ["OPEN", ""]
    launch("ctx_2", "term_2")
    open("term_2", {}, true)
    fx.runs = { run_x: [first, { ...first, dispatchId: "ctx_2", agentTerminalHandle: "term_2", resource: { ...first.resource, worktreeId: `r::${path}`, terminalHandle: "term_2" } }] }
    const orca = join(fx.bin, "orca")
    const answer = fx.answers.get(orca)!
    const now = Date.now
    let late = 0
    fx.answers.set(orca, (args, env) => {
      if (args[1] === "worker-show") late += 61_000
      return answer(args, env)
    })
    try {
      Date.now = () => now() + late
      // 차례마다 하나만 본다. 볼 순서를 섞으므로 서른 차례 안에 닫을 것이 한 번은 앞에 온다(그렇지 않을 확률은 2^-30 이다)
      for (let i = 0; i < 30 && !closed().length; i++) await sweep()
    } finally {
      Date.now = now
    }
    assert.deepEqual(closed(), ["term_1"])
  })

  // 닫을 대상을 모은 뒤, 끝난 시각을 물을 때 act 를 끼워 넣는다
  function during(act: () => void): void {
    const orca = join(fx.bin, "orca")
    const answer = fx.answers.get(orca)!
    let done = false
    fx.answers.set(orca, (args, env) => {
      if (args[1] === "worker-show" && !done) {
        done = true
        act()
        saveNow()
      }
      return answer(args, env)
    })
  }

  function loginParent(): void {
    Object.assign(fx.processes[0], { ppid: 500, terminal: undefined })
    fx.processes.push({ pid: 500, cwd: "/", command: "/usr/bin/login -pfl user", terminal: "term_1" })
  }

  test("PR 없이 끝난 조사도 진단이 로그인 부모를 가리키고 작업 폴더에 빈 셸만 있으면 닫는다", async () => {
    delete fx.prs.ended
    loginParent()
    await sweep()
    assert.deepEqual(closed(), ["term_1"])
  })

  const changes: [string, () => void][] = [
    ["다른 폴더에 형제 프로세스가 생겼다", () => fx.processes.push({ pid: 800, ppid: 500, cwd: "/", command: "sleep 5" })],
    ["셸에서 작업을 시작했다", () => fx.processes.push({ pid: 800, ppid: 601, cwd: "/", command: "vim" })],
    ["다른 경로의 터미널도 같은 세션을 쓴다", () => fx.terminals.push({ handle: "term_other", worktreePath: "/", ptyId: "term_1" })],
    ["진단에 같은 세션이 두 번 나온다", () => fx.processes.push({ pid: 800, cwd: "/", command: "-zsh", terminal: "term_1" })],
    ["진단에서 부모가 사라졌다", () => delete fx.processes[1].terminal],
    [
      "같은 터미널에 다른 세션이 열렸다",
      () => {
        fx.terminals[0].ptyId = "new"
        fx.processes[1].terminal = "new"
      },
    ],
    ["하루 안에 출력이 생겼다", () => (fx.terminals[0].lastOutputAt = Date.now() - GRACE_MS / 2)],
    ["worker 가 다시 일을 시작했다", () => Object.assign(row, { dispatchStatus: "running", workerState: "working" })],
  ]
  for (const [name, change] of changes)
    test(`로그인 부모를 확인하는 사이 바뀌면 남긴다. ${name}`, async () => {
      loginParent()
      during(change)
      const out = await sweep()
      assert.deepEqual(closed(), [], out)
      lacks(out, "빈 터미널 확인 건너뜀")
    })

  const held: [string, () => void, string][] = [
    ["남김 표시를 했다", () => world.locks.set(path, "인계"), "남김 표시 (인계)"],
    ["남김 표시가 풀렸다", () => release(Date.now()), "남김 표시가 풀린 지 하루가 지나지 않았다"],
    ["푼 기록이 깨졌다", () => inWorld(() => stateFile(fx.repo, "orphans.json").write((at) => writeFileSync(at, "{"))), "남김 표시가 풀린 지 하루가 지나지 않았다"],
    [
      "표시를 읽지 못한다",
      () => {
        const run = fx.git.run
        fx.git.run = (args, call) => (args.includes("--porcelain") && args.includes("worktree") ? { code: 128, stdout: "", stderr: "fatal: x\n", timedOut: false } : run.call(fx.git, args, call))
      },
      "남김 표시를 읽지 못했다",
    ],
  ]
  for (const [name, change, why] of held)
    test(`확인하는 사이 워크트리를 남기게 됐으면 닫지 않는다: ${name}`, async () => {
      during(change)
      has(await sweep(), why)
      assert.deepEqual(closed(), [])
    })

  function release(at: number): void {
    inWorld(() => saveEntries(fx.repo, loadEntries(fx.repo), { released: { [path]: new Date(at).toISOString() } }))
  }

  test("표시가 풀린 지 하루가 지나지 않았으면 남기고, 지나면 닫는다", async () => {
    release(Date.now())
    has(await sweep(), "끝난 일의 터미널을 닫지 않는다 term_1")
    assert.deepEqual(closed(), [])
    release(DAY_AGO)
    await sweep()
    assert.deepEqual(closed(), ["term_1"])
  })

  test("확인하는 사이 사람이 입력했거나 명령을 시작했으면 닫지 않는다", async () => {
    during(() => (row.resource.ownershipState = "user_owned"))
    has(await sweep(), "사람이 입력하지 않았는지 알 수 없다 (user_owned)")
    row.resource.ownershipState = "owned"
    during(() => fx.processes.push({ pid: 950, ppid: Number(fx.processes[0].pid), cwd: path, command: "npm test", terminal: "term_1" }))
    has(await sweep(), "자식이 있는 셸")
    assert.deepEqual(closed(), [])
  })

  test("남김 표시를 읽는 사이 셸이 명령을 시작했으면 닫지 않는다", async () => {
    during(() => {
      const run = fx.git.run
      let started = false
      fx.git.run = (args, call) => {
        const listed = run.call(fx.git, args, call)
        if (!started && args.includes("worktree") && args.includes("--porcelain")) {
          started = true
          fx.processes.push({ pid: 951, ppid: Number(fx.processes[0].pid), cwd: path, command: "npm test", terminal: "term_1" })
          saveNow()
        }
        return listed
      }
    })
    has(await sweep(), "자식이 있는 셸")
    assert.deepEqual(closed(), [])
  })
})
