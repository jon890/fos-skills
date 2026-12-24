// `orch verification` 을 부른 쪽을 바르게 정하는지 본다(설계의 "검증 전략" REQ4, REQ12 줄). Orca 응답은 가짜다.
import assert from "node:assert/strict"
import { mkdirSync, writeFileSync } from "node:fs"
import { join } from "node:path"
import { describe, test } from "node:test"
import type { TestContext } from "node:test"
import { BRANCH, staffed, verificationWorld } from "../../../tests/helpers/verification-world.ts"
import type { VerificationWorld } from "../../../tests/helpers/verification-world.ts"
import { recordHistory } from "../launch/launch-history.ts"
import type { LaunchHistory } from "../launch/launch-history.schema.ts"
import { readAssignee, readCaller } from "./caller.ts"

const read = (w: VerificationWorld, terminal: string | null, cwd?: string) => w.as(terminal, () => readCaller(w.repo, BRANCH), cwd)

async function refused(w: VerificationWorld, terminal: string | null, why: RegExp) {
  const got = await read(w, terminal)
  assert.equal(got.ok, false, JSON.stringify(got))
  assert.match(got.ok ? "" : got.error, why)
  return got as Extract<typeof got, { ok: false }>
}

const registered = (t: TestContext) => {
  const w = verificationWorld(t)
  w.register()
  return w
}

describe("메인 코디네이터", () => {
  test("등록된 메인 Run 에 묶인 터미널은 코디네이터로 받는다", async (t) => {
    assert.deepEqual(await read(registered(t), "term_main"), { ok: true, caller: { kind: "coordinator", run: "run_main" } })
  })

  test("등록된 Run 이 없는 저장소에서는 Run 이 있으면 받고 없으면 거절한다", async (t) => {
    const w = verificationWorld(t)
    w.orca.current = "run_solo"
    assert.deepEqual(await read(w, "term_solo"), { ok: true, caller: { kind: "coordinator", run: "run_solo" } })
    w.orca.current = null
    await refused(w, "term_solo", /Run 에 묶이지 않아/)
  })

  test("Run 없는 셸은 메인이 있는 저장소에서도 거절한다", async (t) => {
    const w = registered(t)
    w.orca.current = null
    await refused(w, "term_shell", /Run 에 묶이지 않아/)
  })

  test("ORCA_TERMINAL_HANDLE 이 없는 셸은 Run 조회가 되든 실패하든 거절한다", async (t) => {
    const w = registered(t)
    await refused(w, null, /ORCA_TERMINAL_HANDLE 이 없어/)
    w.orca.fail = ["run-current"]
    await refused(w, null, /ORCA_TERMINAL_HANDLE 이 없어/)
  })

  test("Run, worker 목록, 메인 가운데 하나라도 읽지 못하면 거절한다", async (t) => {
    const w = registered(t)
    w.orca.fail = ["run-current"]
    await refused(w, "term_main", /Run 을 읽지 못했다/)
    w.orca.fail = ["worker-list"]
    await refused(w, "term_main", /worker 목록을 읽지 못했다/)
    w.orca.fail = ["terminal list"]
    await refused(w, "term_main", /메인 코디네이터를 읽지 못했다/)
  })

  test("등록 파일이 깨졌으면 등록이 없는 저장소로 보지 않고 거절한다", async (t) => {
    const w = verificationWorld(t)
    mkdirSync(join(w.orch, "state", "loop-runs"), { recursive: true })
    writeFileSync(join(w.orch, "state", "loop-runs", "broken.json"), "{")
    await refused(w, "term_main", /등록된 Run 가운데 읽지 못한 것이 있다/)
  })

  test("메인이 살아 있으면 다른 Run 의 터미널을 거절한다", async (t) => {
    const w = registered(t)
    w.orca.current = "run_other"
    await refused(w, "term_x", /run_other\)은 이 저장소의 메인 Run\(run_main\)이 아니다/)
  })

  test("메인 터미널이 끊긴 저장소에서는 다른 Run 을 거절하고 다시 묶는 명령을 준다", async (t) => {
    const w = registered(t)
    w.orca.terminals = [{ handle: "term_x", agentIdentity: "claude", connected: true }]
    w.orca.current = "run_other"
    const got = await refused(w, "term_x", /메인 코디네이터 터미널이 끊겨 있다/)
    assert.equal(got.rebind, "orca orchestration run-use --id run_main")
  })
})

