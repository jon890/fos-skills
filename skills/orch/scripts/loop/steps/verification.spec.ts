// 루프의 독립 검증 단계(verification.ts)를 임시 저장소와 가짜 Orca, 메모리 GitHub 로 본다. 자동 머지와 함께 도는 틱은 orch-loop-auto-merge.spec.ts 가 본다.
import assert from "node:assert/strict"
import fs, { mkdirSync, readFileSync, renameSync, writeFileSync } from "node:fs"
import { syncBuiltinESMExports } from "node:module"
import { dirname, join } from "node:path"
import { describe, test } from "node:test"
import type { TestContext } from "node:test"
import { assign, cancel, choice, fail, merge, pass, putRecord, recordEvents, recordFile, request, stopped } from "../../../tests/fixtures/verification-events.ts"
import { verifySpec, workSpec } from "../../../tests/fixtures/verification-specs.ts"
import { cloudRow } from "../../../tests/helpers/cloud-world.ts"
import { fakeWaits } from "../../../tests/helpers/fake-waits.ts"
import { overlapGit } from "../../../tests/fixtures/verification-overlap.ts"
import { BRANCH, COMMIT, verificationWorld } from "../../../tests/helpers/verification-world.ts"
import { judgeReadiness } from "../../core/merge-readiness.ts"
import { hasChoice, verificationHold, verificationState } from "../../core/verification.ts"
import { parseVerification, renderVerification } from "../../core/verifications.schema.ts"
import type { VerificationEvent } from "../../core/verifications.schema.ts"
import { endCloud, failCloud, runCloud, updateCloudRecord } from "../../lib/cloud/records.ts"
import type { CloudRecord } from "../../lib/cloud/records.ts"
import { cloudMark } from "../../lib/cloud/prompt.ts"
import { writeRecord } from "../../lib/distribution/handoff-records.ts"
import { registerSpec } from "../../lib/verification/register.ts"
import { writePause } from "../../lib/worker/pause.ts"
import type { PrFacts } from "../../lib/github/port.ts"
import type { Launch } from "../../lib/launch/launched-workers.schema.ts"
import { initialState } from "./context.ts"
import type { StepContext, StepState } from "./context.ts"
import type { Stall } from "../../core/loop.schema.ts"
import type { OwnPr } from "./shared.ts"
import { syncVerifications } from "./verification.ts"

type Row = Record<string, unknown>
const HEAD_B = "b".repeat(40)

// 살아 있는 행에는 lib/worker/workers.ts 의 ROW_KEYS 가 모두 있어야 목록을 읽은 것으로 본다
const live = (dispatch: string, over: Row = {}): Row => ({
  dispatchId: dispatch,
  taskId: `task_${dispatch}`,
  dispatchStatus: "dispatched",
  workerState: "working",
  agentTerminalHandle: `term_${dispatch}`,
  resource: { worktreeId: `id::/${dispatch}`, ownershipState: "agent_owned" },
  ...over,
})

const completed = (dispatch: string, over: Row = {}): Row => live(dispatch, { dispatchStatus: "completed", workerState: "succeeded", ...over })

function own(number: number, over: Partial<OwnPr> = {}): OwnPr {
  return { number, title: null, body: "", branch: BRANCH, head: COMMIT, author: "me", draft: false, base: "main", url: "", host: "github.com", slug: "o/r", rollup: [], ...over }
}

// open 은 이번 틱에 읽은 내 열린 PR, prs 는 GitHub 에 있는 PR 이다
function loop(t: TestContext, { open = [own(1)], prs = { "1": {} } }: { open?: OwnPr[]; prs?: Record<string, PrFacts> } = {}) {
  const w = verificationWorld(t, prs)
  w.register()
  const write = (file: string, text: string): string => {
    const path = join(w.repo, file)
    mkdirSync(dirname(path), { recursive: true })
    writeFileSync(path, text)
    return path
  }
  const world = {
    ...w,
    open,
    // 저장소가 자동 머지를 켰는지
    auto: false,
    // 저장소의 자동 머지 리뷰 설정. 없으면 null 이다
    review: { checks: ["review"] } as StepContext["autoMerge"]["review"],
    // 이번 틱에 읽은 남의 열린 PR. null 이면 열린 PR 목록을 읽지 못한 틱이다
    others: [] as OwnPr[] | null,
    // 루프가 맡은 다른 Run 과, Orca 대신 답할 그 Run 의 worker 목록
    lists: {} as Record<string, ReturnType<StepContext["lookup"]["rows"]["get"]>>,
    // CI 감시가 읽은 필수 체크 이름과 저장소의 queue.allow_no_checks
    ciNames: undefined as StepState["ciNames"],
    allowNoChecks: false,
    write,
    stalls: {} as Record<string, Stall>,
    // 다른 맥이 맡은 PR 인지
    peer: (() => false) as StepContext["skipPeerPr"],
    limited: new Set<string>(),
    waits: (...rows: Row[]) => write(".orch/queue/launch-wait.json", JSON.stringify(rows.map((row) => ({ command: "launch", args: [], cwd: w.repo, registeredAt: 1, notifiedAt: null, ...row })))),
    // 검증 지시서로 띄운 worker 의 기록
    verifier: (dispatch: string, over: Partial<Launch> = {}, line = "pr: 1") =>
      w.launch({ dispatch, terminal: `term_${dispatch}`, worktree: join(w.root, dispatch), spec: write(`verify-specs/${dispatch}.md`, verifySpec(line, dispatch)), ...over }),
    state: (pr: number | null = 1) => verificationState(w.events(), pr),
    holder: (pr: number | null = 1) => {
      const { assignee } = verificationState(w.events(), pr)
      return assignee?.kind === "worker" ? assignee.dispatch : null
    },
    async tick(previous: Record<string, unknown> = {}) {
      const runs = [{ run: "run_main", specsDir: "specs" }, ...Object.keys(world.lists).flatMap((run) => (run === "run_main" ? [] : [{ run, specsDir: "specs" }]))]
      const ctx = {
        repo: w.repo,
        runs,
        primary: "run_main",
        previous,
        lookup: { runs, rows: new Map(Object.entries(world.lists)) },
        autoMerge: { enabled: world.auto, review: world.review },
        skipPeerPr: world.peer,
        allowNoChecks: world.allowNoChecks,
      } as unknown as StepContext
      const state: StepState = {
        ...initialState(),
        prs: world.others ? { ok: true, mine: world.open, others: world.others } : { ok: false, error: "gh 실패" },
        stalls: world.stalls,
        limited: world.limited,
        ciNames: world.ciNames,
      }
      w.orca.calls.length = 0
      w.gitCalls.length = 0
      const { verificationGaps, errors = {} } = await w.as(null, () => syncVerifications(ctx, state))
      const known = Object.values(errors).find((reason) => reason !== null) ?? null
      return { gaps: verificationGaps as Map<string, string> | null, error: known }
    },
    holds: () => w.orca.sent.filter((body) => body.startsWith("#")),
    // 다른 맥에 넘긴 브랜치로 적는다
    handOver: (branch = BRANCH) =>
      writeRecord(w.repo, {
        version: 1,
        id: "ho-20261224000000-abcd",
        role: "send",
        state: "done",
        issue: "",
        item: "item-a",
        peer: { id: "env-b", environment: "mac-b", coordinator: "term_b" },
        branch,
        commit: "",
        summary: "",
        messages: [],
        verificationTargets: [{ branch, prs: [] }],
        recordedAt: "2026-12-24T00:00:00.000Z",
        updatedAt: "",
      }),
  }
  return world
}

describe("표시가 없는 저장소", () => {
  test("검증 기록도 표시도 없으면 GitHub 와 git 을 부르지 않고 worker 목록만 읽으며 파일을 만들지 않는다", async (t) => {
    const w = loop(t)
    w.write("specs/spec-a.md", workSpec(BRANCH, null))
    w.orca.workers = [live("ctx_impl")]
    w.launch({ dispatch: "ctx_impl", terminal: "term_impl", spec: join(w.repo, "specs/spec-a.md") })
    const { gaps, error } = await w.tick()
    assert.deepEqual([gaps?.size, error], [0, null])
    assert.deepEqual(w.orca.calls, ["worker-list"])
    assert.deepEqual(w.github.calls, [])
    assert.deepEqual(
      w.gitCalls.filter((line) => !line.includes("rev-parse")),
      [],
    )
    assert.throws(() => readFileSync(join(w.orch, "state", "verification-notices.json")), /ENOENT/)
  })
})

describe("보충: 지시서 칸", () => {
  test("열린 PR 의 지시서에 칸이 있으면 GitHub 를 부르지 않고 그 PR 에 등록하고, 다음 틱에는 늘지 않는다", async (t) => {
    const w = loop(t)
    w.write("specs/spec-a.md", workSpec(BRANCH, "위험하다"))
    await w.tick()
    assert.equal(w.state().status, "waiting")
    assert.deepEqual(w.github.calls, [])
    const before = w.events()
    await w.tick()
    assert.deepEqual(w.events(), before)
  })

  test("같은 브랜치의 둘째 지시서에만 칸이 있어도 등록한다", async (t) => {
    const w = loop(t)
    w.write("specs/spec-a.md", workSpec(BRANCH, null))
    w.write("specs/spec-b.md", workSpec(BRANCH, "위험하다"))
    await w.tick()
    assert.equal(w.state().status, "waiting")
  })

  test("다른 PR 번호를 적은 지시서와 열린 PR 이 없는 브랜치의 지시서는 등록하지 않는다", async (t) => {
    const w = loop(t)
    w.write("specs/spec-a.md", workSpec(BRANCH, "위험하다", "pr: 9"))
    w.write("specs/spec-b.md", workSpec("feat/none", "위험하다"))
    await w.tick()
    assert.deepEqual([w.events(), recordEvents(w.orch, "feat/none")], [[], []])
  })

  for (const [name, state, expected] of [
    ["앞 PR 을 닫고 같은 지시서로 새 PR 을 열면 새 PR 도 막는다", "CLOSED", "waiting"],
    ["GitHub 에서 직접 머지한 PR 의 지시서는 다음 PR 을 막지 않는다", "MERGED", "none"],
  ] as const) {
    test(name, async (t) => {
      const w = loop(t, { open: [own(2)], prs: { "1": { state }, "2": {} } })
      const file = w.write("specs/spec-a.md", workSpec(BRANCH, "위험하다"))
      w.put({ ...request(1), source: "spec", key: file } as VerificationEvent)
      await w.tick()
      assert.equal(w.state(2).status, expected)
      const asked = w.github.calls.length
      await w.tick()
      assert.equal(w.github.calls.length, asked, "앞 PR 의 상태는 한 번만 조회한다")
    })
  }

  test("큐가 머지한 PR 의 지시서는 GitHub 를 부르지 않고 건너뛴다", async (t) => {
    const w = loop(t, { open: [own(2)], prs: { "2": {} } })
    const file = w.write("specs/spec-a.md", workSpec(BRANCH, "위험하다"))
    w.put({ ...request(1), source: "spec", key: file } as VerificationEvent, merge(1, "done"))
    await w.tick()
    assert.equal(w.state(2).status, "none")
    assert.deepEqual(w.github.calls, [])
  })

  test("같은 지시서로 PR 을 여러 번 열었으면 처음이 아니라 바로 앞 PR 이 머지됐는지를 본다", async (t) => {
    for (const [first, second, expected] of [
      ["CLOSED", "MERGED", "none"],
      ["MERGED", "CLOSED", "waiting"],
    ] as const) {
      const w = loop(t, { open: [own(3)], prs: { "1": { state: first }, "2": { state: second }, "3": {} } })
      const key = w.write("specs/spec-a.md", workSpec(BRANCH, "위험하다"))
      w.put({ ...request(1), source: "spec", key } as VerificationEvent, { ...request(2, "r2"), source: "spec", key } as VerificationEvent)
      await w.tick()
      assert.equal(w.state(3).status, expected, `${first} ${second}`)
    }
  })

  test("앞 PR 의 상태를 읽지 못하면 그 브랜치만 이번 틱에서 뺀다", async (t) => {
    const w = loop(t, { open: [own(2), own(3, { branch: "feat/y" })], prs: { "2": {}, "3": { headRefName: "feat/y" } } })
    const file = w.write("specs/spec-a.md", workSpec(BRANCH, "위험하다"))
    w.write("specs/spec-b.md", workSpec("feat/y", "위험하다"))
    w.put({ ...request(1), source: "spec", key: file } as VerificationEvent)
    w.github.failNext("pulls.viewJson", { kind: "timeout" })
    const { gaps, error } = await w.tick()
    assert.deepEqual([...(gaps?.keys() ?? [])], [BRANCH])
    assert.match(String(error), /앞 PR 1 이 머지됐는지 읽지 못했다/)
    assert.equal(verificationState(recordEvents(w.orch, "feat/y"), 3).status, "waiting")
  })

  test("형식이 틀린 지시서는 오류로만 알리고, 읽지 못한 지시서는 자동 머지를 건너뛰게 한다", async (t) => {
    const w = loop(t)
    w.write("specs/spec-a.md", "---\nversion: 1\n")
    const invalid = await w.tick()
    assert.equal(invalid.gaps?.size, 0)
    assert.match(String(invalid.error), /지시서 형식이 틀려/)
    // 폴더에 있는 지시서 하나를 읽을 권한이 없다. root 는 권한과 상관없이 읽으므로 그 파일의 읽기만 EACCES 로 던진다
    const read = fs.readFileSync
    const mocked = t.mock.method(fs, "readFileSync", ((path: fs.PathOrFileDescriptor, options?: BufferEncoding) => {
      if (String(path).endsWith(join("specs", "spec-a.md"))) throw Object.assign(new Error("EACCES: permission denied"), { code: "EACCES" })
      return read(path, options)
    }) as typeof fs.readFileSync)
    syncBuiltinESMExports()
    t.after(() => {
      mocked.mock.restore()
      syncBuiltinESMExports()
    })
    const unread = await w.tick()
    assert.equal(unread.gaps, null)
    assert.match(String(unread.error), /이번 틱은 자동 머지를 하지 않는다/)
  })
})

