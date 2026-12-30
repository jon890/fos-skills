// 멈춤 확인의 상태 조회가 한 worker 의 지연에 막히지 않는지, 같은 틱의 동시 조회가 4를 넘지 않는지 본다. Orca 와 GitHub 에는 닿지 않는다.
// 느린 조회는 runAsync 가짜가 setTimeout 으로 늦추고, 나머지 orca 는 동기 가짜가 바로 답한다.
// 동시 조회 상한 4는 설정 항목이 아니다. stalls.ts 의 STATUS_READS 와 같다.

import assert from "node:assert/strict"
import { mkdirSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { delimiter, dirname, join } from "node:path"
import { afterEach, beforeEach, describe, test } from "node:test"
import { fileURLToPath } from "node:url"
import { MemoryGit } from "../../../../modules/testkit/git-memory.ts"
import { writeMemorySpec } from "../../tests/fixtures/github-spec.ts"
import { queuedNotices } from "../../tests/fixtures/queued-notices.ts"
import { lastJson, memoryLoopRepo, tickCall } from "../../tests/helpers/loop-tick.ts"
import { noticeHead } from "../../tests/helpers/notice-head.ts"
import type { RunResult } from "../lib/proc.ts"

const ERROR = `• 테스트를 고쳤다.
■ Selected model is at capacity. Please try a different model.
› Ask Codex to do anything
  ~/work/repo · user/branch · GPT-6.1-Sol medium · Context 47% used
  ? for shortcuts`

const WORKING = `⏺ 검사를 다시 돌린다.
✳ Lollygagging… (3m 0s · esc to interrupt)
❯ `

const SLOW_MS = 220
// 같은 틱에서 동시에 읽는 상태 조회. 설정으로 바꾸지 않는다.
const READ_CAP = 4

type Json = Record<string, unknown>
type Mark = { name: string; kind: string; start: number; end: number }
type World = {
  workers_by_run: Record<string, Json[]>
  screens: Record<string, string>
  shows: Record<string, Json>
  delayMs: Record<string, number>
  timeout: Set<string>
  boom: Set<string>
}

let tmp: string
let repo: string
let env: NodeJS.ProcessEnv
let git: MemoryGit
let world: World
let calls: string[][]
let marks: Mark[]
let noticeTimes: { at: number; body: string }[]
let listedRuns: string[]
let syncStatus: number
let inflight = 0
let peak = 0

const sleep = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms))

function write(file: string, text: string): void {
  mkdirSync(dirname(file), { recursive: true })
  writeFileSync(file, text)
}

function orchFile(...parts: string[]): string {
  return join(repo, ".orch", ...parts)
}

function worker(dispatch: string, terminal: string): Json {
  return { taskId: `task_${dispatch}`, dispatchId: dispatch, dispatchStatus: "running", agentTerminalHandle: terminal, resource: { worktreeId: `repo-id::/work/${dispatch}` } }
}

function flag(argv: string[], name: string): string {
  return argv.includes(name) ? argv[argv.indexOf(name) + 1] : ""
}

function isStatus(argv: string[]): boolean {
  return (argv[0] === "terminal" && argv[1] === "read") || argv[1] === "worker-show"
}

function reply(result: unknown, code = 0, timedOut = false): RunResult {
  return { code, stdout: `${JSON.stringify(code === 0 ? { ok: true, result } : result)}\n`, stderr: "", timedOut }
}

function answer(argv: string[], timedOut = false): RunResult {
  const sub = argv[1]
  const key = argv[0] === "terminal" ? flag(argv, "--terminal") : flag(argv, "--dispatch")
  if (timedOut) return reply({ ok: false, error: { code: "timeout" } }, 124, true)
  if (sub === "worker-show") return reply(world.shows[key] ?? { worker: { stage: "input_accepted", lastError: null } })
  const text = world.screens[key]
  if (text === undefined) return reply({ ok: false, error: { code: "terminal_not_found" } }, 1)
  return reply({ terminal: { tail: text.split("\n") } })
}

function syncOrca(argv: string[]): RunResult {
  calls.push(argv)
  const sub = argv[1]
  if (isStatus(argv)) {
    syncStatus += 1
    return answer(argv, world.timeout.has(argv[0] === "terminal" ? flag(argv, "--terminal") : flag(argv, "--dispatch")))
  }
  if (sub === "send") {
    noticeTimes.push({ at: performance.now(), body: flag(argv, "--body") })
    return reply({ message: { id: "notice" } })
  }
  if (sub === "worker-list") {
    const run = flag(argv, "--run")
    listedRuns.push(run)
    return reply({ workers: world.workers_by_run[run] ?? [], page: {} })
  }
  if (sub === "check" || sub === "inbox") return reply({ messages: [] })
  return reply({})
}

