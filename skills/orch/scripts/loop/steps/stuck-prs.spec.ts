// 멈춘 PR 알림 단계(loop/steps/stuck-prs.ts)가 틱의 값과 이 컴퓨터의 기록을 모으는 일, 전송과 기록, GitHub 조회 횟수를 본다.
// 이유 고르기와 되풀이 규칙은 core/stuck-prs.spec.ts 가 본다. git, Orca, ps 는 함수로 답하고 프로세스를 띄우지 않는다.
import assert from "node:assert/strict"
import { existsSync, mkdirSync, readFileSync, utimesSync, writeFileSync } from "node:fs"
import { dirname, join } from "node:path"
import { describe } from "node:test"
import type { TestContext } from "node:test"
import { tempDir } from "../../../../../modules/testkit/temp.ts"
import { test } from "../../../tests/helpers/repo-path-test.ts"
import { memoryOf } from "../../../tests/fixtures/github-spec.ts"
import type { VerificationEvent } from "../../core/verifications.schema.ts"
import type { LaunchWait } from "../../lib/launch/launch-wait-row.ts"
import { cloudFile, cloudRecords, foundPr, movePr, newCloudRecord } from "../../lib/cloud/records.ts"
import type { CloudRecord } from "../../lib/cloud/records.ts"
import type { OrderOutcome } from "../../lib/cloud/cloud-sessions.schema.ts"
import { sendOrder } from "../../lib/cloud/resend.ts"
import { followStateFile, setRecord, updateFollowState } from "../../lib/board/board-follow-state.ts"
import { saveText } from "../../lib/fs.ts"
import { withGitHub } from "../../lib/github/port.ts"
import { currentRunner, withRun } from "../../lib/proc.ts"
import type { RunResult } from "../../lib/proc.ts"
import { claimFile, releaseClaim, takeClaim } from "../../lib/queue/pr-claim.ts"
import { writeTurn } from "../../lib/queue/queue-turn.ts"
import { renderVerification } from "../../core/verifications.schema.ts"
import { verificationFile } from "../../lib/verification/store.ts"
import { context, initialState, stepContext } from "./context.ts"
import type { StepState } from "./context.ts"
import { readOpenPrs } from "./prs.ts"
import type { OwnPr } from "./shared.ts"
import { notifyStuckPrs } from "./stuck-prs.ts"

const HEAD = "a".repeat(40)
const MIN = 60_000
const ago = (minutes: number) => new Date(Date.now() - minutes * MIN).toISOString()
const done = (stdout = "", code = 0): RunResult => ({ code, stdout, stderr: "", timedOut: false })

function pr(number: number, more: Partial<OwnPr> = {}): OwnPr {
  return {
    number,
    title: "제목은 알림에 옮기지 않는다",
    body: "",
    branch: `feat/${number}`,
    head: HEAD,
    author: "me",
    draft: true,
    base: "main",
    url: `https://github.com/o/r/pull/${number}`,
    host: "github.com",
    slug: "o/r",
    rollup: [{ name: "test", status: "COMPLETED", conclusion: "SUCCESS", startedAt: ago(200), completedAt: ago(190) }],
    updatedAt: ago(180),
    ...more,
  }
}

type World = { workers?: Record<string, unknown>[]; ps?: string; sendFails?: boolean; config?: unknown }

