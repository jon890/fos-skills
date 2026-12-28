// 실제 틱과 보드 도구를 테스트 프로세스에서 돌린다(helpers/loop-tick.ts). 외부 CLI 와 시간만 격리한다.
// git 은 메모리 가짜가, orca 는 fake.json 상태로 답하는 함수가 답한다. 프로세스를 띄우지 않는다.
import assert from "node:assert/strict"
import { appendFileSync, existsSync, mkdirSync, readFileSync, realpathSync, rmSync, writeFileSync } from "node:fs"
import { join } from "node:path"
import { test } from "node:test"
import type { TestContext } from "node:test"
import { fileURLToPath } from "node:url"
import { MemoryGit } from "../../../../modules/testkit/git-memory.ts"
import { tempDir } from "../../../../modules/testkit/temp.ts"
import { memoryLoopRepo, tickCall } from "../../tests/helpers/loop-tick.ts"
import { prsState, writeMemorySpec } from "../../tests/fixtures/github-spec.ts"
import type { RunResult } from "../lib/proc.ts"
import { noticeHead } from "../../tests/helpers/notice-head.ts"

const NOW = new Date(2026, 10, 12, 12).getTime()
const MIN = 60_000
type Json = Record<string, any>

function setup(t: TestContext) {
  const root = tempDir("loop-step-ready-", t),
    repo = join(root, "repo"),
    bin = join(root, "bin")
  const git = new MemoryGit()
  memoryLoopRepo(git, repo)
  mkdirSync(bin)
  mkdirSync(join(repo, ".orch"), { recursive: true })
  mkdirSync(join(repo, ".orch/state"), { recursive: true })
  const state = join(root, "fake.json"),
    calls = join(root, "calls.jsonl")
  // 가짜 orca. fake.json 의 상태로 답하고 받은 인자를 calls.jsonl 에 적는다
  const orca = (args: string[]): RunResult => {
    appendFileSync(calls, JSON.stringify(args) + "\n")
    const st = JSON.parse(readFileSync(state, "utf8")) as Json
    const flag = (n: string) => args[args.indexOf(n) + 1]
    const failed: RunResult = { code: 1, stdout: "", stderr: "", timedOut: false }
    const reply = (result: unknown): RunResult => ({ code: 0, stdout: JSON.stringify({ ok: true, result }), stderr: "", timedOut: false })
    if (args[1] === "send") {
      if ((st.sendFail && flag("--subject").startsWith("STEP-READY")) || (st.limitFail && flag("--subject").startsWith("LIMIT-CHECK"))) return failed
      return reply({ message: { id: "m" } })
    }
    if (args[1] === "worker-list") return st.workerFail ? failed : reply(st.rawWorkers || { workers: st.workers || [], page: {} })
    if (args[0] === "terminal" && args[1] === "read") return reply({ terminal: { tail: st.screen ? st.screen.split("\n") : [] } })
    return reply({ messages: st.messages ?? [] })
  }
  let config: Json = { pipeline: { idle_min: 0, idle_exited: false, authors: ["me"] } }
  const configure = (extra: Json = {}) => {
    config = { ...config, ...extra }
    writeFileSync(join(repo, ".orch/config.json"), JSON.stringify(config))
  }
  configure()
  const put = (items: Json[]) => writeFileSync(join(repo, ".orch/board.json"), JSON.stringify({ items }))
  // GitHub 는 메모리 모델이 답한다. prs 는 열린 내 PR 목록(풀리지 않은 스레드 0)이고 prFail 이면 목록과 현재 사용자 읽기가 실패한다
  const memory = join(root, "github-memory.json")
  const fake = (value: Json) => {
    writeFileSync(state, JSON.stringify(value))
    const rows = (value.prs ?? []) as Json[]
    writeMemorySpec(
      memory,
      value.prFail
        ? { state: {}, lists: [{ query: {}, failure: { kind: "exit", code: 1 } }] }
        : {
            state: { user: "me", prs: prsState(rows.map((row) => ({ state: "OPEN", ...row }))), threads: Object.fromEntries(rows.map((row) => [String(row.number), "0"])) },
            lists: [{ query: {}, rows: rows as never }],
          },
    )
  }
  fake({})
  let tickNumber = 0
  const tick = async (now = NOW, expected = 0, target = repo) => {
    const args = ["--repo", target, "--run", "R", "--tick", "--tick-number", String(++tickNumber)]
    const tickEnv = {
      ...process.env,
      ORCH_DIR: join(target, ".orch"),
      ORCH_MACHINE_DIR: join(root, "machine"),
      ORCH_SCRIPTS_DIR: fileURLToPath(new URL("..", import.meta.url)),
      ORCA: join(bin, "orca"),
      GH: join(bin, "no-gh"),
      GITHUB_MEMORY: memory,
      ORCH_GH_CACHE: "0",
      BOARD_SYNC: "",
      CLEANUP_SWEEP: join(bin, "sweep.ts"),
      ORCH_OUTPUT: "",
    }
    const done = await tickCall(git, args, { env: tickEnv, cwd: target, now, orca })
    assert.deepEqual(done.spawned, [], "틱이 프로세스를 띄우려 했다")
    assert.equal(done.code, expected, done.stderr + done.stdout)
    if (expected !== 0) return { ...done, result: null }
    const line = done.stdout.split("\n").find((line) => line.startsWith('{"tick_at":'))
    assert.ok(line, done.stdout)
    const result = JSON.parse(line)
    writeFileSync(join(target, ".orch/state/loop.json"), JSON.stringify(result))
    return { ...done, result }
  }
  const sent = () =>
    existsSync(calls)
      ? readFileSync(calls, "utf8")
          .trim()
          .split("\n")
          .filter(Boolean)
          .map((line) => JSON.parse(line) as string[])
          .filter((args) => args[1] === "send" && args[args.indexOf("--subject") + 1].startsWith("STEP-READY"))
      : []
  // 알림 기록은 머신 폴더에 보드마다 하나다
  const records = () => JSON.parse(readFileSync(join(root, "machine/step-ready.json"), "utf8")).boards[realpathSync(join(repo, ".orch/board.json"))].notices
  const item = (text = "2. [auto] 다음", extra: Json = {}) => ({
    id: "a",
    status: "doing",
    details: [
      { text: "1. 앞 단계", done: true },
      { text, done: false },
    ],
    ...extra,
  })
  const launch = (text = "2. [auto] 다음", extra: Json = {}) =>
    writeFileSync(join(repo, ".orch/state/step-launches.jsonl"), JSON.stringify({ item: "a", step: text, dispatch: "d", branch: "feat/a", ...extra }) + "\n")
  return { root, repo, git, calls, config: configure, put, fake, tick, sent, records, item, launch }
}

