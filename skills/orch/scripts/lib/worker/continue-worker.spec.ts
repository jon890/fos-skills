// 이어 맡기는 지시를 보낸 결과를 continueWorker 가 어떻게 나누는지 본다. 갔는지 모르면 unsure 를 붙이고, 보내지 못한 것이 분명하면 붙이지 않는다.
// 아래쪽은 조회 실패, 띄운 이력, 보낸 횟수 기록처럼 명령 출력으로 가리기 어려운 대상 판정을 본다.
// 그 밖의 대상 판정과 보내는 글은 worker/continue-worker.spec.ts 가, 루프가 이 결과로 하는 일은 loop/completion-watch.spec.ts 가 본다.
import assert from "node:assert/strict"
import { mkdirSync, readFileSync, writeFileSync } from "node:fs"
import { join } from "node:path"
import type { TestContext } from "node:test"
import { test } from "../../../tests/helpers/repo-path-test.ts"
import { inProcess } from "../../../tests/helpers/in-process.ts"
import { repoGit } from "../../../tests/helpers/repo-git.ts"
import { MemoryGitHub, type MemoryState } from "../../../tests/fixtures/github-memory-model.ts"
import { sendOrcaRun } from "../../../tests/helpers/send-orca-fake.ts"
import { tempDir } from "../../../../../modules/testkit/temp.ts"
import { withGitHub } from "../github/port.ts"
import { moveWorkers } from "../../loop/takeover.ts"
import { recordDispatchLink } from "../board/dispatch-links.ts"
import { launchHistory, recordHistory } from "../launch/launch-history.ts"
import type { LaunchHistory } from "../launch/launch-history.schema.ts"
import { readLaunch, recordLaunch } from "../launch/launched.ts"
import type { RunResult, Runner } from "../proc.ts"
import { ownMark } from "../spec/common-document.ts"
import { continueTarget, continueWorker, STOP_LIMIT, type Continued } from "./continue-worker.ts"

const reply = (body: unknown, code = 0): RunResult => ({ code, stdout: JSON.stringify(body), stderr: "", timedOut: false })
const failed = (code: string, message: string) => reply({ ok: false, error: { code, message } }, 1)

