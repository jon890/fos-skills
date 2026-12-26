// 시작했는지 확인하지 못한 「확인 중」 표시를 언제 풀고 언제 그대로 막는지 가짜 orca 로 본다. Orca 에는 닿지 않는다.
import assert from "node:assert/strict"
import { readFileSync, writeFileSync } from "node:fs"
import { join } from "node:path"
import { beforeEach } from "node:test"
import { test } from "../../tests/helpers/lock-test.ts"
import {
  both,
  CLAUDE,
  command,
  gitCommand,
  gitRepo,
  launch,
  lines,
  makeWorktree,
  result,
  shown,
  spec,
  state,
  tmp,
  useLaunchWorld,
  withWorldGit,
  worktree,
} from "../../tests/helpers/launch-worker-world.ts"
import { startProbe } from "../lib/launch/pending-start.ts"
import { claimAssignment, releaseStalePending, STALE_START_MS, type StartProbe } from "../lib/launch/work-assignment.ts"
import { withRun, withRunAsync } from "../lib/proc.ts"

useLaunchWorld()

type Pending = { token: string; at: string; owner?: { pid: number; identity: string | null }; remote?: true; prior_dispatches: string[] }
const file = () => join(worktree, ".orch/state/work-assignments.json")
const saved = (): { pending?: Pending; first_dispatch?: string; dispatches: string[] }[] => JSON.parse(readFileSync(file(), "utf8"))

const edit = (change: (pending: Pending) => void) => {
  const rows = saved()
  change(rows[0].pending!)
  writeFileSync(file(), JSON.stringify(rows))
}

const starts = () => lines("orca orchestration worker-start").length
const args = () => ["--worktree", worktree, "--", ...CLAUDE]
// 프로세스 확인이 죽은 것으로 답하는 pid
const DEAD = 2 ** 22 + 1
const HOURS = 2 * STALE_START_MS

// 오류 코드도 만든 자원도 없는 실패 응답이다. 시간 초과나 JSON 없는 오류처럼 시작했는지 알 수 없다
async function leavePending(owner: "old" | "dead" = "old"): Promise<void> {
  state({ start_fail_receipt: {} })
  const first = await launch(args())
  assert.equal(first.code, 1, both(first))
  assert.ok(saved()[0].pending, both(first))
  edit((pending) => {
    pending.at = new Date(Date.now() - HOURS).toISOString()
    if (owner === "old") delete pending.owner
    else pending.owner = { pid: DEAD, identity: "Thu Dec 24 00:00:00 2026 node" }
  })
}

const ready = (extra: Record<string, unknown> = {}) => state({ next_ids: ["ctx_1"], dispatches: { ctx_1: shown("input_accepted") }, capacity_runs: [{ id: "run_a" }, { id: "run_b" }], ...extra })

const worker = (edit: Record<string, unknown> = {}) => ({
  dispatchId: "ctx_lost",
  taskId: "task_lost",
  dispatchStatus: "running",
  workerState: "working",
  agentTerminalHandle: "term_lost",
  resource: { worktreeId: `w::${worktree}`, ownershipState: "owned" },
  ...edit,
})

beforeEach(() => {
  gitCommand(["init", "-q", "-b", "feat/x", worktree])
  gitCommand(["-C", worktree, "commit", "-q", "--allow-empty", "-m", "init"])
})

for (const [name, owner] of [
  ["적은 프로세스를 모르는 옛 표시", "old"],
  ["적은 띄우기가 죽은 표시", "dead"],
] as const) {
  test(`${name}는 시간이 지나고 그 시작의 worker 가 없으면 풀어 같은 명령으로 한 번 시작한다`, async () => {
    await leavePending(owner)
    ready()
    const before = starts()
    const again = await launch(args())
    assert.equal(again.code, 0, both(again))
    assert.match(again.stderr, /남은 최초 배정 표시를 풀었다/)
    assert.equal(starts(), before + 1)
    assert.deepEqual([saved().length, saved()[0].first_dispatch, saved()[0].pending], [1, "ctx_1", undefined])
    const third = await launch(args())
    assert.equal(third.code, 1, both(third))
    assert.match(third.stderr, /이미 시작한 작업이다/)
    assert.equal(starts(), before + 1, "시작한 뒤에는 같은 명령이 다시 띄우지 않는다")
  })
}