// 바로 보낸 알림 가운데 제목이 kind 로 시작하는 것
const direct = (c: { calls: string }, kind: string) =>
  existsSync(c.calls)
    ? readFileSync(c.calls, "utf8")
        .trim()
        .split("\n")
        .filter(Boolean)
        .map((line) => JSON.parse(line) as string[])
        .filter((args) => args[1] === "send" && args[args.indexOf("--subject") + 1].startsWith(`${kind} `))
    : []

// LIMIT-CHECK 는 DIGEST 로 모은다(lib/coordinator/notice-digest.ts). 아직 쌓여 있는 것과 DIGEST 로 보낸 줄을 함께 센다
const limitChecks = (c: { calls: string; repo: string }): string[] => {
  const file = join(c.repo, ".orch/state/notice-digest/R.json")
  const queued = existsSync(file) ? (JSON.parse(readFileSync(file, "utf8")).items as { kind: string; text: string }[]).filter((item) => item.kind === "LIMIT-CHECK").map((item) => item.text) : []
  const sent = direct(c, "DIGEST")
    .flatMap((args) => args[args.indexOf("--body") + 1].split("\n"))
    .flatMap((line) => {
      const m = /^- \d\d:\d\d LIMIT-CHECK (.*)$/.exec(line)
      return m ? [m[1]] : []
    })
  return [...sent, ...queued]
}

const worker = (extra: Json = {}) => ({
  taskId: "t",
  dispatchId: "d",
  dispatchStatus: "running",
  workerState: "working",
  agentTerminalHandle: "term_d",
  resource: { worktreeId: "repo::/work/a", ownershipState: "owned" },
  ...extra,
})

