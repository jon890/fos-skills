// 끝난 기록이 여러 쪽인 Run 을 매 주기에 끝까지 읽지 않으면서 살아 있는 worker 를 빠뜨리지 않는지 본다.
// 가짜 orca 는 2026-12-23 에 Orca 1.4.320 에서 확인한 규칙을 따른다. 최신순 100건씩 내고, 다른 컴퓨터의 행은 좁히지 않은 첫 쪽 뒤에만 붙이며,
// 상태가 null 인 행은 어느 상태로 물어도 내지 않는다. 프로세스는 띄우지 않는다.
import assert from "node:assert/strict"
import { mkdirSync, mkdtempSync, readdirSync, rmSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { afterEach, beforeEach, mock, test } from "node:test"
import { rowsOf } from "../../loop/steps/shared.ts"
import { readBoardWorkerList, type BoardWorkerMemory } from "../board-queries/board-worker-list.ts"
import { readBoardWorkerMarks } from "../board-queries/board-worker-marks.ts"
import { withRun, type RunResult } from "../proc.ts"
import { REREAD_MS } from "./worker-pages.ts"
import { workerRows } from "./workers.ts"

type Row = Record<string, any>
const NOW = Date.parse("2026-12-23T00:00:00Z")
const saved = process.env.ORCH_MACHINE_DIR
let dir: string
let now: number

beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), "worker-pages-"))
  process.env.ORCH_MACHINE_DIR = join(dir, "machine")
  now = NOW
  mock.method(Date, "now", () => now)
})
afterEach(() => {
  mock.restoreAll()
  if (saved === undefined) delete process.env.ORCH_MACHINE_DIR
  else process.env.ORCH_MACHINE_DIR = saved
  rmSync(dir, { recursive: true, force: true })
})

const row = (id: string, status: string, worker: string, terminal: string | null, owner: string | null): Row => ({
  dispatchId: id,
  taskId: `task-${id}`,
  dispatchStatus: status,
  workerState: worker,
  terminalState: terminal,
  agentTerminalHandle: terminal === "released" ? null : `term-${id}`,
  resource: owner ? { worktreeId: `repo::${join(dir, id)}`, ownershipState: owner } : null,
})

const live = (id: string) => row(id, "dispatched", "ready", "active", "owned")
const ended = (id: string) => row(id, "completed", "succeeded", "released", "released")
const history = (count: number) => Array.from({ length: count }, (_, i) => ended(`old-${i}`))

// rows 는 최신순이다. remote 는 짝지은 다른 컴퓨터의 행이다. old 면 상태로 좁히는 옵션도 개수도 모르는 옛 Orca 다
class FakeOrca {
  rows: Row[]
  remote: Row[] = []
  old = false
  failNarrow = false
  calls: string[][] = []

  constructor(rows: Row[]) {
    this.rows = rows
  }

  answer(argv: string[]): RunResult {
    this.calls.push(argv)
    const done = (code: number, body: unknown) => ({ code, stdout: JSON.stringify(body), stderr: "", timedOut: false }) as RunResult
    const flag = (name: string) => (argv.includes(name) ? argv[argv.indexOf(name) + 1] : null)
    const state = flag("--terminal-state")
    if (state && (this.old || this.failNarrow)) return done(1, { ok: false, error: { code: "invalid_argument", message: "Unknown flag --terminal-state" } })
    const all = state ? this.rows.filter((one) => one.terminalState === state) : this.rows
    const from = Number(flag("--cursor") ?? 0)
    const workers = all.slice(from, from + 100)
    if (!state && !from) workers.push(...this.remote)
    const next = from + 100 < all.length ? String(from + 100) : null
    const counts: Record<string, number> = {}
    for (const one of all) if (one.terminalState) counts[one.terminalState] = (counts[one.terminalState] ?? 0) + 1
    const total = all.length + (state ? 0 : this.remote.length)
    return done(0, { ok: true, result: structuredClone({ workers, page: { nextCursor: next, ...(this.old ? {} : { total }) }, ...(this.old ? {} : { counts }) }) })
  }

  // 부른 동안의 worker-list 횟수와 결과
  count<T>(action: () => T): { calls: number; value: T } {
    const before = this.calls.length
    const value = withRun((argv) => this.answer(argv), action)
    return { calls: this.calls.length - before, value }
  }

  // 루프의 한 주기. 틱은 프로세스마다 새로 떠서 Lookup 도 새것이다
  tick() {
    const { calls, value } = this.count(() => rowsOf("R", { runs: [{ run: "R", specsDir: null }], rows: new Map() }))
    assert.ok(value.ok)
    return { calls, rows: value.rows, shapeOk: value.shapeOk }
  }