test("worker-start 가 시간 초과로 끝나면 바로 다시 부른 명령은 거절하고 언제 되는지 알린다", async () => {
  state({})
  command("orca", (argv) => {
    if (argv[2] === "worker-start") return { ...result(124), timedOut: true }
    if (argv[1] === "worktree") return result(0, JSON.stringify({ ok: true, result: { worktrees: [{ path: worktree }] } }))
    if (argv[1] === "repo") return result(0, JSON.stringify({ ok: true, result: { repo: {} } }))
    return result(0, JSON.stringify({ ok: true, result: { terminals: [], workers: [], tasks: [], runs: [], scope: { source: "all" } } }))
  })
  const first = await launch(args())
  assert.equal(first.code, 1, both(first))
  const [{ pending }] = saved()
  assert.ok(pending?.owner)
  const again = await launch(args())
  assert.equal(again.code, 1, both(again))
  assert.ok(again.stderr.includes(new Date(Date.parse(pending.at) + STALE_START_MS).toISOString()), again.stderr)
  assert.equal(saved()[0].pending?.token, pending.token)
})

test("새 워크트리를 만든 띄우기가 표시를 남기면 이어 띄우는 명령과 함께 그 명령이 되는 시각을 알린다", async () => {
  gitRepo(join(tmp, "new"))
  gitCommand(["-C", join(tmp, "new"), "checkout", "-qb", "feat/new"])
  makeWorktree(join(tmp, "new"))
  state({ start_fail_receipt: {} })
  const done = await launch(["--repo", tmp, "--name", "a", "--", ...CLAUDE])
  assert.equal(done.code, 1, both(done))
  assert.match(done.stderr, /--worktree 로 이어 띄운다:\n.*--worktree .*\n시작했는지 확인하지 못해 \S+Z 까지는 이 명령도 거절한다/)
})

for (const [name, extra, reason] of [
  ["그 워크트리에서 다른 Run 의 dispatch 가 일하면", () => ({ workers: [worker()], tasks: [{ id: "task_lost", spec: "다른 일" }] }), /dispatch ctx_lost 가 일하고 있다/],
  [
    "같은 지시서의 worker 가 다른 워크트리에서 일하면",
    () => ({ workers: [worker({ resource: { worktreeId: "w::/elsewhere", ownershipState: "owned" } })], tasks: [{ id: "task_lost", spec: `지시서 ${spec} 를 읽는다` }] }),
    /같은 지시서의 worker 가 다른 곳에서/,
  ],
  ["worker 없이 기다리는 Task 가 같은 지시서를 쓰면", () => ({ tasks: [{ id: "task_lost", status: "pending", spec: `지시서 ${spec} 를 읽는다` }] }), /같은 지시서의 worker 가 다른 곳에서/],
  [
    "그 시작의 dispatch 가 이미 끝까지 일했으면",
    () => ({ workers: [worker({ dispatchStatus: "completed", workerState: "succeeded" })], tasks: [{ id: "task_lost", status: "completed", spec: `지시서 ${spec} 를 읽는다` }] }),
    /dispatch\(ctx_lost 중 하나\)가 이미 끝났다/,
  ],
  [
    "같은 지시서로 끝난 dispatch 의 워크트리를 모르면",
    () => ({ workers: [worker({ dispatchStatus: "completed", workerState: "succeeded", resource: null })], tasks: [{ id: "task_lost", status: "completed", spec: `지시서 ${spec} 를 읽는다` }] }),
    /어느 워크트리에서 일했는지 확인하지 못했다/,
  ],
  ["끝난 dispatch 의 Task 를 찾지 못하면", () => ({ workers: [worker({ dispatchStatus: "completed", workerState: "succeeded" })] }), /끝난 dispatch 의 Task/],
  ["worker 행의 필수 칸을 읽지 못하면", () => ({ workers: [{ dispatchId: "ctx_lost", dispatchStatus: "running" }] }), /확인하지 못했다/],
  ["살아 있는 dispatch 의 Task 를 찾지 못하면", () => ({ workers: [worker({ resource: { worktreeId: "w::/elsewhere", ownershipState: "owned" } })] }), /확인하지 못했다/],
] as const) {
  test(`오래된 표시라도 ${name} 풀지 않고 다시 시작하지 않는다`, async () => {
    await leavePending()
    ready(extra())
    const before = starts()
    const [{ pending }] = saved()
    const again = await launch(args())
    assert.equal(again.code, 1, both(again))
    assert.match(again.stderr, reason)
    assert.equal(starts(), before)
    assert.equal(saved()[0].pending?.token, pending!.token)
  })
}

