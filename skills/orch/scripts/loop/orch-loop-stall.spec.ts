// orch-loop.ts 의 멈춤 확인을 가짜 orca 와 가짜 화면으로 본다. Orca 와 GitHub 에는 닿지 않는다.
// 틱(--tick)을 테스트 프로세스에서 돌리고(helpers/loop-tick.ts), 부모가 하듯 결과의 stalls 와 errors 를 loop.json 에 옮겨 다음 틱으로 넘긴다.
// git 은 메모리 가짜가, 저장소 핸들러는 같은 프로세스의 함수가 답한다. 프로세스를 띄우지 않는다.
// 가짜 orca 는 orca.json 의 workers_by_run(Run 마다의 worker-list 행), screens(터미널마다의 화면 문자열. 문자열이 아니면 tail 에 그대로 둔다),
// questions_by_run(Run 마다의 미답변 질문), shows(dispatch 마다의 worker-show 결과)로 답하고 받은 인자를 orca-calls.jsonl 에 적는다. terminal send 에는 턴이 시작됐다고 답한다.

import { splitNext } from "../lib/help/next.ts"
import assert from "node:assert/strict"
import { createHash } from "node:crypto"
import { appendFileSync, existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, utimesSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { basename, delimiter, dirname, join } from "node:path"
import { after, afterEach, before, beforeEach, describe, test } from "node:test"
import { fileURLToPath } from "node:url"
import { memoryCalls, writeMemorySpec } from "../../tests/fixtures/github-spec.ts"
import { tailHash } from "../lib/advance/movement.ts"
import { screenLines, screenTail } from "../core/screen.ts"
import { MemoryGit } from "../../../../modules/testkit/git-memory.ts"
import { lastJson, memoryLoopRepo, must, tickCall } from "../../tests/helpers/loop-tick.ts"
import type { HookExec } from "../lib/coordinator/events.ts"
import type { RunResult } from "../lib/proc.ts"
import { CLAUDE_LIMIT_QUOTED, CODEX_APPROVAL, CODEX_LIMIT_REQUEST, CODEX_RECOVERED } from "../../tests/fixtures/worker-screens.ts"
import { queuedNotices } from "../../tests/fixtures/queued-notices.ts"
import { cloudRow } from "../../tests/helpers/cloud-world.ts"
import { test as lockTest } from "../../tests/helpers/lock-test.ts"
import { noticeHead } from "../../tests/helpers/notice-head.ts"

const SCRIPT = fileURLToPath(new URL("./orch-loop.ts", import.meta.url))

// 가짜 orca. orca.json 의 상태로 답하고 받은 인자를 orca-calls.jsonl 에 적는다
function fakeOrca(argv: string[]): RunResult {
  appendFileSync(join(tmp, "orca-calls.jsonl"), JSON.stringify(argv) + "\n")
  const st = JSON.parse(readFileSync(join(tmp, "orca.json"), "utf8")) as any
  const out = (value: unknown, code = 0): RunResult => ({ code, stdout: JSON.stringify(value) + "\n", stderr: "", timedOut: false })
  const reply = (result: unknown) => out({ ok: true, result })
  const flag = (name: string) => (argv.includes(name) ? argv[argv.indexOf(name) + 1] : null)
  const sub = argv[1]
  if (sub === "send") return st.send_fail ? { code: 1, stdout: "", stderr: "", timedOut: false } : reply({ message: { id: "notice" } })
  if (sub === "worker-list") return reply({ workers: (st.workers_by_run || {})[flag("--run")!] || [], page: {} })
  if (sub === "check") return reply({ messages: (st.questions_by_run || {})[flag("--run")!] || [] })
  if (sub === "inbox") return reply({ messages: [] })
  if (sub === "reply") return reply({ message: { id: "replied" } })
  if (sub === "worker-show") {
    const shown = (st.shows || {})[flag("--dispatch")!]
    if (shown === undefined && !(st.workers_by_run?.A || []).some((row: Json) => row.agentTerminalHandle === "structworker_a"))
      return reply({ dispatch: { id: flag("--dispatch"), status: "running", runId: "A" }, worker: { agentTerminalHandle: "tA" } })
    return reply(shown)
  }
  if (argv[0] === "terminal" && sub === "read") {
    const text = (st.screens || {})[flag("--terminal")!]
    if (text === undefined) return out({ ok: false, error: { code: "terminal_not_found" } })
    return reply({ terminal: { tail: typeof text === "string" ? text.split("\n") : text } })
  }
  if (argv[0] === "terminal" && sub === "send") return reply({ send: { prompt: { stages: ["turn_started"], requestId: "r1" } } })
  if (sub === "run-current") return reply(st.run_current === undefined ? {} : st.run_current)
  return reply({})
}

// 틱이 부른 `orch worker send`. 받은 인자를 worker-sends.jsonl 에 적고, orca 가 보내기를 거절하는 상태면 실패한다
function workerSend(args: string[]): RunResult {
  appendFileSync(join(tmp, "worker-sends.jsonl"), JSON.stringify(args) + "\n")
  const st = JSON.parse(readFileSync(join(tmp, "orca.json"), "utf8")) as Json
  return st.send_fail ? { code: 1, stdout: "", stderr: "send offline\n", timedOut: false } : { code: 0, stdout: "", stderr: "", timedOut: false }
}

// 저장소 핸들러. 받은 입력과 ORCH_SCRIPTS 를 received/ 에 적고 handler() 가 정한 종료 코드로 끝난다
const hookCodes = new Map<string, number>()

const runHook: HookExec = async (argv, opts) => {
  const event = basename(argv.at(-1)!, ".ts")
  appendFileSync(join(tmp, "received", `${event}.jsonl`), opts.input + "\n")
  appendFileSync(join(tmp, "received", `${event}.env.jsonl`), JSON.stringify({ ORCH_SCRIPTS: opts.env.ORCH_SCRIPTS ?? null }) + "\n")
  return { code: hookCodes.get(event) ?? 0, stdout: "", stderr: "" }
}

const CODEX_ERROR = (footer = "Context 47% used") => `• 테스트를 고쳤다.
■ Selected model is at capacity. Please try a different model.
› Ask Codex to do anything
  ~/work/repo · user/branch · GPT-6.1-Sol medium · ${footer}
  ? for shortcuts`

// 코디네이터가 「계속 진행해」 로 이어 가게 했는데 같은 오류로 다시 끝난 화면이다
const CODEX_ERROR_AGAIN = `• 테스트를 고쳤다.
■ Selected model is at capacity. Please try a different model.
› 계속 진행해
■ Selected model is at capacity. Please try a different model.
› Ask Codex to do anything
  ~/work/repo · user/branch · GPT-6.1-Sol medium · Context 47% used
  ? for shortcuts`

const CODEX_INTERRUPTED = `• 파일을 고친다.
■ Conversation interrupted - use /feedback if something went wrong
› Ask Codex to do anything
  ? for shortcuts`

const CLAUDE_IDLE = `⏺ 백그라운드 에이전트를 기다린다.
───────────────────────────────
❯
───────────────────────────────
  ⏵⏵ bypass permissions on`

// 빈 입력란이지만 백그라운드 셸을 기다린다. Claude Code 바닥 모드 줄의 실제 꼴이다
const CLAUDE_BACKGROUND = `⏺ 빌드를 백그라운드로 돌렸다. 끝나면 이어 간다.
───────────────────────────────
❯
───────────────────────────────
  ⏵⏵ auto mode on · 2 shells · ← 1 agent`

const CLAUDE_WORKING = `⏺ 검사를 다시 돌린다.
✳ Lollygagging… (3m 0s · esc to interrupt)
❯ `

type Json = Record<string, unknown>

let binDir: string
let tmp: string
let repo: string
let env: NodeJS.ProcessEnv
let memGit: MemoryGit

// 보조 스크립트(정리, 보드 동기화)는 tickCall 이 경로로 알아보고 띄우지 않는다
before(() => {
  binDir = realpathSync(mkdtempSync(join(tmpdir(), "orch-loop-stall-bin-")))
})
after(() => rmSync(binDir, { recursive: true, force: true }))

beforeEach(() => {
  tmp = realpathSync(mkdtempSync(join(tmpdir(), "orch-loop-stall-")))
  repo = join(tmp, "repo")
  mkdirSync(join(tmp, "received"), { recursive: true })
  // GitHub 는 메모리 모델이 답한다. 열린 PR 은 없다
  writeMemorySpec(join(tmp, "github-memory.json"), { state: { user: "me" }, lists: [{ query: {}, rows: [] }] })
  env = {
    ...process.env,
    PATH: `${dirname(process.execPath)}${delimiter}${process.env.PATH ?? ""}`,
    // 이 머신의 설치본으로 넘기지 않고 이 체크아웃을 쓴다
    ORCH_SCRIPTS_DIR: fileURLToPath(new URL("..", import.meta.url)),
    ORCA: join(binDir, "orca"),
    GH: join(tmp, "no-gh"),
    GITHUB_MEMORY: join(tmp, "github-memory.json"),
    GITHUB_MEMORY_CALLS: join(tmp, "github-calls.jsonl"),
    CLEANUP_SWEEP: join(binDir, "sweep.ts"),
    FAKE_DIR: tmp,
    ORCH_MACHINE_DIR: join(tmp, "machine"),
    RECEIVED_DIR: join(tmp, "received"),
    GIT_CEILING_DIRECTORIES: tmp,
  }
  delete env.ORCH_DIR
  delete env.ORCH_REAL_ORCA
  delete env.NODE_OPTIONS
  memGit = new MemoryGit()
  hookCodes.clear()
  memoryLoopRepo(memGit, repo)
  // 기본은 코어 다시 진행시키기를 끈다. 알림 동작을 보는 테스트가 보내기에 가려지지 않게 한다. 보내는 테스트는 coreRetryOn 으로 켠다
  write(orchFile("config.json"), JSON.stringify({ pipeline: { stall_error_retries: 0 } }))
})

afterEach(() => rmSync(tmp, { recursive: true, force: true }))

function write(file: string, text: string): void {
  mkdirSync(dirname(file), { recursive: true })
  writeFileSync(file, text)
}

// 코어 다시 진행시키기를 기본값(3번)으로 켠다
function coreRetryOn(config: Json = {}): void {
  write(orchFile("config.json"), JSON.stringify({ pipeline: config }))
}

function pauseFile(dispatch: string): string {
  return join(tmp, "machine", "worker-pauses", `${createHash("sha256").update(dispatch).digest("hex")}.json`)
}

// orch worker pause 가 남기는 표시(lib/worker/pause.ts)
function pause(dispatch: string, run = "A", owner = repo): void {
  write(pauseFile(dispatch), JSON.stringify({ dispatch, run, repo: owner, reason: "취약점 대응에만 집중", at: new Date().toISOString() }))
}

function orchFile(...parts: string[]): string {
  return join(repo, ".orch", ...parts)
}

function register(run: string, at: string): void {
  write(orchFile("state", "loop-runs", `${run}.json`), JSON.stringify({ run, specs_dir: null, registered_at: at }))
}

function worker(dispatch: string, terminal: string, status = "running"): Json {
  return { taskId: `task_${dispatch}`, dispatchId: dispatch, dispatchStatus: status, agentTerminalHandle: terminal, resource: { worktreeId: `repo-id::/work/${dispatch}` } }
}

function orca(state: Json): void {
  writeFileSync(join(tmp, "orca.json"), JSON.stringify(state))
}

// 핸들러 파일을 두고 종료 코드를 정한다. 실행은 runHook 이 같은 프로세스에서 한다
function handler(event: string, code = 0): void {
  write(orchFile("hooks", `${event}.ts`), "process.exitCode = 0\n")
  hookCodes.set(event, code)
}

function jsonl(file: string): Json[] {
  return existsSync(file)
    ? readFileSync(file, "utf8")
        .split("\n")
        .filter((line) => line.trim())
        .map((line) => JSON.parse(line) as Json)
    : []
}

function runEvents(run: string): Json[] {
  return [...sentRunEvents(run), ...queuedNotices(orchFile(), run)]
}

function sentRunEvents(run: string, read = noticeHead): Json[] {
  return jsonl(join(tmp, "orca-calls.jsonl")).flatMap((args: any) =>
    args[1] === "send" && args[args.indexOf("--to") + 1] === `run:${run}` ? [{ ...JSON.parse(args[args.indexOf("--payload") + 1]), text: read(args[args.indexOf("--body") + 1]) }] : [],
  )
}

function stalledEvents(run: string): Json[] {
  return runEvents(run).filter((row) => row.kind === "WORKER-STALLED")
}

function received(event: string): Json[] {
  return jsonl(join(tmp, "received", `${event}.jsonl`))
}

// worker 에게 보낸 것. orca 로 바로 보낸 것과 orch worker send 로 보낸 것을 같은 꼴(--to dispatch:<id> --body <본문>)로 낸다
function sends(): string[][] {
  const direct = jsonl(join(tmp, "orca-calls.jsonl"))
    .map((argv) => argv as unknown as string[])
    .filter((argv) => argv[0] === "orchestration" && argv[1] === "send" && argv.includes("--to") && !String(argv[argv.indexOf("--to") + 1]).startsWith("run:"))
  const viaWorkerSend = jsonl(join(tmp, "worker-sends.jsonl"))
    .map((argv) => argv as unknown as string[])
    .map((argv) => ["orchestration", "send", "--to", `dispatch:${argv[argv.indexOf("--dispatch") + 1]}`, "--body", argv[argv.indexOf("--body") + 1]])
  return [...direct, ...viaWorkerSend]
}

function screenReads(): string[] {
  return jsonl(join(tmp, "orca-calls.jsonl"))
    .map((argv) => argv as unknown as string[])
    .filter((argv) => argv[0] === "terminal" && argv[1] === "read")
    .map((argv) => argv[argv.indexOf("--terminal") + 1])
}

// 틱 자식을 한 번 돌리고, 부모가 하듯 결과의 stalls 와 errors 를 loop.json 에 옮긴다
function tickOnce() {
  return tickCall(memGit, ["--repo", repo, "--tick", "--tick-number", "1"], { env, cwd: tmp, orca: fakeOrca, hook: runHook, workerSend })
}

async function tick(): Promise<Json> {
  const done = await tickOnce()
  assert.equal(done.code, 0, done.stdout + done.stderr)
  assert.deepEqual(done.spawned, [], "틱이 프로세스를 띄우려 했다")
  const result = lastJson(done)
  write(orchFile("state", "loop.json"), JSON.stringify({ pid: 999999, errors: result.errors, stalls: result.stalls }))
  return result
}

function stallOf(result: Json, dispatch: string): Json | undefined {
  return (result.stalls as Record<string, Json>)[dispatch]
}

describe("error 멈춤", () => {
  beforeEach(() => register("A", "2026-01-01T00:00:00Z"))

  test("기준 틱 수(기본 2)만큼 이어지면 한 번만 알리고, 핸들러가 없으면 그 Run 의 알림 파일에 WORKER-STALLED 를 쓴다", async () => {
    orca({ workers_by_run: { A: [worker("d1", "tA")] }, screens: { tA: CODEX_ERROR() } })
    const first = await tick()
    assert.equal(stallOf(first, "d1")?.ticks, 1)
    assert.deepEqual(stalledEvents("A"), [])
    const second = await tick()
    assert.equal(stallOf(second, "d1")?.fired, true)
    assert.deepEqual(
      stalledEvents("A").map((row) => row.text),
      ["d1 error 2틱 tA"],
    )
    await tick()
    await tick()
    assert.equal(stalledEvents("A").length, 1, "같은 멈춤을 다시 알렸다")
  })

  test("알린 뒤 이어 가게 한 worker 가 같은 오류로 다시 멈추면 다시 알리고, since 는 그대로다", async () => {
    orca({ workers_by_run: { A: [worker("d1", "tA")] }, screens: { tA: CODEX_ERROR() } })
    await tick()
    const fired = stallOf(await tick(), "d1")
    assert.equal(fired?.fired, true)
    orca({ workers_by_run: { A: [worker("d1", "tA")] }, screens: { tA: CODEX_ERROR_AGAIN } })
    const recounted = stallOf(await tick(), "d1")
    assert.deepEqual([recounted?.ticks, recounted?.fired, recounted?.since], [1, false, fired?.since])
    await tick()
    await tick()
    await tick()
    assert.deepEqual(
      stalledEvents("A").map((row) => row.text),
      ["d1 error 2틱 tA", "d1 error 2틱 tA"],
    )
  })

  test("창 크기가 바뀌어 오류 줄이 밀려났다 돌아와도 다시 알리지 않고, 오류 줄이 이제까지보다 늘 때만 다시 알린다", async () => {
    // 창을 줄여 첫 오류 줄이 화면 위로 밀려난 화면과, 한 번 더 이어 가게 했는데 같은 오류로 끝난 화면이다
    const shrunk = CODEX_ERROR_AGAIN.split("\n").slice(2).join("\n")
    const third = CODEX_ERROR_AGAIN.replace("› Ask Codex", "› 계속 진행해\n■ Selected model is at capacity. Please try a different model.\n› Ask Codex")
    const screen = (text: string) => orca({ workers_by_run: { A: [worker("d1", "tA")] }, screens: { tA: text } })
    screen(CODEX_ERROR_AGAIN)
    await tick()
    await tick()
    for (const text of [shrunk, CODEX_ERROR_AGAIN]) {
      screen(text)
      const entry = stallOf(await tick(), "d1")
      assert.deepEqual([entry?.errors, entry?.fired], [2, true])
      await tick()
    }
    assert.equal(stalledEvents("A").length, 1, "창 크기만 바뀐 같은 멈춤을 다시 알렸다")
    screen(third)
    assert.deepEqual([stallOf(await tick(), "d1")?.errors, stallOf(await tick(), "d1")?.fired], [3, true])
    assert.equal(stalledEvents("A").length, 2)
  })

  test("사람이 Esc 로 끊은 화면은 멈춤으로 세지 않고 핸들러도 부르지 않는다", async () => {
    orca({ workers_by_run: { A: [worker("d1", "tA")] }, screens: { tA: CODEX_INTERRUPTED } })
    for (let i = 0; i < 4; i++) assert.deepEqual((await tick()).stalls, {})
    assert.deepEqual(stalledEvents("A"), [])
    assert.deepEqual(sends(), [])
  })

  test("멈춤 확인 전체가 예외로 끝나면 주 Run 에 WATCH-ERROR stalls 를 한 번 쓰고, 성공하면 이유를 지운다", async () => {
    // 문자열로 바꿀 수 없는 tail 이 화면 읽기에서 예외를 낸다
    orca({ workers_by_run: { A: [worker("d1", "tA")] }, screens: { tA: { toString: 1 } } })
    const failed = await tick()
    assert.equal(failed.stalls, undefined)
    assert.match(String((failed.errors as Json)["stalls@A"]), /^멈춤 확인을 하지 못했다: /)
    await tick()
    assert.equal(runEvents("A").filter((row) => row.kind === "WATCH-ERROR" && String(row.text).startsWith("stalls: 멈춤 확인을 하지 못했다")).length, 1)
    orca({ workers_by_run: { A: [worker("d1", "tA")] }, screens: { tA: CLAUDE_WORKING } })
    assert.equal(((await tick()).errors as Json)["stalls@A"], null)
  })

  test("입력란 아래 상태 줄만 바뀌어도 같은 멈춤으로 센다", async () => {
    orca({ workers_by_run: { A: [worker("d1", "tA")] }, screens: { tA: CODEX_ERROR("Context 47% used") } })
    await tick()
    orca({ workers_by_run: { A: [worker("d1", "tA")] }, screens: { tA: CODEX_ERROR("Context 52% used") } })
    await tick()
    assert.equal(stalledEvents("A").length, 1)
  })

  test("마지막 메시지 묶음이 바뀌면 처음부터 다시 센다", async () => {
    orca({ workers_by_run: { A: [worker("d1", "tA")] }, screens: { tA: CODEX_ERROR() } })
    await tick()
    orca({ workers_by_run: { A: [worker("d1", "tA")] }, screens: { tA: CODEX_ERROR().replace("at capacity", "overloaded") } })
    const result = await tick()
    assert.equal(stallOf(result, "d1")?.ticks, 1)
    assert.deepEqual(stalledEvents("A"), [])
  })

  test("작업 중으로 바뀌거나 dispatch 가 끝나면 항목을 지운다", async () => {
    orca({ workers_by_run: { A: [worker("d1", "tA"), worker("d2", "tB")] }, screens: { tA: CODEX_ERROR(), tB: CODEX_ERROR() } })
    await tick()
    orca({ workers_by_run: { A: [worker("d1", "tA"), worker("d2", "tB", "completed")] }, screens: { tA: CLAUDE_WORKING, tB: CODEX_ERROR() } })
    const result = await tick()
    assert.deepEqual(result.stalls, {})
    assert.deepEqual(stalledEvents("A"), [])
  })

  test("핸들러가 0 으로 끝나면 알림 파일에 쓰지 않고, 입력에 run, worker, state, since, ticks, lines 가 있다", async () => {
    handler("worker-stalled")
    orca({ workers_by_run: { A: [worker("d1", "tA")] }, screens: { tA: CODEX_ERROR() } })
    await tick()
    await tick()
    assert.deepEqual(stalledEvents("A"), [])
    const inputs = received("worker-stalled")
    assert.equal(inputs.length, 1)
    const [input] = inputs
    assert.equal(input.event, "worker-stalled")
    assert.equal(input.run, "A")
    assert.deepEqual(input.worker, { task: "task_d1", dispatch: "d1", terminal: "tA", worktree: "/work/d1", spec: null })
    assert.equal(input.state, "error")
    assert.equal(input.ticks, 2)
    assert.ok(!Number.isNaN(Date.parse(String(input.since))), String(input.since))
    assert.ok((input.lines as string[]).includes("■ Selected model is at capacity. Please try a different model."), JSON.stringify(input.lines))
    // 핸들러가 코어 명령(nudge-worker, send-to-worker)을 찾는 폴더다
    assert.deepEqual(received("worker-stalled.env"), [{ ORCH_SCRIPTS: dirname(dirname(SCRIPT)) }])
  })

  test("핸들러가 없으면 코어가 같은 오류 화면에 상한까지 다시 시도시키고, 상한에서 WORKER-STALLED 를 한 번 쓴다", async () => {
    coreRetryOn()
    // 다시 시도한 worker 가 같은 오류로 바로 끝나 화면이 그대로인 경우다
    orca({ workers_by_run: { A: [worker("d1", "tA")] }, screens: { tA: CODEX_ERROR() } })
    // 2틱마다 핸들러가 불린다. 세 번 입력하고, 네 번째 호출은 상한이라 코디네이터에게 넘긴다
    for (let i = 0; i < 6; i++) await tick()
    assert.equal(sends().length, 3)
    assert.deepEqual(stalledEvents("A"), [])
    for (const argv of sends()) {
      assert.equal(argv[argv.indexOf("--to") + 1], "dispatch:d1")
      // 본문 끝의 후속 지시 줄(할 일, 완료 조건)은 send-to-worker 가 붙인다(worker/send-to-worker.spec.ts)
      assert.equal(argv[argv.indexOf("--body") + 1], "계속 진행해")
    }
    await tick()
    const result = await tick()
    assert.equal(stallOf(result, "d1")?.fired, true)
    assert.deepEqual(
      stalledEvents("A").map((row) => row.text),
      ["d1 error 2틱 tA"],
    )
    await tick()
    await tick()
    assert.equal(sends().length, 3)
    assert.equal(stalledEvents("A").length, 1, "같은 멈춤을 다시 알렸다")
  })

  test("코어 기본은 횟수를 멈춤(since)마다 센다", async () => {
    coreRetryOn()
    orca({ workers_by_run: { A: [worker("d1", "tA")] }, screens: { tA: CODEX_ERROR() } })
    for (let i = 0; i < 8; i++) await tick()
    assert.equal(sends().length, 3)
    assert.equal(stalledEvents("A").length, 1)
    // 작업 중 화면을 거쳐 다시 멈추면 새 멈춤이라 다시 세 번까지 시도시킨다
    orca({ workers_by_run: { A: [worker("d1", "tA")] }, screens: { tA: CLAUDE_WORKING } })
    await tick()
    orca({ workers_by_run: { A: [worker("d1", "tA")] }, screens: { tA: CODEX_ERROR() } })
    for (let i = 0; i < 6; i++) await tick()
    assert.equal(sends().length, 6)
    assert.equal(stalledEvents("A").length, 1)
  })

  test("저장소 핸들러가 있으면 코어 기본은 보내지 않는다", async () => {
    coreRetryOn()
    handler("worker-stalled")
    orca({ workers_by_run: { A: [worker("d1", "tA")] }, screens: { tA: CODEX_ERROR() } })
    for (let i = 0; i < 6; i++) await tick()
    assert.equal(received("worker-stalled").length, 3)
    assert.deepEqual(sends(), [])
  })

  test("핸들러가 10 으로 넘기면 코어 기본이 아니라 코디네이터에게 알린다", async () => {
    coreRetryOn()
    handler("worker-stalled", 10)
    orca({ workers_by_run: { A: [worker("d1", "tA")] }, screens: { tA: CODEX_ERROR() } })
    await tick()
    await tick()
    assert.deepEqual(sends(), [])
    assert.equal(stalledEvents("A").length, 1)
  })

  test("pipeline.stall_error_retries 가 0 이면 바로 코디네이터에게 알린다", async () => {
    write(orchFile("config.json"), JSON.stringify({ pipeline: { stall_error_retries: 0 } }))
    orca({ workers_by_run: { A: [worker("d1", "tA")] }, screens: { tA: CODEX_ERROR() } })
    await tick()
    await tick()
    assert.deepEqual(sends(), [])
    assert.equal(stalledEvents("A").length, 1)
  })

  test("일시 중지한 worker 가 오류로 멈추면 「계속 진행해」 를 보내지 않고 코디네이터에게 한 번 알린다", async () => {
    coreRetryOn()
    pause("d1")
    orca({ workers_by_run: { A: [worker("d1", "tA"), worker("d2", "tB")] }, screens: { tA: CODEX_ERROR(), tB: CODEX_ERROR() } })
    for (let i = 0; i < 4; i++) await tick()
    assert.deepEqual(
      sends().map((argv) => argv[argv.indexOf("--to") + 1]),
      ["dispatch:d2", "dispatch:d2"],
    )
    assert.deepEqual(
      stalledEvents("A").map((row) => row.text),
      ["d1 error 2틱 tA"],
    )
  })

  test("pipeline.stall_error_retries 가 횟수 상한이다", async () => {
    coreRetryOn({ stall_error_retries: 1 })
    orca({ workers_by_run: { A: [worker("d1", "tA")] }, screens: { tA: CODEX_ERROR() } })
    for (let i = 0; i < 6; i++) await tick()
    assert.equal(sends().length, 1)
    assert.equal(stalledEvents("A").length, 1)
  })

  test("error 가 아닌 멈춤(idle)은 보내지 않고 코디네이터에게 알린다", async () => {
    coreRetryOn({ stall_ticks: { idle: 2 } })
    orca({ workers_by_run: { A: [worker("d1", "tA")] }, screens: { tA: CLAUDE_IDLE } })
    await tick()
    await tick()
    assert.deepEqual(sends(), [])
    assert.equal(stalledEvents("A").length, 1)
  })

  test("pipeline.stall_error_retries 의 음수나 정수가 아닌 값은 설정 오류다", async () => {
    register("A", "2026-01-01T00:00:00Z")
    orca({})
    for (const value of [-1, 1.5, "x"]) {
      write(orchFile("config.json"), JSON.stringify({ pipeline: { stall_error_retries: value } }))
      const done = await tickOnce()
      assert.equal(done.code, 2, `${JSON.stringify(value)}: ${done.stdout}${done.stderr}`)
      assert.match(done.stderr, /pipeline\.stall_error_retries/)
    }
  })

  test("핸들러가 실패하면 알림 파일에 쓴다", async () => {
    handler("worker-stalled", 1)
    orca({ workers_by_run: { A: [worker("d1", "tA")] }, screens: { tA: CODEX_ERROR() } })
    await tick()
    await tick()
    assert.equal(stalledEvents("A").length, 1)
  })

  test("pipeline.stall_ticks.error 가 0 이면 보지 않는다", async () => {
    write(orchFile("config.json"), JSON.stringify({ pipeline: { stall_ticks: { error: 0 } } }))
    orca({ workers_by_run: { A: [worker("d1", "tA")] }, screens: { tA: CODEX_ERROR() } })
    await tick()
    const result = await tick()
    assert.deepEqual(result.stalls, {})
    assert.deepEqual(stalledEvents("A"), [])
  })

  test("화면을 읽지 못하면 항목을 그대로 두고 stalls@<Run> 으로 알린다", async () => {
    orca({ workers_by_run: { A: [worker("d1", "tA")] }, screens: { tA: CODEX_ERROR() } })
    await tick()
    orca({ workers_by_run: { A: [worker("d1", "tA")] }, screens: {} })
    const result = await tick()
    assert.equal(stallOf(result, "d1")?.ticks, 1)
    assert.match(String((result.errors as Json)["stalls@A"]), /^tA 화면을 읽지 못했다/)
    assert.equal(runEvents("A").filter((row) => String(row.text).startsWith("stalls:")).length, 1)
  })
})

describe("구조화 worker", () => {
  beforeEach(() => register("A", "2026-01-01T00:00:00Z"))
  const show = (lastError: unknown) => ({ worker: { stage: "input_accepted", lastError } })

  test("화면을 읽지 않고 worker-show 의 마지막 오류로 error 멈춤을 센다", async () => {
    orca({ workers_by_run: { A: [worker("d1", "structworker_a")] }, shows: { d1: show("Agent hit an error: model overloaded") } })
    await tick()
    const result = await tick()
    assert.deepEqual(screenReads(), [])
    assert.equal(stallOf(result, "d1")?.fired, true)
    assert.deepEqual(
      stalledEvents("A").map((row) => row.text),
      ["d1 error 2틱 structworker_a"],
    )
    assert.equal((result.errors as Json)["stalls@A"], null)
  })

  test("startOptions.mode.mode 가 structured 면 handle 이 term_ 이어도 화면을 읽지 않는다", async () => {
    const row = { ...worker("d1", "term_a"), startOptions: { mode: { mode: "structured" } } }
    orca({ workers_by_run: { A: [row] }, shows: { d1: show(null) } })
    const result = await tick()
    assert.deepEqual(screenReads(), [])
    assert.deepEqual(result.stalls, {})
    assert.equal((result.errors as Json)["stalls@A"], null)
  })

  test("세션 한도 오류는 사용 한도로 한 번 알린다", async () => {
    orca({ workers_by_run: { A: [worker("d1", "structworker_a")] }, shows: { d1: show({ message: "Agent hit an error: You have reached your session limit" }) } })
    await tick()
    await tick()
    const limited = runEvents("A").filter((row) => row.kind === "WORKER-LIMITED")
    assert.equal(limited.length, 1)
    // 구조화 worker 도 다음 제공자로 다시 띄우라고 안내한다
    assert.match(String(limited[0].text), /worker relaunch --dispatch d1/)
    assert.doesNotMatch(String(limited[0].text), /worker resume/)
    assert.match(String(limited[0].text), /쓸 제공자가 없다고 거부할 때만 제공자마다 풀리는 시각/)
    assert.deepEqual(stalledEvents("A"), [])
    // 토큰 절약 진단의 「한도 멈춤 뒤 이어 받음」 이 읽는 기록도 알림과 같이 한 번만 남는다
    const stops = readFileSync(join(repo, ".orch", "state", "limit-stops.jsonl"), "utf8")
      .trim()
      .split("\n")
      .map((line) => JSON.parse(line))
    assert.equal(stops.length, 1)
    assert.equal(stops[0].dispatch, "d1")
    assert.ok(Number.isFinite(Date.parse(stops[0].at)))
  })

  test("worker-show 를 읽지 못하면 항목을 그대로 두고 stalls@<Run> 으로 알린다", async () => {
    orca({ workers_by_run: { A: [worker("d1", "structworker_a")] }, shows: {} })
    const result = await tick()
    assert.match(String((result.errors as Json)["stalls@A"]), /^d1 worker-show 를 읽지 못했다/)
    assert.deepEqual(screenReads(), [])
  })
})

describe("Orca 꺼짐", () => {
  test("같은 틱에 질문 확인도 실패하면 멈춤 확인의 실패는 알리지 않고, 질문 확인이 살아난 뒤에도 실패하면 알린다", async () => {
    register("A", "2026-01-01T00:00:00Z")
    orca({ workers_by_run: { A: [worker("d1", "tA")] }, screens: {}, questions_by_run: { A: "broken" } })
    const both = await tick()
    assert.match(String((both.errors as Json)["questions@A"]), /./)
    assert.equal((both.errors as Json)["stalls@A"], null)
    assert.deepEqual(
      runEvents("A").map((row) => String(row.text).split(":")[0]),
      ["questions"],
    )
    orca({ workers_by_run: { A: [worker("d1", "tA")] }, screens: {} })
    await tick()
    assert.equal(runEvents("A").filter((row) => String(row.text).startsWith("stalls:")).length, 1)
  })
})

describe("Run 범위", () => {
  test("등록된 Run 의 worker 화면만 보고, 알림은 그 worker 를 띄운 Run 에 간다", async () => {
    register("A", "2026-01-01T00:00:00Z")
    register("B", "2026-01-02T00:00:00Z")
    // C 는 등록되지 않은 다른 세션의 Run 이다. 그 worker 화면은 읽지 않는다
    orca({
      workers_by_run: { A: [worker("d1", "tA")], B: [worker("d2", "tB")], C: [worker("d3", "tC")] },
      screens: { tA: CLAUDE_WORKING, tB: CODEX_ERROR(), tC: CODEX_ERROR() },
    })
    await tick()
    await tick()
    assert.deepEqual([...new Set(screenReads())].sort(), ["tA", "tB"])
    assert.deepEqual(stalledEvents("A"), [])
    assert.deepEqual(
      stalledEvents("B").map((row) => row.text),
      ["d2 error 2틱 tB"],
    )
    assert.equal(existsSync(orchFile("state", "loop-events", "C.jsonl")), false)
  })

  test("등록에서 빠진 Run 의 항목은 지운다", async () => {
    register("A", "2026-01-01T00:00:00Z")
    register("B", "2026-01-02T00:00:00Z")
    orca({ workers_by_run: { A: [worker("d1", "tA")], B: [worker("d2", "tB")] }, screens: { tA: CODEX_ERROR(), tB: CODEX_ERROR() } })
    await tick()
    rmSync(orchFile("state", "loop-runs", "B.json"))
    const result = await tick()
    assert.deepEqual(Object.keys(result.stalls as Json), ["d1"])
  })
})

describe("idle 멈춤", () => {
  beforeEach(() => register("A", "2026-01-01T00:00:00Z"))

  test("기본값은 꺼져 있어 idle 화면을 세지 않는다", async () => {
    orca({ workers_by_run: { A: [worker("d1", "tA")] }, screens: { tA: CLAUDE_IDLE } })
    for (let i = 0; i < 4; i++) await tick()
    assert.deepEqual(stalledEvents("A"), [])
  })

  test("켜면 기준 틱 수만큼 이어진 idle 을 알리되, 코디네이터가 답하지 않은 질문을 보낸 dispatch 는 제외한다", async () => {
    write(orchFile("config.json"), JSON.stringify({ pipeline: { stall_ticks: { idle: 2 } } }))
    const question = { id: "q1", type: "question", run_id: "A", to_handle: "run:A", from_handle: "tA", dispatch_id: "d1", body: "어느 쪽?", created_at: "2026-01-01T00:00:00Z" }
    orca({ workers_by_run: { A: [worker("d1", "tA"), worker("d2", "tB")] }, screens: { tA: CLAUDE_IDLE, tB: CLAUDE_IDLE }, questions_by_run: { A: [question] } })
    await tick()
    const result = await tick()
    assert.equal(stallOf(result, "d1"), undefined)
    assert.deepEqual(
      stalledEvents("A").map((row) => row.text),
      ["d2 idle 2틱 tB"],
    )
  })

  test("미답변 질문은 dispatch_id 만 맞아도, from_handle 만 맞아도 그 worker 를 제외한다", async () => {
    write(orchFile("config.json"), JSON.stringify({ pipeline: { stall_ticks: { idle: 2 } } }))
    const base = { type: "question", run_id: "A", to_handle: "run:A", body: "어느 쪽?", created_at: "2026-01-01T00:00:00Z" }
    const questions = [
      { ...base, id: "q1", from_handle: "term_other", dispatch_id: "d1" },
      { ...base, id: "q2", from_handle: "tB", dispatch_id: null },
    ]
    orca({
      workers_by_run: { A: [worker("d1", "tA"), worker("d2", "tB"), worker("d3", "tC")] },
      screens: { tA: CLAUDE_IDLE, tB: CLAUDE_IDLE, tC: CLAUDE_IDLE },
      questions_by_run: { A: questions },
    })
    await tick()
    const result = await tick()
    assert.deepEqual(Object.keys(result.stalls as Json), ["d3"])
    assert.deepEqual(
      stalledEvents("A").map((row) => row.text),
      ["d3 idle 2틱 tC"],
    )
  })

  test("백그라운드 셸을 기다리는 idle 화면은 세지 않는다", async () => {
    write(orchFile("config.json"), JSON.stringify({ pipeline: { stall_ticks: { idle: 2 } } }))
    orca({ workers_by_run: { A: [worker("d1", "tA"), worker("d2", "tB")] }, screens: { tA: CLAUDE_BACKGROUND, tB: CLAUDE_IDLE } })
    await tick()
    const result = await tick()
    assert.equal(stallOf(result, "d1"), undefined)
    assert.deepEqual(
      stalledEvents("A").map((row) => row.text),
      ["d2 idle 2틱 tB"],
    )
  })

  test("일시 중지한 worker 의 빈 입력란은 멈춤으로 세지 않는다", async () => {
    write(orchFile("config.json"), JSON.stringify({ pipeline: { stall_ticks: { idle: 2 } } }))
    pause("d1")
    orca({ workers_by_run: { A: [worker("d1", "tA"), worker("d2", "tB")] }, screens: { tA: CLAUDE_IDLE, tB: CLAUDE_IDLE } })
    await tick()
    await tick()
    assert.deepEqual(
      stalledEvents("A").map((row) => row.text),
      ["d2 idle 2틱 tB"],
    )
  })

  test("질문을 읽지 못한 틱은 idle 을 세지도 지우지도 않는다", async () => {
    write(orchFile("config.json"), JSON.stringify({ pipeline: { stall_ticks: { idle: 2 } } }))
    orca({ workers_by_run: { A: [worker("d1", "tA")] }, screens: { tA: CLAUDE_IDLE } })
    await tick()
    // 질문 조회만 실패하게 check 의 답을 객체가 아닌 값으로 바꾼다
    orca({ workers_by_run: { A: [worker("d1", "tA")] }, screens: { tA: CLAUDE_IDLE }, questions_by_run: { A: "broken" } })
    const result = await tick()
    assert.equal(stallOf(result, "d1")?.ticks, 1)
    assert.deepEqual(stalledEvents("A"), [])
  })
})

describe("움직임 확인", () => {
  const MIN = 60_000
  beforeEach(() => {
    register("A", "2026-01-01T00:00:00Z")
    env.BOARD_SYNC = join(binDir, "board-sync.ts")
  })

  // 파일 하나를 둔 워크트리 폴더. 수정 시각은 minutes 분 전이다
  function worktree(name: string, minutes: number): string {
    const path = join(tmp, name)
    write(join(path, "a.txt"), "x")
    const sec = (Date.now() - minutes * MIN) / 1000
    utimesSync(join(path, "a.txt"), sec, sec)
    return path
  }

  function moving(dispatch: string, terminal: string, path: string, extra: Json = {}): Json {
    return { ...worker(dispatch, terminal), resource: { worktreeId: `repo-id::${path}` }, ...extra }
  }

  // 그 화면이 minutes 분 전부터 그대로였다고 movement.json 에 적는다
  function sameScreenSince(dispatch: string, text: string, minutes: number): void {
    const hash = tailHash(screenTail(screenLines({ terminal: { tail: text.split("\n") } })))
    write(orchFile("state", "movement.json"), JSON.stringify({ screens: { [dispatch]: { hash, changedAt: Date.now() - minutes * MIN } } }))
  }

  function idleEvents(run: string): unknown[] {
    return runEvents(run)
      .filter((row) => row.kind === "WORKER-IDLE")
      .map((row) => String(row.text).replace(/ \d+분 /, " N분 "))
  }

  function idleNudges(): string[] {
    return sends()
      .filter((argv) => String(argv[argv.indexOf("--to") + 1] ?? "").startsWith("dispatch:"))
      .map((argv) => String(argv[argv.indexOf("--body") + 1] ?? ""))
      .filter((body) => body.startsWith("지시서의 다음 단계를 이어서 하고"))
  }

  function idleBranch(source: string, branch: string): string {
    const path = join(tmp, branch)
    must(memGit, ["worktree", "add", "-q", "-b", branch, path], source)
    const old = new Date(Date.now() - 45 * MIN)
    must(memGit, ["commit", "-q", "--allow-empty", "-m", "old"], path, { GIT_COMMITTER_DATE: old.toISOString() })
    utimesSync(join(path, ".git"), old, old)
    return path
  }

  function openPr(number: number, branch: string, extra: Json = {}): Json {
    return {
      number,
      headRefName: branch,
      headRefOid: "a".repeat(40),
      isDraft: false,
      baseRefName: "main",
      author: { login: "me" },
      url: `https://github.com/test/repo/pull/${number}`,
      statusCheckRollup: [{ name: "Tests", status: "IN_PROGRESS" }],
      ...extra,
    }
  }

  test("CI 를 통과한 Draft 와 루프가 최신화한 Ready 는 머지 대기로 본다", async () => {
    write(orchFile("config.json"), JSON.stringify({ pipeline: { authors: ["me"] }, queue: { required: "Tests" } }))
    const prs = [
      openPr(1, "refreshed"),
      openPr(2, "same-head"),
      openPr(3, "draft", { isDraft: true }),
      openPr(4, "failed", { statusCheckRollup: [{ name: "Tests", status: "COMPLETED", conclusion: "FAILURE" }] }),
      openPr(5, "no-refresh"),
      openPr(6, "expired"),
      openPr(7, "draft-passed", { isDraft: true, statusCheckRollup: [{ name: "Tests", status: "COMPLETED", conclusion: "SUCCESS" }] }),
    ]
    writeMemorySpec(env.GITHUB_MEMORY!, { state: {}, lists: [{ query: {}, rows: prs }] })
    const updated = { action: "update", value: "updated", base: "c".repeat(40), from: "b".repeat(40), at: new Date().toISOString() }
    write(
      orchFile("state", "refresh.json"),
      JSON.stringify({
        1: updated,
        2: { ...updated, from: prs[1].headRefOid },
        3: updated,
        4: updated,
        6: { ...updated, at: new Date(Date.now() - 4 * 60 * MIN).toISOString() },
      }),
    )
    orca({ workers_by_run: { A: prs.map((pr) => moving(`d${pr.number}`, `t${pr.number}`, idleBranch(repo, String(pr.headRefName)))) } })
    await tick()
    await tick()
    assert.deepEqual(idleEvents("A"), ["d2 idle N분 same-head t2", "d3 idle N분 draft t3", "d4 idle N분 failed t4", "d5 idle N분 no-refresh t5", "d6 idle N분 expired t6"])
  })

  test("다른 저장소 worker 는 자기 저장소의 열린 PR 과 CI 로 머지 대기를 판정한다", async () => {
    const foreign = join(tmp, "foreign")
    memoryLoopRepo(memGit, foreign)
    env.ORCH_DIR = orchFile()
    env.GH_REPO = "test/repo"
    write(orchFile("config.json"), JSON.stringify({ pipeline: { authors: ["me"] }, queue: { required: "Tests" } }))
    write(join(foreign, ".orch", "config.json"), JSON.stringify({ pipeline: { authors: ["them"] }, queue: { required: "Foreign tests" } }))
    write(
      orchFile("state", "refresh.json"),
      JSON.stringify({
        2: { action: "update", value: "updated", base: "c".repeat(40), from: "b".repeat(40), at: new Date().toISOString() },
      }),
    )
    const passed = { statusCheckRollup: [{ name: "Tests", status: "COMPLETED", conclusion: "SUCCESS" }] }
    const author = { login: "them" }
    // 열린 PR 은 부른 저장소 폴더마다 다르다
    writeMemorySpec(env.GITHUB_MEMORY!, {
      state: {},
      lists: [
        {
          query: {},
          cwd: foreign,
          rows: [
            openPr(1, "foreign-ready", { author, statusCheckRollup: [{ name: "Foreign tests", status: "COMPLETED", conclusion: "SUCCESS" }] }),
            openPr(2, "foreign-work", { author, statusCheckRollup: [{ name: "Foreign tests", status: "IN_PROGRESS" }] }),
          ],
        },
        { query: {}, rows: [openPr(1, "local", passed), openPr(2, "foreign-work", passed)] },
      ],
    })
    // ORCH_DIR 이 등록 Run 을 보이게 한다. run-current 가 빈 객체면 터미널 핸들이 있어 호출자를 몰라 worker send 가 거절된다.
    orca({
      workers_by_run: { A: [moving("d1", "t1", idleBranch(repo, "local")), moving("d2", "t2", idleBranch(foreign, "foreign-ready")), moving("d3", "t3", idleBranch(foreign, "foreign-work"))] },
      run_current: { run: null },
    })
    await tick()
    await tick()
    assert.deepEqual(idleEvents("A"), ["d3 idle N분 foreign-work t3"])
    const queried = memoryCalls(env.GITHUB_MEMORY_CALLS!).filter((call) => call.method === "pulls.list" && (call.args[1] as { cwd?: string }).cwd === foreign)
    // 틱마다 다른 저장소를 한 번만 묻는다. worker 둘을 따로 묻지 않는다.
    assert.equal(queried.length, 2)
  })

  test("같은 멈춤은 먼저 한 번 재촉하고, 다음 틱에도 그대로면 WORKER-IDLE 을 한 번만 알린다", async () => {
    const path = worktree("wt-a", 45)
    orca({ workers_by_run: { A: [moving("d1", "tA", path)] }, screens: { tA: CLAUDE_WORKING } })
    sameScreenSince("d1", CLAUDE_WORKING, 40)
    await tick()
    assert.deepEqual(idleEvents("A"), [])
    assert.deepEqual(
      idleNudges().map((body) => body.split("\n")[0]),
      ["지시서의 다음 단계를 이어서 하고, 막혔으면 orch worker ask 로 묻는다"],
    )
    const nudged = JSON.parse(readFileSync(orchFile("state", "movement.json"), "utf8")) as { workers: Record<string, Json> }
    assert.deepEqual([nudged.workers.d1.nudged, nudged.workers.d1.fired], [true, false])
    await tick()
    assert.deepEqual(idleEvents("A"), ["d1 idle N분 wt-a tA"])
    assert.equal(idleNudges().length, 1)
    await tick()
    assert.equal(idleEvents("A").length, 1)
    assert.equal(idleNudges().length, 1)
    const saved = JSON.parse(readFileSync(orchFile("state", "movement.json"), "utf8")) as { workers: Record<string, Json> }
    assert.deepEqual(Object.keys(saved.workers), ["d1"])
    assert.equal(saved.workers.d1.fired, true)
  })

  test("결정 수락 답이 건 대기가 있으면 질문 조회 범위에서 빠진 뒤에도 재촉과 멈춤 알림을 보내지 않는다", async () => {
    const path = worktree("wt-a", 45)
    const idle = { workers_by_run: { A: [moving("d1", "tA", path)] }, screens: { tA: CLAUDE_WORKING }, run_current: { run: null } }
    const decision = { id: "decision", type: "question", run_id: "A", from_handle: "dispatch:d1", to_handle: "run:A", body: "결정: 저장 형식\n권장: JSON" }
    orca({ ...idle, questions_by_run: { A: [decision] } })
    sameScreenSince("d1", CLAUDE_WORKING, 40)
    await tick()
    orca(idle)
    await tick()
    await tick()
    assert.deepEqual(idleNudges(), [])
    assert.deepEqual(idleEvents("A"), [])
  })

  test("한도 증액 요청 창에서 멈춘 worker 는 재촉하지도 WORKER-IDLE 로 알리지도 않고 WORKER-LIMITED 만 한 번 알린다", async () => {
    orca({ workers_by_run: { A: [moving("d1", "tA", worktree("wt-a", 45))] }, screens: { tA: CODEX_LIMIT_REQUEST } })
    sameScreenSince("d1", CODEX_LIMIT_REQUEST, 40)
    await tick()
    await tick()
    await tick()
    assert.deepEqual(sends(), [])
    assert.deepEqual(idleEvents("A"), [])
    assert.equal(runEvents("A").filter((row) => row.kind === "WORKER-LIMITED").length, 1)
  })

  test("사용 한도로 멈춘 구조화 worker 는 화면이 없어도 재촉하지도 WORKER-IDLE 로 알리지도 않는다", async () => {
    orca({
      workers_by_run: { A: [moving("d1", "structworker_a", worktree("wt-a", 45))] },
      shows: { d1: { worker: { stage: "input_accepted", lastError: "Agent hit an error: You have reached your session limit" } } },
    })
    await tick()
    await tick()
    await tick()
    assert.deepEqual(sends(), [])
    assert.deepEqual(idleEvents("A"), [])
    assert.equal(runEvents("A").filter((row) => row.kind === "WORKER-LIMITED").length, 1)
  })

  test("한도를 알린 worker 가 회복한 뒤 다시 멈추면 재촉한다", async () => {
    const workers = { A: [moving("d1", "tA", worktree("wt-a", 45))] }
    orca({ workers_by_run: workers, screens: { tA: CODEX_LIMIT_REQUEST } })
    sameScreenSince("d1", CODEX_LIMIT_REQUEST, 40)
    await tick()
    assert.deepEqual(idleNudges(), [])
    orca({ workers_by_run: workers, screens: { tA: CLAUDE_IDLE } })
    sameScreenSince("d1", CLAUDE_IDLE, 40)
    await tick()
    assert.equal(idleNudges().length, 1)
  })

  for (const [label, screen] of [
    ["한도에서 회복해 새 답변을 낸 뒤", CODEX_RECOVERED],
    ["답변에 한도 문구를 인용한 뒤", CLAUDE_LIMIT_QUOTED],
  ]) {
    test(`${label} 멈춘 worker 는 WORKER-LIMITED 로 알리지 않고 재촉한다`, async () => {
      orca({ workers_by_run: { A: [moving("d1", "tA", worktree("wt-a", 45))] }, screens: { tA: screen } })
      sameScreenSince("d1", screen, 40)
      await tick()
      assert.equal(idleNudges().length, 1)
      assert.deepEqual(
        runEvents("A").filter((row) => row.kind === "WORKER-LIMITED"),
        [],
      )
    })
  }

  test("명령 승인 창에서 멈춘 worker 는 재촉하지 않고 다음 틱에 WORKER-IDLE 로 코디네이터에게 한 번 알린다", async () => {
    orca({ workers_by_run: { A: [moving("d1", "tA", worktree("wt-a", 45))] }, screens: { tA: CODEX_APPROVAL } })
    sameScreenSince("d1", CODEX_APPROVAL, 40)
    await tick()
    assert.deepEqual(idleEvents("A"), [])
    await tick()
    await tick()
    assert.deepEqual(sends(), [])
    assert.deepEqual(idleEvents("A"), ["d1 idle N분 wt-a tA"])
  })

  test("일시 중지한 worker 는 오래 움직이지 않아도 재촉하거나 알리지 않고, 표시를 지우면 다시 재촉한다", async () => {
    const idle = { workers_by_run: { A: [moving("d1", "tA", worktree("wt-a", 45))] }, screens: { tA: CLAUDE_WORKING }, run_current: { run: null } }
    orca(idle)
    pause("d1")
    sameScreenSince("d1", CLAUDE_WORKING, 40)
    await tick()
    await tick()
    assert.deepEqual(idleNudges(), [])
    assert.deepEqual(idleEvents("A"), [])
    assert.ok(existsSync(pauseFile("d1")), "살아 있는 worker 의 표시를 루프가 지웠다")
    rmSync(pauseFile("d1"))
    await tick()
    assert.equal(idleNudges().length, 1)
  })

  test("일시 중지한 worker 의 프로세스가 끝났으면 지금처럼 알린다", async () => {
    pause("d1")
    orca({ workers_by_run: { A: [moving("d1", "tA", worktree("wt-a", 1), { projection: { liveness: { verdict: "exited" } } })] }, screens: { tA: CLAUDE_WORKING } })
    await tick()
    assert.deepEqual(idleEvents("A"), ["d1 exited N분 wt-a tA"])
  })

  test("일시 중지한 dispatch 가 끝나면 표시를 지우고, 같은 워크트리의 새 dispatch 는 물려받지 않아 재촉한다", async () => {
    const path = worktree("wt-a", 45)
    pause("d1")
    pause("other", "B")
    pause("foreign", "A", join(tmp, "other-repo"))
    orca({ workers_by_run: { A: [{ ...moving("d1", "tA", path), dispatchStatus: "completed" }, moving("d2", "tA", path)] }, screens: { tA: CLAUDE_WORKING } })
    sameScreenSince("d2", CLAUDE_WORKING, 40)
    await tick()
    assert.ok(existsSync(pauseFile("d1")), "이 틱이 완료 보고를 읽은 뒤에 끝났을 수 있는 dispatch 의 표시를 바로 지웠다")
    await tick()
    assert.equal(existsSync(pauseFile("d1")), false, "끝난 dispatch 의 표시가 남았다")
    assert.ok(existsSync(pauseFile("foreign")), "같은 Run 의 다른 저장소 worker 표시를 지웠다")
    assert.ok(existsSync(pauseFile("other")), "이 틱이 읽지 않은 Run 의 표시를 지웠다")
    assert.equal(idleNudges().length, 1)
  })

  test("움직인 뒤 다시 멈추면 재촉을 다시 보내고 바로 알리지 않는다", async () => {
    const path = worktree("wt-a", 45)
    orca({ workers_by_run: { A: [moving("d1", "tA", path)] }, screens: { tA: CLAUDE_WORKING } })
    sameScreenSince("d1", CLAUDE_WORKING, 40)
    await tick()
    await tick()
    assert.equal(idleEvents("A").length, 1)
    orca({ workers_by_run: { A: [moving("d1", "tA", path)] }, screens: { tA: CLAUDE_IDLE } })
    await tick()
    assert.equal(idleNudges().length, 1)
    assert.equal(idleEvents("A").length, 1)
    sameScreenSince("d1", CLAUDE_IDLE, 40)
    await tick()
    assert.equal(idleNudges().length, 2)
    assert.equal(idleEvents("A").length, 1)
  })

  test("재촉을 보내지 못하면 알리지 않고 다음 틱에 다시 보낸다", async () => {
    const path = worktree("wt-a", 45)
    orca({ workers_by_run: { A: [moving("d1", "tA", path)] }, screens: { tA: CLAUDE_WORKING }, send_fail: true })
    sameScreenSince("d1", CLAUDE_WORKING, 40)
    await tick()
    await tick()
    assert.deepEqual(idleEvents("A"), [])
    const held = JSON.parse(readFileSync(orchFile("state", "movement.json"), "utf8")) as { workers: Record<string, Json> }
    assert.equal(held.workers.d1, undefined)
    orca({ workers_by_run: { A: [moving("d1", "tA", path)] }, screens: { tA: CLAUDE_WORKING } })
    await tick()
    assert.deepEqual(idleEvents("A"), [])
    assert.equal(idleNudges().length, 3)
    await tick()
    assert.deepEqual(idleEvents("A"), ["d1 idle N분 wt-a tA"])
  })

  test("처음 본 화면은 지금 바뀐 것으로 보고, 화면이 바뀌면 멈춤이 아니다", async () => {
    const path = worktree("wt-a", 45)
    orca({ workers_by_run: { A: [moving("d1", "tA", path)] }, screens: { tA: CLAUDE_WORKING } })
    await tick()
    sameScreenSince("d1", CLAUDE_IDLE, 40)
    await tick()
    assert.deepEqual(idleEvents("A"), [])
  })

  test("미답변 질문을 보낸 worker 는 알리지 않고, liveness 가 exited 면 알린다", async () => {
    const question = { id: "q1", type: "question", run_id: "A", to_handle: "run:A", from_handle: "tA", dispatch_id: "d1", body: "어느 쪽?", created_at: "2026-01-01T00:00:00Z" }
    const exited = { projection: { liveness: { verdict: "exited" } } }
    orca({
      workers_by_run: { A: [moving("d1", "tA", worktree("wt-a", 45)), moving("d2", "tB", worktree("wt-b", 1), exited)] },
      screens: { tA: CLAUDE_WORKING, tB: CLAUDE_WORKING },
      questions_by_run: { A: [question] },
    })
    sameScreenSince("d1", CLAUDE_WORKING, 40)
    await tick()
    assert.deepEqual(idleEvents("A"), ["d2 exited N분 wt-b tB"])
    assert.deepEqual(idleNudges(), [])
  })

  test("백그라운드 작업 표시가 있는 화면은 오래 그대로여도 알리지 않고 그 표시를 movement.json 에 둔다", async () => {
    orca({ workers_by_run: { A: [moving("d1", "tA", worktree("wt-a", 45)), moving("d2", "tB", worktree("wt-b", 45))] }, screens: { tA: CLAUDE_BACKGROUND, tB: CLAUDE_IDLE } })
    const hashOf = (text: string) => tailHash(screenTail(screenLines({ terminal: { tail: text.split("\n") } })))
    const since = Date.now() - 40 * MIN
    write(orchFile("state", "movement.json"), JSON.stringify({ screens: { d1: { hash: hashOf(CLAUDE_BACKGROUND), changedAt: since }, d2: { hash: hashOf(CLAUDE_IDLE), changedAt: since } } }))
    await tick()
    await tick()
    assert.deepEqual(idleEvents("A"), ["d2 idle N분 wt-b tB"])
    const saved = JSON.parse(readFileSync(orchFile("state", "movement.json"), "utf8")) as { screens: Record<string, Json> }
    assert.equal(saved.screens.d1.background, "2 shells")
    assert.equal(saved.screens.d1.changedAt, since)
    assert.equal(saved.screens.d2.background, undefined)
  })

  test("pipeline.idle_min 이 0 이고 idle_exited 가 false 면 돌지 않는다", async () => {
    write(orchFile("config.json"), JSON.stringify({ pipeline: { idle_min: 0, idle_exited: false } }))
    orca({ workers_by_run: { A: [moving("d1", "tA", worktree("wt-a", 45), { projection: { liveness: { verdict: "exited" } } })] }, screens: { tA: CLAUDE_WORKING } })
    await tick()
    assert.deepEqual(idleEvents("A"), [])
    assert.equal(existsSync(orchFile("state", "movement.json")), false)
  })

  test("worker 없는 doing 항목의 단계가 기준 분 넘게 이어지면 주 Run 에 STAGE-STALLED 를 한 번 쓴다", async () => {
    write(join(repo, ".orch", "board.json"), JSON.stringify({ items: [{ id: "eval", status: "doing", worktree: "wt-gone", details: [{ text: "평가 결과 확인", done: false }] }] }))
    orca({ workers_by_run: { A: [] } })
    await tick()
    assert.deepEqual(
      runEvents("A").filter((row) => row.kind === "STAGE-STALLED"),
      [],
    )
    const saved = JSON.parse(readFileSync(orchFile("state", "movement.json"), "utf8")) as { stages: Record<string, Json> }
    saved.stages.eval.since = Date.now() - 31 * MIN
    write(orchFile("state", "movement.json"), JSON.stringify(saved))
    await tick()
    await tick()
    assert.deepEqual(
      runEvents("A")
        .filter((row) => row.kind === "STAGE-STALLED")
        .map((row) => String(row.text).replace(/ \d+분 /, " N분 ")),
      ["eval wt-gone N분 평가 결과 확인"],
    )
  })

  test("한 번도 띄우지 않은 doing 항목은 주 Run 을 바로 깨우고 같은 상태에서는 다시 알리지 않는다", async () => {
    const file = orchFile("state", "movement.json")
    const stateOf = () => JSON.parse(readFileSync(file, "utf8"))
    const board = (status: string, text: string, workers?: Json[]) =>
      write(
        orchFile("board.json"),
        JSON.stringify({
          items: [
            {
              id: "fresh",
              status,
              details: [
                { text: "1. 준비", done: true },
                { text, done: false },
              ],
              workers,
            },
          ],
        }),
      )
    const notices = () =>
      sentRunEvents("A", (body) => body)
        .filter((row) => row.kind === "IDLE-ITEM")
        .map((row) => {
          // 판정 글은 `다음:` 앞까지다. 뒤에는 할 일이 붙는다
          assert.match(row.text, /\. 다음: worker 를 띄운다/)
          return splitNext(row.text).head
        })
    const step = "2. 변경 구현"
    board("doing", step)
    orca({ workers_by_run: { A: [] } })
    await tick()
    assert.deepEqual(notices(), [])
    const saved = stateOf()
    assert.deepEqual(saved.stages, {})
    saved.idleItems.fresh.since = Date.now() - 31 * MIN
    write(file, JSON.stringify(saved))
    await tick()
    board("doing", "2. 테스트 보강")
    await tick()
    assert.deepEqual(notices(), [`fresh ${step}`])

    const livePath = worktree("actual", 0)
    write(orchFile("state", "launch-history.jsonl"), JSON.stringify({ dispatch: "d-fresh", worktree: livePath, at: new Date().toISOString() }) + "\n")
    const liveRow = moving("d-fresh", "tA", livePath, { workerState: "running", resource: { worktreeId: `repo-id::${livePath}`, ownershipState: "owned" } })
    for (const [status, text, workers] of [
      ["doing", "2. [ask] 승인 받기", undefined],
      ["doing", "2. [wait: 회신] 검증", undefined],
      ["doing", step, [{ dispatch: "d-fresh", worktree: "다른 이름", status: "working" }]],
      ["wait", step, undefined],
    ] as const) {
      board(status, text, workers ? [...workers] : undefined)
      orca({ workers_by_run: { A: workers ? [liveRow] : [] } })
      await tick()
      assert.equal(stateOf().idleItems, undefined, `${status} ${text} ${Boolean(workers)}`)
      board("doing", step)
      orca({ workers_by_run: { A: [] } })
      await tick()
      assert.equal(stateOf().idleItems.fresh.fired, false)
    }
    assert.deepEqual(notices(), [`fresh ${step}`])
  })

  test("띄우기 대기 중인 항목은 기록을 지우고 대기열에서 빠진 뒤부터 다시 잰다", async () => {
    const file = orchFile("state", "movement.json")
    const queue = orchFile("queue", "launch-wait.json")
    const item = { id: "queued", status: "doing", details: [{ text: "1. [auto] 수정", done: false }] }
    write(orchFile("board.json"), JSON.stringify({ items: [item] }))
    write(file, JSON.stringify({ idleItems: { queued: { since: Date.now() - 31 * MIN, fired: false } } }))
    const now = Date.now()
    write(queue, JSON.stringify([{ id: "q", item: item.id, command: "launch", spec: null, args: [], cwd: repo, registeredAt: now, claimedAt: now }]))
    orca({ workers_by_run: { A: [] } })
    await tick()
    assert.equal(JSON.parse(readFileSync(file, "utf8")).idleItems, undefined)
    assert.deepEqual(
      sentRunEvents("A").filter((row) => row.kind === "IDLE-ITEM"),
      [],
    )
    write(queue, "[]")
    await tick()
    assert.equal(JSON.parse(readFileSync(file, "utf8")).idleItems.queued.fired, false)
  })

  test("후속 지시가 갔는지 몰라 붙잡은 요청만 있는 항목은 멈춘 항목으로 알린다", async () => {
    const file = orchFile("state", "movement.json")
    const item = { id: "queued", status: "doing", details: [{ text: "1. [auto] 수정", done: false }] }
    write(orchFile("board.json"), JSON.stringify({ items: [item] }))
    write(file, JSON.stringify({ idleItems: { queued: { since: Date.now() - 31 * MIN, fired: false } } }))
    const now = Date.now()
    write(
      orchFile("queue", "launch-wait.json"),
      JSON.stringify([{ id: "q", item: item.id, command: "launch", spec: null, args: [], cwd: repo, registeredAt: now, notifiedAt: now, held: { at: now, reason: "모른다" } }]),
    )
    orca({ workers_by_run: { A: [] } })
    await tick()
    assert.equal(JSON.parse(readFileSync(file, "utf8")).idleItems?.queued.fired, true)
    assert.equal(sentRunEvents("A").filter((row) => row.kind === "IDLE-ITEM").length, 1)
  })

  lockTest("클라우드에서 30분 넘게 도는 작업의 항목은 멈춤으로 알리지 않고, 끝난 뒤부터 다시 잰다", async () => {
    const file = orchFile("state", "movement.json")
    const item = { id: "cloudy", status: "doing", details: [{ text: "1. [auto] 수정", done: false }] }
    write(orchFile("board.json"), JSON.stringify({ items: [item] }))
    write(file, JSON.stringify({ idleItems: { cloudy: { since: Date.now() - 31 * MIN, fired: false } } }))
    const records = orchFile("state", "cloud-sessions.json")
    const row = cloudRow("c", repo, { state: "running", item: item.id, startedAt: Date.now() - 31 * MIN, launchedAt: Date.now() - 31 * MIN, notified: { start: true } })
    write(records, JSON.stringify([row]))
    orca({ workers_by_run: { A: [] } })
    await tick()
    assert.equal(JSON.parse(readFileSync(file, "utf8")).idleItems, undefined)
    assert.deepEqual(
      sentRunEvents("A").filter((event) => event.kind === "IDLE-ITEM"),
      [],
    )
    write(records, JSON.stringify([{ ...row, state: "ended", endedAt: Date.now() }]))
    await tick()
    assert.equal(JSON.parse(readFileSync(file, "utf8")).idleItems.cloudy.fired, false)
  })

  for (const remoteBoard of [false, true]) {
    test(`${remoteBoard ? "다른" : "이"} 저장소에 있는 공유 보드에서 이 저장소가 띄운 항목만 알린다`, async () => {
      const boardRepo = remoteBoard ? join(tmp, "shared-board") : repo
      if (remoteBoard) memoryLoopRepo(memGit, boardRepo)
      const board = join(boardRepo, ".orch", "board.json")
      write(orchFile("config.json"), JSON.stringify({ finish: { board } }))
      const item = (id: string) => ({
        id,
        status: "doing",
        worktree: id,
        details: [{ text: "결과 확인", done: false }],
        workers: [{ dispatch: `d-${id}`, worktree: id, status: "done" }],
      })
      write(board, JSON.stringify({ items: [item("mine"), item("theirs")] }))
      write(
        orchFile("state", "launch-history.jsonl"),
        JSON.stringify({
          dispatch: "d-mine",
          worktree: join(tmp, "mine"),
          at: new Date().toISOString(),
        }) + "\n",
      )
      const since = Date.now() - 31 * MIN
      write(
        orchFile("state", "movement.json"),
        JSON.stringify({
          stages: {
            mine: { step: "결과 확인", since, fired: false },
            theirs: { step: "결과 확인", since, fired: false },
          },
        }),
      )
      orca({ workers_by_run: { A: [] } })
      await tick()
      await tick()
      const notices = runEvents("A").filter((row) => row.kind === "STAGE-STALLED")
      assert.deepEqual(
        notices.map((row) => String(row.text).replace(/ \d+분 /, " N분 ")),
        ["mine mine N분 결과 확인"],
      )
      const saved = JSON.parse(readFileSync(orchFile("state", "movement.json"), "utf8"))
      assert.deepEqual(Object.keys(saved.stages), ["mine"])
    })
  }

  test("자동 진행이 띄운 단계는 worker 목록에 resource 가 빈 끝난 옛 행이 섞여도 열린 PR 판정을 건너뛰지 않고 STAGE-STALLED 로 알린다", async () => {
    write(orchFile("config.json"), JSON.stringify({ board: { auto_advance: true } }))
    const step = "1. [auto] 결과 확인"
    write(join(repo, ".orch", "board.json"), JSON.stringify({ items: [{ id: "mine", status: "doing", worktree: "mine", details: [{ text: step, done: false }] }] }))
    write(orchFile("state", "step-launches.jsonl"), JSON.stringify({ item: "mine", step, dispatch: "d-mine", branch: "feat/mine" }) + "\n")
    write(orchFile("state", "movement.json"), JSON.stringify({ stages: { mine: { step, since: Date.now() - 31 * MIN, fired: false } } }))
    // 실제 Orca 의 끝난 옛 dispatch 행 꼴(2026-12-14 worker-list --full 실측). resource 가 null 이라 worktreeId 와 ownershipState 가 없다
    const endedOld = { dispatchId: "d-mine", taskId: "task_d-mine", workerState: "succeeded", dispatchStatus: "completed", agentTerminalHandle: null, terminalState: null, resource: null }
    orca({ workers_by_run: { A: [endedOld] } })
    await tick()
    await tick()
    assert.deepEqual(
      runEvents("A")
        .filter((row) => row.kind === "STAGE-STALLED")
        .map((row) => String(row.text).replace(/ \d+분 /, " N분 ")),
      [`mine mine N분 ${step}`],
    )
  })

  test("pipeline.idle_min 이 틀리면 설정 오류다", async () => {
    write(orchFile("config.json"), JSON.stringify({ pipeline: { idle_min: "x" } }))
    orca({})
    const done = await tickOnce()
    assert.equal(done.code, 2, done.stdout + done.stderr)
    assert.match(done.stderr, /pipeline\.idle_min/)
  })
})

describe("설정", () => {
  test("pipeline.stall_ticks 의 모르는 키나 음수는 설정 오류다", async () => {
    register("A", "2026-01-01T00:00:00Z")
    orca({})
    for (const value of [{ eror: 2 }, { error: -1 }, { idle: 1.5 }, 3]) {
      write(orchFile("config.json"), JSON.stringify({ pipeline: { stall_ticks: value } }))
      const done = await tickOnce()
      assert.equal(done.code, 2, `${JSON.stringify(value)}: ${done.stdout}${done.stderr}`)
      assert.match(done.stderr, /pipeline\.stall_ticks/)
    }
  })
})

test("크레딧 소진은 멈춤 감시를 꺼도 dispatch 마다 한 번 알린다", async () => {
  register("A", "2026-01-01T00:00:00Z")
  write(orchFile("config.json"), JSON.stringify({ pipeline: { stall_ticks: { error: 0, idle: 0 } } }))
  orca({ workers_by_run: { A: [worker("d1", "tA")] }, screens: { tA: "Your workspace is out of credits\n› Ask Codex to do anything" } })
  await tick()
  await tick()
  const notices = runEvents("A").filter((row) => String(row.text).includes("사용 한도"))
  assert.equal(notices.length, 1)
  assert.match(String(notices[0].text), /d1.*tA.*풀리는 시각/u)
  // 계정 전환을 묻지 않고 다음 제공자로 다시 띄우라고 안내한다
  assert.match(String(notices[0].text), /묻지 않고.*worker relaunch --dispatch d1/u)
  assert.doesNotMatch(String(notices[0].text), /계정 전환|worker resume/u)
  assert.deepEqual(sends(), [])
})

test("한도 알림 뒤 회복했다 일반 오류로 멈추면 오류 감시를 계속하고, 다시 한도에 걸리면 한 번 더 알린다", async () => {
  register("A", "2026-01-01T00:00:00Z")
  const state = { workers_by_run: { A: [worker("d1", "tA")] }, screens: { tA: "Your workspace is out of credits" } }
  orca(state)
  await tick()
  state.screens.tA = CLAUDE_WORKING
  orca(state)
  await tick()
  state.screens.tA = CODEX_ERROR()
  orca(state)
  await tick()
  await tick()
  assert.equal(stalledEvents("A").length, 1)
  state.screens.tA = "Your workspace is out of credits"
  orca(state)
  await tick()
  await tick()
  assert.equal(runEvents("A").filter((row) => row.kind === "WORKER-LIMITED").length, 2)
})

test("한도에서 회복한 유휴 화면만 보고 다시 한도에 걸려도 한 번 더 알린다", async () => {
  register("A", "2026-01-01T00:00:00Z")
  const state = { workers_by_run: { A: [worker("d1", "tA")] }, screens: { tA: "Your workspace is out of credits" } }
  const limited = () => runEvents("A").filter((row) => row.kind === "WORKER-LIMITED").length
  orca(state)
  await tick()
  state.screens.tA = CODEX_RECOVERED
  orca(state)
  await tick()
  assert.equal(limited(), 1)
  state.screens.tA = "Your workspace is out of credits"
  orca(state)
  await tick()
  await tick()
  assert.equal(limited(), 2)
})

test("한도 알림 뒤 판단하지 못한 화면을 거쳐 같은 한도 화면을 보면 다시 알리지 않는다", async () => {
  register("A", "2026-01-01T00:00:00Z")
  const state = { workers_by_run: { A: [worker("d1", "tA")] }, screens: { tA: "Your workspace is out of credits" } }
  orca(state)
  await tick()
  state.screens.tA = "화면을 다시 그리는 중"
  orca(state)
  await tick()
  state.screens.tA = "Your workspace is out of credits"
  orca(state)
  await tick()
  assert.equal(runEvents("A").filter((row) => row.kind === "WORKER-LIMITED").length, 1)
})

test("한도 안내가 남아 있어도 작업 중인 화면은 한도 멈춤이 아니다", async () => {
  const { limitedScreen } = await import("../lib/worker/sessions.ts")
  assert.equal(limitedScreen(["Your workspace is out of credits"]), true)
  assert.equal(limitedScreen(["Your workspace is out of credits", ...CLAUDE_WORKING.split("\n")]), false)
  assert.equal(limitedScreen(["테스트가 통과했다"]), false)
})

test("Grok 의 주간 한도 선택창(You hit your weekly limit)도 한도 멈춤으로 본다", async () => {
  const { limitedScreen, structuredScreen } = await import("../lib/worker/sessions.ts")
  const grok = ["  You hit your weekly limit", "  Weekly limit left: 0%", "  ❯ 1. Upgrade tier", "    2. Buy more credits", "    3. Try Again"]
  assert.equal(limitedScreen(grok), true)
  assert.equal(structuredScreen({ worker: { stage: "input_accepted", lastError: "You hit your weekly limit" } }).limited, true)
  assert.equal(limitedScreen(["you hit the target"]), false)
  assert.equal(limitedScreen(["retry when you hit your rate limit"]), false)
})

test("한도 알림 파일 쓰기가 실패해도 틱은 끝나고 다음 틱에 다시 알린다", async () => {
  register("A", "2026-01-01T00:00:00Z")
  orca({ workers_by_run: { A: [worker("d1", "tA")] }, screens: { tA: "Your workspace is out of credits" } })
  orca({ send_fail: true, workers_by_run: { A: [worker("d1", "tA")] }, screens: { tA: "Your workspace is out of credits" } })
  assert.equal(stallOf(await tick(), "d1")?.limitedNotified, false)
  orca({ workers_by_run: { A: [worker("d1", "tA")] }, screens: { tA: "Your workspace is out of credits" } })
  assert.equal(stallOf(await tick(), "d1")?.limitedNotified, true)
  assert.equal(runEvents("A").filter((row) => row.kind === "WORKER-LIMITED").length, 2)
})