  // 보드 창의 한 주기. 목록을 읽고 멈춤 판정까지 한다
  async board(memories: BoardWorkerMemory) {
    const before = this.calls.length
    const list = await readBoardWorkerList("R", async (argv) => this.answer(argv).stdout, memories)
    const marks = withRun(
      (argv) => (argv.includes("worker-list") ? this.answer(argv) : ({ code: 128, stdout: "", stderr: "", timedOut: false } as RunResult)),
      () => readBoardWorkerMarks({ repo: dir, run: "R", workers: list.open }),
    )
    assert.ok(marks.ok)
    return { calls: this.calls.length - before, ids: list.workers.map((worker) => worker.id), marks: marks.view.workers.map((worker) => worker.dispatch) }
  }
}

const ids = (rows: Row[]) => rows.map((one) => one.dispatchId)

test("끝난 기록이 늘어도 루프의 한 주기가 부르는 worker-list 횟수는 같다", () => {
  const counts = [300, 1300, 3000].map((size) => {
    rmSync(join(dir, "machine"), { recursive: true, force: true })
    const orca = new FakeOrca([live("new"), ...history(size), live("oldest")])
    assert.equal(orca.tick().calls, Math.ceil((size + 2) / 100), "처음에는 끝까지 읽는다")
    const second = orca.tick()
    assert.deepEqual(second.rows, orca.rows, "끝난 행까지 순서대로 모두 나온다")
    return second.calls
  })
  assert.deepEqual(counts, [2, 2, 2])
})

test("끝난 기록이 늘어도 보드의 한 주기가 부르는 worker-list 횟수는 같고 멈춤 판정은 다시 읽지 않는다", async () => {
  for (const size of [300, 1300, 3000]) {
    const memories: BoardWorkerMemory = new Map()
    const orca = new FakeOrca([live("new"), ...history(size), live("oldest")])
    await orca.board(memories)
    assert.deepEqual(await orca.board(memories), { calls: 2, ids: ["new", "oldest"], marks: ["new", "oldest"] })
  }
})

test("감독 없이 띄웠거나 사용자가 넘겨받아 retained 인 살아 있는 worker 도 옛 기록 뒤에서 나온다", () => {
  const context = { ...row("context", "dispatched", "unsupervised", "retained", null) }
  const orca = new FakeOrca([...history(250), context, row("taken", "dispatched", "ready", "retained", "user_owned")])
  orca.tick()
  orca.rows[251].projection = { liveness: { verdict: "exited" } }
  const { rows, calls } = orca.tick()
  assert.deepEqual(rows, orca.rows, "살아 있는 옛 행의 바뀐 값도 새로 읽는다")
  assert.equal(calls, 2)
})

test("막 띄워 상태가 정해지지 않은 worker 와 다른 컴퓨터의 worker 가 바로 목록에 나온다", async () => {
  const orca = new FakeOrca([live("a"), ...history(250)])
  const memories: BoardWorkerMemory = new Map()
  orca.tick()
  await orca.board(memories)
  orca.rows.unshift({ ...row("just-started", "pending", "starting", null, null), agentTerminalHandle: null })
  orca.remote.push({ ...row("remote", "dispatched", "working", null, null), server: { name: "peer" } })
  assert.deepEqual(new Set(ids(orca.tick().rows)), new Set([...ids(orca.rows), "remote"]))
  assert.deepEqual((await orca.board(memories)).ids.sort(), ["a", "just-started", "remote"])
})

test("상태가 정해지지 않은 채 첫 쪽 밖으로 밀린 worker 도 나온다", () => {
  const orca = new FakeOrca([...history(150), { ...row("stuck", "pending", "starting", null, null) }, ...history(100).map((one) => ({ ...one, dispatchId: `x-${one.dispatchId}` }))])
  orca.tick()
  assert.deepEqual(orca.tick().rows, orca.rows)
})

test("새 dispatch 가 한 주기에 백 건 넘게 생기면 끝까지 다시 읽는다", () => {
  const orca = new FakeOrca(history(250))
  orca.tick()
  orca.rows.unshift(live("hidden"))
  orca.rows.unshift(...history(120).map((one) => ({ ...one, dispatchId: `burst-${one.dispatchId}` })))
  assert.deepEqual(orca.tick().rows, orca.rows)
})

test("옛 worker 가 끝나거나 끝난 worker 가 다시 살아나면 그 주기에 바뀐 상태를 내고 다음 주기부터 다시 적게 읽는다", () => {
  const orca = new FakeOrca([...history(300), live("late")])
  orca.tick()
  orca.rows[300] = ended("late")
  assert.deepEqual(orca.tick().rows, orca.rows)
  assert.equal(orca.tick().calls, 1, "바뀔 수 있는 옛 행이 없으면 첫 쪽만 읽는다")
  orca.rows[200] = live("old-200")
  assert.deepEqual(orca.tick().rows, orca.rows)
  assert.equal(orca.tick().calls, 2)
})