for (const [name, placed] of [
  ["같은 워크트리에서", true],
  ["워크트리를 모르는 채", false],
] as const) {
  test(`${name} 다른 지시서로 끝난 dispatch 는 원래 지시서의 실패한 Task 가 있어도 표시를 푸는 것을 막지 않는다`, async () => {
    await leavePending()
    ready({
      workers: [worker({ dispatchId: "ctx_other", taskId: "task_other", dispatchStatus: "completed", workerState: "succeeded", ...(placed ? {} : { resource: null }) })],
      tasks: [
        { id: "task_other", status: "completed", spec: "지시서 /specs/other.md 를 읽는다" },
        { id: "task_lost", status: "failed", spec: `지시서 ${spec} 를 읽는다` },
      ],
    })
    const before = starts()
    const again = await launch(args())
    assert.equal(again.code, 0, both(again))
    assert.equal(starts(), before + 1)
  })
}

test("커서 없이 다음 쪽이 있다는 worker 목록이면 확인하지 못한 것으로 보고 풀지 않는다", async () => {
  const reply = (page: Record<string, unknown>) => (argv: string[]) =>
    result(0, JSON.stringify({ ok: true, result: argv[2] === "run-list" ? { runs: [{ id: "run_a" }] } : { workers: [], tasks: [], scope: { source: "flag" }, page } }))
  const probe = (page: Record<string, unknown>) =>
    withRun(reply(page), () =>
      withRunAsync(
        async (argv) => reply(page)(argv),
        () => startProbe(spec, worktree)({ worktree, prior_dispatches: [] }),
      ),
    )
  assert.deepEqual(await probe({ hasMore: false }), { clear: true })
  const found = await probe({ hasMore: true })
  assert.equal(found.clear, false)
  assert.match(JSON.stringify(found), /다음 페이지 확인 실패/)
})

test("--environment local 로 띄운 표시도 시간이 지나고 worker 가 없으면 풀어 한 번 시작한다", async () => {
  const local = () => ["--worktree", worktree, "--", ...CLAUDE, "--environment", "local"]
  state({ start_fail_receipt: {} })
  const first = await launch(local())
  assert.ok(saved()[0].pending, both(first))
  edit((pending) => {
    pending.at = new Date(Date.now() - HOURS).toISOString()
    pending.owner = { pid: DEAD, identity: "Thu Dec 24 00:00:00 2026 node" }
  })
  ready()
  const before = starts()
  const again = await launch(local())
  assert.equal(again.code, 0, both(again))
  assert.deepEqual([starts(), saved()[0].first_dispatch], [before + 1, "ctx_1"])
})

test("환경 변수가 원격 Orca 를 고르면 이 컴퓨터의 worker 를 확인하지 못한 것으로 본다", async () => {
  const old = process.env.ORCA_ENVIRONMENT
  process.env.ORCA_ENVIRONMENT = "remote"
  try {
    assert.match(JSON.stringify(await startProbe(spec, worktree)({ worktree, prior_dispatches: [] })), /"clear":false.*원격 Orca/)
  } finally {
    if (old === undefined) delete process.env.ORCA_ENVIRONMENT
    else process.env.ORCA_ENVIRONMENT = old
  }
})

test("실패로 끝난 dispatch 만 남았으면 풀고 다시 시작한다", async () => {
  await leavePending()
  ready({ workers: [worker({ dispatchStatus: "failed", workerState: "failed" })], tasks: [{ id: "task_lost", status: "failed", spec: `지시서 ${spec} 를 읽는다` }] })
  const again = await launch(args())
  assert.equal(again.code, 0, both(again))
  assert.equal(saved()[0].first_dispatch, "ctx_1")
})

// ---- 표시 하나를 직접 본다 ----