const pr = (extra: Json = {}) => ({
  number: 7,
  headRefName: "feat/a",
  headRefOid: "a".repeat(40),
  title: "PR",
  author: { login: "me" },
  url: "https://github.com/test/repo/pull/7",
  baseRefName: "main",
  statusCheckRollup: [],
  ...extra,
})

test("idle_min=0 에서 알림을 바로 보내고 재시작·꼬리표 변경·worker 실행 뒤에도 중복을 막는다", async (t) => {
  const c = setup(t)
  c.put([c.item()])
  await c.tick()
  assert.equal(c.sent().length, 1)
  const args = c.sent()[0],
    value = (flag: string) => args[args.indexOf(flag) + 1]
  assert.equal(value("--to"), "run:R")
  assert.equal(value("--subject"), "STEP-READY a auto 2. [auto] 다음")
  assert.equal(noticeHead(value("--body")), "a auto 2. [auto] 다음")
  assert.deepEqual(JSON.parse(value("--payload")), { source: "orch-loop", kind: "STEP-READY", pr: null, repo: c.repo })
  await c.tick()
  c.put([c.item("2. [auto] 다음 (#700 merge)")])
  await c.tick()
  c.fake({ workers: [worker()] })
  c.put([c.item(undefined, { worktree: "a" })])
  await c.tick()
  c.fake({})
  await c.tick()
  assert.equal(c.sent().length, 1)
  c.put([c.item("2. [auto] 바뀐 일")])
  await c.tick()
  assert.equal(c.sent().length, 2)
  c.put([c.item(undefined, { status: "done" })])
  await c.tick()
  assert.deepEqual(c.records(), {})
})

test("여러 저장소의 루프가 같은 보드를 보면 같은 단계는 한 번만 알리고, 보드의 기록이 없으면 저장소의 옛 기록을 이어받는다", async (t) => {
  const c = setup(t)
  const other = join(c.root, "other")
  memoryLoopRepo(c.git, other)
  mkdirSync(join(other, ".orch/state"), { recursive: true })
  writeFileSync(join(other, ".orch/config.json"), JSON.stringify({ pipeline: { idle_min: 0, idle_exited: false, authors: ["me"] }, finish: { board: join(c.repo, ".orch/board.json") } }))
  // 옛 기록: 이 저장소는 이미 알렸다. 보드 기록으로 이어받아 다시 알리지 않는다
  writeFileSync(join(c.repo, ".orch/state/step-ready.json"), JSON.stringify({ notices: { a: { step: "2. [ask] 결정", mark: "ask", at: NOW - MIN, again: null } } }))
  c.put([c.item("2. [ask] 결정"), c.item("2. [ask] 결정", { id: "b" })])
  await c.tick()
  await c.tick(NOW, 0, other)
  await c.tick(NOW + MIN)
  await c.tick(NOW + MIN, 0, other)
  assert.deepEqual(
    c.sent().map((args) => args[args.indexOf("--subject") + 1]),
    ["STEP-READY b ask 2. [ask] 결정"],
  )
  assert.deepEqual(Object.keys(c.records()).sort(), ["a", "b"])
})

test("auto 는 worker·PR·조회 실패 때 보류하고 ask 는 바로 알린다", async (t) => {
  const c = setup(t)
  for (const fake of [
    { workers: [worker({ resource: { worktreeId: `repo::${c.repo}`, ownershipState: "owned" } })] },
    { prs: [pr({ headRefName: "main" })] },
    { workerFail: true },
    { prFail: true },
    { rawWorkers: { workers: [{ dispatchId: "d" }] } },
    { rawWorkers: {} },
    { rawWorkers: { workers: null } },
  ]) {
    c.put([c.item(undefined, { worktree: "repo", branch: "main" })])
    c.fake(fake)
    await c.tick()
    assert.equal(c.sent().length, 0)
  }
  c.put([c.item("2. [ask] 결정", { pr: 7, branch: "feat/a" })])
  c.fake({ prs: [pr()], workers: [worker()] })
  await c.tick()
  assert.equal(c.sent().length, 1)
  c.put([c.item("2. [ask] 다른 결정")])
  c.fake({ workerFail: true, prFail: true })
  await c.tick()
  assert.equal(c.sent().length, 2)
})