const cases: { name: string; send: RunResult; launch?: RunResult; unsure: string | null }[] = [
  { name: "보내기가 시간을 넘겼다", send: { code: 124, stdout: "", stderr: "", timedOut: true }, unsure: "종료 코드 4" },
  { name: "이미 반영됐을 수 있다고 답했다", send: failed("runtime_unavailable", "the request may already have taken effect"), unsure: "종료 코드 4" },
  { name: "응답을 읽지 못했다", send: { code: 0, stdout: "깨진 응답", stderr: "", timedOut: false }, unsure: "보내기 응답을 읽지 못함, 종료 코드 5" },
  {
    name: "거절돼 다시 띄웠지만 뜬 뒤에 실패했다",
    send: failed("send_failed", "거절"),
    launch: { code: 1, stdout: "LAUNCHED d2 task2 term2\n", stderr: "", timedOut: false },
    unsure: "다시 띄운 뒤 종료 코드 1",
  },
  {
    name: "거절돼 다시 띄웠지만 시작을 확인하지 못했다",
    send: failed("send_failed", "거절"),
    launch: { code: 1, stdout: "STALLED-START d2 - watch=60s,no-signs-of-life terminal=term2 screen=unknown\n", stderr: "", timedOut: false },
    unsure: "다시 띄운 뒤 종료 코드 1",
  },
  { name: "거절됐고 다시 띄우지도 못했다", send: failed("send_failed", "거절"), launch: { code: 1, stdout: "", stderr: "", timedOut: false }, unsure: null },
]
for (const one of cases)
  test(`${one.name}: 갔는지 ${one.unsure ? "모른다고 알린다" : "모른다고 하지 않는다"}`, async (t) => {
    const repo = tempDir("continue-result-", t)
    const spec = join(repo, "spec-x.md")
    writeFileSync(join(repo, "spec-common.md"), `${ownMark()}\n`)
    writeFileSync(spec, "# 작업\n\n브랜치: `feat/x`\n허락: PR 생성까지 허락했다.\nworker 선택: `claude` `claude-sonnet-5-5` effort `high`. 행: impl-planned. 이유: 이어 간다.\n")
    const runner = (argv: string[], opts: Parameters<Runner>[1], refuse: Runner): RunResult => {
      if (argv.some((arg) => arg.endsWith("launch-worker.ts")) && one.launch) return one.launch
      if (argv[0] !== "orca") return repoGit(refuse)(argv, opts)
      if (argv.includes("worker-show"))
        return reply({ ok: true, result: { dispatch: { id: "d1", status: "completed", runId: "R" }, worker: { worktreeId: `ws::${repo}`, agentTerminalHandle: "worker" } } })
      if (argv.includes("send") && argv.includes("dispatch:d1")) return one.send
      return reply({ ok: true, result: { messages: [], terminals: [], workers: [], page: {} } })
    }
    const env = {
      ORCH_DIR: join(repo, ".orch"),
      GIT_CEILING_DIRECTORIES: repo,
      ORCA: "orca",
      ORCH_MACHINE_DIR: join(repo, "machine"),
      ORCA_TERMINAL_HANDLE: undefined,
      LAUNCH_WORKER: join(repo, "launch-worker.ts"),
    }
    const github = new MemoryGitHub({ prs: { 7: { state: "OPEN", title: "제목", url: "https://x/7", headRefName: "feat/x" } } })
    let got: Continued | undefined
    const done = await inProcess(
      async () => {
        recordLaunch(repo, { dispatch: "d1", terminal: "worker", worktree: repo, run: "R", spec, branch: "feat/x" })
        got = await withGitHub(github, () => continueWorker(repo, "d1"))
        return 0
      },
      { cwd: repo, env, runner },
    )
    assert.equal(done.code, 0, done.stderr)
    assert.ok(got?.kind === "fail", JSON.stringify(got))
    assert.equal(got.unsure ?? null, one.unsure, got.reason)
    if (one.unsure) assert.match(got.reason, /갔는지 모른다.*다시 보내기 전에 worker 화면을 확인한다/)
    else assert.doesNotMatch(got.reason, /갔는지 모른다/)
  })

type Prs = MemoryState["prs"]
const OPEN = { 7: { state: "OPEN", title: "제목", url: "https://x/7", headRefName: "feat/x" } }
const mergedAt = (at: string, branch = "feat/x") => ({ 6: { state: "MERGED", headRefName: branch, mergedAt: at } })
type Shown = { status: string; activity?: string; run?: string }