describe("보충: 등록하지 않을 것과 등록하지 못한 것", () => {
  const asSpec = (event: VerificationEvent, key: string) => ({ ...event, source: "spec", key }) as VerificationEvent
  const asVerify = (event: VerificationEvent, key: string) => ({ ...event, source: "verify-spec", key }) as VerificationEvent

  test("다른 맥에 넘긴 브랜치의 지시서는 등록하지 않고 자동 머지에서 빼지도 않는다", async (t) => {
    const w = loop(t)
    w.write("specs/spec-a.md", workSpec(BRANCH, "위험하다"))
    w.handOver()
    const { gaps, error } = await w.tick()
    assert.deepEqual([gaps?.size, error, w.events()], [0, null, []])
  })

  test("PR 을 열기 전에 등록한 검증을 PR 에 연결하지 못하면 그 PR 을 이번 틱에서 뺀다", async (t) => {
    const w = loop(t)
    const file = w.write("specs/spec-a.md", workSpec(BRANCH, "위험하다"))
    w.put(asSpec(request(null), file))
    w.github.failNext("pulls.list", { kind: "timeout" })
    const { gaps, error } = await w.tick()
    assert.deepEqual([...(gaps?.keys() ?? [])], [BRANCH])
    assert.match(String(error), /독립 검증을 등록하지 못했다/)
  })

  test("지워진 검증 지시서는 건너뛰고, 있는데 읽지 못한 검증 지시서는 자동 머지를 건너뛰게 한다", async (t) => {
    const w = loop(t)
    w.waits({ id: "w1", spec: join(w.repo, "verify-specs/none.md") })
    assert.deepEqual(await w.tick(), { gaps: new Map(), error: null })
    mkdirSync(join(w.repo, "verify-specs/dir.md"), { recursive: true })
    w.waits({ id: "w1", spec: join(w.repo, "verify-specs/dir.md") })
    const { gaps, error } = await w.tick()
    assert.equal(gaps, null)
    assert.match(String(error), /이번 틱은 자동 머지를 하지 않는다/)
  })

  test("대기 목록의 검증 지시서가 띄울 때 받은 번호로 이미 통과했거나 이어 띄우기를 기다리면 다시 등록하지 않는다", async (t) => {
    const w = loop(t)
    const spec = w.write("verify-specs/a.md", verifySpec("pr: 1"))
    w.put(asVerify(request(1), "K"), assign(1), pass(1, COMMIT))
    const before = w.events()
    w.waits({ id: "w1", spec, verification: "K" }, { id: "w2", spec, command: "resume", resumeDispatch: "ctx_a" })
    await w.tick()
    assert.deepEqual([w.events(), w.state().status], [before, "passed"])
  })

  test("띄운 기록이 없는 worker 가 떠 있어도 자동 머지를 멈추지 않는다", async (t) => {
    const w = loop(t)
    w.orca.workers = [live("ctx_hand")]
    assert.deepEqual(await w.tick(), { gaps: new Map(), error: null })
  })

  test("등록 번호 없이 띄운 검증 worker 는 자기 dispatch 를 번호로 등록한다", async (t) => {
    const w = loop(t)
    w.verifier("ctx_a")
    w.orca.workers = [live("ctx_a")]
    await w.tick()
    assert.deepEqual(
      w.events().flatMap((event) => (event.type === "request" ? [event.key] : [])),
      ["ctx_a"],
    )
  })

  test("남이 연 PR 을 검증하는 worker 도 그 PR 에 등록한다", async (t) => {
    const w = loop(t, { open: [] })
    w.others = [own(5, { branch: "feat/their", author: "other" })]
    w.verifier("ctx_a", {}, "pr: 5")
    w.orca.workers = [live("ctx_a")]
    await w.tick()
    assert.equal(verificationState(recordEvents(w.orch, "feat/their"), 5).status, "running")
  })

  test("행에 있어야 할 칸이 빠진 worker 목록은 읽지 못한 것으로 보아, 등록하지 않은 검증 worker 의 PR 을 뺀다", async (t) => {
    const w = loop(t)
    w.verifier("ctx_a")
    w.orca.workers = [{ dispatchId: "ctx_z" }]
    assert.deepEqual([...((await w.tick()).gaps?.keys() ?? [])], [BRANCH])
  })

  test("한 Run 의 목록만 읽지 못하면, 그 Run 의 등록하지 않은 검증 worker 의 PR 만 뺀다", async (t) => {
    const branches = ["feat/read", "feat/number", "feat/dispatch", "feat/no-run", "feat/handed", "feat/unknown"]
    const w = loop(t, { open: branches.map((branch, at) => own(at + 1, { branch })) })
    w.lists = { run_b: { ok: false, error: "가짜 실패" } }
    // 읽은 Run 의 목록에 없는 worker, 등록한 worker 둘, Run 을 모르는 worker, 다른 맥에 넘긴 브랜치의 worker
    w.verifier("ctx_read", {}, "pr: 1")
    w.verifier("ctx_number", { run: "run_b", verification: "K" }, "pr: 2")
    putRecord(w.orch, "feat/number", [asVerify(request(2), "K")])
    w.verifier("ctx_dispatch", { run: "run_b" }, "pr: 3")
    putRecord(w.orch, "feat/dispatch", [asVerify(request(3), "ctx_dispatch")])
    w.verifier("ctx_none", { run: null }, "pr: 4")
    w.handOver("feat/handed")
    w.verifier("ctx_handed", { run: "run_b" }, "pr: 5")
    w.launch({ dispatch: "ctx_impl", run: "run_b", spec: w.write("specs/spec-a.md", workSpec("feat/read", null)) })
    w.verifier("ctx_unknown", { run: "run_b" }, "pr: 6")
    const { gaps } = await w.tick()
    assert.deepEqual([...(gaps?.keys() ?? [])], ["feat/unknown"])
  })

  test("앞 담당자가 있는 Run 을 읽지 못했으면 이어 띄운 worker 로 바꾸지 않고, 모두 읽었는데 없으면 바꾼다", async (t) => {
    for (const [list, holder] of [
      [{ ok: false, error: "가짜 실패" }, "ctx_a"],
      [{ ok: true, rows: [] }, "ctx_b"],
    ] as const) {
      const w = loop(t)
      w.lists = { run_b: list as never }
      w.verifier("ctx_b", { verification: "K" })
      w.put(asVerify(request(1), "K"), assign(1))
      w.orca.workers = [live("ctx_b")]
      await w.tick()
      assert.equal(w.holder(), holder)
    }
  })

  test("코디네이터가 맡은 검증은 이어 띄운 worker 로 바꾸지 않는다", async (t) => {
    const w = loop(t)
    w.verifier("ctx_b", { verification: "K" })
    w.put(asVerify(request(1), "K"), { ...assign(1), assignee: { kind: "agent", run: "run_main" } } as VerificationEvent)
    w.orca.workers = [live("ctx_b")]
    const before = w.events()
    await w.tick()
    assert.deepEqual(w.events(), before)
  })

  test("이미 담당자였다가 바뀐 worker 는 다시 담당자로 적지 않는다", async (t) => {
    const w = loop(t)
    w.verifier("ctx_b", { verification: "K" })
    w.put(asVerify(request(1), "K"), assign(1, "r1", "ctx_b"), assign(1))
    w.orca.workers = [live("ctx_b"), completed("ctx_a")]
    await w.tick()
    assert.deepEqual([w.holder(), w.state().status], ["ctx_a", "stopped"])
  })

  test("앞 검증의 담당자가 새 검증도 맡았으면 새 검증의 담당자로 적는다", async (t) => {
    const w = loop(t)
    w.verifier("ctx_b", { verification: "K" })
    w.put(request(1), assign(1, "r1", "ctx_b"), pass(1, COMMIT), asVerify(request(1, "r2"), "K"))
    w.orca.workers = [live("ctx_b")]
    await w.tick()
    assert.deepEqual([w.holder(), w.state().round], ["ctx_b", "r2"])
  })

  test("같은 번호로 새 검증을 열었는데 그 담당자가 죽었으면, 이어 띄운 worker 를 새 검증의 담당자로 적는다", async (t) => {
    const w = loop(t)
    w.verifier("ctx_b", { verification: "K" })
    w.put(asVerify(request(1), "K"), assign(1), pass(1, COMMIT), asVerify(request(1, "r2"), "K"), assign(1, "r2"))
    w.orca.workers = [live("ctx_b"), completed("ctx_a")]
    await w.tick()
    assert.deepEqual([w.holder(), w.state().status, w.state().round], ["ctx_b", "running", "r2"])
  })

  test("맡긴 검증이 끝났거나 새 검증이 열렸으면, 늦게 이어 띄운 worker 를 담당자로 적지 않는다", async (t) => {
    for (const later of [[], [request(1, "r2")]]) {
      const w = loop(t)
      w.verifier("ctx_b", { verification: "K" })
      w.put(asVerify(request(1), "K"), assign(1), pass(1, COMMIT), ...later)
      w.orca.workers = [live("ctx_b")]
      const before = w.events()
      await w.tick()
      assert.deepEqual(w.events(), before)
    }
  })

  test("검증 지시서 없이 직접 맡긴 worker 는 그대로 두고 자동 머지를 멈추지 않는다", async (t) => {
    const w = loop(t)
    w.verifier("ctx_a")
    w.put(request(1), assign(1))
    w.orca.workers = [live("ctx_a")]
    const before = w.events()
    const { gaps } = await w.tick()
    assert.deepEqual([gaps?.size, w.events()], [0, before])
  })

  test("같은 브랜치의 앞 PR 을 머지한 뒤 작업 표시가 있는 새 PR 을 열어도, 앞 PR 의 다른 지시서는 옮기지 않는다", async (t) => {
    const w = loop(t, { open: [own(2, { body: cloudMark("job0") })] })
    const done = w.write("specs/spec-done.md", workSpec(BRANCH, "위험하다"))
    const spec = w.write("specs/spec-cloud.md", workSpec(BRANCH, null))
    w.write(".orch/state/cloud-sessions.json", JSON.stringify([cloudRow("job0", w.repo, { spec, branch: BRANCH, specBranch: BRANCH, state: "pr-open", pr: 2, prBy: "mark" })]))
    w.put(asSpec(request(1), done), merge(1, "done"))
    await w.tick()
    assert.equal(w.state(2).status, "none")
  })

  test("닫힌 앞 PR 을 머지된 것으로 기억하지 않아, 다음 틱에 읽은 앞 PR 의 지시서도 새 PR 로 옮긴다", async (t) => {
    const w = loop(t, { open: [own(2)] })
    w.github.state.prs[1] = { state: "CLOSED" }
    const specs = ["specs/spec-first.md", "specs/spec-second.md"]
    w.put(...specs.map((spec, at) => asSpec(request(1, `r${at}`), join(w.repo, spec))))
    for (const spec of specs) {
      w.write(spec, workSpec(BRANCH, "위험하다"))
      await w.tick()
    }
    const moved = w.events().filter((event) => event.type === "request" && event.pr === 2)
    assert.equal(moved.length, 2)
  })
})