// 실제 Orca 의 끝난 옛 dispatch 행 꼴(2026-12-14 worker-list --full 실측). resource 가 null 이라 worktreeId 와 ownershipState 가 없다
const endedOld = (dispatch: string) => ({
  dispatchId: dispatch,
  taskId: `task_${dispatch}`,
  runId: "R",
  workerState: "succeeded",
  dispatchStatus: "completed",
  agentTerminalHandle: null,
  terminalState: null,
  coordinatedFrom: null,
  resource: null,
  projection: { dispatchId: dispatch, workspace: { id: `repo::/work/${dispatch}`, kind: "folder_or_worktree" }, liveness: { verdict: "unverifiable", reason: "handed_on" } },
})

test("worker 목록에 resource 가 빈 끝난 옛 행이 섞여도 형식 불명으로 보류하지 않고 auto 다음 단계를 알린다", async (t) => {
  const c = setup(t)
  c.put([c.item()])
  c.fake({ workers: [endedOld("d0"), { dispatchId: "d9", taskId: "task_d9", dispatchStatus: "failed", workerState: "stopped", resource: null }] })
  await c.tick()
  assert.equal(c.sent().length, 1)
})

test("살아 있는 행에 resource 가 없으면 끝난 옛 행과 달리 형식 불명으로 auto 알림을 보류한다", async (t) => {
  const c = setup(t)
  c.put([c.item()])
  c.fake({ workers: [endedOld("d0"), worker({ dispatchId: "d1", resource: null })] })
  await c.tick()
  assert.equal(c.sent().length, 0)
})

test("실패 전송을 기록하지 않아 다음 틱에 재시도하고 목록 실패 때 기존 기록은 유지한다", async (t) => {
  const c = setup(t)
  c.put([c.item()])
  c.fake({ sendFail: true })
  await c.tick()
  assert.deepEqual(c.records(), {})
  c.fake({})
  await c.tick()
  const before = c.records()
  assert.ok(before.a)
  c.fake({ workerFail: true })
  await c.tick()
  assert.deepEqual(c.records(), before)
  c.fake({})
  await c.tick()
  assert.equal(c.sent().length, 2) // 실패 요청과 성공 요청
})

test("지난 시각 wait 는 끝내지 않고 표시만 떼어 그 단계를 plain 으로 알리고 항목이 doing 이 된다", async (t) => {
  const c = setup(t)
  c.put([
    c.item(undefined, {
      status: "wait",
      details: [
        { text: "1. [wait: 2020-01-01 00:00] 시간", done: false },
        { text: "2. [auto] 다음", done: false },
      ],
    }),
  ])
  await c.tick()
  const item = JSON.parse(readFileSync(join(c.repo, ".orch/board.json"), "utf8")).items[0]
  assert.deepEqual([item.details[0].done, item.details[0].text], [false, "1. 시간"])
  assert.equal(item.status, "doing")
  assert.equal(c.sent().length, 1)
  assert.match(c.sent()[0].join(" "), /STEP-READY a plain/)
})

test("false 면 알림을 끄고 시각 wait 는 표시만 뗀다. 잘못된 설정은 시작을 거절한다", async (t) => {
  const c = setup(t)
  c.config({ board: { auto_advance: false } })
  c.put([c.item(undefined, { status: "wait", details: ["1. [wait: 2020-01-01 00:00] 시간", "2. [auto] 다음"] })])
  await c.tick()
  assert.equal(c.sent().length, 0)
  const [first] = JSON.parse(readFileSync(join(c.repo, ".orch/board.json"), "utf8")).items[0].details
  assert.equal(typeof first === "string" ? first : `${first.done ? "✓ " : ""}${first.text}`, "1. 시간")
  c.config({ board: { auto_advance: "no" } })
  assert.match((await c.tick(NOW, 2)).stderr, /board.auto_advance/)
})

