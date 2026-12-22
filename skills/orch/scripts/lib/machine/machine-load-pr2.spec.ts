import assert from "node:assert/strict"
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { afterEach, beforeEach } from "node:test"
import { test } from "../../../tests/helpers/lock-test.ts"
import { reserveWorker, type WorkerLease } from "./machine-capacity.ts"
import { LookupError } from "../cleanup/ownership.ts"
import type { terminalFacts } from "../coordinator/main-coordinator.ts"

let root: string
let old: NodeJS.ProcessEnv
let now: number

beforeEach(() => {
  old = { ...process.env }
  root = mkdtempSync(join(tmpdir(), "worker-capacity-"))
  process.env.ORCH_MACHINE_DIR = root
  process.env.ORCH_MACHINE_CONFIG = join(root, "machine.json")
  process.env.ORCH_CAPACITY_FORCE = "open"
  now = 1_000_000
})

afterEach(() => {
  for (const key of Object.keys(process.env)) if (!(key in old)) delete process.env[key]
  Object.assign(process.env, old)
  rmSync(root, { force: true, recursive: true })
})

const row = (id: string, workerState = "ready", dispatchStatus = "dispatched") => ({
  dispatchId: id,
  workerState,
  dispatchStatus,
  agentTerminalHandle: `term_${id}`,
})

const check = (rows: ReturnType<typeof row>[] = []) => reserveWorker({ now: () => now, workers: async () => rows })

async function take(result = check()): Promise<WorkerLease> {
  const got = await result
  assert.ok("lease" in got, JSON.stringify(got))
  assert.ok(got.lease)
  return got.lease
}

test("닫힘과 전체 worker 조회 실패 때 자리를 주지 않는다", async () => {
  process.env.ORCH_CAPACITY_FORCE = "memory"
  assert.match(((await check()) as { reason: string }).reason, /메모리/)
  process.env.ORCH_CAPACITY_FORCE = "open"
  const failure = await reserveWorker({
    workers: async () => {
      throw new LookupError("Run 조회 실패")
    },
  })
  assert.deepEqual(failure, { reason: "Run 조회 실패", cause: "other" })
})

test("살아 있는 worker와 목록에 나타나기 전 시작 예약을 합쳐 머신 상한을 지킨다", async () => {
  writeFileSync(process.env.ORCH_MACHINE_CONFIG!, JSON.stringify({ capacity: { worker_max: 3 } }))
  const existing = [row("idle"), row("person", "blocked", "running"), row("finished", "succeeded", "completed")]
  const first = await take(check(existing))
  first.starting()
  first.identify("started")
  first.finish()
  assert.match(((await check(existing)) as { reason: string }).reason, /상한 3\/3/)
  assert.match(((await check([...existing, row("started")])) as { reason: string }).reason, /상한 3\/3/)
})

test("동시 요청 중 하나만 늘리고 2분 전 빈 자리는 이어받는다", async () => {
  const existing = [row("old")]
  const results = await Promise.all(Array.from({ length: 15 }, () => check(existing)))
  const leases = results.flatMap((result) => ("lease" in result ? [result.lease] : []))
  assert.equal(leases.length, 1)
  leases[0].starting()
  leases[0].identify("started")
  leases[0].finish()
  now += 119_999
  assert.match(((await check([...existing, row("started")])) as { reason: string }).reason, /2분/)
  const fill = await take(check([row("started")]))
  fill.starting()
  fill.identify("replacement")
  fill.finish()
  now++
  const after = await take(check([row("started"), row("replacement")]))
  after.finish()
})

test("Orca 가 시작을 확실히 거절하면 자리를 돌려주고 직전 성공의 증원 간격만 적용한다", async () => {
  const previous = await take()
  previous.starting()
  previous.identify("old")
  previous.finish()
  now += 120_000
  const existing = [row("old")]
  const refused = await take(check(existing))
  refused.starting()
  now += 1
  assert.match(((await check(existing)) as { reason: string }).reason, /2분/)
  refused.cancel()
  refused.finish()
  const next = await take(check(existing))
  next.finish()
})