describe("클라우드 지시서에 미리 적은 독립 검증 선택", () => {
  const NO_NEED = "문서만 고친다"
  // 클라우드에서 시작해 PR 1 을 연 작업이고, 자동 머지를 켠 저장소다. merge 는 지시서의 merge 칸이다
  function cloud(t: TestContext, merge: string | null, record: Partial<CloudRecord> = {}, open = [own(1)]) {
    const w = loop(t, { open })
    w.auto = true
    const text = (value: string | null, branch = BRANCH) => workSpec(branch, null).replace("permissions: []", `cloud: only\n${value === null ? "" : `merge: ${value}\n`}permissions: []`)
    const spec = w.write("specs/spec-cloud.md", text(merge))
    const records = (...rows: Partial<CloudRecord>[]) =>
      w.write(
        ".orch/state/cloud-sessions.json",
        JSON.stringify(rows.map((row, at) => cloudRow(`job${at}`, w.repo, { spec, branch: BRANCH, specBranch: BRANCH, state: "pr-open", pr: 1, prBy: "mark", ...row }))),
      )
    records(record)
    return Object.assign(w, {
      spec,
      text,
      records,
      // 자동 머지의 두 검증 조건이 보는 값. 고르지 않았거나 막는 이유가 있으면 머지하지 않는다
      gate: () => [hasChoice(w.events(), 1), verificationHold(w.events(), 1)?.code ?? null],
      missing: () => w.orca.sent.filter((body) => body.includes("고르지 않았다")).length,
    })
  }
  const only = `{no_verification: ${NO_NEED}}`

  test("필요 없음을 적은 클라우드 PR 은 지시서와 이유를 남겨 한 번 기록하고, 검증 때문에 기다리지 않는다", async (t) => {
    const w = cloud(t, only)
    const { gaps, error } = await w.tick()
    assert.deepEqual([gaps?.size, error], [0, null])
    const before = w.events()
    assert.deepEqual(
      before.map(({ id: _id, at: _at, ...rest }) => rest),
      [{ pr: 1, type: "choice", choice: "not-needed", dispatch: "job0", spec: { path: w.spec, reason: NO_NEED } }],
    )
    assert.deepEqual(parseVerification(renderVerification(BRANCH, before), BRANCH), { ok: true, events: before })
    assert.deepEqual(w.gate(), [true, null])
    await w.tick()
    assert.deepEqual([w.events(), w.missing(), w.github.calls], [before, 0, []])
  })

  test("세션 주소로 확인한 PR 에도 기록하고, 브랜치 이름만 같은 PR 과 근거가 없는 옛 기록의 PR 에는 기록하지 않는다", async (t) => {
    const address = cloud(t, only, { prBy: "address" })
    await address.tick()
    assert.deepEqual(address.gate(), [true, null])
    for (const record of [{ prBy: "branch" }, { prBy: undefined }, { pr: null, prBy: undefined }, { pr: 9 }] as Partial<CloudRecord>[]) {
      const w = cloud(t, only, record)
      await w.tick()
      assert.deepEqual([w.events(), w.gate()], [[], [false, null]], JSON.stringify(record))
    }
  })

  const NEED = "권한을 바꾼다"
  const needed = `{verification: ${NEED}}`

  test("필요를 적은 클라우드 PR 은 열리기 전부터 막히고, 검증을 통과하면 자동 머지의 두 검증 조건을 채운다", async (t) => {
    const w = cloud(t, needed, { pr: null, prBy: undefined }, [])
    // 띄우기가 대기열에 넣기 전에 부르는 등록이다(worker/launch-worker.ts 의 registerLaunch)
    await w.as(null, () => registerSpec(w.repo, w.spec, w.text(needed), "K"))
    await w.tick()
    assert.deepEqual([w.state(null).status, w.events().length], ["waiting", 1])

    // 클라우드 세션이 PR 을 연 틱
    w.open = [own(1)]
    w.records({})
    await w.tick()
    const [asked, chosen, ...rest] = w.events()
    assert.deepEqual([asked.type, asked.pr, rest], ["request", 1, []])
    const { id: _id, at: _at, ...saved } = chosen
    assert.deepEqual(saved, { pr: 1, type: "choice", choice: "needed", dispatch: "job0", spec: { path: w.spec, reason: NEED } })
    // 루프의 자동 머지가 묻는 조건 표를 그대로 돌린다. CI 는 통과했다
    const waits = () =>
      judgeReadiness(
        {
          pr: { number: 1, head: COMMIT, base: "main", branch: BRANCH, draft: false },
          facts: {
            verification: { ok: true, value: w.events() },
            verificationCommit: { ok: true, value: null },
            checks: { ok: true, value: [{ name: "Tests", status: "COMPLETED", conclusion: "SUCCESS" }], head: COMMIT },
          },
        },
        { required: ["Tests"], allowFail: [], allowNoChecks: false, review: null, integrationRules: [], migrationDirs: {}, privateWords: false },
        { scope: "light", only: ["verification", "verification-choice", "ci"], auto: { attempted: false } },
      ).reasons.map((reason) => reason.code)
    assert.deepEqual(waits(), ["verification-waiting"])
    // 맥의 검증 worker 가 맡아 결과를 낸다
    const round = "round" in asked ? asked.round : ""
    const taken = assign(1, round)
    w.put(asked, chosen, taken, fail(1, COMMIT, round))
    assert.deepEqual(waits(), ["verification-failed"])
    w.put(asked, chosen, taken, pass(1, COMMIT, round))
    assert.deepEqual(waits(), [])
    const before = w.events()
    await w.tick()
    assert.deepEqual([w.events(), w.missing()], [before, 0])
  })

  test("필요를 적었어도 취소한 검증만 있거나, 그 작업의 PR 이 확실하지 않거나, 이미 고른 PR 이면 필요를 적지 않는다", async (t) => {
    const choices = (w: ReturnType<typeof cloud>) => w.events().flatMap((event) => (event.type === "choice" ? [event.choice] : []))
    const cancelled = cloud(t, needed)
    cancelled.put({ ...request(1), source: "spec", key: cancelled.spec } as VerificationEvent, cancel(1))
    await cancelled.tick()
    assert.deepEqual(cancelled.gate(), [false, null], "검증 없이 자동 머지가 열리지 않는다")
    const guessed = cloud(t, needed, { prBy: "branch" })
    await guessed.tick()
    assert.deepEqual([choices(guessed), guessed.gate()], [[], [false, "verification-waiting"]])
    const chosen = cloud(t, needed)
    chosen.put(choice(1, "not-needed"))
    await chosen.tick()
    assert.deepEqual([choices(chosen), chosen.gate()], [["not-needed"], [true, "verification-waiting"]])
  })

  test("cloud: true 로 클라우드에서 시작한 작업도 필요를 적으면 그 선택을 기록한다", async (t) => {
    const w = cloud(t, needed)
    w.write("specs/spec-cloud.md", w.text(needed).replace("cloud: only", "cloud: true"))
    await w.tick()
    assert.deepEqual(w.gate(), [true, "verification-waiting"])
  })

  test("세션이 지시서와 다른 이름의 브랜치로 PR 을 열어도 필요를 적은 검증은 그 PR 을 막는다", async (t) => {
    const w = cloud(t, needed, { branch: "claude/renamed" }, [own(1, { branch: "claude/renamed" })])
    await w.tick()
    await w.tick()
    const events = recordEvents(w.orch, "claude/renamed")
    assert.deepEqual([events.map((event) => event.type), verificationHold(events, 1)?.code], [["request"], "verification-waiting"])
    const none = cloud(t, null, { branch: "claude/renamed" }, [own(1, { branch: "claude/renamed" })])
    await none.tick()
    assert.deepEqual(recordEvents(none.orch, "claude/renamed"), [])
  })

  // 띄울 때 등록한 뒤 세션이 다른 이름의 브랜치로 PR 1 을 연 저장소
  async function renamed(t: TestContext, record: Partial<CloudRecord> = {}) {
    const w = cloud(t, needed, { branch: "claude/renamed", ...record }, [own(1, { branch: "claude/renamed" })])
    await w.as(null, () => registerSpec(w.repo, w.spec, w.text(needed), "K"))
    return Object.assign(w, { held: () => verificationHold(recordEvents(w.orch, "claude/renamed"), 1)?.code ?? null })
  }

  test("이름이 다른 브랜치의 PR 은 작업 표시로 확인하지 못했거나 지시서가 바뀌었어도, 띄울 때 등록한 검증으로 막는다", async (t) => {
    const guessed = await renamed(t, { prBy: "branch" })
    await guessed.tick()
    assert.equal(guessed.held(), "verification-waiting")
    for (const text of ["---\nversion: 1\n", workSpec("feat/next", null)]) {
      const w = await renamed(t)
      w.write("specs/spec-cloud.md", text)
      await w.tick()
      assert.equal(w.held(), "verification-waiting", text)
    }
    const gone = await renamed(t)
    renameSync(gone.spec, `${gone.spec}.old`)
    await gone.tick()
    assert.equal(gone.held(), "verification-waiting")
  })

  // 작업 표시를 코드 블록에 인용한 본문. 표시 한 줄이 있어 prBy 는 mark 로 적힌다
  const quoted = `예시\n\`\`\`\n${cloudMark("job0")}\n\`\`\`\n`

  test("루프가 등록하기 전에 맥에서 이어받았어도, 그 작업이 연 PR 이면 필요를 적은 검증으로 막는다", async (t) => {
    for (const [prBy, body] of [
      ["mark", cloudMark("job0")],
      ["mark", ""],
      ["address", ""],
      ["branch", `\`${cloudMark("job0")}\``],
    ] as const) {
      const w = await renamed(t, { prBy })
      w.open = [own(1, { branch: "claude/renamed", body })]
      w.write("specs/spec-mac.md", workSpec("claude/renamed", null))
      w.launch({ dispatch: "ctx_mac", terminal: "term_mac", spec: join(w.repo, "specs/spec-mac.md"), branch: "claude/renamed" })
      await w.tick()
      assert.equal(w.held(), "verification-waiting", `${prBy} ${body}`)
    }
  })

  test("같은 지시서로 머지한 앞 PR 의 요청은 옮기지 않고 지금 지시서의 칸을 따른다", async (t) => {
    for (const [now, held] of [
      [only, null],
      [needed, "verification-waiting"],
    ] as const) {
      const w = await renamed(t)
      w.put({ ...request(9), source: "spec", key: w.spec } as VerificationEvent, merge(9, "done"))
      w.write("specs/spec-cloud.md", w.text(now))
      await w.tick()
      assert.equal(w.held(), held)
    }
  })

  test("닫힌 앞 PR 의 요청은 새 PR 로 옮기고, 앞 PR 의 상태는 한 번만 조회한다", async (t) => {
    const w = await renamed(t)
    w.put({ ...request(9), source: "spec", key: w.spec } as VerificationEvent)
    w.github.state.prs["9"] = { headRefName: BRANCH, state: "CLOSED", closedAt: null, isCrossRepository: false }
    await w.tick()
    assert.equal(w.held(), "verification-waiting")
    const asked = w.github.calls.length
    await w.tick()
    assert.deepEqual([w.github.calls.length, w.held()], [asked, "verification-waiting"])
  })

  // 작업 job0 의 기록에는 PR 1 이 확실한 것으로 적혀 있고, 작업 표시를 넣은 PR 2 가 열려 있다
  const MARK = cloudMark("job0")
  const second = (branch: string, body = MARK) => own(2, { branch, body })
  const oldPr = (w: ReturnType<typeof cloud>, state: string, number = 1) => void (w.github.state.prs[String(number)] = { headRefName: BRANCH, state, closedAt: null, isCrossRepository: false })

  test("같은 작업이 다른 이름의 브랜치로 둘째 PR 을 열면, 앞 PR 이 열려 있든 닫혔든 필요를 적은 검증으로 막고 알린다", async (t) => {
    const LATER = "claude/second"
    for (const first of ["OPEN", "CLOSED"]) {
      const w = cloud(t, needed, {}, [own(1, { body: MARK })])
      await w.as(null, () => registerSpec(w.repo, w.spec, w.text(needed), "K"))
      await w.tick()
      oldPr(w, first)
      w.open = [...(first === "OPEN" ? [own(1, { body: MARK })] : []), second(LATER)]
      const { gaps } = await w.tick()
      const events = recordEvents(w.orch, LATER)
      assert.deepEqual([events.map((event) => event.type), verificationHold(events, 2)?.code, gaps?.size], [["request"], "verification-waiting", 0], first)
      assert.ok(
        w.holds().some((body) => body.startsWith("#2 ")),
        first,
      )
      const asked = w.github.calls.length
      await w.tick()
      assert.deepEqual([recordEvents(w.orch, LATER), w.github.calls.length], [events, asked], "다음 틱에는 늘지 않는다")
    }
  })

  test("둘째 PR 은 세션 주소로도 찾고, 지시서를 바꿔 썼어도 막는다. 다른 작업의 표시가 함께 있어도 막고, 자기 표시를 인용만 했으면 옮기지 않는다", async (t) => {
    const LATER = "claude/second"
    const address = "https://claude.ai/code/session_abc123"
    for (const [body, held] of [
      [MARK, true],
      [`고쳤다\n\n${address}`, true],
      [quoted, false],
      [`\`${MARK}\``, false],
      [`${MARK}\n${cloudMark("other")}`, true],
      [`${MARK}\n\n\`\`\`\n${cloudMark("other")}\n\`\`\`\n> ${cloudMark("third")}`, true],
      ["https://claude.ai/code/session_zzz", false],
      ["", false],
    ] as const) {
      const w = cloud(t, needed, { url: address }, [own(1)])
      await w.as(null, () => registerSpec(w.repo, w.spec, w.text(needed), "K"))
      w.write("specs/spec-cloud.md", workSpec("feat/next", null))
      w.open = [own(1), second(LATER, body)]
      await w.tick()
      assert.equal(verificationHold(recordEvents(w.orch, LATER), 2)?.code === "verification-waiting", held, body)
    }
  })

  // 막는 지적으로 끝난 뒤 닫힌 PR 의 검증 기록
  const blocked = (pr: number) => [request(pr), assign(pr), fail(pr, COMMIT, "r1", "found")]
  const REASON = /지시서에 필요 없음을 적었지만 .*(?:다른 PR #\d+ |연 PR 을 모른다).*`orch verification request 2 .*통과한 뒤 `orch queue merge 2`\. 필요 없으면 바로/s

  test("필요 없음은 이 작업의 첫 PR 에만 적는다. 다른 PR 이나 그 검증 기록이 있으면 GitHub 에 묻지 않고 이유와 할 일을 한 번 알린다", async (t) => {
    const LATER = "claude/second"
    const cases: [string, (w: ReturnType<typeof cloud>) => void][] = [
      ["닫고 다시 열어 기록의 번호가 앞 PR 이다", (w) => w.records({})],
      ["앞 PR 에 작업 표시가 없어 기록의 번호가 새 PR 로 바뀌었고, 앞 PR 은 막는 지적으로 끝났다", (w) => w.put(...blocked(1))],
      ["같은 지시서로 다시 띄워 기록에 처음부터 새 PR 이 적혔고, 앞 PR 은 막는 지적으로 끝났다", (w) => (w.records({ startedAt: 2, pr: 2 }, { startedAt: 1 }), w.put(...blocked(1)))],
      ["막는 지적이 다른 이름의 브랜치로 연 중간 PR 에 있다", (w) => (w.records({}), putRecord(w.orch, LATER, blocked(3)))],
      [
        "다시 띄웠고, 막는 지적이 앞 작업이 다른 이름의 브랜치로 연 PR 에 있다",
        (w) => (w.records({ startedAt: 2, pr: 2 }, { startedAt: 1, pr: null, prBy: undefined, branch: LATER }), putRecord(w.orch, LATER, blocked(3))),
      ],
      [
        "앞 작업이 지시서의 브랜치를 바꾸기 전에 막는 지적을 받았다",
        (w) => (w.records({ startedAt: 2, pr: 2 }, { startedAt: 1, pr: null, prBy: undefined, branch: LATER, specBranch: LATER }), putRecord(w.orch, LATER, blocked(3))),
      ],
      [
        "막는 지적이 맥에서 같은 지시서로 띄운 worker 의 PR 에 있다",
        (w) => {
          w.launch({ dispatch: "ctx_mac", terminal: "term_mac", spec: w.spec, branch: LATER })
          putRecord(w.orch, LATER, blocked(3))
        },
      ],
      ["앞 작업이 PR 번호 없이 끝나, 뒤늦게 연 PR 이 있는지 모른다", (w) => w.records({ startedAt: 2, pr: 2 }, { startedAt: 1, state: "ended", launchedAt: 1, pr: null, prBy: undefined })],
      ["번호를 바꾸기 전의 PR 이 남아 있다", (w) => w.records({ pr: 2, oldPr: { number: 1, branch: LATER } })],
      ["다른 이름의 브랜치로 연 PR 이 열려 있다", (w) => (w.open = [second(BRANCH), own(3, { branch: LATER, body: MARK })])],
      ["같은 브랜치의 다른 PR 이 열려 있다", (w) => (w.open = [second(BRANCH), own(3)])],
      ["앞 PR 의 검증을 취소했다", (w) => w.put(request(1), cancel(1))],
      ["앞 PR 에 선택만 있다", (w) => w.put(choice(1, "not-needed"))],
      ["앞 PR 을 머지했다", (w) => w.put(merge(1, "done"))],
    ]
    for (const [why, change] of cases) {
      const w = cloud(t, only, { pr: 2 })
      w.open = [second(BRANCH)]
      change(w)
      const before = w.events()
      const { error } = await w.tick()
      await w.tick()
      const sent = w.orca.sent.filter((body) => body.startsWith("#2 ") && body.includes("고르지 않았다"))
      assert.deepEqual([w.events(), error, sent.length, w.github.calls], [before, null, 1, []], why)
      assert.match(sent[0], REASON, why)
    }
  })

  // 앞 시도 job1, job2, ... 가 터미널을 연 뒤 attempts 대로 끝났고, 다시 시작한 job0 이 첫 PR 을 연 저장소
  function restarted(t: TestContext, ...attempts: ((row: CloudRecord) => void)[]) {
    const w = cloud(t, only)
    w.records({ startedAt: 9 }, ...attempts.map((_, at) => ({ state: "starting" as const, startedAt: at + 1, launchedAt: at + 1, pr: null, prBy: undefined })))
    w.as(null, () => attempts.forEach((attempt, at) => assert.ok(updateCloudRecord(w.repo, `job${at + 1}`, attempt))))
    return w
  }
  const noSession = (row: CloudRecord) => failCloud(row, "Unable to create cloud session", 3)

  test("앞 시도가 세션을 만들지 못해 다시 시작한 작업이면 첫 PR 에 필요 없음을 적고 알리지 않는다", async (t) => {
    const w = restarted(t, noSession, noSession)
    const { error } = await w.tick()
    assert.deepEqual([error, w.gate(), w.missing(), w.github.calls], [null, [true, null], 0, []])
  })

  test("앞 시도의 세션이 만들어진 뒤 실패했거나 만들어졌는지 모르면, 필요 없음을 적지 않고 그 시도의 PR 을 모른다고 한 번 알린다", async (t) => {
    const made = (row: CloudRecord) => {
      runCloud(row, { url: "https://claude.ai/code/session_abc123" })
      endCloud(row, "메인이 끝냈다", 3)
    }
    const unsure = (row: CloudRecord) => {
      runCloud(row, { note: "시작 결과를 읽지 못했다" })
      endCloud(row, "메인이 끝냈다", 3)
    }
    for (const [why, id, attempts] of [
      ["세션이 만들어진 뒤 실패했다", "job1", [made]],
      ["세션이 만들어졌는지 모른다", "job1", [unsure]],
      ["세션을 만들지 못한 시도와 만든 시도가 함께 있다", "job2", [noSession, made]],
    ] as const) {
      const w = restarted(t, ...attempts)
      const { error } = await w.tick()
      await w.tick()
      const sent = w.orca.sent.filter((body) => body.includes("고르지 않았다"))
      assert.deepEqual([error, w.events(), sent.length, w.github.calls], [null, [], 1, []], why)
      assert.ok(sent[0].includes(`지시서에 필요 없음을 적었지만 같은 일로 띄운 작업 ${id} 이 연 PR 을 모른다`), `${why}: ${sent[0]}`)
    }
  })

  test("같은 작업의 다른 브랜치 기록을 읽지 못하면 필요 없음을 적지 않고 오류로 알린다", async (t) => {
    const w = cloud(t, only, { pr: 2 })
    w.records({ startedAt: 2, pr: 2 }, { startedAt: 1, pr: null, prBy: undefined, branch: "claude/second" })
    putRecord(w.orch, "claude/second", [request(3)])
    writeFileSync(recordFile(w.orch, "claude/second"), "{")
    w.open = [second(BRANCH)]
    const { error } = await w.tick()
    assert.equal(hasChoice(w.events(), 2), false)
    assert.match(String(error), /#2 지시서에 적은 독립 검증 선택을 기록하지 못했다/)
  })

  test("앞 PR 이 닫혔든 머지됐든, 작업 표시가 있는 새 PR 에는 GitHub 에 묻지 않고 필요를 등록하고 검증부터 안내한다", async (t) => {
    for (const events of [blocked(1), [request(1), assign(1), pass(1, COMMIT), merge(1, "done")]]) {
      const w = cloud(t, needed)
      w.put(...events.map((event) => (event.type === "request" ? ({ ...event, source: "spec", key: w.spec } as VerificationEvent) : event)))
      oldPr(w, "MERGED")
      w.open = [second(BRANCH)]
      await w.tick()
      assert.deepEqual([w.state(2).status, hasChoice(w.events(), 2), w.github.calls], ["waiting", false, []])
      const [sent] = w.orca.sent.filter((body) => body.includes("고르지 않았다"))
      assert.match(sent, /등록된 독립 검증부터 끝낸다\. .*통과한 뒤 `orch queue merge 2`$/)
    }
    // 표시가 없으면 머지한 앞 PR 의 지시서로 새 PR 을 막지 않는다
    const w = cloud(t, needed)
    w.put({ ...request(1), source: "spec", key: w.spec } as VerificationEvent, merge(1, "done"))
    w.open = [second(BRANCH, "")]
    await w.tick()
    assert.equal(w.state(2).status, "none")
  })

  test("작업 표시가 여럿인 PR 에는 필요를 적은 작업의 검증을 모두 등록한다", async (t) => {
    const w = cloud(t, needed)
    const other = w.write("specs/spec-other.md", w.text("{verification: 다른 이유}", "feat/other"))
    w.records({}, { spec: other, branch: "feat/other", specBranch: "feat/other", pr: null, prBy: undefined })
    w.open = [own(1), second("claude/both", `${MARK}\n${cloudMark("job1")}`)]
    await w.tick()
    const keys = recordEvents(w.orch, "claude/both").flatMap((event) => (event.type === "request" ? [event.key] : []))
    assert.deepEqual(keys.sort(), [w.spec, other].sort())
  })

  test("앞 PR 의 검증을 취소했으면 GitHub 에 묻지 않고 옮기지 않는다. 큐가 머지한 앞 PR 이면 지금 지시서를 본다", async (t) => {
    const cancelled = [{ ...request(9), source: "spec" }, cancel(9)] as const
    for (const [extra, held] of [
      [[], null],
      [[merge(9, "done")], "verification-waiting"],
    ] as const) {
      const w = await renamed(t)
      w.put({ ...cancelled[0], key: w.spec } as VerificationEvent, cancelled[1], ...extra)
      await w.tick()
      await w.tick()
      assert.deepEqual([w.held(), w.github.calls], [held, []])
    }
  })

  test("앞 PR 의 검증을 취소했어도 그 뒤 PR 에 다시 등록한 검증은 이름이 다른 브랜치의 새 PR 로 옮겨 막는다", async (t) => {
    const w = await renamed(t)
    const asked = (pr: number, round: string) => ({ ...request(pr, round), source: "spec", key: w.spec }) as VerificationEvent
    w.put(asked(8, "r1"), cancel(8), asked(9, "r2"))
    oldPr(w, "CLOSED", 9)
    await w.tick()
    assert.equal(w.held(), "verification-waiting")
  })

  test("클라우드 작업과 상관없는 PR 은 인계 기록이 깨져도 자동 머지에서 빼지 않는다", async (t) => {
    const w = cloud(t, only, { pr: 9 })
    w.write(".orch/state/handoffs/ho-20261224000000-abcd.json", "{")
    assert.equal((await w.tick()).gaps?.size, 0)
  })

  test("띄울 때 등록한 검증을 취소했거나, 표시를 인용한 다른 일의 PR 이면 옮겨 막지 않는다", async (t) => {
    const cancelled = await renamed(t)
    cancelled.put(...cancelled.events(), cancel(null))
    await cancelled.tick()
    assert.deepEqual(recordEvents(cancelled.orch, "claude/renamed"), [])
    const spec = await renamed(t)
    spec.write("specs/spec-mac.md", workSpec("claude/renamed", null))
    const launch = await renamed(t)
    launch.launch({ dispatch: "ctx_mac", terminal: "term_mac", spec: join(launch.repo, "specs/none.md"), branch: "claude/renamed" })
    const other = await renamed(t)
    other.records({ branch: "claude/renamed" }, { pr: null, prBy: undefined, branch: "claude/renamed", specBranch: "claude/renamed" })
    for (const w of [spec, launch, other]) {
      w.open = [own(1, { branch: "claude/renamed", body: quoted })]
      await w.tick()
      assert.deepEqual(recordEvents(w.orch, "claude/renamed"), [])
    }
  })

  test("이름이 다른 브랜치의 PR 인데 띄울 때의 검증 기록을 읽지 못하면 그 PR 만 이번 틱에서 뺀다", async (t) => {
    const w = await renamed(t)
    writeFileSync(w.file, "{")
    const { gaps } = await w.tick()
    assert.deepEqual([...(gaps?.keys() ?? [])], ["claude/renamed"])
  })

  test("아무것도 적지 않은 PR 은 지금처럼 선택을 기다리고 한 번 알린다. 뒤늦게 적으면 그때 기록한다", async (t) => {
    const w = cloud(t, null)
    await w.tick()
    await w.tick()
    assert.deepEqual([w.events(), w.gate(), w.missing()], [[], [false, null], 1])
    w.write("specs/spec-cloud.md", w.text(only))
    await w.tick()
    assert.deepEqual(w.gate(), [true, null])
  })

  test("필요 없음을 기록한 뒤 검증을 요청하면 그 요청이 이겨 막히고, 선택을 다시 적지 않는다", async (t) => {
    const w = cloud(t, only)
    await w.tick()
    w.put(...w.events(), request(1))
    const before = w.events()
    await w.tick()
    assert.deepEqual([w.events(), w.gate()], [before, [true, "verification-waiting"]])
  })

  test("이미 다른 선택이나 검증 요청, 취소한 검증이 있으면 덮지 않는다", async (t) => {
    for (const events of [[choice(1, "needed")], [request(1)], [request(1), cancel(1)], [request(null)]]) {
      const w = cloud(t, only)
      w.put(...events)
      await w.tick()
      assert.deepEqual(
        w.events().map(({ id }) => id),
        events.map(({ id }) => id),
      )
    }
  })

  test("같은 브랜치의 다른 지시서가 필요를 적었으면 그 등록이 먼저라 필요 없음을 적지 않는다", async (t) => {
    const w = cloud(t, only)
    w.write("specs/spec-b.md", workSpec(BRANCH, "위험하다"))
    await w.tick()
    assert.deepEqual(w.gate(), [false, "verification-waiting"])
  })

  test("이 PR 의 머지를 시도한 기록은 필요 없음을 막지 않는다", async (t) => {
    const w = cloud(t, only)
    w.put(merge(1, "attempt"), merge(1, "failed"))
    const waits = fakeWaits(t)
    await w.tick()
    assert.deepEqual(w.gate(), [true, null])
    // 등록 전에 PR 이 열려 있는지 세 번 확인하고 사이마다 5초씩 쉰다
    assert.deepEqual(waits, [5000, 5000])
  })

  test("같은 브랜치의 것일 수 있는 지시서를 읽어 내지 못하면 기록하지 않고 알리며, 고치면 다음 틱에 기록한다", async (t) => {
    const broken = (branch: string) => workSpec(branch, "위험하다").replace("permissions: []", "unknown_key: 1\npermissions: []")
    for (const text of [broken(BRANCH), broken(BRANCH).replace(`branch: ${BRANCH}\n`, ""), broken("feat//x"), broken("feat/ x")]) {
      const w = cloud(t, only)
      w.write("specs/spec-b.md", text)
      const { gaps, error } = await w.tick()
      assert.deepEqual([w.events(), w.gate(), gaps?.size], [[], [false, null], 0])
      assert.match(String(error), /지시서 형식이 틀려/)
      assert.match(String(error), /#1 이 PR 의 것일 수 있는 지시서를 읽어 내지 못해/)
      w.write("specs/spec-b.md", workSpec("feat/other", null))
      await w.tick()
      assert.deepEqual(w.gate(), [true, null])
    }
    const other = cloud(t, only)
    other.write("specs/spec-b.md", broken("feat/other"))
    await other.tick()
    assert.deepEqual(other.gate(), [true, null], "다른 브랜치의 지시서는 막지 않는다")
  })

  test("대상을 읽지 못한 검증 지시서가 띄우기를 기다리면 기록하지 않는다", async (t) => {
    const w = cloud(t, only)
    w.waits({ id: "wait-1", spec: w.write("verify-specs/bad.md", verifySpec("target: -bad", "검증")) })
    const { error } = await w.tick()
    assert.match(String(error), /검증 지시서의 대상을 읽지 못했다.*#1 이 PR 의 것일 수 있는/s)
    assert.deepEqual(w.gate(), [false, null])
  })

  test("PR 번호로 대상을 적은 검증 지시서의 형식이 틀리면 알리고 기록하지 않는다. 다른 PR 의 것이면 기록한다", async (t) => {
    // 검증 지시서의 branch 는 대상이 아니라 검증하는 쪽의 브랜치다
    const broken = (line: string) => verifySpec(line, "검증").replace("kind: verify\n", "kind: verify\nunknown_key: 1\n")
    const put = {
      wait: (w: ReturnType<typeof cloud>, spec: string) => w.waits({ id: "wait-1", spec }),
      live: (w: ReturnType<typeof cloud>, spec: string) => {
        w.verifier("ctx_v", { spec })
        w.orca.workers = [live("ctx_v")]
      },
    }
    for (const place of [put.wait, put.live]) {
      for (const [line, chosen] of [
        ["pr: 1", false],
        ["pr:", false],
        ["pr: PR1", false],
        ["pr: 1x", false],
        ["target: feat//x", false],
        ["target: feat/other zzz", false],
        ["target: feat/other 0123abc 메모", false],
        ["target: feat/other", true],
        ["pr: 12", true],
        ["target: feat/other 0123abc # 메모", true],
      ] as const) {
        const w = cloud(t, only)
        place(w, w.write("verify-specs/bad.md", broken(line)))
        const { error } = await w.tick()
        assert.match(String(error), /지시서 형식이 틀려 검증 지시서인지 보지 못했다/)
        assert.deepEqual(w.gate(), [chosen, null], line)
      }
    }
  })

  test("형식이 틀린 지시서의 대상은 프론트매터의 칸만 보고, git 이 받는 브랜치 이름이면 다른 PR 의 것으로 본다", async (t) => {
    const example = "\n```yaml\nkind: work\nbranch: feat/other\n```\n"
    for (const [branch, chosen] of [
      ["feat//x", false],
      ["feat..x", false],
      ["null", false],
      ["[feat/x]", false],
      ["feat/결제 # 메모", true],
      ['"feat/other"', true],
    ] as const) {
      const w = cloud(t, only)
      w.write("specs/spec-bad.md", `${workSpec("feat/other", "위험하다").replace("branch: feat/other\n", `branch: ${branch}\nunknown_key: 1\n`)}${example}`)
      const { error } = await w.tick()
      assert.match(String(error), /지시서 형식이 틀려/)
      assert.deepEqual(w.gate(), [chosen, null], branch)
    }
    // 종류를 둘 적은 지시서는 검증 지시서일 수 있어, 구현 지시서의 브랜치로 읽지 않는다
    const twice = cloud(t, only)
    twice.write("specs/spec-bad.md", workSpec("feat/other", "위험하다").replace("kind: work\n", "kind: work\nkind: verify\n"))
    await twice.tick()
    assert.deepEqual(twice.gate(), [false, null])
    // 닫지 않은 프론트매터는 어디까지인지 모른다
    const open = cloud(t, only)
    open.write("specs/spec-bad.md", `---\nversion: 1\nkind: work\n${example}`)
    await open.tick()
    assert.deepEqual(open.gate(), [false, null])
  })

  test("작업 표시를 인용해 그 작업의 PR 로 잡힌 다른 브랜치의 PR 에는 기록하지 않는다", async (t) => {
    const w = cloud(t, only, {}, [own(1, { branch: "feat/mac" })])
    await w.tick()
    assert.deepEqual([w.events(), recordEvents(w.orch, "feat/mac")], [[], []])
  })

  test("이번 틱에 그 브랜치의 검증을 등록하지 못했으면 기록하지 않는다", async (t) => {
    const w = cloud(t, only, { pr: 2 }, [own(2)])
    const file = w.write("specs/spec-b.md", workSpec(BRANCH, "위험하다"))
    w.put({ ...request(1), source: "spec", key: file } as VerificationEvent)
    w.github.failNext("pulls.viewJson", { kind: "timeout" })
    const { gaps } = await w.tick()
    assert.deepEqual([...(gaps?.keys() ?? [])], [BRANCH])
    assert.equal(hasChoice(w.events(), 2), false)
  })

  test("다른 맥에 인계한 브랜치에는 기록하지 않고 오류도 내지 않는다", async (t) => {
    const w = cloud(t, only)
    w.handOver()
    assert.deepEqual([(await w.tick()).error, w.events()], [null, []])
  })

  test("필요를 적은 브랜치를 다른 맥에 넘겨 검증 기록이 없어도 다른 PR 의 자동 머지를 멈추지 않는다", async (t) => {
    const w = cloud(t, needed)
    w.handOver()
    assert.deepEqual([await w.tick(), w.events()], [{ gaps: new Map(), error: null }, []])
  })

  test("다른 맥이 맡은 PR 에는 기록하지 않고, 담당을 읽지 못하면 이유를 남기고 다음 틱에 기록한다", async (t) => {
    const w = cloud(t, only)
    w.peer = () => true
    await w.tick()
    assert.deepEqual(w.events(), [])
    w.peer = () => {
      throw new Error("담당을 모른다")
    }
    assert.match(String((await w.tick()).error), /담당을 모른다/)
    assert.deepEqual(w.events(), [])
    w.peer = () => false
    await w.tick()
    assert.deepEqual(w.gate(), [true, null])
  })

  test("같은 PR 을 이어받은 작업이 있으면 나중에 시작한 작업의 지시서를 따른다", async (t) => {
    const w = cloud(t, only)
    const later = w.write("specs/spec-later.md", w.text(null))
    w.records({ startedAt: 1 }, { startedAt: 2, spec: later })
    await w.tick()
    assert.deepEqual(w.gate(), [false, null])
  })

  test("지시서가 없거나 형식이 틀렸거나 다른 브랜치의 일로 바뀌었거나 클라우드 표시가 빠졌으면 기록하지 않는다", async (t) => {
    for (const change of [
      (w: ReturnType<typeof cloud>) => w.records({ spec: "/none.md" }),
      (w: ReturnType<typeof cloud>) => w.write("specs/spec-cloud.md", "---\nversion: 1\n"),
      (w: ReturnType<typeof cloud>) => w.write("specs/spec-cloud.md", w.text(only, "feat/other")),
      (w: ReturnType<typeof cloud>) => w.write("specs/spec-cloud.md", w.text(only).replace("cloud: only\n", "")),
    ]) {
      const w = cloud(t, only)
      change(w)
      await w.tick()
      assert.deepEqual(w.gate(), [false, null])
    }
  })

  test("이 PR 과 상관없는 작업, 열린 PR, worker 의 기록은 필요 없음을 막지 않는다", async (t) => {
    const w = cloud(t, only, {}, [own(1), own(9, { branch: "feat/z" })])
    const other = w.write("specs/spec-other.md", w.text(null, "feat/z"))
    w.records({ launchedAt: 1 }, { spec: other, branch: "feat/z", specBranch: "feat/z", pr: 9 })
    putRecord(w.orch, "feat/z", [request(9)])
    w.launch({ dispatch: "ctx_z", spec: other, branch: "feat/z" })
    w.launch({ dispatch: "ctx_hand", branch: "feat/z" })
    w.launch({ dispatch: "ctx_same", spec: w.spec, branch: null })
    const { error } = await w.tick()
    assert.deepEqual([error, w.gate()], [null, [true, null]])
  })

  test("지시서의 브랜치만 같은 다른 작업이 연 PR 이 있으면 필요 없음을 적지 않는다", async (t) => {
    const w = cloud(t, only)
    w.records({ startedAt: 2 }, { startedAt: 1, spec: "/other.md", branch: "claude/second", pr: 3 })
    await w.tick()
    assert.deepEqual(w.gate(), [false, null])
  })

  test("작업 표시가 있어도 그 작업의 기록에 PR 이 없거나 확실하지 않으면 필요 없음을 적지 않는다", async (t) => {
    for (const record of [
      { pr: null, prBy: undefined },
      { prBy: "branch" },
      // 지시서의 브랜치를 바꾸기 전에 시작한 작업이다
      { specBranch: "feat/before" },
    ] as Partial<CloudRecord>[]) {
      const w = cloud(t, only, record, [own(1, { body: MARK })])
      await w.tick()
      assert.deepEqual(w.gate(), [false, null], JSON.stringify(record))
    }
  })

  test("같은 브랜치의 검증 worker 가 살아 있는지 모르는 틱에는 필요 없음을 적지 않는다", async (t) => {
    const w = cloud(t, only)
    w.lists = { run_b: { ok: false, error: "가짜 실패" } }
    w.verifier("ctx_v", { run: "run_b" })
    const { gaps } = await w.tick()
    assert.deepEqual([[...(gaps?.keys() ?? [])], w.gate()], [[BRANCH], [false, null]])
  })

  test("지시서가 없어진 작업의 PR 이 있어도 자동 머지를 멈추지 않는다", async (t) => {
    for (const branch of [BRANCH, "claude/renamed"]) {
      const w = cloud(t, needed, { spec: "/none.md", branch }, [own(1, { branch })])
      const { gaps, error } = await w.tick()
      assert.deepEqual([gaps?.size, error], [0, null], branch)
    }
  })

  test("같은 작업의 둘째 PR 이 있어도 필요를 적은 선택은 기록한다", async (t) => {
    const w = cloud(t, needed, {}, [own(1, { body: MARK }), second("claude/second")])
    await w.tick()
    assert.deepEqual(w.gate(), [true, "verification-waiting"])
  })

  test("작업 표시를 인용한 PR 이어도 그 브랜치를 맡은 다른 일이 없으면 필요를 적은 검증으로 막는다", async (t) => {
    const w = await renamed(t)
    w.records({ branch: "claude/renamed" }, { spec: "/other.md", branch: "feat/z", specBranch: "feat/z", pr: null, prBy: undefined })
    w.launch({ dispatch: "ctx_z", branch: "feat/z" })
    w.open = [own(1, { branch: "claude/renamed", body: quoted })]
    await w.tick()
    assert.equal(w.held(), "verification-waiting")
  })

  test("지시서의 칸을 지웠을 때, 앞 PR 이 GitHub 에서 머지됐으면 그 요청을 옮기지 않고 닫혔으면 옮긴다", async (t) => {
    for (const [state, held] of [
      ["MERGED", null],
      ["CLOSED", "verification-waiting"],
    ] as const) {
      const w = await renamed(t)
      w.put({ ...request(9), source: "spec", key: w.spec } as VerificationEvent)
      oldPr(w, state, 9)
      w.write("specs/spec-cloud.md", w.text(null))
      await w.tick()
      assert.equal(w.held(), held, state)
    }
  })

  test("등록할 대상을 모르는 틱에도 이미 있는 검증의 보류는 알린다", async (t) => {
    const w = cloud(t, only)
    w.put(request(1))
    w.write(".orch/queue/launch-wait.json", "{")
    const { gaps } = await w.tick()
    assert.deepEqual([gaps, w.holds().filter((body) => body.includes("독립 검증을 기다린다")).length], [null, 1])
  })

  test("클라우드 작업 기록이 깨졌으면 오류로 알리고 다른 PR 의 등록과 자동 머지는 멈추지 않는다", async (t) => {
    const w = cloud(t, only, {}, [own(1), own(2, { branch: "feat/y" })])
    w.write("specs/spec-b.md", workSpec("feat/y", "위험하다"))
    w.write(".orch/state/cloud-sessions.json", "{")
    const { gaps, error } = await w.tick()
    assert.equal(gaps?.size, 0)
    assert.match(String(error), /클라우드 작업의 독립 검증 선택을 확인하지 못했다.*다른 이름의 브랜치로 연 클라우드 PR 과 둘째 PR 은 .*막지 못했을 수 있다/)
    assert.deepEqual([w.gate(), verificationState(recordEvents(w.orch, "feat/y"), 2).status], [[false, null], "waiting"])
  })
})

describe("보충: 검증 worker 와 대기 목록", () => {
  test("등록 번호 없이 띄운 검증 worker 를 담당자와 함께 등록하고 다음 틱에는 늘지 않는다", async (t) => {
    const w = loop(t)
    w.verifier("ctx_a")
    w.orca.workers = [live("ctx_a")]
    await w.tick()
    assert.deepEqual([w.state().status, w.holder()], ["running", "ctx_a"])
    assert.deepEqual(w.github.calls, [])
    const before = w.events()
    await w.tick()
    assert.deepEqual(w.events(), before)
  })

  test("브랜치로 적은 검증 지시서는 그 브랜치의 열린 PR 에 등록한다", async (t) => {
    const w = loop(t)
    w.verifier("ctx_a", {}, `target: ${BRANCH}`)
    w.orca.workers = [live("ctx_a")]
    await w.tick()
    assert.equal(w.holder(), "ctx_a")
  })

  test("둘이 함께 떠 있으면 나중에 띄운 worker 가 담당자다", async (t) => {
    const w = loop(t)
    w.verifier("ctx_new")
    w.verifier("ctx_old")
    // Orca 는 최신 dispatch 부터 준다
    w.orca.workers = [live("ctx_new"), live("ctx_old")]
    await w.tick()
    await w.tick()
    assert.equal(w.holder(), "ctx_new")
  })

  test("끝난 검증 worker 와 열려 있지 않은 PR 의 검증 worker 는 등록하지 않는다", async (t) => {
    const w = loop(t)
    w.verifier("ctx_a")
    w.verifier("ctx_b", {}, "pr: 9")
    w.orca.workers = [completed("ctx_a"), live("ctx_b")]
    await w.tick()
    assert.deepEqual(w.events(), [])
    assert.deepEqual(w.github.calls, [])
  })

  test("등록만 되고 담당자가 빠졌으면 채운다", async (t) => {
    const w = loop(t)
    w.verifier("ctx_a", { verification: "K" })
    w.put({ ...request(1), source: "verify-spec", key: "K" } as VerificationEvent)
    w.orca.workers = [live("ctx_a")]
    await w.tick()
    assert.equal(w.holder(), "ctx_a")
  })

  test("이어 띄운 worker 의 담당자를 적지 못했으면 죽은 앞 담당자를 바꾸고, 살아 있으면 그대로 둔다", async (t) => {
    for (const [before, holder] of [
      [completed("ctx_a"), "ctx_b"],
      [live("ctx_a"), "ctx_a"],
    ] as const) {
      const w = loop(t)
      w.verifier("ctx_a", { verification: "K" })
      w.verifier("ctx_b", { verification: "K" })
      w.put({ ...request(1), source: "verify-spec", key: "K" } as VerificationEvent, assign(1))
      w.orca.workers = [live("ctx_b"), before]
      await w.tick()
      assert.equal(w.holder(), holder)
    }
  })

  test("앞 담당자가 일하는 중에 검증을 새로 맡기고 담당자를 적지 못했으면 새 worker 로 바꾼다", async (t) => {
    const w = loop(t)
    w.verifier("ctx_b", { verification: "K" })
    w.put(request(1), assign(1), { ...request(1), source: "verify-spec", key: "K" } as VerificationEvent)
    w.orca.workers = [live("ctx_b"), live("ctx_a")]
    await w.tick()
    assert.equal(w.holder(), "ctx_b")
  })

  test("통과한 뒤 이어 띄운 worker 는 새 검증을 열지 않는다", async (t) => {
    const w = loop(t)
    // 번호 없이 띄운 옛 worker(ctx_a)를 이어 띄우면 앞 dispatch 가 번호를 대신한다
    w.verifier("ctx_b", { verification: "ctx_a" })
    w.put(request(1), assign(1), pass(1, COMMIT))
    w.orca.workers = [live("ctx_b")]
    await w.tick()
    assert.equal(w.state().status, "passed")
  })

  test("대기 목록의 검증 지시서는 다시 띄울 때와 같은 번호로 등록하고, 끝난 항목과 리뷰 지시서는 등록하지 않는다", async (t) => {
    const w = loop(t)
    const spec = w.write("verify-specs/a.md", verifySpec("pr: 1"))
    const review = w.write(
      "verify-specs/r.md",
      verifySpec("pr: 1")
        .replace("kind: verify", "kind: review")
        .replace(/^branch:.*\n/m, ""),
    )
    w.waits({ id: "w0", spec, outcome: { kind: "x", text: "" } }, { id: "w1", spec: review })
    await w.tick()
    assert.deepEqual(w.events(), [])
    w.waits({ id: "w2", spec })
    await w.tick()
    await w.tick()
    assert.deepEqual(
      w.events().map((event) => event.type === "request" && [event.source, event.key]),
      [["verify-spec", "w2"]],
    )
  })

  test("대기 목록이나 살아 있는 worker 의 띄우기 기록을 읽지 못하면 자동 머지를 건너뛰게 한다", async (t) => {
    const queue = loop(t)
    queue.write(".orch/queue/launch-wait.json", "{")
    assert.equal((await queue.tick()).gaps, null)
    const launch = loop(t)
    launch.write(".orch/state/launched-workers/ctx_a.json", "{")
    launch.orca.workers = [completed("ctx_a")]
    assert.equal((await launch.tick()).gaps?.size, 0, "끝난 worker 의 기록은 보지 않는다")
    launch.orca.workers = [live("ctx_a")]
    assert.equal((await launch.tick()).gaps, null)
  })

  test("대상을 틀리게 적은 검증 지시서는 오류로만 알리고 나머지는 등록한다", async (t) => {
    const w = loop(t)
    w.verifier("ctx_bad", {}, 'target: "-x"')
    w.verifier("ctx_a")
    w.orca.workers = [live("ctx_bad"), live("ctx_a")]
    const { gaps, error } = await w.tick()
    assert.deepEqual([gaps?.size, w.holder()], [0, "ctx_a"])
    assert.match(String(error), /대상을 읽지 못했다/)
  })

  test("worker 목록을 읽지 못하면 등록하지 않은 검증 worker 의 PR 만 이번 틱에서 뺀다", async (t) => {
    const w = loop(t, { open: [own(1), own(2, { branch: "feat/y" })] })
    w.verifier("ctx_a")
    w.orca.fail = ["worker-list"]
    const { gaps } = await w.tick()
    assert.deepEqual([...(gaps?.keys() ?? [])], [BRANCH])
    assert.deepEqual(w.events(), [])
  })
})

describe("중단", () => {
  const running = [request(1), assign(1)]

  for (const [name, row] of [
    ["worker_done 을 보냈다", completed("ctx_a")],
    ["실패로 끝났다", live("ctx_a", { dispatchStatus: "failed", workerState: "failed" })],
    ["터미널이 사라졌다", live("ctx_a", { projection: { stage: { detail: "terminal_missing" } } })],
    ["dispatch 가 꺼졌다", live("ctx_a", { dispatchStatus: "dispatch_inactive" })],
    ["프로세스가 끝났다", live("ctx_a", { projection: { liveness: { verdict: "exited" } } })],
    ["반납됐다", completed("ctx_a", { terminalState: "released" })],
  ] as const) {
    test(`담당 worker 가 결과 없이 끝나면 중단으로 적는다: ${name}`, async (t) => {
      const w = loop(t)
      w.put(...running)
      w.orca.workers = [row]
      await w.tick()
      await w.tick()
      assert.equal(w.state().status, "stopped")
      assert.equal(w.events().length, 3, "중단은 한 번만 적는다")
    })
  }

  test("일하는 담당자, 결과가 나온 검증, 교체된 담당자의 끝은 중단으로 적지 않는다", async (t) => {
    for (const [events, rows, status] of [
      [running, [live("ctx_a")], "running"],
      [[...running, pass(1, COMMIT)], [completed("ctx_a")], "passed"],
      [[...running, assign(1, "r1", "ctx_b")], [completed("ctx_a"), live("ctx_b")], "running"],
    ] as const) {
      const w = loop(t)
      w.put(...events)
      w.orca.workers = [...rows]
      await w.tick()
      assert.equal(w.state().status, status)
    }
  })

  test("끝난 dispatch 의 터미널에 다시 맡긴 worker 는 터미널이 사라졌을 때만 중단이다", async (t) => {
    const w = loop(t)
    w.put(request(1), { ...assign(1), ended: true } as VerificationEvent)
    w.orca.workers = [completed("ctx_a")]
    await w.tick()
    assert.equal(w.state().status, "running")
    w.orca.workers = [completed("ctx_a", { projection: { liveness: { verdict: "exited" } } })]
    await w.tick()
    assert.equal(w.state().status, "stopped")
  })

  test("자동 재시도가 모두 끝난 멈춤만 중단이다. 처음 멈춘 틱과 사용 한도는 아니다", async (t) => {
    const w = loop(t)
    w.put(...running)
    w.orca.workers = [live("ctx_a")]
    const stall: Stall = { run: "run_main", terminal: "term_a", state: "error", hash: "", errors: 1, since: "2026-12-01T00:00:00Z", ticks: 1, fired: false }
    for (const [entry, status] of [
      [stall, "running"],
      [{ ...stall, state: "limited", fired: true }, "running"],
      [{ ...stall, fired: true }, "stopped"],
    ] as const) {
      w.stalls = { ctx_a: entry }
      await w.tick()
      assert.equal(w.state().status, status)
    }
  })

  test("Orca 를 읽지 못한 틱에는 그대로 두고, 목록에 없는 담당자는 맡은 Run 을 알 때만 중단이다", async (t) => {
    const w = loop(t)
    w.put(...running)
    w.orca.fail = ["worker-list"]
    await w.tick()
    assert.equal(w.state().status, "running")
    w.orca.fail = []
    await w.tick()
    assert.equal(w.state().status, "running", "맡은 Run 을 모른다")
    w.launch({ dispatch: "ctx_a" })
    await w.tick()
    assert.equal(w.state().status, "stopped")
  })

  test("끝난 dispatch 의 터미널에 다시 맡긴 worker 를 반납했으면 중단이다", async (t) => {
    const w = loop(t)
    w.put(request(1), { ...assign(1), ended: true } as VerificationEvent)
    w.orca.workers = [completed("ctx_a", { terminalState: "released" })]
    await w.tick()
    assert.equal(w.state().status, "stopped")
  })

  test("멈춘 담당자라도 사용 한도에 걸렸거나 일시 중지했으면 중단이 아니다", async (t) => {
    const fired: Stall = { run: "run_main", terminal: "term_a", state: "error", hash: "", errors: 1, since: "2026-12-01T00:00:00Z", ticks: 1, fired: true }
    for (const hold of ["limited", "paused"]) {
      const w = loop(t)
      w.put(...running)
      w.orca.workers = [live("ctx_a")]
      w.stalls = { ctx_a: fired }
      if (hold === "limited") w.limited.add("ctx_a")
      else await w.as(null, () => writePause({ dispatch: "ctx_a", run: "run_main", repo: w.repo, reason: "잠시 멈춘다", at: "2026-12-01T00:00:00.000Z" }))
      await w.tick()
      assert.equal(w.state().status, "running", hold)
    }
  })

  test("목록에 없는 담당자는 새로 읽은 목록에도 없을 때만 중단이다", async (t) => {
    for (const [fresh, status] of [
      [{ fail: ["worker-list"] }, "running"],
      [{ workers: [{ dispatchId: "ctx_z" }] }, "running"],
      [{ workers: [live("ctx_z"), live("ctx_a")] }, "running"],
      [{ workers: [live("ctx_z")] }, "stopped"],
    ] as const) {
      const w = loop(t)
      w.put(...running)
      w.launch({ dispatch: "ctx_a" })
      // 틱의 앞부분에서 읽은 목록이다. 그 뒤에 띄운 worker 는 없다
      w.lists = { run_main: { ok: true, rows: [] } }
      Object.assign(w.orca, fresh)
      const { error } = await w.tick()
      assert.deepEqual([w.state().status, error], [status, null], JSON.stringify(fresh))
    }
  })

  test("담당자가 사라졌는지 확인하는 사이 그 담당자가 통과를 적었으면 중단을 적지 않고 기록을 그대로 둔다", async (t) => {
    const w = loop(t, { open: [] })
    w.put(...running)
    w.launch({ dispatch: "ctx_a" })
    w.lists = { run_main: { ok: true, rows: [] } }
    const passed = [...running, pass(1, COMMIT)]
    Object.defineProperty(w.orca, "workers", { get: () => (w.put(...passed), [live("ctx_z")]) })
    const { error } = await w.tick()
    assert.deepEqual([w.events(), error], [passed, null])
  })

  test("머지한 PR 이나 다른 맥에 넘긴 브랜치의 담당자가 끝난 것은 적지 않는다", async (t) => {
    const merged = loop(t, { open: [] })
    merged.put(...running, merge(1, "done"))
    const handed = loop(t, { open: [] })
    handed.put(...running)
    handed.handOver()
    for (const w of [merged, handed]) {
      const before = w.events()
      w.orca.workers = [completed("ctx_a")]
      const { error } = await w.tick()
      assert.deepEqual([w.events(), error], [before, null])
    }
  })

  test("열린 PR 목록을 읽지 못한 틱에도 중단은 적고, 자동 머지는 건너뛰게 한다", async (t) => {
    const w = loop(t)
    w.others = null
    w.put(...running)
    w.orca.workers = [completed("ctx_a")]
    assert.deepEqual(await w.tick(), { gaps: null, error: null })
    assert.equal(w.state().status, "stopped")
  })

  test("깨진 검증 기록과 적지 못한 중단은 오류로 알린다", async (t) => {
    const w = loop(t, { open: [] })
    writeFileSync(putRecord(w.orch, "feat/broken", []), "{")
    w.put(...running)
    w.orca.workers = [completed("ctx_a")]
    // 넘긴 브랜치인지 확인하지 못해 중단을 적지 못한다
    w.write(".orch/state/handoffs/ho-20261224000000-abcd.json", "{")
    const { error } = await w.tick()
    assert.match(String(error), /기록이 깨졌다/)
    assert.match(String(error), /feat\/x: 독립 검증의 중단을 적지 못했다/)
    assert.equal(w.state().status, "running")
  })

  test("코디네이터가 맡은 검증은 다른 Run 이 메인일 때만 중단이다", async (t) => {
    const agent = (run: string) => ({ ...assign(1), assignee: { kind: "agent", run } }) as VerificationEvent
    for (const [run, connected, status] of [
      ["run_main", true, "running"],
      ["run_old", false, "running"],
      ["run_old", true, "stopped"],
    ] as const) {
      const w = loop(t)
      w.put(request(1), agent(run))
      w.orca.terminals = connected ? [{ handle: "term_main", agentIdentity: "claude", connected: true }] : []
      await w.tick()
      assert.equal(w.state().status, status, `${run} ${connected}`)
    }
  })
})

describe("보류 알림", () => {
  test("같은 PR, HEAD, 이유는 루프를 다시 시작해도 한 번만 알리고, HEAD 나 이유가 바뀌면 다시 알린다", async (t) => {
    const w = loop(t)
    w.put(request(1))
    await w.tick()
    await w.tick()
    assert.equal(w.holds().length, 1)
    assert.match(w.holds()[0], /^#1 HEAD aaaaaaaa 독립 검증을 기다린다.* 다음: .*orch verification request 1/)
    w.open = [own(1, { head: HEAD_B })]
    await w.tick()
    assert.equal(w.holds().length, 2)
    w.put(request(1), assign(1), stopped(1))
    await w.tick()
    await w.tick()
    assert.equal(w.holds().length, 3)
    assert.match(w.holds()[2], /결과 없이 끝났다/)
  })

  test("통과하거나 취소한 뒤 앞 검증의 막는 지적이 합쳐지면 다시 검증하라고 한 번만 알리고, 재검증을 통과하면 더 알리지 않는다", async (t) => {
    for (const end of [pass(1, COMMIT, "r2"), cancel(1, "r2")]) {
      const w = loop(t)
      // 통과한 커밋을 확인할 때 기준 브랜치와 겹친 파일이 없다고 답한다
      w.answerGit((line) => (line.includes("diff --no-renames -z --name-only") ? { code: 0, stdout: "", stderr: "", timedOut: false } : overlapGit(true)(line)))
      const events = [request(1), assign(1), stopped(1), request(1, "r2"), assign(1, "r2", "ctx_b"), end, fail(1, HEAD_B, "r1", "found")]
      w.put(...events)
      const { gaps, error } = await w.tick()
      await w.tick()
      assert.deepEqual([gaps?.size, error], [0, null])
      assert.equal(w.holds().length, 1, JSON.stringify(w.orca.sent))
      assert.match(w.holds()[0], /^#1 HEAD aaaaaaaa .*앞 독립 검증의 막는 지적이 합쳐졌다.* 다음: .*orch verification request 1/)
      w.orca.workers = [live("ctx_c")]
      const again = [...events, request(1, "r3"), assign(1, "r3", "ctx_c")]
      w.put(...again)
      await w.tick()
      assert.match(w.holds()[1], /독립 검증이 진행 중이다/)
      w.put(...again, pass(1, COMMIT, "r3"))
      const last = await w.tick()
      assert.deepEqual([last.error, w.holds().length], [null, 2])
    }
  })

  test("같은 HEAD 의 실패를 이미 알린 검증을 취소한 뒤 앞 검증의 막는 지적이 합쳐져도 새 이유로 알린다", async (t) => {
    const w = loop(t)
    const failed = [request(1), assign(1), stopped(1), request(1, "r2"), assign(1, "r2", "ctx_b"), fail(1, COMMIT, "r2")]
    w.put(...failed)
    await w.tick()
    w.put(...failed, cancel(1, "r2"), fail(1, HEAD_B, "r1", "found"))
    await w.tick()
    await w.tick()
    assert.equal(w.holds().length, 2, JSON.stringify(w.orca.sent))
  })

  test("보내지 못한 알림은 다음 틱에 다시 보낸다", async (t) => {
    const w = loop(t)
    w.put(request(1))
    w.orca.fail = ["send"]
    await w.tick()
    assert.equal(w.holds().length, 0)
    w.orca.fail = []
    await w.tick()
    assert.equal(w.holds().length, 1)
  })

  test("기록이 깨진 PR 은 알리고, 검증을 맡기지 않은 PR 은 알리지 않는다", async (t) => {
    const w = loop(t, { open: [own(1), own(2, { branch: "feat/y" })] })
    writeFileSync(w.put(), "{")
    putRecord(w.orch, "feat/y", [merge(2, "failed")])
    await w.tick()
    assert.equal(w.holds().length, 1)
    assert.match(w.holds()[0], /^#1 .*기록이 깨졌다/)
  })

  test("깨진 기록의 경로에서 비공개 낱말을 가리고, 가려도 같은 보류를 두 번 알리지 않는다", async (t) => {
    const w = loop(t)
    // 테스트 저장소의 폴더 이름에 든 낱말이다
    w.words("verification-world")
    writeFileSync(w.put(), "{")
    await w.tick()
    await w.tick()
    assert.equal(w.holds().length, 1)
    assert.match(w.holds()[0], /^#1 .*기록이 깨졌다.*\*\*\*/)
    assert.doesNotMatch(w.holds()[0], /verification-world/)
  })

  test("같은 HEAD 에서 취소하고 새로 맡긴 검증과, 닫았다 다시 연 PR 은 다시 알린다", async (t) => {
    const w = loop(t)
    w.put(request(1))
    await w.tick()
    w.put(request(1), cancel(1), request(1, "r2"))
    await w.tick()
    assert.equal(w.holds().length, 2)
    w.open = []
    await w.tick()
    w.open = [own(1)]
    await w.tick()
    assert.equal(w.holds().length, 3)
  })

  test("다른 맥이 맡은 PR 의 보류는 알리지 않는다", async (t) => {
    const w = loop(t)
    w.put(request(1))
    w.peer = () => true
    await w.tick()
    assert.deepEqual(w.holds(), [])
  })

  test("한 PR 을 알린 뒤 다음 PR 에서 예외가 나면 그 틱의 자동 머지를 건너뛰고, 앞 PR 은 다시 알리지 않는다", async (t) => {
    const w = loop(t, { open: [own(1), own(2, { branch: "feat/y" })] })
    w.put(request(1))
    w.peer = (number) => {
      if (number === 2) throw new Error("담당을 모른다")
      return false
    }
    const { gaps, error } = await w.tick()
    assert.equal(gaps, null)
    assert.match(String(error), /담당을 모른다/)
    await w.tick()
    assert.equal(w.holds().length, 1)
  })

  test("통과한 뒤 코드가 바뀌었으면 한 번 알리고 그 뒤로는 git 을 부르지 않는다", async (t) => {
    const w = loop(t, { open: [own(1, { head: HEAD_B })] })
    w.put(request(1), assign(1), pass(1, "c".repeat(40)))
    w.commits.add(HEAD_B)
    w.answerGit((line) => (/ fetch /.test(line) ? { code: 0, stdout: "", stderr: "", timedOut: false } : undefined))
    await w.tick()
    assert.equal(w.holds().length, 1, JSON.stringify(w.orca.sent))
    assert.match(w.holds()[0], /다시 독립 검증해야 한다.* 다음: .*orch verification request 1/s)
    await w.tick()
    assert.equal(w.holds().length, 1)
    assert.deepEqual(
      w.gitCalls.filter((line) => / fetch /.test(line)),
      [],
    )
  })
})

const CARRY_ON = JSON.stringify({ queue: { verification_carry_over: { enabled: true, reverify_paths: ["src/auth/**"], reverify_labels: ["security"] } } })
const CARRY_WITHOUT_BASE = JSON.stringify({ queue: { verification_carry_over: { enabled: true, reverify_paths: ["src/auth/**"], without_base_merge: true } } })

describe("앞 독립 검증을 이어 쓰는 저장소의 보류 알림", () => {
  const green = [{ name: "Tests", status: "COMPLETED", conclusion: "SUCCESS" }]
  function overlapped(t: TestContext, { config = CARRY_ON, merged = false, over = {} as PrFacts, rollup = green as Row[] } = {}) {
    const w = loop(t, { open: [own(1, { rollup })], prs: { "1": { headRefOid: COMMIT, labels: [], ...over } } })
    w.ciNames = new Map([[1, ["Tests"]]])
    if (config) w.write(".orch/config.json", config)
    w.answerGit(overlapGit(COMMIT, merged))
    w.put(request(1), assign(1), pass(1, COMMIT))
    return w
  }

  test("검증 상태는 기준 브랜치를 합친 CI 를 확인하지 않았다고 표시하고, 현재 CI 가 도는 중이면 통과로 표시하지 않는다", async (t) => {
    for (const running of [false, true]) {
      const rollup = running ? [{ name: "Tests", status: "IN_PROGRESS" }] : green
      const w = overlapped(t, { config: CARRY_WITHOUT_BASE, rollup })
      w.github.state.requiredChecks.main = ["Tests"]
      Object.assign(w.github.state.prs[1], { baseRefName: "main", statusCheckRollup: rollup, url: "https://github.com/o/r/pull/1" })
      const r = await w.run(null, "status", "1")
      assert.equal(r.code, 0, r.stderr)
      if (running) {
        assert.match(r.stdout, /아직 이어 쓰지 않는다/)
        assert.doesNotMatch(r.stdout, /독립 검증 이어 씀/)
      } else {
        assert.match(r.stdout, /독립 검증 이어 씀.*기준 브랜치를 합친 커밋의 CI 는 확인하지 않았다/)
      }
    }
  })

  test("이어 쓰는 PR 과 머지 큐가 기준 브랜치를 합치면 되는 PR 은 알리지도 오류로 적지도 않는다", async (t) => {
    for (const merged of [true, false]) {
      const w = overlapped(t, { merged })
      const { error } = await w.tick()
      assert.deepEqual([w.holds(), error], [[], null])
    }
  })

  test("다시 검증하도록 정한 라벨이 있거나 설정하지 않은 저장소면 지금처럼 다시 검증하라고 알린다", async (t) => {
    for (const options of [{ over: { labels: [{ name: "security" }] } }, { config: "" }]) {
      const w = overlapped(t, options)
      await w.tick()
      assert.equal(w.holds().length, 1, JSON.stringify(w.orca.sent))
      assert.match(w.holds()[0], /다시 독립 검증해야 한다/)
    }
  })

  test("필수 체크가 아직 나타나지 않았거나 이름을 모르면, 리뷰 체크만 끝났어도 재검증하라고 알리지 않는다", async (t) => {
    const review = [{ name: "claude-review", status: "COMPLETED", conclusion: "SUCCESS" }]
    for (const names of [new Map([[1, ["Tests"]]]), undefined]) {
      const w = overlapped(t, { merged: true, rollup: review })
      w.ciNames = names
      await w.tick()
      assert.deepEqual(w.holds(), [])
    }
    const done = overlapped(t, { merged: true, rollup: review })
    done.ciNames = new Map([[1, []]])
    await done.tick()
    assert.match(done.holds()[0], /리뷰 체크 말고 success 로 끝난 CI 체크가 없다/)
  })

  test("체크가 없어도 되는 저장소는 체크가 없는 채로 10분이 지나야 재검증하라고 한 번 알린다", async (t) => {
    const w = overlapped(t, { merged: true, rollup: [] })
    w.ciNames = new Map([[1, []]])
    w.allowNoChecks = true
    t.mock.timers.enable({ apis: ["Date"], now: Date.parse("2026-12-24T00:00:00Z") })
    await w.tick()
    t.mock.timers.tick(9 * 60_000)
    await w.tick()
    assert.deepEqual(w.holds(), [])
    t.mock.timers.tick(2 * 60_000)
    await w.tick()
    await w.tick()
    assert.equal(w.holds().length, 1, JSON.stringify(w.orca.sent))
  })

  test("닫았다 다시 연 PR 은 체크를 기다리는 10분을 처음부터 센다", async (t) => {
    const w = overlapped(t, { merged: true, rollup: [] })
    w.ciNames = new Map([[1, []]])
    w.allowNoChecks = true
    t.mock.timers.enable({ apis: ["Date"], now: Date.parse("2026-12-24T00:00:00Z") })
    await w.tick()
    const { open } = w
    w.open = []
    await w.tick()
    t.mock.timers.tick(11 * 60_000)
    w.open = open
    await w.tick()
    assert.deepEqual(w.holds(), [])
  })

  test("이어 쓸지 정할 라벨을 읽지 못하면 조용히 넘기지 않고 오류 이유로 남긴다", async (t) => {
    const w = overlapped(t, { over: { labels: null as never } })
    const { error } = await w.tick()
    assert.deepEqual(w.holds(), [])
    assert.match(error ?? "", /#1 독립 검증을 이어 쓸지 정할 라벨을 읽지 못했다/)
  })
})

describe("선택 알림", () => {
  // 지시서로 띄운 구현 worker 의 PR 이고, 자동 머지를 켠 저장소다
  function chosen(t: TestContext, open = [own(1)]) {
    const w = loop(t, { open })
    w.auto = true
    w.write("specs/spec-a.md", workSpec(BRANCH, null))
    const tree = w.worktree("impl", BRANCH)
    w.launch({ dispatch: "ctx_impl", terminal: "term_impl", worktree: tree, branch: BRANCH })
    const at = { resource: { worktreeId: `id::${tree}`, ownershipState: "agent_owned" } }
    return Object.assign(w, { tree, at, notices: () => w.orca.sent.filter((body) => body.includes("고르지 않았다")) })
  }
  const ready = (dispatch: string, pr = 1): Row => ({
    id: "msg_1",
    type: "merge_ready",
    body: `준비됨 #${pr}, head ${COMMIT}`,
    payload: JSON.stringify({ taskId: `task_${dispatch}`, dispatchId: dispatch }),
  })
  const stall: Stall = { run: "run_main", terminal: "term_ctx_impl", state: "error", hash: "", errors: 1, since: "2026-12-01T00:00:00Z", ticks: 1, fired: true }

  for (const [name, set] of [
    ["worker 가 끝났으면", (w) => (w.orca.workers = [completed("ctx_impl", w.at)])],
    ["worker 가 목록에 없으면", () => {}],
    [
      "worker 가 멈춰 자동으로 다시 진행시키지 못했으면",
      (w) => {
        w.orca.workers = [live("ctx_impl", w.at)]
        w.stalls = { ctx_impl: stall }
      },
    ],
  ] as [string, (w: ReturnType<typeof chosen>) => void][]) {
    test(`${name} 한 번 알리고 검증을 등록할 명령과 바로 머지할 명령을 차례로 준다. 루프를 다시 시작하거나 커밋이 붙어도 또 알리지 않는다`, async (t) => {
      const w = chosen(t)
      set(w)
      const { gaps, error } = await w.tick()
      assert.deepEqual([gaps?.size, error], [0, null])
      w.open = [own(1, { head: HEAD_B })]
      await w.tick()
      assert.equal(w.notices().length, 1, JSON.stringify(w.orca.sent))
      assert.match(w.notices()[0], /^#1 독립 검증이 필요한지 아직 고르지 않았다.*다음: .*`orch verification request 1 .*필요 없으면 바로 `orch queue merge 1`/s)
    })
  }

  test("이미 등록한 검증이 있으면 다시 등록하라고 하지 않고, 통과했으면 머지를, 진행 중이면 그 검증부터 안내한다", async (t) => {
    for (const [events, expected] of [
      [[request(1), assign(1), pass(1, COMMIT)], /독립 검증을 이미 통과했다. `orch queue merge 1`$/],
      [[request(1), assign(1)], /등록된 독립 검증부터 끝낸다\. .*통과한 뒤 `orch queue merge 1`$/],
      [
        [request(1), assign(1), stopped(1), request(1, "r2"), assign(1, "r2"), pass(1, COMMIT, "r2"), fail(1, HEAD_B, "r1", "found")],
        /등록된 독립 검증부터 끝낸다\. .*`orch verification request 1 .*통과한 뒤 `orch queue merge 1`$/,
      ],
    ] as const) {
      const w = chosen(t)
      w.put(...events)
      w.orca.workers = [completed("ctx_impl", w.at), live("ctx_a")]
      await w.tick()
      assert.equal(w.notices().length, 1)
      assert.match(w.notices()[0], expected)
      assert.doesNotMatch(w.notices()[0], /필요 없으면/)
    }
  })

  test("도는 머지 큐가 맡은 PR 은 알리지 않고, 큐가 머지하지 못하고 끝나면 알린다", async (t) => {
    const w = chosen(t)
    w.write(".orch/state/queue-turn/4242.json", JSON.stringify({ pid: 4242, prs: [1], pr: 1, phase: "체크 대기", since: "2026-12-01T00:00:00Z", held: [] }))
    w.setPs(`4242 node /x/queue/merge_queue.ts --repo ${w.repo} 1\n`)
    await w.tick()
    assert.deepEqual(w.notices(), [])
    w.setPs("")
    await w.tick()
    assert.equal(w.notices().length, 1)
  })

  test("프로세스 목록을 읽지 못해 머지 큐가 도는지 모르는 틱에는 알리지도 오류로 적지도 않고, 읽히면 알린다", async (t) => {
    const w = chosen(t)
    const ps = process.env.PS
    const restore = () => (ps === undefined ? delete process.env.PS : (process.env.PS = ps))
    t.after(restore)
    // 가짜가 답하지 않는 이름이라 조회가 실패한다
    process.env.PS = "ps-none"
    assert.deepEqual([(await w.tick()).error, w.notices()], [null, []])
    restore()
    await w.tick()
    assert.equal(w.notices().length, 1)
  })

  test("worker 가 선택 없이 준비됨을 보냈으면 그 worker 에게 다시 보고하라고 보낼 명령을 준다", async (t) => {
    const w = chosen(t)
    w.orca.workers = [live("ctx_impl", w.at)]
    w.orca.messages = [ready("ctx_impl")]
    await w.tick()
    await w.tick()
    assert.equal(w.notices().length, 1)
    assert.match(w.notices()[0], /선택 없이 준비됨을 보냈다.*`orch worker send --dispatch ctx_impl --no-reply --body ".*orch worker report --ready 1 --verification <needed 또는 not-needed>"`/s)
  })

  test("아직 일하는 worker, 다른 PR 이나 다른 worker 의 준비됨, 처음 멈춘 틱은 알리지 않는다", async (t) => {
    const w = chosen(t)
    w.orca.workers = [live("ctx_impl", w.at)]
    for (const messages of [[], [ready("ctx_impl", 9)], [ready("ctx_other")]]) {
      w.orca.messages = messages
      await w.tick()
    }
    w.stalls = { ctx_impl: { ...stall, fired: false } }
    await w.tick()
    assert.deepEqual(w.notices(), [])
  })

  test("선택이 있는 PR 은 자동 머지를 끈 저장소와 같은 호출만 한다", async (t) => {
    const w = chosen(t)
    w.orca.workers = [completed("ctx_impl", w.at)]
    w.put(choice(1))
    const measure = async (auto: boolean) => {
      w.auto = auto
      await w.tick()
      return [[...w.orca.calls], [...w.gitCalls], w.github.calls.length]
    }
    await w.tick()
    assert.deepEqual(await measure(true), await measure(false))
    assert.deepEqual(w.notices(), [])
  })

  test("고르지 않은 PR 이 여럿이어도 준비됨 보고는 Run 마다 틱에 한 번만 읽는다", async (t) => {
    const w = chosen(t, [own(1), own(2, { branch: "feat/y" })])
    w.write("specs/spec-b.md", workSpec("feat/y", null))
    const other = w.worktree("other", "feat/y")
    w.orca.workers = [live("ctx_impl", w.at), live("ctx_y", { resource: { worktreeId: `id::${other}`, ownershipState: "agent_owned" } })]
    await w.tick()
    assert.equal(w.orca.calls.filter((name) => name === "check").length, 1)
    assert.deepEqual(w.github.calls, [])
  })

  test("보내지 못한 알림은 다음 틱에 다시 보낸다", async (t) => {
    const w = chosen(t)
    w.orca.fail = ["send"]
    await w.tick()
    assert.equal(w.notices().length, 0)
    w.orca.fail = []
    await w.tick()
    assert.equal(w.notices().length, 1)
  })

  test("worker 목록이나 준비됨 보고를 읽지 못한 틱에는 알리지 않고, 읽히면 알린다", async (t) => {
    const w = chosen(t)
    w.orca.fail = ["worker-list"]
    await w.tick()
    w.orca.fail = ["check"]
    w.orca.workers = [live("ctx_impl", w.at)]
    w.orca.messages = [ready("ctx_impl")]
    await w.tick()
    assert.equal(w.notices().length, 0)
    w.orca.fail = []
    await w.tick()
    assert.equal(w.notices().length, 1)
  })

  test("Draft, 지시서 없이 사람이 연 PR, 자동 머지를 끈 저장소의 PR 은 알리지 않는다", async (t) => {
    const w = chosen(t, [own(1, { draft: true }), own(2, { branch: "feat/human" })])
    await w.tick()
    w.open = [own(1)]
    w.auto = false
    await w.tick()
    assert.deepEqual(w.notices(), [])
    w.auto = true
    await w.tick()
    assert.equal(w.notices().length, 1, "Draft 를 풀면 알린다")
  })

  test("리뷰 설정이 없는 저장소, 다른 맥이 맡은 PR, 검증 기록을 읽지 못한 PR 은 알리지 않는다", async (t) => {
    const review = chosen(t)
    review.review = null
    const peer = chosen(t)
    peer.peer = () => true
    const broken = chosen(t)
    writeFileSync(broken.put(), "{")
    for (const w of [review, peer, broken]) {
      await w.tick()
      assert.deepEqual(w.notices(), [])
    }
  })

  test("머지 큐가 쓰던 프로세스 번호를 다른 프로그램이 받았으면 큐가 맡은 것으로 보지 않는다", async (t) => {
    const w = chosen(t)
    w.write(".orch/state/queue-turn/4242.json", JSON.stringify({ pid: 4242, prs: [1], pr: 1, phase: "체크 대기", since: "2026-12-01T00:00:00Z", held: [] }))
    w.setPs("4242 node /x/server.js\n")
    await w.tick()
    assert.equal(w.notices().length, 1)
  })

  test("앞 PR 의 worker 가 일하고 있거나 그 보고를 읽지 못해도 다음 PR 은 알린다", async (t) => {
    for (const fail of [[], ["check"]]) {
      const w = chosen(t, [own(1), own(2, { branch: "feat/y" })])
      w.write("specs/spec-b.md", workSpec("feat/y", null))
      w.orca.workers = [live("ctx_impl", w.at)]
      w.orca.fail = fail
      const { error } = await w.tick()
      assert.deepEqual([w.notices().map((body) => body.slice(0, 2)), error], [["#2"], null])
    }
  })

  test("준비됨이 아닌 질문이 섞여 있어도 준비됨을 읽는다", async (t) => {
    const w = chosen(t)
    w.orca.workers = [live("ctx_impl", w.at)]
    w.orca.messages = [{ id: "msg_0", type: "question", body: "어느 쪽으로 할까?", payload: JSON.stringify({ taskId: "task_ctx_impl", dispatchId: "ctx_impl" }) }, ready("ctx_impl")]
    await w.tick()
    assert.equal(w.notices().length, 1)
  })

  test("보고를 읽는 사이 worker 가 골랐으면 알리지 않는다", async (t) => {
    const w = chosen(t)
    w.orca.workers = [live("ctx_impl", w.at)]
    Object.defineProperty(w.orca, "messages", { get: () => (w.put(choice(1)), [ready("ctx_impl")]) })
    await w.tick()
    assert.deepEqual(w.notices(), [])
  })

  test("worker 를 다시 띄웠으면 앞 worker 가 보낸 준비됨도 보고, 다른 브랜치에서 띄운 worker 의 것은 보지 않는다", async (t) => {
    for (const [old, count] of [
      [{ branch: BRANCH, worktree: "/gone" }, 1],
      [{ branch: null, worktree: "tree" }, 1],
      [{ branch: "feat/y", worktree: "/gone" }, 0],
    ] as const) {
      const w = chosen(t)
      w.launch({ dispatch: "ctx_old", branch: old.branch, worktree: old.worktree === "tree" ? w.tree : old.worktree })
      w.orca.workers = [live("ctx_impl", w.at)]
      w.orca.messages = [ready("ctx_old")]
      await w.tick()
      assert.equal(w.notices().length, count, JSON.stringify(old))
    }
  })

  test("루프가 맡지 않은 Run 에서 일하는 worker 와, 띄운 기록이나 워크트리 목록 한쪽에만 있는 worker 도 찾는다", async (t) => {
    const other = chosen(t)
    other.launch({ dispatch: "ctx_impl", terminal: "term_impl", worktree: other.tree, branch: BRANCH, run: "run_other" })
    // 뒤에 띄운 다른 브랜치의 worker 는 루프가 맡은 Run 에 있다
    other.launch({ dispatch: "ctx_late", branch: "feat/z" })
    const later = new Date(Date.now() + 60_000)
    fs.utimesSync(join(other.orch, "state/launched-workers/ctx_late.json"), later, later)
    other.lists = { run_main: { ok: true, rows: [] } }
    const unlisted = chosen(t)
    unlisted.answerGit((line) =>
      line.endsWith("worktree list --porcelain") ? { code: 0, stdout: `worktree ${unlisted.repo}\nHEAD ${COMMIT}\nbranch refs/heads/main\n`, stderr: "", timedOut: false } : undefined,
    )
    const unrecorded = loop(t)
    unrecorded.auto = true
    unrecorded.write("specs/spec-a.md", workSpec(BRANCH, null))
    const tree = unrecorded.worktree("impl", BRANCH)
    for (const [w, path] of [
      [other, other.tree],
      [unlisted, unlisted.tree],
      [unrecorded, tree],
    ] as const) {
      w.orca.workers = [live("ctx_impl", { resource: { worktreeId: `id::${path}`, ownershipState: "agent_owned" } })]
      await w.tick()
      assert.deepEqual(w.orca.sent, [])
    }
  })

  test("worker 를 확인하지 못했거나 띄운 기록을 읽지 못하면 오류로 알린다", async (t) => {
    const w = chosen(t)
    w.orca.fail = ["worker-list"]
    assert.match(String((await w.tick()).error), /#1 의 worker 를 확인하지 못했다/)
    const launches = loop(t)
    launches.auto = true
    launches.write("specs/spec-a.md", workSpec(BRANCH, null))
    launches.write(".orch/state/launched-workers", "폴더가 아니다")
    const { gaps, error } = await launches.tick()
    assert.equal(gaps?.size, 0)
    assert.match(String(error), /독립 검증을 고르지 않은 PR 을 확인하지 못했다/)
  })
})