describe("worker", () => {
  test("메인과 같은 Run 에 묶인 worker 도 worker 로 보고, 구현한 세션인지 함께 알린다", async (t) => {
    const w = staffed(t)
    assert.deepEqual(await read(w, "term_impl"), { ok: true, caller: { kind: "worker", dispatches: ["ctx_impl"], implementer: true } })
    assert.deepEqual(await read(w, "term_a"), { ok: true, caller: { kind: "worker", dispatches: ["ctx_a"], implementer: false } })
  })

  test("띄우기 기록에 없어도 Orca 의 worker 목록에 있으면 코디네이터로 받지 않는다", async (t) => {
    const w = registered(t)
    w.orca.workers = [{ dispatchId: "ctx_z", runId: "run_main", agentTerminalHandle: "term_z" }]
    assert.deepEqual(await read(w, "term_z"), { ok: true, caller: { kind: "worker", dispatches: ["ctx_z"], implementer: false } })
    w.orca.workers = [{ runId: "run_main", agentTerminalHandle: "term_z" }]
    await refused(w, "term_z", /맡은 dispatch 를 Orca 가 알려 주지 않았다/)
  })

  test("메인이 구현 워크트리에 들어가 불러도 코디네이터다", async (t) => {
    const w = staffed(t)
    assert.deepEqual(await read(w, "term_main", join(w.root, "impl")), { ok: true, caller: { kind: "coordinator", run: "run_main" } })
  })

  test("구현한 터미널을 검증에 이어 쓰거나 구현 워크트리에서 부른 worker 는 구현 worker 다", async (t) => {
    const w = staffed(t)
    w.launch({ dispatch: "ctx_again", terminal: "term_impl", worktree: join(w.root, "a"), branch: "verify/a" })
    w.launch({ dispatch: "ctx_same_tree", terminal: "term_new", worktree: join(w.root, "impl"), branch: "verify/new" })
    for (const [terminal, cwd] of [["term_impl"], ["term_new"], ["term_b", join(w.root, "impl")]] as [string, string?][]) {
      const got = await read(w, terminal, cwd)
      assert.equal(got.ok && got.caller.kind === "worker" && got.caller.implementer, true, terminal)
    }
  })

  test("주 checkout 이 대상 브랜치를 열고 있어도 그 아래 폴더의 독립된 워크트리에서 부른 검증 worker 는 구현 worker 가 아니다", async (t) => {
    const w = registered(t)
    w.openInMain(BRANCH)
    const nested = w.worktree("repo/worktrees/verify", "verify/n")
    w.launch({ dispatch: "ctx_n", terminal: "term_n", worktree: nested, branch: "verify/n" })
    const implementer = async (cwd: string) => {
      const got = await read(w, "term_n", cwd)
      return got.ok && got.caller.kind === "worker" ? got.caller.implementer : null
    }
    assert.deepEqual([await implementer(nested), await implementer(w.repo)], [false, true])
  })

  test("이력에만 남은 dispatch 가 여럿이면 최근 것을 앞에 둔다", async (t) => {
    const w = registered(t)
    for (const [dispatch, day] of [
      ["ctx_first", "01"],
      ["ctx_last", "02"],
    ])
      await w.as(null, () =>
        recordHistory(w.repo, { dispatch, terminal: "term_h", worktree: join(w.root, "gone"), run: "run_main", branch: "verify/h", at: `2026-12-${day}T00:00:00Z` } as LaunchHistory),
      )
    const got = await read(w, "term_h")
    assert.deepEqual(got.ok && got.caller.kind === "worker" && got.caller.dispatches, ["ctx_last", "ctx_first"])
  })

  test("지금 기록에서 지워진 구현 띄우기도 이력에서 찾는다", async (t) => {
    const w = staffed(t)
    await w.as(null, () =>
      recordHistory(w.repo, { dispatch: "ctx_old", terminal: "term_a", worktree: join(w.root, "gone"), run: "run_main", branch: BRANCH, at: "2026-12-01T00:00:00Z" } as LaunchHistory),
    )
    const got = await read(w, "term_a")
    assert.equal(got.ok && got.caller.kind === "worker" && got.caller.implementer, true)
  })

  test("어느 브랜치의 일이었는지 모르는 worker 는 거절한다", async (t) => {
    const w = registered(t)
    w.launch({ dispatch: "ctx_unknown", terminal: "term_u", worktree: join(w.root, "gone") })
    await refused(w, "term_u", /ctx_unknown 가 어느 브랜치의 일이었는지 기록에 없다/)
  })
})

describe("담당자로 정할 dispatch", () => {
  const assignee = (w: VerificationWorld, dispatch: string) => w.as("term_main", () => readAssignee(w.repo, BRANCH, dispatch))

  test("구현에 쓰지 않은 worker 만 담당자가 된다", async (t) => {
    const w = staffed(t)
    assert.deepEqual(await assignee(w, "ctx_a"), { ok: true, assignee: { kind: "worker", dispatch: "ctx_a", terminal: "term_a" } })
  })

  test("구현한 dispatch, 구현한 터미널이나 워크트리를 이어 쓴 dispatch, 기록이 없는 dispatch 는 거절한다", async (t) => {
    const w = staffed(t)
    w.launch({ dispatch: "ctx_reuse", terminal: "term_impl", worktree: join(w.root, "a"), branch: "verify/a" })
    w.launch({ dispatch: "ctx_tree", terminal: "term_n", worktree: join(w.root, "impl"), branch: "verify/n" })
    for (const dispatch of ["ctx_impl", "ctx_reuse", "ctx_tree"]) {
      const got = await assignee(w, dispatch)
      assert.match(got.ok ? "" : got.error, /구현에 쓰여/, dispatch)
    }
    const none = await assignee(w, "ctx_none")
    assert.match(none.ok ? "" : none.error, /띄우기 기록이 이 저장소에 없다/)
  })
})
