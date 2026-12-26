// `orch verification` 을 부른 쪽을 바르게 정하는지 본다(설계의 "검증 전략" REQ4, REQ12 줄). Orca 응답은 가짜다.
import assert from "node:assert/strict"
import { mkdirSync, writeFileSync } from "node:fs"
import { join } from "node:path"
import { describe, test } from "node:test"
import type { TestContext } from "node:test"
import { BRANCH, COMMIT, staffed, verificationWorld } from "../../../tests/helpers/verification-world.ts"
import type { VerificationWorld } from "../../../tests/helpers/verification-world.ts"
import { cloudRow } from "../../../tests/helpers/cloud-world.ts"
import { editCloudRecords, type CloudRecord } from "../cloud/records.ts"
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

// 메인이 끊긴 저장소에 다른 저장소의 코디네이터(run_other, 터미널 term_x)가 BRANCH 의 worker 를 띄웠다
const launchedByOther = (t: TestContext) => {
  const w = registered(t)
  w.orca.terminals = [{ handle: "term_x", agentIdentity: "claude", connected: true }]
  w.orca.current = "run_other"
  w.launch({ dispatch: "ctx_impl", terminal: "term_impl", worktree: w.worktree("impl", BRANCH), branch: BRANCH, run: "run_other" })
  return w
}