test("한도 알림의 최초 전이 시각을 기록하고 30분 뒤 미실행 auto 만 한 번 더 알린다", async (t) => {
  const c = setup(t)
  c.put([c.item()])
  await c.tick()
  const screen = `• 작업 중\nYou've hit your usage limit\n› Ask Codex to do anything\n  ? for shortcuts`
  c.fake({ workers: [worker()], screen })
  await c.tick(NOW + MIN)
  const limited = join(c.root, "machine/worker-limited.json")
  assert.ok(existsSync(limited), "WORKER-LIMITED 시각 기록 없음")
  const at = JSON.parse(readFileSync(limited, "utf8")).at
  assert.equal(at, NOW + MIN)
  await c.tick(NOW + 2 * MIN)
  assert.equal(JSON.parse(readFileSync(limited, "utf8")).at, at)
  c.fake({})
  await c.tick(at + 30 * MIN - 1)
  assert.equal(c.sent().length, 1)
  await c.tick(at + 30 * MIN)
  assert.equal(c.sent().length, 2)
  await c.tick(at + 31 * MIN)
  assert.equal(c.sent().length, 2)
})

test("실행한 auto 는 연결 필드가 빈 wait 항목이어도 worker 가 끝난 뒤 30분에 멈춤을 알린다", async (t) => {
  const c = setup(t)
  c.config({ pipeline: { idle_min: 30, idle_exited: false, authors: ["me"] } })
  c.put([c.item(undefined, { status: "wait" })])
  c.launch()
  c.fake({ workers: [worker()] })
  await c.tick()
  c.fake({})
  await c.tick(NOW + MIN)
  const later = await c.tick(NOW + 31 * MIN)
  assert.match(later.stdout, /STAGE-STALLED a - 30분 2\. \[auto\] 다음/)
  const again = await c.tick(NOW + 61 * MIN)
  assert.doesNotMatch(again.stdout, /STAGE-STALLED a /)
})

test("번호 없는 참고 줄 앞에서도 wait 는 깨우지 않고 false 의 auto·ask 는 표시 줄의 멈춤을 알린다", async (t) => {
  const c = setup(t)
  c.config({ board: { auto_advance: false }, pipeline: { idle_min: 30, idle_exited: false, authors: ["me"] } })
  c.put(
    ["auto", "ask", "wait"].flatMap((mark) =>
      ["string", "object"].map((format) => {
        const details = ["참고: 설명", `1. [${mark}] 다음`]
        return c.item(undefined, { id: `${mark}-${format}`, branch: "gone", details: format === "string" ? details : details.map((text) => ({ text, done: false })) })
      }),
    ),
  )
  await c.tick()
  const later = await c.tick(NOW + 30 * MIN)
  for (const format of ["string", "object"]) {
    assert.match(later.stdout, new RegExp(`STAGE-STALLED auto-${format} gone 30분 1\\. \\[auto\\] 다음`))
    assert.match(later.stdout, new RegExp(`STAGE-STALLED ask-${format} gone 30분 1\\. \\[ask\\] 다음`))
  }
  assert.doesNotMatch(later.stdout, /STAGE-STALLED wait-/)
  assert.doesNotMatch(later.stdout, /STAGE-STALLED .*참고:/)
  assert.equal(c.sent().length, 0)
})

test("한도 확인은 보드 설정 없이 제공자를 읽어 한 시간 뒤 보내고 새 틱 프로세스에서도 중복하지 않는다", async (t) => {
  const c = setup(t)
  c.config({ board: { auto_advance: false } })
  c.fake({ workers: [worker({ projection: { provider: { id: "claude" } } })], screen: "You've hit your usage limit" })
  await c.tick()
  c.fake({})
  const notices = () => limitChecks(c)
  await c.tick(NOW + 60 * MIN - 1)
  assert.equal(notices().length, 0)
  await c.tick(NOW + 60 * MIN)
  assert.equal(notices().length, 1)
  assert.equal(direct(c, "LIMIT-CHECK").length, 0, "한도 확인은 코디네이터를 깨우지 않고 DIGEST 로 모은다")
  assert.match(notices()[0], /claude:.*새로 띄우는 일부터 모델 표의 후보로 돌아온다/)
  assert.match(notices()[0], /24시간.*자동으로 끝난다/)
  await c.tick(NOW + 61 * MIN)
  assert.equal(notices().length, 1)
  await c.tick(NOW + 120 * MIN)
  assert.equal(notices().length, 2)
  assert.ok(direct(c, "DIGEST").every((args) => args[args.indexOf("--to") + 1] === "run:R"))
})