test("연결되지 않은 재개 터미널은 2분이 지나도 자리를 쓰고 닫히면 바로 반납한다", async () => {
  writeFileSync(process.env.ORCH_MACHINE_CONFIG!, JSON.stringify({ capacity: { worker_max: 1 } }))
  const resumed = await take()
  resumed.starting()
  resumed.retainTerminal("term_fresh")
  resumed.finish()
  now += 120_001
  const open = () => new Map([["term_fresh", { handle: "term_fresh", agent: true, connected: true }]])
  const reserve = (terminals: typeof terminalFacts, reuseTerminal?: string) => reserveWorker({ now: () => now, workers: async () => [], terminals, reuseTerminal })
  assert.match(((await reserve(() => "터미널 조회 실패")) as { reason: string }).reason, /상한 1\/1/)
  assert.match(((await reserve(open)) as { reason: string }).reason, /상한 1\/1/)
  assert.deepEqual(await reserve(open, "term_fresh"), { lease: null }, "상한에 찬 상태에서도 같은 터미널은 기존 자리를 써서 연결한다")
  const next = await take(reserve(() => new Map()))
  next.finish()
})

test("Orca 가 살아 있다고 확인한 로컬 에이전트의 상태를 우선한다", async () => {
  writeFileSync(process.env.ORCH_MACHINE_CONFIG!, JSON.stringify({ capacity: { worker_max: 1 } }))
  const aliveAfterDone = { ...row("idle", "succeeded", "completed"), projection: { liveness: { verdict: "live" } } }
  assert.match(((await check([aliveAfterDone])) as { reason: string }).reason, /상한 1\/1/)
  const stopped = { ...row("stopped"), projection: { liveness: { verdict: "exited" } } }
  const remote = { ...row("remote"), projection: { host: { kind: "remote" }, liveness: { verdict: "live" } } }
  const local = await take(check([stopped, remote]))
  local.finish()
})

test("프로세스가 사라진 시작 예약은 2분 뒤 회수한다", async () => {
  writeFileSync(process.env.ORCH_MACHINE_CONFIG!, JSON.stringify({ capacity: { worker_max: 1 } }))
  const dir = join(root, "worker-launch")
  mkdirSync(dir)
  writeFileSync(
    join(dir, "start-lost.json"),
    JSON.stringify({
      pid: process.pid,
      identity: "같은 PID 를 쓴 앞 실행",
      at: now,
      growth: true,
      startedAt: now,
      dispatch: null,
    }),
  )
  assert.match(((await check()) as { reason: string }).reason, /상한 1\/1/)
  now += 120_000
  const next = await take()
  next.finish()
})

test("이미 집계한 로컬 터미널에 후속 작업을 붙일 때는 자리를 새로 쓰지 않는다", async () => {
  writeFileSync(process.env.ORCH_MACHINE_CONFIG!, JSON.stringify({ capacity: { worker_max: 1 } }))
  const workers = async () => [row("old")]
  process.env.ORCH_CAPACITY_FORCE = "memory"
  assert.deepEqual(await reserveWorker({ workers, reuseTerminal: "term_old" }), { lease: null })
  assert.match(((await reserveWorker({ workers, reuseTerminal: "term_other" })) as { reason: string }).reason, /메모리/)
  process.env.ORCH_CAPACITY_FORCE = "open"
  assert.match(((await reserveWorker({ workers, reuseTerminal: "term_other" })) as { reason: string }).reason, /상한 1\/1/)
})

test("기존 worker 가 닫힌 뒤에도 교체 예약이 같은 자리를 지킨다", async () => {
  writeFileSync(process.env.ORCH_MACHINE_CONFIG!, JSON.stringify({ capacity: { worker_max: 1 } }))
  const before = [row("old")]
  const replacement = await reserveWorker({ workers: async () => before, replaceTerminal: "term_old", now: () => now })
  assert.ok("lease" in replacement && replacement.lease && replacement.replacing)
  const duplicate = await reserveWorker({ workers: async () => before, replaceTerminal: "term_old", now: () => now })
  assert.deepEqual(duplicate, { reason: "같은 터미널을 다시 띄우는 중이다", cause: "other" })
  assert.match(((await check([])) as { reason: string }).reason, /상한 1\/1/)
  replacement.lease.starting()
  replacement.lease.identify("new")
  replacement.lease.finish()
  assert.match(((await check([row("new")])) as { reason: string }).reason, /상한 1\/1/)
  const vacant = await take()
  vacant.finish()
})
