// 루프의 독립 검증 단계(verification.ts)를 임시 저장소와 가짜 Orca, 메모리 GitHub 로 본다. 자동 머지와 함께 도는 틱은 orch-loop-auto-merge.spec.ts 가 본다.
import assert from "node:assert/strict"
import fs, { mkdirSync, readFileSync, writeFileSync } from "node:fs"
import { syncBuiltinESMExports } from "node:module"
import { dirname, join } from "node:path"
import { describe, test } from "node:test"
import type { TestContext } from "node:test"
import { assign, choice, merge, pass, putRecord, recordEvents, request, stopped } from "../../../tests/fixtures/verification-events.ts"
import { verifySpec, workSpec } from "../../../tests/fixtures/verification-specs.ts"
import { BRANCH, COMMIT, verificationWorld } from "../../../tests/helpers/verification-world.ts"
import { verificationState } from "../../core/verification.ts"
import type { VerificationEvent } from "../../core/verifications.schema.ts"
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
    // CI 감시가 읽은 필수 체크 이름과 저장소의 queue.allow_no_checks
    ciNames: undefined as StepState["ciNames"],
    allowNoChecks: false,
    write,
    stalls: {} as Record<string, Stall>,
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
      const runs = [{ run: "run_main", specsDir: "specs" }]
      const ctx = {
        repo: w.repo,
        runs,
        primary: "run_main",
        previous,
        lookup: { runs, rows: new Map() },
        autoMerge: { enabled: world.auto, review: { checks: ["review"] } },
        skipPeerPr: () => false,
        allowNoChecks: world.allowNoChecks,
      } as unknown as StepContext
      const state: StepState = { ...initialState(), prs: { ok: true, mine: world.open }, stalls: world.stalls, limited: world.limited, ciNames: world.ciNames }
      w.orca.calls.length = 0
      w.gitCalls.length = 0
      const { verificationGaps, errors = {} } = await w.as(null, () => syncVerifications(ctx, state))
      const known = Object.values(errors).find((reason) => reason !== null) ?? null
      return { gaps: verificationGaps as Map<string, string> | null, error: known }
    },
    holds: () => w.orca.sent.filter((body) => body.startsWith("#")),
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

  test("통과한 뒤 코드가 바뀌었으면 한 번 알리고 그 뒤로는 git 을 부르지 않는다", async (t) => {
    const w = loop(t, { open: [own(1, { head: HEAD_B })] })
    w.put(request(1), assign(1), pass(1, "c".repeat(40)))
    w.commits.add(HEAD_B)
    w.answerGit((line) => (/ fetch /.test(line) ? { code: 0, stdout: "", stderr: "", timedOut: false } : undefined))
    await w.tick()
    assert.equal(w.holds().length, 1, JSON.stringify(w.orca.sent))
    assert.match(w.holds()[0], /다시 독립 검증해야 한다/)
    await w.tick()
    assert.equal(w.holds().length, 1)
    assert.deepEqual(
      w.gitCalls.filter((line) => / fetch /.test(line)),
      [],
    )
  })
})

// 기준 브랜치가 PR 과 같은 파일(src/a.ts)을 바꿨고 PR 이 더하고 뺀 줄은 그대로인 이력을 답한다. merged 면 겹친 변경이 HEAD 에 이미 있다
const overlapGit =
  (merged: boolean) =>
  (line: string): { code: number; stdout: string; stderr: string; timedOut: false } | undefined => {
    const ok = (stdout = "") => ({ code: 0, stdout, stderr: "", timedOut: false as const })
    const tree = "e".repeat(40)
    if (/ (?:fetch|rev-list|ls-tree) | --is-ancestor /.test(line)) return ok()
    if (line.includes("merge-base --all")) return ok("mb\n")
    if (line.includes("merge-tree --write-tree")) return ok(`${tree}\n`)
    if (line.includes("--literal-pathspecs diff")) return ok("diff --git a/src/a.ts b/src/a.ts\n@@ -1 +1 @@\n-1\n+a\n")
    if (line.includes("diff --no-renames -z --name-only")) return ok(line.endsWith(`${COMMIT} ${COMMIT}`) || (merged && line.endsWith(`${COMMIT} ${tree}`)) ? "" : "src/a.ts\0")
    return undefined
  }
const CARRY_ON = JSON.stringify({ queue: { verification_carry_over: { enabled: true, reverify_paths: ["src/auth/**"], reverify_labels: ["security"] } } })

describe("앞 독립 검증을 이어 쓰는 저장소의 보류 알림", () => {
  const green = [{ name: "Tests", status: "COMPLETED", conclusion: "SUCCESS" }]
  function overlapped(t: TestContext, { config = CARRY_ON, merged = false, over = {} as PrFacts, rollup = green as Row[] } = {}) {
    const w = loop(t, { open: [own(1, { rollup })], prs: { "1": { headRefOid: COMMIT, labels: [], ...over } } })
    w.ciNames = new Map([[1, ["Tests"]]])
    if (config) w.write(".orch/config.json", config)
    w.answerGit(overlapGit(merged))
    w.put(request(1), assign(1), pass(1, COMMIT))
    return w
  }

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
    test(`${name} 한 번 알리고 바로 머지할 명령과 검증을 등록할 명령을 준다. 루프를 다시 시작하거나 커밋이 붙어도 또 알리지 않는다`, async (t) => {
      const w = chosen(t)
      set(w)
      const { gaps, error } = await w.tick()
      assert.deepEqual([gaps?.size, error], [0, null])
      w.open = [own(1, { head: HEAD_B })]
      await w.tick()
      assert.equal(w.notices().length, 1, JSON.stringify(w.orca.sent))
      assert.match(w.notices()[0], /^#1 독립 검증이 필요한지 아직 고르지 않았다.*다음: .*`orch queue merge 1`.*`orch verification request 1 /s)
    })
  }

  test("이미 등록한 검증이 있으면 다시 등록하라고 하지 않고, 통과했으면 머지를, 진행 중이면 그 검증부터 안내한다", async (t) => {
    for (const [events, expected] of [
      [[request(1), assign(1), pass(1, COMMIT)], /독립 검증을 이미 통과했다. `orch queue merge 1`$/],
      [[request(1), assign(1)], /등록된 독립 검증부터 끝낸다\. .*통과한 뒤 `orch queue merge 1`$/],
    ] as const) {
      const w = chosen(t)
      w.put(...events)
      w.orca.workers = [completed("ctx_impl", w.at), live("ctx_a")]
      await w.tick()
      assert.equal(w.notices().length, 1)
      assert.match(w.notices()[0], expected)
      assert.doesNotMatch(w.notices()[0], /검증이 필요 없으면/)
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
})