test("Orca 한도 경보가 초기화 시각을 알리면 그때까지 한도 확인을 보내지 않고, 그 시각에 보낸다", async (t) => {
  const c = setup(t)
  c.config({ board: { auto_advance: false } })
  const until = NOW + 180 * MIN
  const payload = { taskId: "t", dispatchId: "d", handle: "term_d", stopReason: "errored", failureKind: "usageLimitReached", resetsAt: new Date(until).toISOString() }
  const alert = { id: "msg_rest_a", run_id: "R", type: "escalation", subject: "Worker hit its usage limit", body: "", from_handle: "term_d", to_handle: "run:R", payload: JSON.stringify(payload) }
  c.fake({ workers: [worker({ projection: { provider: { id: "codex" } } })], screen: "You've hit your usage limit", messages: [alert] })
  await c.tick()
  await c.tick(NOW + MIN)
  const rows = Object.values(JSON.parse(readFileSync(join(c.root, "machine/worker-limited.json"), "utf8")).checks) as Json[]
  assert.deepEqual(
    rows.map((row) => row.until),
    [until],
  )
  c.fake({})
  await c.tick(until - 1)
  assert.equal(limitChecks(c).length, 0)
  await c.tick(until)
  assert.equal(limitChecks(c).length, 1)
})

test("Grok worker 가 주간 한도 화면에서 멈추면 한 시간 뒤 grok 한도 확인을 보낸다", async (t) => {
  const c = setup(t)
  c.config({ board: { auto_advance: false } })
  c.fake({ workers: [worker({ projection: { provider: { id: "grok" } } })], screen: "You hit your weekly limit" })
  await c.tick()
  c.fake({})
  await c.tick(NOW + 60 * MIN)
  const notices = limitChecks(c)
  assert.equal(notices.length, 1)
  assert.match(notices[0], /^grok:/)
  // resume 은 claude, codex 만 이으므로 Grok 의 한도 알림은 resume 을 안내하지 않는다
  const limited = readFileSync(c.calls, "utf8")
    .trim()
    .split("\n")
    .map((line) => JSON.parse(line) as string[])
    .filter((args) => args[1] === "send" && args[args.indexOf("--subject") + 1].startsWith("WORKER-LIMITED"))
  assert.equal(limited.length, 1)
  assert.doesNotMatch(limited[0][limited[0].indexOf("--body") + 1], /worker resume/)
})

test("한도 확인 전송이 실패해도 같은 틱의 다음 단계 알림을 보내고 확인 알림은 재시도한다", async (t) => {
  const c = setup(t)
  c.fake({ workers: [worker({ projection: { provider: { id: "claude" } } })], screen: "You've hit your usage limit" })
  await c.tick()
  const file = join(c.root, "machine/worker-limited.json")
  // 질문 확인이 이 dispatch 의 Orca 한도 경보를 질문에서 빼도록 dispatch 를 함께 적는다
  assert.deepEqual(
    Object.values(JSON.parse(readFileSync(file, "utf8")).checks).map((row: any) => row.dispatches),
    [["d"]],
  )
  // 이 Run 의 모으기 파일 자리에 폴더를 두어 쌓기를 실패하게 한다
  const digest = join(c.repo, ".orch/state/notice-digest/R.json")
  mkdirSync(join(digest, "blocked"), { recursive: true })
  c.put([c.item()])
  await c.tick(NOW + 60 * MIN)
  assert.equal(c.sent().length, 1)
  assert.equal(
    Object.values(JSON.parse(readFileSync(file, "utf8")).checks).some((row: any) => row.checkedAt),
    false,
  )
  rmSync(digest, { recursive: true })
  await c.tick(NOW + 61 * MIN)
  assert.equal(
    Object.values(JSON.parse(readFileSync(file, "utf8")).checks).some((row: any) => row.checkedAt),
    true,
  )
})

test("이미 한도를 알린 worker 도 한도 화면이면 dispatch 가 없는 옛 기록에 dispatch 를 보충한다", async (t) => {
  const c = setup(t)
  c.fake({ workers: [worker({ projection: { provider: { id: "claude" } } })], screen: "You've hit your usage limit" })
  await c.tick()
  const file = join(c.root, "machine/worker-limited.json")
  const legacy = JSON.parse(readFileSync(file, "utf8"))
  for (const row of Object.values(legacy.checks) as any[]) delete row.dispatches
  writeFileSync(file, JSON.stringify(legacy))
  await c.tick()
  assert.deepEqual(
    Object.values(JSON.parse(readFileSync(file, "utf8")).checks).map((row: any) => row.dispatches),
    [["d"]],
  )
})