async function asyncOrca(argv: string[]): Promise<RunResult | undefined> {
  if (!isStatus(argv)) return undefined
  const key = argv[0] === "terminal" ? flag(argv, "--terminal") : flag(argv, "--dispatch")
  inflight += 1
  peak = Math.max(peak, inflight)
  const start = performance.now()
  try {
    const delay = world.delayMs[key] ?? 0
    if (delay > 0) await sleep(delay)
    marks.push({ name: key, kind: argv[1] === "worker-show" ? "worker-show" : "read", start, end: performance.now() })
    if (world.boom.has(key)) throw new Error(`boom ${key}`)
    return answer(argv, world.timeout.has(key))
  } finally {
    inflight -= 1
  }
}

beforeEach(() => {
  tmp = realpathSync(mkdtempSync(join(tmpdir(), "orch-stall-overlap-")))
  repo = join(tmp, "repo")
  mkdirSync(join(tmp, "received"), { recursive: true })
  writeMemorySpec(join(tmp, "github-memory.json"), { state: { user: "me" }, lists: [{ query: {}, rows: [] }] })
  env = {
    ...process.env,
    PATH: `${dirname(process.execPath)}${delimiter}${process.env.PATH ?? ""}`,
    ORCH_SCRIPTS_DIR: fileURLToPath(new URL("..", import.meta.url)),
    ORCA: join(tmp, "orca"),
    GH: join(tmp, "no-gh"),
    GITHUB_MEMORY: join(tmp, "github-memory.json"),
    GITHUB_MEMORY_CALLS: join(tmp, "github-calls.jsonl"),
    CLEANUP_SWEEP: join(tmp, "sweep.ts"),
    FAKE_DIR: tmp,
    ORCH_MACHINE_DIR: join(tmp, "machine"),
    RECEIVED_DIR: join(tmp, "received"),
    GIT_CEILING_DIRECTORIES: tmp,
  }
  delete env.ORCH_DIR
  delete env.ORCH_REAL_ORCA
  delete env.NODE_OPTIONS
  git = new MemoryGit()
  memoryLoopRepo(git, repo)
  write(orchFile("state", "loop-runs", "A.json"), JSON.stringify({ run: "A", specs_dir: null, registered_at: "2026-01-01T00:00:00Z" }))
  write(orchFile("config.json"), JSON.stringify({ pipeline: { stall_error_retries: 0 } }))
  world = { workers_by_run: {}, screens: {}, shows: {}, delayMs: {}, timeout: new Set(), boom: new Set() }
  calls = []
  marks = []
  noticeTimes = []
  listedRuns = []
  syncStatus = 0
  inflight = 0
  peak = 0
})

afterEach(() => rmSync(tmp, { recursive: true, force: true }))

async function tick(): Promise<Json> {
  const done = await tickCall(git, ["--repo", repo, "--tick", "--tick-number", "1"], {
    env,
    cwd: tmp,
    orca: syncOrca,
    asyncOrca,
    workerSend: () => ({ code: 0, stdout: "", stderr: "", timedOut: false }),
  })
  assert.equal(done.code, 0, done.stdout + done.stderr)
  const result = lastJson(done)
  write(orchFile("state", "loop.json"), JSON.stringify({ pid: 999999, errors: result.errors, stalls: result.stalls }))
  return result
}

function stallOf(result: Json, dispatch: string): Json | undefined {
  return (result.stalls as Record<string, Json> | undefined)?.[dispatch]
}

function runEvents(run: string): Json[] {
  const sent = calls.flatMap((args) =>
    args[1] === "send" && args[args.indexOf("--to") + 1] === `run:${run}` ? [{ ...(JSON.parse(args[args.indexOf("--payload") + 1]) as Json), text: noticeHead(args[args.indexOf("--body") + 1]) }] : [],
  )
  return [...sent, ...queuedNotices(orchFile(), run)]
}

function stalledTexts(run: string): string[] {
  return runEvents(run)
    .filter((row) => row.kind === "WORKER-STALLED")
    .map((row) => String(row.text))
}

function addedMarks(from: number): Mark[] {
  return marks.slice(from)
}