function setup(t: TestContext, world: World = {}) {
  const repo = tempDir("stuck-prs-", t)
  mkdirSync(join(repo, ".git"))
  const env = { ORCH_DIR: join(repo, ".orch"), ORCH_MACHINE_DIR: join(repo, "machine"), ORCA: "/fake/orca", PS: "/fake/ps", GH: "/fake/gh" }
  const before = Object.fromEntries(Object.keys(env).map((key) => [key, process.env[key]]))
  Object.assign(process.env, env)
  t.after(() => {
    for (const [key, value] of Object.entries(before)) {
      if (value === undefined) delete process.env[key]
      else process.env[key] = value
    }
  })
  const write = (file: string, text: string) => {
    mkdirSync(dirname(file), { recursive: true })
    writeFileSync(file, text)
  }
  write(join(repo, ".orch", "config.json"), JSON.stringify(world.config ?? {}))
  // feat/7 의 워크트리. 파일과 커밋은 세 시간 전 것이다
  const worktree = join(repo, "wt-7")
  write(join(worktree, "a.txt"), "a")
  const touch = (minutes: number) => utimesSync(join(worktree, "a.txt"), new Date(ago(minutes)), new Date(ago(minutes)))
  touch(180)
  const sent: { subject: string; body: string }[] = []
  const gh: string[][] = []
  const fallback = currentRunner()
  const option = (argv: string[], name: string) => argv[argv.indexOf(name) + 1]
  const runner: typeof fallback = (argv, opts) => {
    if (argv[0] === env.GH) {
      gh.push(argv)
      return done("", 1)
    }
    if (argv[0] === env.PS) return done(world.ps ?? "")
    if (argv[0] === env.ORCA) {
      if (argv.includes("worker-list")) return done(JSON.stringify({ ok: true, result: { workers: world.workers ?? [], page: {} } }))
      if (argv.includes("send")) {
        if (world.sendFails) return done(JSON.stringify({ ok: false, error: { code: "offline", message: "보내지 못했다" } }), 1)
        sent.push({ subject: option(argv, "--subject"), body: option(argv, "--body") })
        return done(JSON.stringify({ ok: true, result: { message: { id: "m" } } }))
      }
      return done(JSON.stringify({ ok: true, result: {} }))
    }
    if (argv.includes("worktree") && argv.includes("--porcelain")) return done(`worktree ${repo}\nbranch refs/heads/main\n\nworktree ${worktree}\nbranch refs/heads/feat/7\n`)
    if (argv.includes("log") && argv.includes("--format=%ct")) return done(String(Math.floor(Date.parse(ago(180)) / 1000)))
    return fallback(argv, opts)
  }
  // 틱마다 새 StepContext 를 만든다. 루프가 다시 뜬 것과 같다
  const stateOf = (rows: OwnPr[], more: Partial<StepState> = {}): StepState => ({
    ...initialState(),
    prs: { ok: true, mine: rows, at: Date.now() },
    ci: Object.fromEntries(rows.map((one) => [one.number, { head: one.head, state: "passed" as const }])),
    found: { ok: true, baseSha: "", found: [], clean: rows.map((one) => openPr(one)) },
    waiting: new Map([["r", { dispatches: new Set<string>(), terminals: new Set<string>() }]]),
    ...more,
  })
  // unread 의 PR 은 담당 범위를 읽다 실패한다. previous 는 앞 틱의 errors 다
  const tick = (rows: OwnPr[], more: Partial<StepState> = {}, unread: number[] = [], previous: Record<string, string | null> = {}) =>
    withRun(runner, async () => {
      const ctx = stepContext(context(repo, "r", undefined), 1)
      const skipPeerPr = (number: number, branch: string) => {
        if (unread.includes(number)) throw new Error("HTTP 410: This issue was deleted")
        return ctx.skipPeerPr(number, branch)
      }
      return await notifyStuckPrs({ ...ctx, previous, skipPeerPr }, stateOf(rows, more))
    })
  const record = () => {
    const file = join(repo, ".orch", "state", "stuck-prs.json")
    return existsSync(file) ? (JSON.parse(readFileSync(file, "utf8")) as { sent_at: string; prs: Record<string, string> }) : null
  }
  const verification = (branch: string, events: VerificationEvent[]) => saveText(verificationFile(repo, branch), renderVerification(branch, events))
  const board = (items: unknown[]) => write(join(repo, ".orch", "board.json"), JSON.stringify({ items }))
  return { repo, worktree, touch, sent, gh, tick, runner, record, verification, board, world }
}