test("머신 기록 쓰기가 실패해도 성공한 사용 한도 알림을 다음 틱에 중복 전송하지 않는다", async (t) => {
  const c = setup(t)
  writeFileSync(join(c.root, "machine"), "not-a-directory")
  c.fake({ workers: [worker({ projection: { provider: { id: "claude" } } })], screen: "You've hit your usage limit" })
  const first = await c.tick()
  assert.equal(first.result.stalls.d.limitedNotified, true)
  assert.match(first.stdout, /사용 한도 확인 기록을 쓰지 못했다/)
  await c.tick()
  const sent = readFileSync(c.calls, "utf8")
    .trim()
    .split("\n")
    .map((line) => JSON.parse(line) as string[])
    .filter((args) => args[1] === "send" && args[args.indexOf("--subject") + 1].startsWith("WORKER-LIMITED"))
  assert.equal(sent.length, 1)
})

test("PR 줄이 있는 항목은 틱이 열린 PR 의 상태를 줄에 적고, 차례가 된 줄과 표에서 빠져 남은 줄을 코디네이터에게 한 번씩 알린다", async (t) => {
  const c = setup(t)
  const row = (id: string, number: number | null, name: string, extra: Json = {}) => ({ id, number, name, requirements: [], after: [], status: "계획 전", prs: [], ...extra })
  c.put([
    {
      id: "feat",
      status: "doing",
      details: [{ text: "1. 기능 technical-design", done: true }],
      "pr-rows": [
        row("r1", 1, "저장", { prs: [{ repo: "", number: 7 }] }),
        row("r2", 2, "화면", { after: ["r1"], status: "차례 전" }),
        row("r3", 3, "알림"),
        row("r9", null, "옛 줄", { was: 4, prs: [{ repo: "", number: 102 }] }),
      ],
    },
  ])
  c.config({ queue: { required: "Tests" } })
  c.fake({ prs: [pr({ isDraft: true, statusCheckRollup: [{ name: "Tests", status: "IN_PROGRESS" }] })] })
  process.env.THREADS_CMD = "echo 0"
  t.after(() => {
    delete process.env.THREADS_CMD
  })
  const first = await c.tick()
  const subjects = () =>
    readFileSync(c.calls, "utf8")
      .trim()
      .split("\n")
      .map((line) => JSON.parse(line) as string[])
      .filter((args) => args[1] === "send")
      .map((args) => args[args.indexOf("--subject") + 1])
  assert.deepEqual(
    subjects()
      .filter((subject) => /PR|옛 줄/.test(subject))
      .map((subject) => subject.replace(/: .*/, "")),
    ["STEP-READY feat auto PR1 저장", "STEP-READY feat auto PR3 알림", "BOARD-PR-ROW-KEPT feat 옛 줄 #102"],
  )
  const rows = () => (JSON.parse(readFileSync(join(c.repo, ".orch/board.json"), "utf8")).items[0]["pr-rows"] as Json[]).map((one) => [one.id, one.status, one.wait ?? null])
  assert.deepEqual(
    rows(),
    [
      ["r1", "CI 대기", "#7 draft"],
      ["r2", "차례 전", "PR1 머지"],
      ["r3", "계획 전", null],
      ["r9", "계획 전", null],
    ],
    first.stdout + first.stderr,
  )
  // 같은 상태의 다음 틱은 보드를 다시 쓰지 않고 알림도 다시 보내지 않는다
  const count = subjects().length
  const second = await c.tick()
  assert.equal(subjects().length, count)
  assert.doesNotMatch(second.stdout + second.stderr, /BOARD-PR-ROW-SYNC/)
  c.fake({ prs: [pr({ isDraft: true, statusCheckRollup: [{ name: "Tests", status: "COMPLETED", conclusion: "SUCCESS" }] })] })
  await c.tick()
  assert.deepEqual(rows()[0], ["r1", "머지 대기", "#7 draft"])
})
