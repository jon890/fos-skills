// 머신 설정의 CPU 여유 기준(capacity.open_cpu, close_cpu), worker 증원 간격(capacity.grow_interval_sec),
// 저장소 사이 띄우기 차례(lib/machine/launch-turn.ts)를 임시 폴더와 주입한 시각으로 확인한다. 실제 맥 설정과 ~/.cache/orch 를 건드리지 않는다.
import assert from "node:assert/strict"
import { mkdirSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { afterEach, beforeEach } from "node:test"
import { test } from "../../../tests/helpers/lock-test.ts"
import { machineProblems } from "../../core/machine-config.ts"
import { machineConfigLines } from "../../doctor/orch-doctor.ts"
import { admitLaunch, editLaunchWaits, launchWaits, type LaunchRequest } from "../launch/launch-queue.ts"
import { earlierWaiter, publishWaiting, TURN_STALE_MS } from "./launch-turn.ts"
import { slotMax, workerMax } from "./machine-config.ts"
import { reserveWorker, thresholds } from "./machine-capacity.ts"

let root: string
let config: string
let old: NodeJS.ProcessEnv
let now: number

beforeEach(() => {
  old = { ...process.env }
  root = realpathSync(mkdtempSync(join(tmpdir(), "cpu-config-")))
  config = join(root, "machine.json")
  process.env.ORCH_MACHINE_DIR = join(root, "machine")
  process.env.ORCH_MACHINE_CONFIG = config
  process.env.ORCH_CAPACITY_FORCE = "open"
  delete process.env.ORCH_CAPACITY_OPEN_CPU
  delete process.env.ORCH_CAPACITY_CLOSE_CPU
  delete process.env.ORCH_DIR
  now = Date.now()
})

afterEach(() => {
  for (const key of Object.keys(process.env)) if (!(key in old)) delete process.env[key]
  Object.assign(process.env, old)
  rmSync(root, { force: true, recursive: true })
})

const write = (capacity: Record<string, unknown>) => writeFileSync(config, JSON.stringify({ capacity }))

// 틀린 머신 설정 경고(stderr)를 모아 돌려준다
function captureStderr<T>(run: () => T): { value: T; text: string } {
  const original = process.stderr.write
  let text = ""
  process.stderr.write = ((chunk: string | Uint8Array) => {
    text += String(chunk)
    return true
  }) as typeof process.stderr.write
  try {
    return { value: run(), text }
  } finally {
    process.stderr.write = original
  }
}

test("설정이 없으면 CPU 기준은 열림 30, 닫힘 15 상수다", () => {
  const limits = thresholds()
  assert.deepEqual([limits.openCpu, limits.closeCpu], [30, 15])
})

test("설정에 capacity.open_cpu 와 close_cpu 가 있으면 그 값을 쓴다", () => {
  write({ open_cpu: 20, close_cpu: 10 })
  const limits = thresholds()
  assert.deepEqual([limits.openCpu, limits.closeCpu], [20, 10])
})

test("한쪽만 설정하면 다른 쪽은 상수다", () => {
  write({ close_cpu: 5 })
  assert.deepEqual([thresholds().openCpu, thresholds().closeCpu], [30, 5])
})

test("환경 변수가 머신 설정보다 앞선다", () => {
  write({ open_cpu: 20, close_cpu: 10 })
  process.env.ORCH_CAPACITY_OPEN_CPU = "60"
  process.env.ORCH_CAPACITY_CLOSE_CPU = "40"
  const limits = thresholds()
  assert.deepEqual([limits.openCpu, limits.closeCpu], [60, 40])
})

test("닫힘이 열림 이상이면 설정 오류로 알리고 설정 값 대신 상수를 쓴다", () => {
  write({ open_cpu: 20, close_cpu: 20 })
  const { value, text } = captureStderr(() => thresholds())
  assert.deepEqual([value.openCpu, value.closeCpu], [30, 15])
  assert.match(text, /^INVALID-CONFIG .*닫힘 기준\(20\)은 열림 기준\(20\)보다 작아야 한다/)
  assert.equal(captureStderr(() => thresholds()).text, "", "같은 오류는 다시 알리지 않는다")
})

test("CPU 기준이 짝 규칙을 어겨도 worker 띄우기와 검사 자리 수는 상한 설정을 계속 읽는다", async () => {
  write({ open_cpu: 20, close_cpu: 20, worker_max: 1, slot_max: 2 })
  assert.equal(slotMax(), 2)
  assert.equal(workerMax(), 1)
  const full = await reserve([row("old")])
  assert.match((full as { reason: string }).reason, /상한 1\/1/)
  const free = await reserve([])
  assert.ok("lease" in free && free.lease, JSON.stringify(free))
  free.lease.finish()
})

test("열림만 설정해도 기본 닫힘(15) 이하로 내리면 오류다", () => {
  assert.match(machineProblems({ capacity: { open_cpu: 10 } }).join("\n"), /닫힘 기준\(15\)은 열림 기준\(10\)보다 작아야 한다/)
  assert.deepEqual(machineProblems({ capacity: { open_cpu: 20, close_cpu: 10 } }), [])
})

test("CPU 기준은 0 이상 100 이하의 수만 받는다", () => {
  assert.match(machineProblems({ capacity: { open_cpu: 101 } }).join("\n"), /open_cpu: 0 이상 100 이하의 수/)
  assert.match(machineProblems({ capacity: { close_cpu: -1 } }).join("\n"), /close_cpu: 0 이상 100 이하의 수/)
  assert.match(machineProblems({ capacity: { close_cpu: "5" } }).join("\n"), /close_cpu: 0 이상 100 이하의 수/)
  assert.deepEqual(machineProblems({ capacity: { close_cpu: 0, open_cpu: 100 } }), [])
  assert.match(machineProblems({ capacity: { grow_interval_sec: 0 } }).join("\n"), /grow_interval_sec: 양의 정수/)
})

test("orch doctor 는 머신 설정의 문제를 INVALID-CONFIG <파일 경로> <이유> 로 낸다", () => {
  assert.deepEqual(machineConfigLines(config), [])
  write({ open_cpu: 10, close_cpu: 10 })
  const lines = machineConfigLines(config)
  assert.equal(lines.length, 1)
  assert.match(lines[0], new RegExp(`^INVALID-CONFIG ${config.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")} capacity\\.close_cpu: `))
  writeFileSync(config, "{")
  assert.match(machineConfigLines(config)[0], /^INVALID-CONFIG /)
})

const row = (id: string) => ({ dispatchId: id, workerState: "ready", dispatchStatus: "dispatched", agentTerminalHandle: `term_${id}` })
const reserve = (rows = [row("old")], extra: Parameters<typeof reserveWorker>[0] = {}) => reserveWorker({ now: () => now, workers: async () => rows, ...extra })

test("증원 간격은 capacity.grow_interval_sec 를 읽고, 없으면 2분이다", async () => {
  write({ grow_interval_sec: 30 })
  const first = await reserve()
  assert.ok("lease" in first && first.lease)
  first.lease.starting()
  first.lease.identify("started")
  first.lease.finish()
  const rows = [row("old"), row("started")]
  now += 29_999
  assert.match(((await reserve(rows)) as { reason: string }).reason, /30초를 기다린다/)
  now += 1
  const next = await reserve(rows)
  assert.ok("lease" in next && next.lease, JSON.stringify(next))
  next.lease.finish()
})

test("간격 설정이 없으면 2분 전에는 늘리지 않는다", async () => {
  const first = await reserve()
  assert.ok("lease" in first && first.lease)
  first.lease.starting()
  first.lease.identify("started")
  first.lease.finish()
  now += 119_999
  assert.match(((await reserve([row("old"), row("started")])) as { reason: string }).reason, /2분을 기다린다/)
})

test("시계를 되돌려 앞날로 남은 끝난 띄우기는 worker 자리를 계속 차지하지 않는다", async () => {
  write({ worker_max: 1 })
  const real = now
  now = real + 5 * 60 * 60_000
  const lost = await reserve([])
  assert.ok("lease" in lost && lost.lease, JSON.stringify(lost))
  lost.lease.starting()
  lost.lease.finish()
  now = real
  const next = await reserve([])
  assert.ok("lease" in next && next.lease, JSON.stringify(next))
  next.lease.finish()
})

test("다른 저장소에서 먼저 등록한 요청이 있으면 나중에 등록한 요청은 양보한다", async () => {
  publishWaiting("/repo/a", { id: "a1", registeredAt: now - 10_000 }, now)
  const later = await reserve([], { turn: { repo: "/repo/b", registeredAt: now - 5_000 } })
  assert.match((later as { reason: string }).reason, /먼저 등록한 띄우기 요청/)
  const earlier = await reserve([], { turn: { repo: "/repo/a", registeredAt: now - 10_000 } })
  assert.ok("lease" in earlier && earlier.lease, JSON.stringify(earlier))
  earlier.lease.finish()
})

test("차례 등록부는 같은 저장소와 낡은 항목을 무시하고 시각이 같으면 저장소 경로 순이다", () => {
  publishWaiting("/repo/a", { id: "a1", registeredAt: now - 100 }, now)
  assert.equal(earlierWaiter({ repo: "/repo/a", registeredAt: now }, now), null)
  publishWaiting("/repo/a", { id: "a1", registeredAt: now, lastTry: { at: now, reason: "맥 전체 worker 상한 3/3", cause: "max" } }, now)
  assert.equal(earlierWaiter({ repo: "/repo/b", registeredAt: now + 1 }, now + TURN_STALE_MS)?.repo, "/repo/a")
  assert.equal(earlierWaiter({ repo: "/repo/b", registeredAt: now + 1 }, now + TURN_STALE_MS + 1), null, "그 저장소의 루프가 죽었으면 기다리지 않는다")
  assert.equal(earlierWaiter({ repo: "/repo/b", registeredAt: now }, now)?.repo, "/repo/a")
  assert.equal(earlierWaiter({ repo: "/repo/0", registeredAt: now }, now), null)
  publishWaiting("/repo/a", null)
  assert.equal(earlierWaiter({ repo: "/repo/b", registeredAt: now + 1 }, now), null)
})

test("두 저장소가 기다리면 먼저 등록한 저장소의 요청이 먼저 뜨고, 뜬 뒤에는 다음 요청이 차례를 받는다", async () => {
  const repoA = join(root, "a")
  const repoB = join(root, "b")
  mkdirSync(repoA)
  mkdirSync(repoB)
  const request = (repo: string, name: string): LaunchRequest => ({ command: "launch", spec: join(repo, `${name}.md`), args: ["--spec", `${name}.md`], cwd: repo })
  process.env.ORCH_CAPACITY_FORCE = "memory"
  const a = await admitLaunch(repoA, request(repoA, "a1"))
  await new Promise((resolve) => setTimeout(resolve, 5))
  const b = await admitLaunch(repoB, request(repoB, "b1"))
  assert.ok("id" in a && "id" in b)
  process.env.ORCH_CAPACITY_FORCE = "open"
  const registeredA = launchWaits(repoA)[0].registeredAt
  assert.ok(launchWaits(repoB)[0].registeredAt > registeredA)

  // 나중에 등록한 B 가 먼저 틱을 돌아도 양보한다
  process.env.ORCH_LAUNCH_WAIT_ID = b.id
  const blocked = await admitLaunch(repoB, request(repoB, "b1"), (deps) => reserve([], deps))
  assert.ok("reason" in blocked && /먼저 등록한 띄우기 요청/.test(blocked.reason), JSON.stringify(blocked))

  // A 는 바로 뜬다
  process.env.ORCH_LAUNCH_WAIT_ID = a.id
  const admitted = await admitLaunch(repoA, request(repoA, "a1"), (deps) => reserve([], deps))
  assert.ok("lease" in admitted && admitted.lease, JSON.stringify(admitted))
  admitted.lease.finish()
  // A 의 요청이 선점되어 등록부에서 빠지면 B 의 차례다
  await editLaunchWaits(repoA, (rows) => {
    rows.splice(0, 1)
  })
  assert.equal(earlierWaiter({ repo: repoB, registeredAt: launchWaits(repoB)[0].registeredAt }, Date.now()), null)
})