const openPr = (one: OwnPr) => ({
  number: one.number,
  title: "",
  headRefName: one.branch,
  headRefOid: one.head,
  isCrossRepository: false,
  isDraft: one.draft,
  author: { login: "me" },
  url: one.url,
})

const worker = (worktree: string, more: Record<string, unknown> = {}) => ({
  dispatchId: "ctx_7",
  taskId: "task_7",
  dispatchStatus: "dispatched",
  workerState: "working",
  agentTerminalHandle: "term_7",
  resource: { worktreeId: `repo::${worktree}`, ownershipState: "owned" },
  ...more,
})

test("다섯 이유의 PR 을 메시지 하나로 묶어 알리고 제목은 옮기지 않는다", async (t) => {
  const { tick, sent, verification } = setup(t)
  const failed = { id: "2", at: ago(170), pr: 3, round: "x", type: "result", commit: HEAD, verdict: "fail", required: "all", blocking: "found", evidence: "근거" } as const
  verification("feat/3", [{ id: "1", at: ago(175), pr: 3, round: "x", type: "request", source: "spec", key: "k", reason: "r" }, failed])
  const rows = [pr(1), pr(2), pr(3), pr(4), pr(5, { draft: false })]
  const clean = rows.slice(1).map(openPr)
  await tick(rows, { found: { ok: true, baseSha: "", found: [{ pr: openPr(rows[0]), files: ["a"] }], clean }, threads: new Map([[2, 1]]) })
  assert.equal(sent.length, 1)
  assert.match(sent[0].subject, /^STUCK-PRS /)
  const lines = sent[0].body.split("\n")
  assert.match(lines[0], /^열린 PR 5개가/)
  assert.match(lines[1], /^- 충돌 1개: #1 3시간/)
  assert.match(lines[2], /^- 미해결 리뷰 1개: #2 3시간/)
  assert.match(lines[3], /^- 검증 실패 1개: #3 2시간|^- 검증 실패 1개: #3 170분/)
  assert.match(lines[4], /^- Draft 인데 CI 통과 1개: #4 3시간\(검증 기록 없음\)/)
  assert.match(lines[5], /^- Ready 인데 머지 큐에 없음 1개: #5 3시간/)
  assert.match(lines[6], /^다음: /)
  assert.doesNotMatch(sent[0].body, /제목은/)
})

test("같은 상태의 두 번째 틱과 루프를 다시 띄운 뒤에는 보내지 않는다", async (t) => {
  const { tick, sent, record } = setup(t)
  await tick([pr(1)])
  assert.deepEqual(record()?.prs, { 1: "draft" })
  await tick([pr(1)])
  assert.equal(sent.length, 1)
})

test("보내지 못한 알림은 기록하지 않고 다음 틱이 다시 보낸다", async (t) => {
  const { tick, sent, record, world } = setup(t, { sendFails: true })
  await tick([pr(1)])
  assert.equal(record(), null)
  world.sendFails = false
  await tick([pr(1)])
  assert.equal(sent.length, 1)
})

test("담당 범위를 읽지 못한 PR 이 있어도 다른 PR 은 알리고, 앞서 알린 PR 을 읽지 못하면 그 기록을 남긴다", async (t) => {
  const { tick, sent, record } = setup(t)
  const { errors } = await tick([pr(1), pr(2)], {}, [1])
  assert.equal(sent.length, 1)
  assert.match(sent[0].body, /#2 3시간/)
  assert.doesNotMatch(sent[0].body, /#1 /)
  assert.match(String(errors?.["stuck-prs@r"]), /^#1 의 담당 범위를 읽지 못했다: HTTP 410/)
  await tick([pr(2)], {}, [2], errors)
  assert.deepEqual(record()?.prs, { 2: "draft" })
  assert.deepEqual((await tick([pr(2)], {}, [], errors)).errors, { "stuck-prs@r": null })
  assert.equal(sent.length, 1)
})

test("담당 설정이 깨졌으면 PR 목록이 바뀌어도 오류 이유가 같다", async (t) => {
  const { repo, tick } = setup(t)
  writeFileSync(join(repo, ".orch", "peer-boundary.json"), "{")
  const reasons = []
  for (const rows of [[pr(1)], [pr(1), pr(2)], [pr(2)]]) reasons.push((await tick(rows)).errors?.["stuck-prs@r"])
  assert.equal(typeof reasons[0], "string")
  assert.deepEqual(new Set(reasons).size, 1, JSON.stringify(reasons))
})

test("멈춘 PR 이 없으면 상태 파일을 만들지 않는다", async (t) => {
  const { tick, sent, record } = setup(t)
  await tick([pr(1, { updatedAt: ago(5) })])
  assert.equal(sent.length, 0)
  assert.equal(record(), null)
})

test("PR 목록 조회 한 번으로 끝나고 이 단계는 GitHub 를 부르지 않는다", async (t) => {
  const { repo, runner, sent, gh } = setup(t, { config: { pipeline: { authors: ["me"] } } })
  const row = {
    number: 1,
    author: { login: "me" },
    url: "https://github.com/o/r/pull/1",
    title: "t",
    headRefName: "feat/1",
    headRefOid: HEAD,
    isDraft: true,
    baseRefName: "main",
    statusCheckRollup: [],
    body: "",
    createdAt: ago(300),
    updatedAt: ago(180),
  }
  const memory = memoryOf({ state: { user: "me" }, lists: [{ query: {}, rows: [row] }] })
  await withRun(runner, () =>
    withGitHub(memory, async () => {
      const ctx = stepContext(context(repo, "r", undefined), 1)
      const state = { ...initialState(), ci: { 1: { head: HEAD, state: "passed" as const } } }
      Object.assign(state, await readOpenPrs(ctx, state))
      assert.ok(state.prs.ok)
      state.found = { ok: true, baseSha: "", found: [], clean: state.prs.mine.map(openPr) }
      const before = memory.calls.length
      await notifyStuckPrs(ctx, state)
      assert.equal(memory.calls.length, before)
    }),
  )
  assert.equal(memory.calls.filter((call) => call.method === "pulls.list").length, 1)
  assert.deepEqual(gh, [])
  assert.equal(sent.length, 1)
})

test("일하는 worker 의 PR 은 빼고, 워크트리가 한 시간 넘게 그대로면 살아 있는 worker 의 PR 도 알린다", async (t) => {
  const { tick, touch, sent, world, worktree } = setup(t)
  world.workers = [worker(worktree)]
  touch(10)
  await tick([pr(7)])
  assert.equal(sent.length, 0)
  touch(180)
  await tick([pr(7)])
  assert.equal(sent.length, 1)
})

test("질문의 답을 기다리는 worker 의 PR 은 알리지 않는다", async (t) => {
  const { tick, sent, world, worktree } = setup(t)
  world.workers = [worker(worktree)]
  await tick([pr(7)], { waiting: new Map([["r", { dispatches: new Set(["ctx_7"]), terminals: new Set<string>() }]]) })
  assert.equal(sent.length, 0)
})

test("그 Run 의 질문을 읽지 못했으면 살아 있는 worker 의 PR 을 멈췄다고 보지 않는다", async (t) => {
  const { tick, sent, world, worktree } = setup(t)
  world.workers = [worker(worktree)]
  await tick([pr(7)], { waiting: new Map([["r", null]]) })
  assert.equal(sent.length, 0)
})

test("끝난 worker 의 PR 은 알린다", async (t) => {
  const { tick, sent, world, worktree } = setup(t)
  world.workers = [worker(worktree, { dispatchStatus: "completed", workerState: "succeeded" })]
  await tick([pr(7)])
  assert.equal(sent.length, 1)
})

for (const status of ["wait", "decide"]) {
  test(`보드 항목이 ${status} 인 PR 은 빼고 doing 이면 알린다`, async (t) => {
    const { tick, sent, board } = setup(t)
    board([{ id: "item", status, pr: "#1" }])
    await tick([pr(1)])
    assert.equal(sent.length, 0)
    board([{ id: "item", status: "doing", pr: "#1" }])
    await tick([pr(1)])
    assert.equal(sent.length, 1)
  })
}

test("기다리는 항목에서 제외한 PR 은 알리고, 같은 PR 이 걸린 다른 항목이 기다리면 알리지 않는다", async (t) => {
  const { repo, tick, sent, board } = setup(t)
  const ignore = (id: string) => updateFollowState(repo, (state) => setRecord(state, id, "1", { state: "ignored", mergedAt: "", stages: [], notified: null }))
  const item = (id: string, extra = {}) => ({ id, status: "wait", pr: "#1", ...extra })
  board([item("a"), item("b")])
  ignore("a")
  await tick([pr(1)])
  assert.equal(sent.length, 0, "b 가 기다린다")
  board([item("a", { "auto-undone": ["1"] })])
  await tick([pr(1)])
  assert.equal(sent.length, 0, "되돌린 PR 은 제외한 PR 이 아니다")
  board([item("a")])
  await tick([pr(1), pr(2)])
  assert.equal(sent.length, 1)
  assert.match(sent[0].body, /#1 .*#2 /)
})

test("연결 기록을 읽지 못하면 기다리는 항목의 PR 을 멈췄다고 보지 않는다", async (t) => {
  const { repo, tick, sent, board } = setup(t)
  board([{ id: "a", status: "wait", pr: "#1" }])
  updateFollowState(repo, () => {})
  writeFileSync(String(followStateFile(repo)), "{")
  await tick([pr(1)])
  assert.equal(sent.length, 0)
})

test("클라우드 세션이 고치는 중인 PR 은 빼고, 첫 CI 결과까지 알린 뒤에는 알린다", async (t) => {
  const { repo, tick, sent } = setup(t)
  const row = { id: "c1", at: ago(300) } as unknown as LaunchWait
  const record: CloudRecord = newCloudRecord(row, { path: "/spec.md", title: "t", branch: "feat/1", model: "m", effort: null }, Date.now())
  record.state = "running"
  const save = () => saveText(cloudFile(repo), JSON.stringify([record]))
  save()
  await tick([pr(1)])
  foundPr(record, { number: 1, branch: "feat/1" }, Date.now())
  save()
  await tick([pr(1)])
  assert.equal(sent.length, 0)
  record.notified.ci = true
  save()
  await tick([pr(1)])
  assert.equal(sent.length, 1)
})

describe("클라우드 세션에 고치라고 보낸 PR", () => {
  // PR #1 을 세 시간 전에 찾고 첫 CI 결과까지 알려, 잡고 있는 것으로 세지 않는 기록이다
  function cloud(repo: string, edit: (record: CloudRecord) => void, number = 1): void {
    const row = { id: "c1", at: ago(300) } as unknown as LaunchWait
    const record = newCloudRecord(row, { path: "/spec.md", title: "t", branch: `feat/${number}`, model: "m", effort: null }, Date.now() - 300 * MIN)
    foundPr(record, { number, branch: `feat/${number}` }, Date.now() - 180 * MIN)
    record.notified.ci = true
    edit(record)
    saveText(cloudFile(repo), JSON.stringify([record]))
  }
  const sentAgo = (minutes: number, outcome: OrderOutcome = "sent") => ({ at: Date.now() - minutes * MIN, outcome, result: "결과" })
  const order = (minutes: number, outcome?: OrderOutcome) => (record: CloudRecord) => void (record.order = { kind: "main", ...sentAgo(minutes, outcome) })
  const problem = (minutes: number, outcome?: OrderOutcome) => (record: CloudRecord) => void (record.problems = { review: { head: HEAD, count: 1, ...sentAgo(minutes, outcome) } })

  for (const [name, record] of [
    ["order", order],
    ["problems", problem],
  ] as const) {
    test(`${name}: 보낸 직후에는 알리지 않고 한 시간이 지나도 그대로면 알린다`, async (t) => {
      const { repo, tick, sent, gh } = setup(t)
      for (const minutes of [0, 59]) {
        cloud(repo, record(minutes))
        await tick([pr(1)])
        assert.equal(sent.length, 0, `${minutes}분`)
      }
      cloud(repo, record(61))
      await tick([pr(1)])
      assert.equal(sent.length, 1)
      assert.match(sent[0].body, /#1 61분/)
      assert.deepEqual(gh, [])
    })

    test(`${name}: 보내지 못한 것은 세지 않고, 갔는지 모르는 것은 센다`, async (t) => {
      const { repo, tick, sent } = setup(t)
      cloud(repo, record(5, "unknown"))
      await tick([pr(1)])
      assert.equal(sent.length, 0)
      cloud(repo, record(5, "failed"))
      await tick([pr(1)])
      assert.equal(sent.length, 1)
      assert.match(sent[0].body, /#1 3시간/)
    })
  }

  test("한쪽을 보내지 못했어도 다른 쪽에 보낸 시각은 센다", async (t) => {
    const { repo, tick, sent } = setup(t)
    cloud(repo, (record) => {
      order(5, "failed")(record)
      problem(10)(record)
    })
    await tick([pr(1)])
    assert.equal(sent.length, 0)
  })

  for (const [minutes, outcome, count] of [
    [30, "sent", 0],
    [30, "unknown", 0],
    [61, "sent", 1],
  ] as const) {
    test(`뒤 지시를 보내지 못해도 앞서 보낸 시각부터 센다: ${minutes}분 전 ${outcome}`, async (t) => {
      const { repo, tick, sent } = setup(t)
      cloud(repo, order(minutes, outcome))
      // 세션 주소가 없는 기록이라 명령을 부르지 않고 실패한다. 이어서 또 실패해도 앞 시각이 남는다
      for (const text of ["둘째", "셋째"]) assert.equal(sendOrder(repo, cloudRecords(repo)[0], "main", text).outcome, "failed")
      assert.equal(cloudRecords(repo)[0].order?.outcome, "failed")
      await tick([pr(1)])
      assert.equal(sent.length, count)
      if (count) assert.match(sent[0].body, /#1 61분/)
    })
  }

  test("보내지 못한 지시만 있으면 그 시각을 세지 않는다", async (t) => {
    const { repo, tick, sent } = setup(t)
    cloud(repo, () => {})
    for (const text of ["첫째", "둘째"]) assert.equal(sendOrder(repo, cloudRecords(repo)[0], "main", text).outcome, "failed")
    await tick([pr(1)])
    assert.equal(sent.length, 1)
    assert.match(sent[0].body, /#1 3시간/)
  })

  test("PR 번호가 바뀐 뒤의 지시가 실패하면 옛 PR 에 보낸 시각을 세지 않는다", async (t) => {
    const { repo, tick, sent } = setup(t)
    cloud(
      repo,
      (record) => {
        order(5)(record)
        movePr(record, { number: 1, branch: "feat/1" }, Date.now() - 2 * MIN, "mark", false)
        record.notified.ci = true
      },
      2,
    )
    assert.equal(sendOrder(repo, cloudRecords(repo)[0], "main", "x").outcome, "failed")
    await tick([pr(1)])
    assert.equal(sent.length, 1)
  })

  test("다른 PR 과 끝난 작업의 기록은 세지 않는다", async (t) => {
    const { repo, tick, sent } = setup(t)
    cloud(repo, order(5), 2)
    await tick([pr(1), pr(2)])
    assert.equal(sent.length, 1)
    assert.match(sent[0].body, /#1 3시간/)
    assert.doesNotMatch(sent[0].body, /#2 /)
    const ended = setup(t)
    cloud(ended.repo, (record) => {
      order(5)(record)
      record.state = "ended"
    })
    await ended.tick([pr(1)])
    assert.equal(ended.sent.length, 1)
  })

  test("작업의 PR 번호가 바뀌면 옛 PR 에 보낸 시각을 새 PR 의 것으로 세지 않는다", async (t) => {
    const { repo, tick, sent } = setup(t)
    cloud(
      repo,
      (record) => {
        order(5)(record)
        movePr(record, { number: 1, branch: "feat/1" }, Date.now() - 2 * MIN, "mark", false)
        record.notified.ci = true
      },
      2,
    )
    await tick([pr(1)])
    assert.equal(sent.length, 1)
  })
})

test("CI 가 도는 PR 과 필수 체크 규칙을 읽지 못한 PR 은 알리지 않는다", async (t) => {
  const { tick, sent } = setup(t)
  const running = pr(1, { rollup: [{ name: "test", status: "IN_PROGRESS", startedAt: ago(100) }] })
  await tick([running], { ci: { 1: { head: HEAD, state: "pending" } } })
  await tick([pr(1)], { ciStale: new Set([1]) })
  await tick([pr(1)], { ci: undefined })
  assert.equal(sent.length, 0)
})

test("충돌 찾기가 실패했거나 그 사이 HEAD 가 바뀌었으면 알리지 않는다", async (t) => {
  const { tick, sent } = setup(t)
  await tick([pr(1)], { found: null })
  await tick([pr(1)], { found: { ok: true, baseSha: "", found: [], clean: [{ ...openPr(pr(1)), headRefOid: "b".repeat(40) }] } })
  assert.equal(sent.length, 0)
})

test("도는 머지 큐에 든 PR 은 빼고, 큐가 맡은 PR 을 모르면 알리지 않는다", async (t) => {
  const { repo, tick, sent, world } = setup(t)
  world.ps = `  41 node merge_queue.ts --repo ${repo} 1\n`
  const ready = [pr(1, { draft: false }), pr(2, { draft: false })]
  await tick(ready)
  assert.equal(sent.length, 0)
  writeTurn(repo, { pid: 41, prs: [1], pr: 1, phase: "체크 대기", since: ago(1), held: [] })
  await tick(ready)
  assert.equal(sent.length, 1)
  assert.match(sent[0].body, /머지 큐에 없음 1개: #2 /)
})

test("앞 큐를 기다리는 큐가 실행권을 쥔 PR 은 빼고, 실행권을 놓으면 알린다", async (t) => {
  const { repo, tick, sent, world, runner } = setup(t)
  world.ps = `  41 node merge_queue.ts --repo ${repo} 1\n`
  writeTurn(repo, { pid: 41, prs: [1], pr: 1, phase: "체크 대기", since: ago(1), held: [] })
  const claim = withRun(runner, () => takeClaim(claimFile(repo, "queue", 2)))
  assert.equal(claim.kind, "taken")
  await tick([pr(2, { draft: false })])
  assert.equal(sent.length, 0)
  if (claim.kind === "taken") releaseClaim(claim.claim)
  await tick([pr(2, { draft: false })])
  assert.equal(sent.length, 1)
})

test("미해결 리뷰로 알린 뒤 스레드를 읽지 못한 틱에는 다시 보내지 않는다", async (t) => {
  const { repo, tick, sent } = setup(t)
  const ready = [pr(1, { draft: false })]
  await tick(ready, { threads: new Map([[1, 2]]) })
  // 마지막 알림을 두 시간 전으로 돌려 60분 간격이 막지 않게 한다
  const file = join(repo, ".orch", "state", "stuck-prs.json")
  writeFileSync(file, JSON.stringify({ sent_at: ago(120), prs: { 1: "threads" } }))
  await tick(ready)
  assert.equal(sent.length, 1)
  await tick(ready, { threads: new Map([[1, 0]]) })
  assert.equal(sent.length, 2)
})

test("열린 PR 을 읽지 못한 틱은 앞서 알린 기록을 그대로 둔다", async (t) => {
  const { tick, record } = setup(t)
  await tick([pr(1)])
  const before = record()
  await tick([], { prs: { ok: false, error: "x" } })
  assert.deepEqual(record(), before)
})