// 임시 저장소에 dispatch d1 을 두고 이어 맡긴다. 보내기는 진짜 send-to-worker 함수가 하고 그 Orca 호출은 가짜가 받는다
function world(t: TestContext, given: { prs?: Prs; launch?: Record<string, unknown> | null; branches?: string[] } = {}) {
  const repo = tempDir("continue-world-", t)
  const spec = join(repo, "spec-x.md")
  writeFileSync(join(repo, "spec-common.md"), `${ownMark()}\n`)
  const branches = (given.branches ?? ["feat/x"]).map((name) => `브랜치: \`${name}\`\n`).join("")
  writeFileSync(spec, `# 작업\n\n${branches}허락: PR 생성까지 허락했다.\nworker 선택: \`claude\` \`claude-sonnet-5-5\` effort \`high\`. 행: impl-planned. 이유: 이어 간다.\n`)
  const state = join(repo, ".orch", "state")
  mkdirSync(state, { recursive: true })
  const stops = join(state, "continue-stops.json")
  const github = new MemoryGitHub({ prs: given.prs ?? OPEN })
  const send = sendOrcaRun()
  // 끝난 dispatch 에 보내면 새 dispatch d2 가 생기고, 살아 있는 dispatch 에 보내면 메시지 id 만 온다
  const live = (alive: boolean) => send.set({ dispatches: { d1: { show: false, ...(alive ? {} : { receipt: { delivery: "follow_up", dispatchId: "d2", taskId: "task2" } }) } } })
  live(false)
  let shows: (Shown | RunResult)[] = [{ status: "completed" }]
  // worker-show 는 차례로 답하고 마지막 답을 되풀이한다
  const show = (): RunResult => {
    const next = shows.length > 1 ? shows.shift()! : shows[0]
    if ("code" in next) return next
    const stage = next.activity ? { projection: { stage: { activity: next.activity } } } : {}
    return reply({ ok: true, result: { dispatch: { id: "d1", status: next.status, runId: next.run ?? "R" }, worker: { worktreeId: `ws::${repo}`, agentTerminalHandle: "worker" }, ...stage } })
  }
  // 메인 교체가 부르는 명령의 답. 옮기는 동안만 채운다
  let takeover: ((args: string[]) => RunResult | undefined) | undefined
  const runner = (argv: string[], opts: Parameters<Runner>[1], refuse: Runner): RunResult =>
    send.runner((args, o) => {
      const moved = takeover?.(args)
      if (moved) return moved
      if (args[0] !== "orca") return repoGit(refuse)(args, o)
      if (args.includes("worker-show")) return show()
      if (args.includes("dispatch-show")) return reply({ ok: true, result: { dispatch: { id: "d2", status: "completed" } } })
      return reply({ ok: true, result: { messages: [], terminals: [], workers: [], page: {} } })
    })(argv, opts)
  const env = {
    ORCH_DIR: join(repo, ".orch"),
    GIT_CEILING_DIRECTORIES: repo,
    ORCA: "orca",
    ORCH_MACHINE_DIR: join(repo, "machine"),
    ORCA_TERMINAL_HANDLE: undefined,
    LAUNCH_WORKER: join(repo, "launch-worker.ts"),
  }
  const inside = async <T>(body: () => T | Promise<T>): Promise<T> => {
    let got: { value: T } | undefined
    const done = await inProcess(
      async () => {
        got = { value: await withGitHub(github, body) }
        return 0
      },
      { cwd: repo, env, runner },
    )
    assert.ok(got, done.stderr)
    return got.value
  }
  const ready = inside(() => {
    if (given.launch !== null) recordLaunch(repo, { dispatch: "d1", terminal: "worker", worktree: repo, run: "R", spec, branch: "feat/x", ...given.launch })
  })
  return {
    repo,
    spec,
    github,
    stops,
    orca: (...next: (Shown | RunResult)[]) => {
      shows = next
      live(next.some((shown) => "status" in shown && shown.status === "dispatched"))
    },
    sent: () => send.sent(),
    history: async (...rows: Partial<LaunchHistory>[]) => {
      await ready
      await inside(() => {
        for (const row of rows)
          recordHistory(repo, {
            dispatch: "d1",
            terminal: null,
            worktree: repo,
            run: "R",
            spec,
            branch: "feat/x",
            at: "2026-11-01T00:00:00Z",
            title: null,
            row: null,
            retry_of: null,
            ...row,
          } as LaunchHistory)
      })
    },
    recorded: () => inside(() => launchHistory(repo)),
    // 멈춘 worker 도 이어 보내는 orch worker continue 처럼 부른다
    go: async (options: Parameters<typeof continueWorker>[2] = { stopped: true }) => {
      await ready
      return inside(() => continueWorker(repo, "d1", options))
    },
    // PR 을 열지 않은 브랜치도 대상으로 본다
    target: async (dispatch = "d1") => {
      await ready
      return inside(() => continueTarget(repo, dispatch, null, [], true))
    },
    link: (before: string, after: string) => inside(() => recordDispatchLink(repo, before, after)),
    launched: (dispatch: string) => inside(() => readLaunch(repo, dispatch)),
    launch: (dispatch: string, more: Record<string, unknown> = {}) => inside(() => recordLaunch(repo, { dispatch, terminal: "worker", worktree: repo, run: "R", spec, branch: "feat/x", ...more })),
    // 진짜 메인 교체 코드로 d1 을 새 Run 으로 옮긴다. 새 dispatch 는 new_h1 이다
    moveMain: async () => {
      await ready
      const worktree = join(repo, "worktrees", "x")
      mkdirSync(worktree, { recursive: true })
      await inside(() => recordLaunch(repo, { dispatch: "d1", terminal: "h1", worktree, run: "R", spec, branch: "feat/x" }))
      const row = { dispatchId: "d1", taskId: "task1", dispatchStatus: "running", agentTerminalHandle: "h1", resource: { worktreeId: `w::${worktree}` } }
      const answers: [string, RunResult][] = [
        ["worktree list", { code: 0, stdout: `worktree ${repo}\nbranch refs/heads/main\n\nworktree ${worktree}\nbranch refs/heads/feat/x\n`, stderr: "", timedOut: false }],
        ["terminal list", reply({ ok: true, result: { terminals: [{ handle: "h1", agentIdentity: "claude" }] } })],
        ["terminal read", reply({ ok: true, result: { terminal: { tail: ["⏺ 끝났다.", "❯ "] } } })],
        ["worker-list", reply({ ok: true, result: { workers: [row], page: {} } })],
        ["worker-start --help", { code: 0, stdout: "--terminal --worktree", stderr: "", timedOut: false }],
        ["worker-abandon", reply({ ok: true, result: { dispatch: { id: "d1" } } })],
        ["worker-start", reply({ ok: true, result: { dispatch: { id: "new_h1", taskId: "task2" } } })],
      ]
      takeover = (args) => answers.find(([command]) => args.join(" ").includes(command))?.[1]
      const moved = await inside(() => moveWorkers(repo, ["R"], "R2"))
      takeover = undefined
      assert.deepEqual(moved.lines, ["WORKER-MOVED h1 d1 new_h1"])
    },
  }
}