const clear: StartProbe = async () => ({ clear: true })
const request = () => ({ spec, text: readFileSync(spec, "utf8"), worktree, branch: "feat/x", task: null, previous: null, at: new Date().toISOString() })
const inWorld = <T>(action: () => T): T => withWorldGit(action)

test("동시에 확인한 두 요청이 오래된 표시를 풀어도 시작할 권리는 하나만 얻는다", async () => {
  await leavePending()
  const attempt = async () => ((await releaseStalePending(worktree, request(), clear)).released ? claimAssignment(worktree, request()) : "pending")
  const claims = await inWorld(() => Promise.all([attempt(), attempt(), attempt()]))
  assert.equal(claims.filter((claim) => claim !== "pending").length, 1)
})

test("확인하는 사이 다른 요청이 새 표시를 적었으면 그 표시는 풀지 않는다", async () => {
  await leavePending()
  await inWorld(async () => {
    const late: StartProbe = async () => {
      assert.equal((await releaseStalePending(worktree, request(), clear)).released, true)
      assert.notEqual(await claimAssignment(worktree, request()), "pending")
      return { clear: true }
    }
    const check = await releaseStalePending(worktree, request(), late)
    assert.equal(check.released, false)
    assert.ok(saved()[0].pending)
  })
})

test("이르거나 적은 띄우기가 아직 돌거나 원격에서 시작한 표시는 조회하지 않고 그대로 막는다", async () => {
  await leavePending()
  const refuse: StartProbe = async () => assert.fail("조회하지 않아야 한다")
  const check = () => inWorld(() => releaseStalePending(worktree, request(), refuse))
  edit((pending) => void (pending.at = new Date(Date.now() - STALE_START_MS + 60_000).toISOString()))
  assert.match(JSON.stringify(await check()), /뒤에 같은 명령을 다시 부르면/)
  edit((pending) => {
    pending.at = new Date(Date.now() - HOURS).toISOString()
    pending.owner = { pid: process.pid, identity: null }
  })
  assert.match(JSON.stringify(await check()), /아직 돈다/)
  edit((pending) => {
    delete pending.owner
    pending.remote = true
  })
  assert.match(JSON.stringify(await check()), /원격 인스턴스의 시작/)
})

test("같은 워크트리에 다른 지시서를 띄우는 중이면 worker-start 를 부르지 않는다", async () => {
  const other = join(tmp, "other.md")
  writeFileSync(other, "# 다른 일\n")
  const request = { spec: other, text: "# 다른 일\n", worktree, branch: "feat/x", task: null, previous: null, at: new Date().toISOString() }
  assert.notEqual(await withWorldGit(() => claimAssignment(worktree, request)), "pending")
  ready()
  const r = await launch(args())
  assert.equal(r.code, 1, both(r))
  assert.match(r.stderr, /other\.md.*띄우는 중/)
  assert.equal(starts(), 0)
})

for (const [name, failure, target, words] of [
  ["워크트리로 이어 띄우는", { start_fails: true }, "--worktree ", ["--base=develop", "--no-pr", "'--lint-ack=이미 봤다'"]],
  // 기준 브랜치는 앞 기록에서 읽지만 PR 없음은 옵션으로만 이어진다
  ["같은 Task 로 다시 띄우는", { start_fail_receipt: { dispatchId: "ctx_9", taskId: "task_9", failedStage: "agent_readiness" } }, "--retry-of ctx_9", ["--no-pr"]],
] as const)
  test(`시작에 실패하면 ${name} 명령에 처음 준 옵션이 남는다`, async () => {
    gitRepo(join(tmp, "new"))
    gitCommand(["-C", join(tmp, "new"), "checkout", "-qb", "feat/new"])
    makeWorktree(join(tmp, "new"))
    state(failure)
    const failed = await launch(["--repo", tmp, "--name", "a", "--base", "develop", "--no-pr", "--lint-ack", "이미 봤다", "--", ...CLAUDE])
    const again = failed.stderr.split("\n").find((line) => line.includes("launch-worker.ts") && line.includes(target))
    assert.ok(again, both(failed))
    for (const word of words) assert.ok(again.split(" -- ")[0].includes(` ${word}`), `${word}: ${again}`)
  })