describe("메인이 끊긴 저장소에 worker 를 띄운 Run", () => {
  const launchFile = (w: VerificationWorld, dispatch: string) => join(w.orch, "state", "launched-workers", `${dispatch}.json`)

  test("메인의 상태, 부른 Run, 띄우기 기록의 조합 가운데 받는 것은 메인 Run, 메인이 없던 저장소의 Run, 끊긴 저장소의 띄운 Run 뿐이다", async (t) => {
    const mains = ["있음", "끊김", "없음", "읽지 못함"]
    const callers = { 메인: "run_main", "띄운 Run": "run_other", "다른 Run": "run_third", 없음: null }
    const accepted: string[] = []
    for (const main of mains)
      for (const [caller, run] of Object.entries(callers))
        for (const record of ["있음", "없음", "읽지 못함"]) {
          const w = main === "없음" ? verificationWorld(t) : registered(t)
          if (main === "끊김") w.orca.terminals = []
          if (main === "읽지 못함") w.orca.fail = ["terminal list"]
          w.orca.current = run
          w.launch({ dispatch: "ctx_unrelated", terminal: "term_u", worktree: join(w.root, "u"), branch: "feat/unrelated", run: "run_other" })
          if (record !== "없음") w.launch({ dispatch: "ctx_impl", terminal: "term_impl", worktree: join(w.root, "impl"), branch: BRANCH, run: "run_other" })
          if (record === "읽지 못함") writeFileSync(launchFile(w, "ctx_impl"), "{")
          const got = await read(w, "term_x")
          if (!got.ok) continue
          assert.deepEqual(got.caller, { kind: "coordinator", run })
          accepted.push(`${main}/${caller}/${record}`)
        }
    const every = (main: string, caller: string) => ["있음", "없음", "읽지 못함"].map((record) => `${main}/${caller}/${record}`)
    assert.deepEqual(accepted, [...every("있음", "메인"), "끊김/띄운 Run/있음", ...every("없음", "메인"), ...every("없음", "띄운 Run"), ...every("없음", "다른 Run")])
  })

  test("하위 에이전트로 한 검증의 요청과 결과를 기록하고, 같은 Run 에 묶인 구현 worker 의 결과는 받지 않는다", async (t) => {
    const w = launchedByOther(t)
    const pass = ["result", "1", "--commit", COMMIT, "--verdict", "pass", "--required", "all", "--blocking", "none", "--evidence", "보고"]
    const asked = await w.run("term_x", "request", "1", "--reason", "인수 검증", "--assign-self")
    assert.equal(asked.code, 0, asked.stdout)
    const own = await w.run("term_impl", ...pass)
    assert.equal(own.code, 3)
    assert.match(own.stdout, /구현 worker 는 자기 PR 의 검증 결과를 기록하지 못한다/)
    const done = await w.run("term_x", ...pass)
    assert.equal(done.code, 0, done.stdout)
    assert.match(done.stdout, /상태 통과/)
  })

  test("메인이 있을 때 띄운 worker 와 표지가 깨진 기록은 띄운 Run 에 맡기지 않는다", async (t) => {
    const w = launchedByOther(t)
    const stamp = { version: 1 as const, main: "run_main", caller_repo: "/other", target_repo: w.repo }
    const impl = { dispatch: "ctx_impl", terminal: "term_impl", worktree: join(w.root, "impl"), branch: BRANCH, run: "run_other" }
    w.launch({ ...impl, main_guard: stamp, not_main: "급하다" })
    await refused(w, "term_x", /메인이 없을 때 띄운 것으로 확인되지 않아 메인이 맡는다/)
    w.launch({ ...impl, main_guard: { ...stamp, main: 1 } as never })
    await refused(w, "term_x", /메인이 없을 때 띄운 것으로 확인되지 않아 메인이 맡는다/)
    // 메인이 없을 때 --not-main 을 붙인 명령은 우회가 아니라 이유만 적히고 우회 기록이 없다
    w.launch({ ...impl, main_guard: { ...stamp, main: null }, not_main: "급하다" })
    assert.equal((await read(w, "term_x")).ok, true)
  })

  test("메인을 우회해 worker 를 다룬 적이 있는 Run 은 띄우기 기록에 우회 이유가 없어도 거절한다", async (t) => {
    const w = launchedByOther(t)
    const receipt = { receipt_hash: "x", repo: w.repo, caller_run: "run_other", main_run: "run_main", command: "worker launch", reason: "급하다", at: "2026-12-01T00:00:00.000Z", notified: true }
    const folder = join(w.orch, "state", "launched-workers", "not-main")
    mkdirSync(folder, { recursive: true })
    const put = (text: string) => writeFileSync(join(folder, "one.json"), text)
    for (const over of [{ caller_run: "run_third" }, { command: "queue merge" }, { notified: false }]) {
      put(JSON.stringify({ ...receipt, ...over }))
      assert.equal((await read(w, "term_x")).ok, true, JSON.stringify(over))
    }
    put(JSON.stringify(receipt))
    await refused(w, "term_x", /메인을 우회해 worker 를 다룬 적이 있어 메인이 맡는다/)
    for (const text of [
      "{",
      "[]",
      "{}",
      JSON.stringify({ ...receipt, caller_run: 1 }),
      JSON.stringify({ ...receipt, notified: "아니오" }),
      JSON.stringify({ ...receipt, main_run: null, notified: false }),
    ]) {
      put(text)
      await refused(w, "term_x", /우회 기록 not-main\/one\.json 을 읽지 못해/)
    }
    const unread = launchedByOther(t)
    writeFileSync(join(unread.orch, "state", "launched-workers", "not-main"), "폴더가 아니다")
    await refused(unread, "term_x", /우회 기록 폴더 not-main 을 읽지 못해/)
  })

  test("다른 Run 이 같은 브랜치를 띄운 기록이나 이력이 있으면 거절하고, 자기가 이어 띄운 것은 받는다", async (t) => {
    const other = /Run\(run_other\)만 띄운 것이 아니라서\(다른 Run: run_main\) 기록할 수 없다$/
    const at = "2026-12-01T00:00:00.000Z"
    for (const branch of [BRANCH, null]) {
      const w = launchedByOther(t)
      const main = { dispatch: "ctx_main", terminal: "term_m", worktree: join(w.root, "impl"), branch, run: "run_main" }
      w.launch({ ...main, dispatch: "ctx_again", run: "run_other", resumed: { from: "ctx_impl", session: "s", at } })
      assert.equal((await read(w, "term_x")).ok, true)
      // 정리가 기록을 지웠으면 이력에만 남는다
      recordHistory(w.repo, { ...main, at, title: null, row: null, retry_of: null })
      await refused(w, "term_x", other)
      const recorded = launchedByOther(t)
      recorded.launch({ ...main, worktree: join(recorded.root, "impl") })
      await refused(recorded, "term_x", other)
    }
  })

  test("다른 Run 이 같은 브랜치를 클라우드로 맡긴 기록이 있거나 그 기록을 읽지 못하면 거절한다", async (t) => {
    const w = launchedByOther(t)
    const put = (repo: string, edit: Partial<CloudRecord>) => editCloudRecords(repo, (rows) => void rows.splice(0, rows.length, cloudRow("c", repo, { state: "pr-open", ...edit })))
    for (const edit of [
      { branch: "feat/y", specBranch: "feat/y", run: "run_main" },
      { branch: BRANCH, specBranch: BRANCH, run: "run_other" },
    ]) {
      put(w.repo, edit)
      assert.equal((await read(w, "term_x")).ok, true, JSON.stringify(edit))
    }
    for (const [edit, other] of [
      [{ branch: BRANCH, specBranch: "feat/y", run: "run_main" }, "run_main"],
      [{ branch: "claude/x", specBranch: BRANCH, run: "run_main", state: "ended" }, "run_main"],
      [{ branch: BRANCH, specBranch: BRANCH, run: null }, "모름"],
    ] as const) {
      put(w.repo, edit)
      await refused(w, "term_x", new RegExp(`만 띄운 것이 아니라서\\(다른 Run: ${other}\\) 기록할 수 없다$`))
      const asked = await w.run("term_x", "request", "1", "--reason", "인수 검증", "--assign-self")
      assert.equal(asked.code, 3, asked.stdout)
    }
    for (const text of ["{", "{}"]) {
      writeFileSync(join(w.orch, "state", "cloud-sessions.json"), text)
      const unread = await refused(w, "term_x", /끊겨 있다\. 클라우드 작업 기록.*만 띄웠는지 확인하지 못했다$/)
      assert.equal(unread.rebind, "orca orchestration run-use --id run_main")
    }
    // 스스로 클라우드로 맡겼어도 띄우기 기록이 없으면 받지 않는다
    const alone = registered(t)
    alone.orca.terminals = []
    alone.orca.current = "run_other"
    put(alone.repo, { branch: BRANCH, specBranch: BRANCH, run: "run_other" })
    await refused(alone, "term_x", /worker 를 띄운 기록도 없다$/)
  })

  test("끊긴 등록의 Run 자신과 띄우지 않은 Run 은 거절하고 다시 묶는 명령을 준다", async (t) => {
    const w = launchedByOther(t)
    w.launch({ dispatch: "ctx_main", terminal: "term_m", worktree: join(w.root, "impl"), branch: BRANCH, run: "run_main" })
    w.orca.current = "run_third"
    await refused(w, "term_y", /끊겨 있다\. feat\/x 의 작업을 이 터미널의 Run\(run_third\)만 띄운 것이 아니라서\(다른 Run: .*run_other.*\) 기록할 수 없다$/)
    w.orca.current = "run_main"
    const own = await refused(w, "term_new", /터미널이 끊겨 있다$/)
    assert.equal(own.rebind, "orca orchestration run-use --id run_main")
  })

  test("띄우기 기록이 없거나 읽지 못하면 까닭과 다시 묶는 명령을 함께 낸다", async (t) => {
    const w = launchedByOther(t)
    writeFileSync(launchFile(w, "ctx_broken"), "{")
    const broken = await refused(w, "term_x", /끊겨 있다\. 띄우기 기록 ctx_broken 을 읽지 못해/)
    assert.equal(broken.rebind, "orca orchestration run-use --id run_main")
    const damaged = launchedByOther(t)
    writeFileSync(join(damaged.orch, "state", "launch-history.jsonl"), '\n{"dispatch":"ctx_main"')
    await refused(damaged, "term_x", /띄우기 이력 launch-history\.jsonl 의 2번째 줄을 읽지 못해/)
    const empty = registered(t)
    empty.orca.terminals = []
    empty.orca.current = "run_other"
    const none = await refused(empty, "term_x", /끊겨 있다\. feat\/x 의 worker 를 띄운 기록도 없다/)
    assert.equal(none.rebind, "orca orchestration run-use --id run_main")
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