for (const [name, options] of [
  ["멈춘 worker 를 이어 보낼 때", { stopped: true }],
  ["PR 전에 온 완료 보고를 되돌릴 때", { early: true }],
] as const) {
  test(`${name} 열린 PR 을 조회하지 못하면 대상이 아니라고 하지 않고 실패로 알리며 보내지 않는다`, async (t) => {
    const w = world(t)
    w.github.failNext("pulls.list", { kind: "exit", stderr: "HTTP 502" })
    const got = await w.go(options)
    assert.equal(got.kind, "fail", JSON.stringify(got))
    assert.match(got.kind === "fail" ? got.reason : "", /PR 상태를 읽지 못했다.*502/)
    assert.deepEqual(w.sent(), [])
  })
  test(`${name} 머지된 PR 을 조회하지 못하면 끝난 일인지 정하지 않고 실패로 알리며 보내지 않는다`, async (t) => {
    const w = world(t, { prs: {} })
    // 열린 PR 조회는 되고 바로 뒤의 머지된 PR 조회가 실패한다
    w.github.onCall("pulls.list", 2, () => void w.github.failNext("pulls.list", { kind: "exit", stderr: "HTTP 502" }))
    const got = await w.go(options)
    assert.equal(got.kind, "fail", JSON.stringify(got))
    assert.match(got.kind === "fail" ? got.reason : "", /PR 상태를 읽지 못했다.*502/)
    assert.deepEqual(w.sent(), [])
  })
}

test("dispatch 상태를 한 번 읽지 못하면 끝난 worker 로 보지 않고, 살아 있을 수 있는 worker 에게 보내지 않는다", async (t) => {
  const w = world(t)
  w.orca(failed("runtime_unavailable", "Orca 가 답하지 않는다"), { status: "completed" })
  const got = await w.go()
  assert.equal(got.kind, "fail", JSON.stringify(got))
  assert.match(got.kind === "fail" ? got.reason : "", /dispatch 상태를 읽지 못했다/)
  assert.deepEqual(w.sent(), [])
})

test("상주 루프는 턴만 끝낸 살아 있는 worker 를 끝난 worker 로 보고 되돌리지 않는다", async (t) => {
  const w = world(t)
  w.orca({ status: "dispatched", activity: "done" })
  const got = await w.go({})
  assert.equal(got.kind, "skip", JSON.stringify(got))
  assert.match(got.kind === "skip" ? got.reason : "", /아직 살아 있다/)
  assert.deepEqual(w.sent(), [])
})

test("띄우기 기록이 정리됐으면 영구 이력에서 다른 dispatch 가 아닌 그 dispatch 의 브랜치와 Run 을 쓴다", async (t) => {
  const w = world(t, { launch: null })
  await w.history({ dispatch: "d0", branch: "feat/before", run: "R0" }, { run: "R1" }, { dispatch: "d9", branch: "feat/after", run: "R9" })
  const got = await w.target()
  assert.ok("target" in got, JSON.stringify(got))
  assert.deepEqual([got.target.branch, got.target.run, got.target.pr?.number], ["feat/x", "R1", 7])
})