test("끝난 worker 의 터미널을 사용자가 넘겨받으면 개수가 같아도 루프가 새 소유 상태를 본다", () => {
  const orca = new FakeOrca([...history(300), row("left", "failed", "failed", "retained", "owned")])
  orca.tick()
  orca.rows[300].resource.ownershipState = "user_owned"
  const { rows, calls } = orca.tick()
  assert.equal(rows[300].resource && (rows[300] as Row).resource.ownershipState, "user_owned")
  assert.equal(calls, 2)
})

test("좁힌 조회가 실패하면 끝까지 읽어 같은 목록을 낸다", async () => {
  const orca = new FakeOrca([...history(300), live("late")])
  const memories: BoardWorkerMemory = new Map()
  orca.tick()
  await orca.board(memories)
  orca.failNarrow = true
  assert.deepEqual(orca.tick().rows, orca.rows)
  assert.deepEqual((await orca.board(memories)).ids, ["late"])
})

test("좁힌 조회를 여러 쪽 읽고도 찾지 못하면 커서 값이 같아도 끝까지 읽어 같은 목록을 낸다", async () => {
  const kept = Array.from({ length: 350 }, (_, i) => row(`kept-${i}`, "completed", "succeeded", "retained", "external"))
  const orca = new FakeOrca([...kept, row("taken", "dispatched", "ready", "retained", "user_owned")])
  const memories: BoardWorkerMemory = new Map()
  orca.tick()
  await orca.board(memories)
  orca.rows[350] = ended("taken")
  assert.deepEqual(orca.tick().rows, orca.rows)
  assert.deepEqual((await orca.board(memories)).ids, [])
})

// 첫 쪽 밖의 행 하나가 바뀌어도 상태(terminalState)마다의 개수는 그대로인 경우다. 바뀐 행을 다시 읽지 않으면 끝까지 다시 읽을 때까지 옛 값이 남는다
for (const [name, before, after] of [
  ["dispatch 가 pending 인", ["pending", "unsupervised"], ["completed", "succeeded"]],
  ["dispatch 가 dispatched 인", ["dispatched", "unsupervised"], ["completed", "succeeded"]],
  ["dispatch 가 running 인", ["running", "unsupervised"], ["completed", "succeeded"]],
  ["완료를 보고했지만 아직 working 인", ["completed", "working"], ["completed", "succeeded"]],
  ["완료를 보고했지만 아직 ready 인", ["completed", "ready"], ["completed", "succeeded"]],
] as const) {
  test(`${name} 옛 worker 가 끝나면 상태마다의 개수가 그대로여도 다음 주기에 끝난 것으로 낸다`, () => {
    const at = ([status, worker]: readonly [string, string]) => row("late", status, worker, "retained", "external")
    const orca = new FakeOrca([...history(250), at(before)])
    orca.tick()
    orca.rows[250] = at(after)
    assert.deepEqual(orca.tick().rows[250], orca.rows[250])
  })
}

test("끝났는지 모르던 옛 행의 상태가 채워지면 다음 주기에 읽어 형식 실패를 계속 알리지 않는다", () => {
  const orca = new FakeOrca([...history(250), { ...row("late", "completed", "succeeded", "retained", "external"), dispatchStatus: undefined }])
  assert.equal(orca.tick().shapeOk, false)
  orca.rows[250].dispatchStatus = "completed"
  assert.equal(orca.tick().shapeOk, true)
})

test("터미널 없이 첫 쪽 밖으로 밀린 worker 가 띄우기에 실패하면 살아 있는 것으로 남기지 않는다", () => {
  const stuck = (status: string, worker: string) => row("stuck", status, worker, null, null)
  const orca = new FakeOrca([...history(250), stuck("pending", "starting")])
  orca.tick()
  orca.rows[250] = stuck("failed", "failed")
  assert.equal(orca.tick().rows[250].dispatchStatus, "failed")
})

test("한 주기에 새 dispatch 가 백 건 생기고 그 뒤에 아직 상태가 없는 worker 가 있어도 빠뜨리지 않는다", () => {
  const orca = new FakeOrca(history(250))
  orca.tick()
  orca.rows.unshift({ ...row("hidden", "pending", "starting", null, null), agentTerminalHandle: null })
  orca.rows.unshift(...history(100).map((one) => ({ ...one, dispatchId: `burst-${one.dispatchId}` })))
  assert.deepEqual(orca.tick().rows, orca.rows)
})

