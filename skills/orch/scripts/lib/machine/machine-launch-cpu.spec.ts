// worker 띄우기가 CPU 여유를 기다리지 않고 메모리, 상한, 간격, 차례만 지키는지 확인한다(스펙 machine-load DECISION39).
// 임시 폴더와 가짜 측정값만 쓴다. 실제 대기열과 맥 설정을 건드리지 않는다.
import assert from "node:assert/strict"
import { mkdirSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { afterEach, beforeEach } from "node:test"
import { test } from "../../../tests/helpers/lock-test.ts"
import { machineProblems } from "../../core/machine-config.ts"
import { retryLaunchWaits } from "../../loop/steps/launch-queue.ts"
import { LookupError } from "../cleanup/ownership.ts"
import { admitLaunch, launchWaits, type LaunchRequest, type LaunchWait } from "../launch/launch-queue.ts"
import { publishWaiting } from "./launch-turn.ts"
import { launchBlock, observe, reserveWorker, shortResource, thresholds, type Observed } from "./machine-capacity.ts"

let root: string
let repo: string
let config: string
let old: NodeJS.ProcessEnv
let now: number

beforeEach(() => {
  old = { ...process.env }
  root = realpathSync(mkdtempSync(join(tmpdir(), "launch-cpu-")))
  repo = join(root, "repo")
  config = join(root, "machine.json")
  mkdirSync(repo)
  process.env.ORCH_MACHINE_DIR = join(root, "machine")
  process.env.ORCH_MACHINE_CONFIG = config
  process.env.ORCH_CAPACITY_FORCE = "cpu"
  process.env.GIT_CEILING_DIRECTORIES = root
  for (const key of ["ORCH_DIR", "ORCH_CAPACITY_OPEN_CPU", "ORCH_CAPACITY_CLOSE_CPU", "ORCH_CAPACITY_MEM"]) delete process.env[key]
  now = Date.now()
})

afterEach(() => {
  for (const key of Object.keys(process.env)) if (!(key in old)) delete process.env[key]
  Object.assign(process.env, old)
  rmSync(root, { force: true, recursive: true })
})

const write = (capacity: Record<string, unknown>) => writeFileSync(config, JSON.stringify({ capacity }))
const row = (id: string) => ({ dispatchId: id, workerState: "ready", dispatchStatus: "dispatched", agentTerminalHandle: `term_${id}` })
const reserve = (rows: ReturnType<typeof row>[] = [], extra: Parameters<typeof reserveWorker>[0] = {}) => reserveWorker({ now: () => now, workers: async () => rows, ...extra })
const measured = (cpuIdlePct: number, memFreePct: number): Observed => {
  const memory = memFreePct < 35
  const open = !memory && cpuIdlePct >= 30
  return { open, reason: open ? null : memory ? "memory" : "cpu", cpuIdlePct, memFreePct, load1: 0, windowSec: 60 }
}
const request = (name: string, command: LaunchRequest["command"] = "launch"): LaunchRequest => ({
  command,
  spec: command === "launch" ? join(repo, `${name}.md`) : null,
  args: command === "launch" ? ["--spec", `${name}.md`] : ["--dispatch", name],
  cwd: repo,
  ...(command === "resume" ? { resumeDispatch: name } : {}),
})

async function took(result: ReturnType<typeof reserveWorker>): Promise<void> {
  const got = await result
  assert.ok("lease" in got && got.lease, JSON.stringify(got))
  got.lease.finish()
}

async function waits(result: ReturnType<typeof reserveWorker>, cause: string, reason: RegExp): Promise<void> {
  const got = await result
  assert.ok("reason" in got, JSON.stringify(got))
  assert.equal(got.cause, cause)
  assert.match(got.reason, reason)
}

test("CPU 여유가 0% 여도 메모리가 넉넉하면 띄우기를 막지 않고, 메모리가 모자라면 CPU 와 관계없이 막는다", () => {
  assert.equal(launchBlock(measured(0, 35)), null)
  assert.equal(launchBlock(measured(90, 34)), "메모리 여유를 기다린다(free 34%, 기준 35%)")
  assert.equal(launchBlock(measured(0, 10)), "메모리 여유를 기다린다(free 10%, 기준 35%)", "둘 다 모자라면 메모리만 이유로 적는다")
})

test("실제로 재서 CPU 로 닫힌 맥에서도 새 worker 가 자리를 받는다", async () => {
  delete process.env.ORCH_CAPACITY_FORCE
  let busy = 0
  let clock = now
  let last: Observed | undefined
  const busyMac = async () => {
    last = await observe(now, {
      cpuTimes: () => ({ busy: (busy += 100), idle: 0 }),
      memory: () => 80,
      boot: () => 1,
      load: () => 50,
      sleep: async () => {
        clock += 5000
      },
      clock: () => clock,
    })
    return last
  }
  await took(reserve([row("old")], { observe: busyMac }))
  assert.deepEqual([last?.open, last?.reason, last?.cpuIdlePct], [false, "cpu", 0], "검사 대기열이 보는 맥 상태는 그대로 닫힘이다")
})

test("CPU 로 닫힌 상태에서 새 띄우기와 이어 띄우기가 대기 목록에 서지 않고 자리를 받는다", async () => {
  for (const command of ["launch", "resume"] as const) {
    const got = await admitLaunch(repo, request(`now-${command}`, command), (deps) => reserve([], deps))
    assert.ok("lease" in got && got.lease, JSON.stringify(got))
    got.lease.finish()
  }
  assert.deepEqual(launchWaits(repo), [])
})

test("CPU 로 닫힌 상태에서 한도로 멈춘 worker 의 자리를 이어받아 다시 띄운다", async () => {
  write({ worker_max: 1 })
  const got = await reserve([row("old")], { replaceTerminal: "term_old" })
  assert.ok("lease" in got && got.lease && got.replacing, JSON.stringify(got))
  got.lease.finish()
})

test("메모리로 기다리던 새 띄우기와 이어 띄우기를 CPU 로 닫힌 틱에 루프가 다시 띄운다", async () => {
  process.env.ORCH_CAPACITY_FORCE = "memory"
  const first = await admitLaunch(repo, request("a"))
  const second = await admitLaunch(repo, request("ctx_b", "resume"))
  assert.ok("id" in first && "id" in second)
  assert.match(first.reason, /^메모리 여유를 기다린다/)
  assert.doesNotMatch(first.reason, /CPU/)
  const calls: string[] = []
  const deps = {
    now: () => now,
    sleep: async () => {},
    notify: () => ({ ok: true as const, id: "sent" }),
    replay: async (entry: LaunchWait) => {
      calls.push(entry.id)
      return { code: 0, stdout: `LAUNCHED ctx_${entry.id} /worktree`, stderr: "", timedOut: false }
    },
  }
  await retryLaunchWaits(repo, "run_a", { ...deps, observe: async () => measured(3, 10) })
  assert.deepEqual(calls, [], "CPU 와 메모리가 함께 모자라면 기다린다")
  assert.equal(launchWaits(repo)[0].lastTry?.reason, "메모리 여유를 기다린다(free 10%, 기준 35%)")
  process.env.ORCH_CAPACITY_FORCE = "cpu"
  await retryLaunchWaits(repo, "run_a", deps)
  assert.deepEqual(calls, [first.id, second.id])
  assert.deepEqual(launchWaits(repo), [])
})

test("CPU 를 보지 않아도 메모리 부족, worker 상한, 다른 저장소의 이른 요청으로는 기다린다", async () => {
  await waits(reserve([], { observe: async () => measured(90, 10) }), "closed", /^메모리 여유를 기다린다/)
  await waits(reserve([], { observe: async () => measured(3, 10) }), "closed", /^메모리 여유를 기다린다/)
  write({ worker_max: 1 })
  await waits(reserve([row("old")]), "max", /상한 1\/1/)
  publishWaiting("/repo/a", { id: "a1", registeredAt: now - 10_000 }, now)
  await waits(reserve([], { turn: { repo: "/repo/b", registeredAt: now } }), "turn", /먼저 등록한 띄우기 요청/)
})

test("CPU 를 보지 않아도 worker 를 하나 늘린 뒤 2분 동안은 더 늘리지 않는다", async () => {
  const first = await reserve([row("old")])
  assert.ok("lease" in first && first.lease)
  first.lease.starting()
  first.lease.identify("started")
  first.lease.finish()
  const rows = [row("old"), row("started")]
  now += 119_999
  await waits(reserve(rows), "cooling", /2분을 기다린다/)
  now += 1
  await took(reserve(rows))
})

test("머신 설정 capacity.launch_cpu 가 있으면 그 여유가 생길 때까지 새 띄우기와 루프의 다시 띄우기가 기다린다", async () => {
  write({ launch_cpu: 20 })
  await waits(reserve([], { observe: async () => measured(19, 50) }), "closed", /capacity\.launch_cpu .*여유 19%, 기준 20%/)
  await took(reserve([], { observe: async () => measured(20, 50) }))
  const queued = await admitLaunch(repo, request("a"))
  assert.ok("id" in queued)
  await retryLaunchWaits(repo, "run_a", { replay: async () => assert.fail("CPU 여유가 모자라면 띄우기를 시도하지 않는다") })
  assert.equal(launchWaits(repo)[0].lastTry?.cause, "closed")
})

test("capacity.launch_cpu 는 0 이상 100 이하의 수만 받고 검사 대기열의 CPU 기준을 바꾸지 않는다", () => {
  for (const value of [-1, 101, "20", null, true]) assert.match(machineProblems({ capacity: { launch_cpu: value } }).join("\n"), /capacity\.launch_cpu: 0 이상 100 이하의 수/)
  for (const value of [0, 12.5, 100]) assert.deepEqual(machineProblems({ capacity: { launch_cpu: value } }), [])
  write({ launch_cpu: 5 })
  assert.deepEqual(thresholds(), { openCpu: 30, closeCpu: 15, mem: 35 })
})

test("모자란 자원은 메모리와 worker 상한만 내고, CPU 와 띄우기 간격과 조회 실패는 내지 않는다", async () => {
  write({ worker_max: 1, slot_max: 1 })
  const short = (observed: Observed, workers: NonNullable<Parameters<typeof shortResource>[0]>["workers"]) => shortResource({ now: () => now, observe: async () => observed, workers })
  const full = async () => [row("one")]
  assert.equal(await short(measured(50, 10), async () => []), "memory")
  assert.equal(await short(measured(50, 50), full), "workers")
  assert.equal(await short(measured(50, 50), async () => []), null)
  write({ worker_max: 1, slot_max: 1, launch_cpu: 20 })
  assert.equal(await short(measured(10, 50), full), "workers", "CPU 가 바빠도 상한을 가리지 않는다")
  assert.equal(await short(measured(10, 50), async () => []), null, "CPU 만 모자라다")
  write({ worker_max: 3, slot_max: 1 })
  const first = await reserve([row("one")])
  assert.ok("lease" in first && first.lease)
  first.lease.starting()
  first.lease.identify("two")
  first.lease.finish()
  assert.equal(await short(measured(50, 50), async () => [row("one"), row("two")]), null, "띄우기 간격만 남았다")
  assert.equal(
    await short(measured(50, 50), async () => {
      throw new LookupError("Orca 목록을 읽지 못했다")
    }),
    null,
  )
})