test("브랜치가 여럿인 지시서는 첫 브랜치가 아니라 띄운 브랜치의 PR 을 맡긴다", async (t) => {
  const w = world(t, { branches: ["feat/first", "feat/x"], prs: { 5: { state: "OPEN", headRefName: "feat/first" }, ...OPEN } })
  const got = await w.target()
  assert.ok("target" in got, JSON.stringify(got))
  assert.deepEqual([got.target.branch, got.target.pr?.number], ["feat/x", 7])
})

test("띄우기 기록에 브랜치가 없으면 지시서의 브랜치로 열린 PR 을 찾는다", async (t) => {
  const w = world(t, { launch: { branch: null } })
  const got = await w.target()
  assert.ok("target" in got, JSON.stringify(got))
  assert.deepEqual([got.target.branch, got.target.pr?.number], ["feat/x", 7])
})

test("--run 이 없고 Orca 도 Run 을 모르면 띄우기 기록의 Run 으로 보낸다", async (t) => {
  const w = world(t)
  w.orca({ status: "completed", run: "" })
  const got = await w.go()
  assert.equal(got.kind, "ok", JSON.stringify(got))
  assert.equal(w.sent()[0].run, "R")
})

test("메인을 우회한 이유를 후속 worker 의 기록에도 남긴다", async (t) => {
  const w = world(t)
  const got = await w.go({ stopped: true, notMain: "직접 한다" })
  assert.equal(got.kind, "ok", JSON.stringify(got))
  assert.equal((await w.recorded()).at(-1)?.not_main, "직접 한다")
})

test("열린 PR 과 머지된 PR 이 많아도 이 브랜치의 PR 을 놓치지 않는다", async (t) => {
  const others = (state: string) => Object.fromEntries([1, 2, 3, 4, 5].map((n) => [n, { state, headRefName: `feat/other-${n}`, mergedAt: "2026-11-05T00:00:00Z" }]))
  const open = await world(t, { prs: { ...others("OPEN"), ...OPEN } }).target()
  assert.ok("target" in open, JSON.stringify(open))
  assert.equal(open.target.pr?.number, 7)
  const merged = await world(t, { prs: { ...others("MERGED"), ...mergedAt("2026-11-05T00:00:00Z") } }).target()
  assert.ok("skip" in merged, JSON.stringify(merged))
})

// 머지된 PR 이 이 일의 것인지는 이 dispatch 를 띄운 시각으로 가른다. 이어 맡긴 dispatch 면 처음 띄운 dispatch 의 시각이다
const continued = (retry_of: string, at: string) => ({ at, retry_of, origin: "returned" as const })
for (const [name, rows, merged, finished] of [
  [
    "처음 띄운 뒤 머지되고 그 뒤에 이어 맡은 dispatch 가 떴으면 끝난 일로 본다",
    [{ dispatch: "d0", at: "2026-11-01T00:00:00Z" }, continued("d0", "2026-11-03T00:00:00Z")],
    "2026-11-02T00:00:00Z",
    true,
  ],
  [
    "여러 번 이어 맡았어도 처음 띄운 dispatch 까지 거슬러 끝난 일로 본다",
    [{ dispatch: "d0", at: "2026-11-01T00:00:00Z" }, { dispatch: "d00", ...continued("d0", "2026-11-03T00:00:00Z"), origin: "stopped" }, continued("d00", "2026-11-04T00:00:00Z")],
    "2026-11-02T00:00:00Z",
    true,
  ],
  ["같은 지시서와 브랜치로 새로 띄운 worker 는 앞 PR 이 머지됐어도 이어 보낸다", [{ dispatch: "d0", at: "2026-11-01T00:00:00Z" }, { at: "2026-12-01T00:00:00Z" }], "2026-11-02T00:00:00Z", false],
  [
    "이어 맡기기가 아닌 다시 띄우기는 앞 dispatch 의 시각을 쓰지 않아 이어 보낸다",
    [
      { dispatch: "d0", at: "2026-11-01T00:00:00Z" },
      { at: "2026-12-01T00:00:00Z", retry_of: "d0" },
    ],
    "2026-11-02T00:00:00Z",
    false,
  ],
  [
    "새로 띄운 worker 를 이어 맡은 dispatch 는 그 worker 를 띄운 시각까지만 거슬러 이어 보낸다",
    [{ dispatch: "d0", at: "2026-11-01T00:00:00Z" }, { dispatch: "d00", at: "2026-12-01T00:00:00Z" }, continued("d00", "2026-12-02T00:00:00Z")],
    "2026-11-02T00:00:00Z",
    false,
  ],
  [
    "앞 머지가 같은 브랜치의 다른 지시서로 띄운 일이면 이 worker 는 이어 보낸다",
    [{ dispatch: "d0", spec: "/specs/spec-old.md", at: "2026-11-01T00:00:00Z" }, { at: "2026-11-03T00:00:00Z" }],
    "2026-11-02T00:00:00Z",
    false,
  ],
  [
    "앞 머지가 같은 지시서의 다른 브랜치를 띄운 뒤의 것이면 이 worker 는 이어 보낸다",
    [{ dispatch: "d0", branch: "feat/y", at: "2026-11-01T00:00:00Z" }, { at: "2026-11-03T00:00:00Z" }],
    "2026-11-02T00:00:00Z",
    false,
  ],
  ["이력에 브랜치가 없어도 띄운 시각은 알므로 그 전의 머지로 끝난 일이라 하지 않는다", [{ branch: null, at: "2026-11-03T00:00:00Z" }], "2026-11-02T00:00:00Z", false],
] as [string, Partial<LaunchHistory>[], string, boolean][])
  test(name, async (t) => {
    const w = world(t, { prs: mergedAt(merged) })
    await w.history(...rows)
    const got = await w.target()
    if (finished) assert.match("skip" in got ? got.skip : JSON.stringify(got), /이미 머지됐다/)
    else assert.ok("target" in got && got.target.pr === null, JSON.stringify(got))
  })