function named(seen: Mark[], name: string): Mark {
  const found = seen.find((mark) => mark.name === name)
  assert.ok(found, `${name} 조회가 없다`)
  return found
}

// 빠른 조회의 시작이 느린 조회의 끝보다 한 건의 대기만큼 이르면, 순서로 기다리지 않은 것이다
function startedBefore(fast: Mark, slow: Mark): void {
  assert.ok(fast.start < slow.end - 100, `${fast.name} 시작 ${Math.round(fast.start)} 가 ${slow.name} 끝 ${Math.round(slow.end)} 보다 일찍이어야 한다`)
}

function workers(names: string[]): Json[] {
  return names.map((terminal, index) => worker(`d${index + 1}`, terminal))
}

const SIX = ["tA", "tB", "tC", "tD", "tE", "tF"]

describe("상태 조회는 최대 넷까지 함께 한다", () => {
  test("앞 worker 의 상태 조회가 늦어도 뒤 worker 는 그 조회가 끝나기 전에 읽히고, 등록되지 않은 Run 은 읽지 않는다", async () => {
    world.workers_by_run = {
      A: [worker("d1", "structworker_a"), worker("d2", "tB")],
      C: [worker("d3", "tC")],
    }
    world.screens = { tB: ERROR, tC: ERROR }
    world.shows = { d1: { worker: { stage: "input_accepted", lastError: "Agent hit an error: model overloaded" } } }
    world.delayMs = { d1: SLOW_MS, tB: 20 }
    const from = marks.length
    const result = await tick()
    const seen = addedMarks(from)
    const slow = seen.find((mark) => mark.name === "d1")
    const fast = seen.find((mark) => mark.name === "tB")
    assert.ok(slow && fast)
    startedBefore(fast, slow)
    assert.deepEqual(seen.map((mark) => mark.name).sort(), ["d1", "tB"])
    assert.equal(syncStatus, 0)
    assert.ok(listedRuns.includes("A"))
    assert.equal(listedRuns.includes("C"), false)
    assert.equal(stallOf(result, "d1")?.ticks, 1)
    assert.equal(stallOf(result, "d2")?.ticks, 1)
    assert.equal(stallOf(result, "d3"), undefined)
    assert.equal((result.errors as Json)["stalls@A"], null)
  })

  test("여러 worker 의 조회가 함께 시간 초과여도 조회 수는 줄지 않고 기다린 시간은 한 건에 가깝다", async () => {
    world.workers_by_run = { A: [worker("d1", "tA"), worker("d2", "tB"), worker("d3", "tC")] }
    world.screens = { tA: ERROR, tB: ERROR, tC: ERROR }
    world.delayMs = { tA: SLOW_MS, tB: SLOW_MS, tC: SLOW_MS }
    world.timeout = new Set(["tA", "tB", "tC"])
    const from = marks.length
    const result = await tick()
    const seen = addedMarks(from)
    assert.deepEqual(seen.map((mark) => mark.name).sort(), ["tA", "tB", "tC"])
    const start = Math.max(...seen.map((mark) => mark.start))
    const end = Math.min(...seen.map((mark) => mark.end))
    assert.ok(start < end - 100, `조회 시작 ${Math.round(start)} 가 가장 빠른 끝 ${Math.round(end)} 보다 늦다`)
    const span = Math.max(...seen.map((mark) => mark.end)) - Math.min(...seen.map((mark) => mark.start))
    assert.ok(span < SLOW_MS * 2, `함께 초과한 조회가 ${Math.round(span)}ms 로 한 건보다 훨씬 길다`)
    assert.equal(syncStatus, 0)
    assert.deepEqual(result.stalls, {})
    const reason = String((result.errors as Json)["stalls@A"])
    assert.match(reason, /tA 화면을 읽지 못했다/)
    assert.match(reason, /tB 화면을 읽지 못했다/)
    assert.match(reason, /tC 화면을 읽지 못했다/)
  })

  test("목록 맨 뒤 worker 도 앞선 조회가 늦을 때마다 읽히고 멈춤 알림은 한 번만 남는다", async () => {
    world.workers_by_run = { A: [worker("d1", "tA"), worker("d2", "tB"), worker("d3", "tC")] }
    world.screens = { tA: WORKING, tB: WORKING, tC: ERROR }
    world.delayMs = { tA: SLOW_MS, tB: SLOW_MS, tC: 20 }
    const firstFrom = marks.length
    const first = await tick()
    const firstMarks = addedMarks(firstFrom)
    assert.deepEqual(firstMarks.map((mark) => mark.name).sort(), ["tA", "tB", "tC"])
    startedBefore(named(firstMarks, "tC"), named(firstMarks, "tA"))
    assert.equal(stallOf(first, "d1"), undefined)
    assert.equal(stallOf(first, "d2"), undefined)
    assert.equal(stallOf(first, "d3")?.ticks, 1)
    assert.deepEqual(stalledTexts("A"), [])
    const secondFrom = marks.length
    const second = await tick()
    const secondMarks = addedMarks(secondFrom)
    assert.deepEqual(secondMarks.map((mark) => mark.name).sort(), ["tA", "tB", "tC"])
    startedBefore(named(secondMarks, "tC"), named(secondMarks, "tA"))
    assert.equal(stallOf(second, "d3")?.ticks, 2)
    assert.equal(stallOf(second, "d3")?.fired, true)
    assert.deepEqual(stalledTexts("A"), ["d3 error 2틱 tC"])
    assert.equal(syncStatus, 0)
  })

  test("조회를 끝내지 못하면 이전 멈춤을 두고, 다음 틱에서 그 worker 를 다시 읽는다", async () => {
    world.workers_by_run = { A: [worker("d1", "tA"), worker("d2", "tB")] }
    world.screens = { tA: ERROR, tB: ERROR }
    const first = await tick()
    const since = stallOf(first, "d1")?.since
    assert.equal(stallOf(first, "d1")?.ticks, 1)
    assert.equal(stallOf(first, "d2")?.ticks, 1)
    world.delayMs = { tA: SLOW_MS }
    world.timeout = new Set(["tA"])
    const from = marks.length
    const second = await tick()
    const seen = addedMarks(from)
    const slow = seen.find((mark) => mark.name === "tA")
    const fast = seen.find((mark) => mark.name === "tB")
    assert.ok(slow && fast)
    startedBefore(fast, slow)
    assert.equal(stallOf(second, "d1")?.ticks, 1)
    assert.equal(stallOf(second, "d1")?.since, since)
    assert.equal(stallOf(second, "d2")?.ticks, 2)
    assert.match(String((second.errors as Json)["stalls@A"]), /^tA 화면을 읽지 못했다/)
    world.delayMs = {}
    world.timeout = new Set()
    const retryFrom = marks.length
    const third = await tick()
    assert.deepEqual(
      addedMarks(retryFrom).map((mark) => mark.name),
      ["tA", "tB"],
    )
    assert.equal(stallOf(third, "d1")?.ticks, 2)
    assert.equal(stallOf(third, "d1")?.since, since)
    assert.equal((third.errors as Json)["stalls@A"], null)
  })

  test("느린 worker 와 정상 worker 가 섞여 있으면 빠른 조회가 자리를 비운 뒤 뒤 worker 를 읽는다", async () => {
    world.workers_by_run = { A: workers(SIX), C: [worker("dC", "tZ")] }
    world.screens = Object.fromEntries([...SIX, "tZ"].map((name) => [name, ERROR]))
    world.delayMs = Object.fromEntries(SIX.map((name, index) => [name, index % 2 === 0 ? SLOW_MS : 20]))
    const result = await tick()
    assert.deepEqual(marks.map((mark) => mark.name).sort(), [...SIX].sort())
    assert.equal(peak, READ_CAP)
    assert.equal(listedRuns.includes("C"), false)
    const late = named(marks, "tE")
    const early = named(marks, "tA")
    assert.ok(late.start > early.start + 10, `뒤 worker 가 첫 묶음과 함께 시작했다: ${Math.round(late.start - early.start)}ms`)
    startedBefore(late, early)
    startedBefore(named(marks, "tF"), named(marks, "tC"))
    for (const index of [1, 2, 3, 4, 5, 6]) assert.equal(stallOf(result, `d${index}`)?.ticks, 1)
    assert.equal(stallOf(result, "dC"), undefined)
    assert.equal((result.errors as Json)["stalls@A"], null)
    assert.equal(syncStatus, 0)
  })

  test("살아 있는 worker 가 넷보다 많아도 한 틱에서 모두 읽고 동시에 읽는 수는 넷을 넘지 않는다", async () => {
    world.workers_by_run = { A: workers(SIX), C: [worker("dC", "tZ")] }
    world.screens = Object.fromEntries([...SIX, "tZ"].map((name) => [name, ERROR]))
    world.delayMs = Object.fromEntries(SIX.map((name) => [name, SLOW_MS]))
    const result = await tick()
    assert.deepEqual(marks.map((mark) => mark.name).sort(), [...SIX].sort())
    assert.equal(peak, READ_CAP)
    assert.equal(listedRuns.includes("C"), false)
    const fifth = named(marks, "tE")
    const firstWaveEnd = Math.min(...marks.filter((mark) => ["tA", "tB", "tC", "tD"].includes(mark.name)).map((mark) => mark.end))
    assert.ok(fifth.start >= firstWaveEnd - 15, `다섯째 시작 ${Math.round(fifth.start)} 가 앞 조회 끝 ${Math.round(firstWaveEnd)} 보다 이르다`)
    const span = Math.max(...marks.map((mark) => mark.end)) - Math.min(...marks.map((mark) => mark.start))
    assert.ok(span > SLOW_MS + 80, `상한 없이 ${Math.round(span)}ms 에 한 번에 끝났다`)
    assert.ok(span < SLOW_MS * 3, `차례로 읽어 ${Math.round(span)}ms 가 두 묶음보다 길다`)
    for (const index of [1, 2, 3, 4, 5, 6]) assert.equal(stallOf(result, `d${index}`)?.ticks, 1)
    assert.equal(stallOf(result, "dC"), undefined)
    assert.equal(syncStatus, 0)
  })

  test("앞의 네 조회가 실패해도 다음 worker 는 같은 틱에서 읽히고 이전 멈춤은 남는다", async () => {
    world.workers_by_run = { A: workers(SIX) }
    world.screens = Object.fromEntries(SIX.map((name) => [name, ERROR]))
    const first = await tick()
    const since = SIX.map((_, index) => stallOf(first, `d${index + 1}`)?.since)
    for (const index of [1, 2, 3, 4, 5, 6]) assert.equal(stallOf(first, `d${index}`)?.ticks, 1)
    assert.deepEqual(stalledTexts("A"), [])
    world.delayMs = Object.fromEntries(SIX.map((name, index) => [name, index < READ_CAP ? SLOW_MS : 20]))
    world.timeout = new Set(SIX.slice(0, READ_CAP))
    peak = 0
    const from = marks.length
    const second = await tick()
    const seen = addedMarks(from)
    assert.deepEqual(seen.map((mark) => mark.name).sort(), [...SIX].sort())
    assert.equal(peak, READ_CAP)
    const followed = named(seen, "tE")
    const blocked = named(seen, "tA")
    assert.ok(followed.start >= blocked.end - 15, `실패한 조회가 끝나기 전에 다음 조회가 비어 있는 자리를 기다리지 않았다`)
    for (const index of [1, 2, 3, 4]) {
      assert.equal(stallOf(second, `d${index}`)?.ticks, 1)
      assert.equal(stallOf(second, `d${index}`)?.since, since[index - 1])
      assert.equal(stallOf(second, `d${index}`)?.fired, false)
    }
    assert.equal(stallOf(second, "d5")?.ticks, 2)
    assert.equal(stallOf(second, "d6")?.ticks, 2)
    assert.equal(stallOf(second, "d5")?.fired, true)
    assert.equal(stallOf(second, "d6")?.fired, true)
    const parts = String((second.errors as Json)["stalls@A"]).split("; ")
    assert.deepEqual(
      parts.map((part) => part.slice(0, 2)),
      ["tA", "tB", "tC", "tD"],
    )
    assert.deepEqual(stalledTexts("A"), ["d5 error 2틱 tE", "d6 error 2틱 tF"])
    world.delayMs = {}
    world.timeout = new Set()
    const third = await tick()
    assert.deepEqual(stalledTexts("A"), ["d5 error 2틱 tE", "d6 error 2틱 tF", "d1 error 2틱 tA", "d2 error 2틱 tB", "d3 error 2틱 tC", "d4 error 2틱 tD"])
    for (const index of [1, 2, 3, 4]) assert.equal(stallOf(third, `d${index}`)?.since, since[index - 1])
    assert.equal((third.errors as Json)["stalls@A"], null)
    const again = await tick()
    assert.deepEqual(stalledTexts("A"), ["d5 error 2틱 tE", "d6 error 2틱 tF", "d1 error 2틱 tA", "d2 error 2틱 tB", "d3 error 2틱 tC", "d4 error 2틱 tD"])
    for (const index of [1, 2, 3, 4, 5, 6]) assert.equal(stallOf(again, `d${index}`)?.fired, true)
  })

  test("앞의 네 조회가 예외로 끝나도 다음 worker 의 조회는 같은 틱에서 이어진다", async () => {
    world.workers_by_run = { A: workers(SIX) }
    world.screens = { tE: ERROR, tF: ERROR }
    world.boom = new Set(SIX.slice(0, READ_CAP))
    world.delayMs = Object.fromEntries(SIX.slice(0, READ_CAP).map((name) => [name, SLOW_MS]))
    const result = await tick()
    assert.deepEqual(marks.map((mark) => mark.name).sort(), [...SIX].sort())
    assert.equal(peak, READ_CAP)
    const followed = named(marks, "tE")
    const blocked = named(marks, "tA")
    assert.ok(followed.start >= blocked.end - 15, `예외로 끝난 조회가 자리를 비우기 전에 다음 조회가 시작했다`)
    for (const index of [1, 2, 3, 4]) assert.equal(stallOf(result, `d${index}`), undefined)
    assert.equal(stallOf(result, "d5")?.ticks, 1)
    assert.equal(stallOf(result, "d6")?.ticks, 1)
    const parts = String((result.errors as Json)["stalls@A"]).split("; ")
    assert.equal(parts.length, 4)
    assert.match(parts[0], /^tA 화면을 읽지 못했다: boom tA/)
    assert.match(parts[1], /^tB 화면을 읽지 못했다: boom tB/)
    assert.match(parts[2], /^tC 화면을 읽지 못했다: boom tC/)
    assert.match(parts[3], /^tD 화면을 읽지 못했다: boom tD/)
    assert.equal(syncStatus, 0)
  })

  test("조회가 끝난 순서가 목록과 달라도 멈춤 알림은 목록 순서로 한 번씩만 남는다", async () => {
    world.workers_by_run = { A: workers(SIX) }
    world.screens = Object.fromEntries(SIX.map((name) => [name, ERROR]))
    world.delayMs = Object.fromEntries(SIX.map((name, index) => [name, index < 2 ? SLOW_MS : 20]))
    const first = await tick()
    for (const index of [1, 2, 3, 4, 5, 6]) assert.equal(stallOf(first, `d${index}`)?.ticks, 1)
    assert.deepEqual(stalledTexts("A"), [])
    assert.equal(peak, READ_CAP)
    const second = await tick()
    const expected = ["d1 error 2틱 tA", "d2 error 2틱 tB", "d3 error 2틱 tC", "d4 error 2틱 tD", "d5 error 2틱 tE", "d6 error 2틱 tF"]
    assert.deepEqual(stalledTexts("A"), expected)
    for (const index of [1, 2, 3, 4, 5, 6]) assert.equal(stallOf(second, `d${index}`)?.fired, true)
    const third = await tick()
    assert.deepEqual(stalledTexts("A"), expected)
    for (const index of [1, 2, 3, 4, 5, 6]) assert.equal(stallOf(third, `d${index}`)?.fired, true)
    assert.equal(syncStatus, 0)
  })

  test("먼저 끝난 worker 의 멈춤 알림은 뒤 조회가 끝나기 전에 나간다", async () => {
    const names = ["tA", "tB", "tC", "tD", "tE"]
    world.workers_by_run = { A: workers(names) }
    world.screens = Object.fromEntries(names.map((name) => [name, ERROR]))
    world.delayMs = Object.fromEntries(names.map((name) => [name, name === "tA" ? 20 : SLOW_MS]))
    await tick()
    marks.length = 0
    noticeTimes.length = 0
    const result = await tick()
    const seen = marks
    assert.equal(peak, READ_CAP)
    const slowEnd = Math.min(...["tB", "tC", "tD", "tE"].map((name) => named(seen, name).end))
    const notice = noticeTimes.find((row) => row.body.includes("d1 error"))
    assert.ok(notice, "d1 멈춤 알림이 없다")
    assert.ok(notice.at < slowEnd - 80, `d1 알림 ${Math.round(notice.at)} 가 느린 조회 끝 ${Math.round(slowEnd)} 보다 이르지 않다`)
    assert.deepEqual(stalledTexts("A"), ["d1 error 2틱 tA", "d2 error 2틱 tB", "d3 error 2틱 tC", "d4 error 2틱 tD", "d5 error 2틱 tE"])
    for (const index of [1, 2, 3, 4, 5]) assert.equal(stallOf(result, `d${index}`)?.fired, true)
    assert.equal(syncStatus, 0)
  })
})