test("다른 Run 의 기억을 섞지 않는다", () => {
  const named = (run: string, count: number) => new FakeOrca(history(count).map((one) => ({ ...one, dispatchId: `${run}-${one.dispatchId}` })))
  // B 의 첫 쪽 100건과 A 의 기억 250건을 합치면 B 의 전체 수와 같다
  const [a, b] = [named("a", 250), named("b", 350)]
  a.count(() => workerRows("A", undefined, { remember: "all" }))
  const { value } = b.count(() => workerRows("B", undefined, { remember: "all" }))
  assert.deepEqual(value.ok && value.rows, b.rows)
})

test("옵션과 개수를 모르는 옛 Orca 에서는 늘 끝까지 읽고 기억을 남기지 않는다", async () => {
  const orca = new FakeOrca([...history(300), live("late")])
  orca.old = true
  const memories: BoardWorkerMemory = new Map()
  for (let i = 0; i < 2; i++) {
    const { rows, calls } = orca.tick()
    assert.deepEqual(rows, orca.rows)
    assert.equal(calls, 4)
    assert.deepEqual(await orca.board(memories), { calls: 4, ids: ["late"], marks: ["late"] })
  }
  assert.ok(orca.calls.every((argv) => !argv.includes("--terminal-state")))
})

test("첫 쪽이나 다음 쪽을 읽지 못하면 worker 가 없는 것이 아니라 실패로 낸다", async () => {
  const orca = new FakeOrca([...history(300), live("late")])
  const memories: BoardWorkerMemory = new Map()
  orca.tick()
  await orca.board(memories)
  const offline = () => ({ code: 1, stdout: "", stderr: "offline", timedOut: false }) as RunResult
  assert.equal(withRun(offline, () => workerRows("R", undefined, { remember: "all" })).ok, false)
  await assert.rejects(
    readBoardWorkerList("R", async () => Promise.reject(new Error("offline")), memories),
    /offline/,
  )
  now += REREAD_MS
  let calls = 0
  const cut = (argv: string[]) => (++calls > 1 ? offline() : orca.answer(argv))
  assert.equal(withRun(cut, () => workerRows("R", undefined, { remember: "all" })).ok, false)
})

test("기억이 오래됐거나 깨졌으면 끝까지 다시 읽는다", () => {
  const orca = new FakeOrca([...history(300), live("late")])
  orca.tick()
  now += REREAD_MS
  assert.equal(orca.tick().calls, 4)
  assert.equal(orca.tick().calls, 2)
  const folder = join(dir, "machine", "worker-lists")
  for (const name of readdirSync(folder)) writeFileSync(join(folder, name), "{")
  assert.equal(orca.tick().calls, 4)
})

test("주기마다 새 dispatch 가 생겨 기억을 고쳐 써도 정한 시간이 지나면 끝까지 다시 읽는다", () => {
  const orca = new FakeOrca(history(250))
  orca.tick()
  // 끝난 행의 바뀜이라 개수로도, 바뀔 수 있는 행의 조회로도 드러나지 않는다
  orca.rows[249].taskId = "moved"
  now += REREAD_MS / 2
  orca.rows.unshift(ended("new"))
  assert.equal(orca.tick().rows[250].taskId, "task-old-249")
  now += REREAD_MS / 2
  assert.equal(orca.tick().rows[250].taskId, "moved")
})

test("시계가 뒤로 가 기억의 시각이 앞날이면 믿지 않고 끝까지 다시 읽는다", () => {
  const orca = new FakeOrca(history(250))
  orca.tick()
  now -= 60 * 60 * 1000
  assert.equal(orca.tick().calls, 3)
})

test("기억을 쓰지 못해도 worker 목록은 그대로 낸다", () => {
  // 기억을 둘 폴더 자리에 파일이 있다
  mkdirSync(join(dir, "machine"), { recursive: true })
  writeFileSync(join(dir, "machine", "worker-lists"), "")
  const orca = new FakeOrca([...history(300), live("late")])
  for (let i = 0; i < 2; i++) assert.deepEqual(orca.tick().rows, orca.rows)
})

test("살아 있는 행의 키가 빠진 응답은 형식 실패로 알리고 고쳐지면 다시 정상으로 본다", () => {
  const orca = new FakeOrca([...history(300), { ...live("late"), resource: null }])
  assert.equal(orca.tick().shapeOk, false)
  assert.equal(orca.tick().shapeOk, false, "기억을 쓴 주기에도 알린다")
  assert.equal(orca.count(() => workerRows("R", undefined, { requireShape: true, remember: "live" })).value.ok, false)
  orca.rows[300] = live("late")
  const fixed = orca.tick()
  assert.equal(fixed.shapeOk, true)
  assert.deepEqual(fixed.rows, orca.rows)
})

test("remember 를 주지 않은 조회는 기억이 있어도 끝까지 읽는다", () => {
  const orca = new FakeOrca([...history(300), live("late")])
  orca.tick()
  assert.equal(orca.count(() => workerRows("R")).calls, 4)
})