// orch worker resume 이 이어 띄운 dispatch 는 영구 이력에 없고 띄우기 기록의 resumed 에 앞 dispatch 가 있다
for (const [when, merged, finished] of [
  ["앞 dispatch 를 띄우기 전에 머지된 PR 로 끝난 일이라 하지 않는다", "2026-10-01T00:00:00Z", false],
  ["앞 dispatch 를 띄운 뒤에 머지됐으면 끝난 일로 본다", "2026-11-02T00:00:00Z", true],
] as const)
  test(`세션을 이어 띄운 dispatch 는 ${when}`, async (t) => {
    const w = world(t, { prs: mergedAt(merged), launch: { resumed: { from: "d0", session: "s", at: "2026-11-03T00:00:00Z" } } })
    await w.history({ dispatch: "d0" })
    const got = await w.target()
    if (finished) assert.match("skip" in got ? got.skip : JSON.stringify(got), /이미 머지됐다/)
    else assert.ok("target" in got && got.target.pr === null, JSON.stringify(got))
  })

// 메인 교체는 새 dispatch 의 띄우기 기록만 쓰고 옛 기록을 지운다. 영구 이력과 resumed 는 남기지 않고 dispatch 가 바뀐 기록만 남긴다
for (const [when, merged, finished] of [
  ["처음 띄우기 전에 머지된 PR 로 끝난 일이라 하지 않는다", "2026-10-01T00:00:00Z", false],
  ["처음 띄운 뒤 옮기기 전에 머지됐으면 끝난 일로 본다", "2026-11-02T00:00:00Z", true],
] as const)
  test(`메인 교체로 옮긴 worker 와 그것을 이어 띄운 worker 는 ${when}`, async (t) => {
    const w = world(t, { prs: mergedAt(merged) })
    // 앞서 같은 지시서와 브랜치로 띄운 다른 일. 옮긴 worker 의 앞 dispatch 를 찾지 못하면 이 시각을 써 끝난 일로 본다
    await w.history({ dispatch: "d0", at: "2026-09-01T00:00:00Z" }, { at: "2026-11-01T00:00:00Z" })
    await w.moveMain()
    assert.equal(await w.launched("d1"), null)
    assert.equal((await w.launched("new_h1"))?.resumed, undefined)
    await w.launch("r1", { resumed: { from: "new_h1", session: "s", at: "2026-11-05T00:00:00Z" } })
    for (const dispatch of ["new_h1", "r1"]) {
      const got = await w.target(dispatch)
      if (finished) assert.match("skip" in got ? got.skip : JSON.stringify(got), /이미 머지됐다/, dispatch)
      else assert.ok("target" in got && got.target.pr === null, `${dispatch} ${JSON.stringify(got)}`)
    }
  })

for (const linked of [true, false])
  test(`옮긴 dispatch 를 되돌린 worker 는 옮기기 전에 띄운 시각까지 거슬러 끝난 일로 본다${linked ? "" : ". 옮긴 기록이 없어도 같다"}`, async (t) => {
    const w = world(t, { prs: mergedAt("2026-11-04T00:00:00Z") })
    await w.history({ dispatch: "d0", at: "2026-11-01T00:00:00Z" }, continued("m1", "2026-11-05T00:00:00Z"))
    if (linked) await w.link("d0", "m1")
    const got = await w.target()
    assert.match("skip" in got ? got.skip : JSON.stringify(got), /이미 머지됐다/)
  })

test("시작이 멈춰 이력도 바뀐 기록도 없는 worker 는 같은 지시서와 브랜치를 처음 띄우기 전에 머지된 PR 로 끝난 일이라 하지 않는다", async (t) => {
  const w = world(t, { prs: mergedAt("2026-10-01T00:00:00Z") })
  await w.history({ dispatch: "d0", at: "2026-11-01T00:00:00Z" })
  const got = await w.target()
  assert.ok("target" in got && got.target.pr === null, JSON.stringify(got))
})

test("이력이 있는 새 worker 는 바뀐 기록에 앞 dispatch 가 있어도 거슬러 올라가지 않는다", async (t) => {
  const w = world(t, { prs: mergedAt("2026-11-02T00:00:00Z") })
  await w.history({ dispatch: "d0", at: "2026-11-01T00:00:00Z" }, { at: "2026-12-01T00:00:00Z", retry_of: "d0" })
  await w.link("d0", "d1")
  const got = await w.target()
  assert.ok("target" in got && got.target.pr === null, JSON.stringify(got))
})

test("다른 브랜치에 보낸 횟수로 막지 않고, 세면서 그 횟수를 지우지 않는다", async (t) => {
  const w = world(t, { prs: {} })
  writeFileSync(w.stops, JSON.stringify({ "feat/y#nopr": STOP_LIMIT }))
  const got = await w.go()
  assert.equal(got.kind === "ok" && got.tries, 1, JSON.stringify(got))
  assert.deepEqual(JSON.parse(readFileSync(w.stops, "utf8")), { "feat/y#nopr": STOP_LIMIT, "feat/x#nopr": 1 })
})

test("같은 브랜치에 새 PR 을 열면 앞 PR 에서 채운 횟수로 막지 않는다", async (t) => {
  const w = world(t)
  w.orca({ status: "dispatched", activity: "done" })
  for (let i = 0; i < STOP_LIMIT; i++) assert.equal((await w.go()).kind, "ok")
  assert.equal((await w.go()).kind, "skip")
  w.github.state.prs = { 7: { ...OPEN[7], state: "CLOSED" }, 8: { ...OPEN[7] } }
  const got = await w.go()
  assert.equal(got.kind === "ok" && got.tries, 1, JSON.stringify(got))
})

test("보낸 횟수 기록이 깨졌어도 멈춘 worker 를 이어 보내고 처음부터 센다", async (t) => {
  const w = world(t, { prs: {} })
  writeFileSync(w.stops, "{")
  const got = await w.go()
  assert.equal(got.kind === "ok" && got.tries, 1, JSON.stringify(got))
  assert.deepEqual(JSON.parse(readFileSync(w.stops, "utf8")), { "feat/x#nopr": 1 })
})

test("멈춘 worker 에게 보낸 횟수가 상한이어도 머지 전에 끝낸 worker 는 막지 않고 되돌린다", async (t) => {
  const w = world(t)
  writeFileSync(w.stops, JSON.stringify({ "feat/x#pr7": STOP_LIMIT }))
  const got = await w.go()
  assert.deepEqual([got.kind, got.kind === "ok" && got.tries], ["ok", undefined], JSON.stringify(got))
  assert.equal(w.sent().length, 1)
})
