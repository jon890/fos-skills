// 맥 상태 판단(lib/machine/machine-capacity.ts)을 주입한 표본으로 확인한다. 실제 맥 상태와 ~/.cache/orch 를 건드리지 않는다.
import assert from "node:assert/strict"
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { afterEach, beforeEach, describe, test } from "node:test"
import { memoryLock } from "../../../tests/helpers/heavy-slot-world.ts"
import { test as lockTest } from "../../../tests/helpers/lock-test.ts"
import type { terminalFacts } from "../coordinator/main-coordinator.ts"
import { withLocker } from "../flock.ts"
import { cpuIdlePct, decide, describe as describeState, launchBlock, observe, reserveWorker } from "./machine-capacity.ts"
import type { State } from "./capacity-state.schema.ts"

const T0 = 1_800_000_000_000
const open = (at = T0): State => ({ open: true, changedAt: at, reason: null, lastSampleAt: at })
const closed = (at = T0): State => ({ open: false, changedAt: at, reason: "cpu", lastSampleAt: at })
const input = (cpu: number, mem: number, windowSec = 60, lastSampleAgeSec = 5) => ({ cpuIdlePct: cpu, memFreePct: mem, windowSec, lastSampleAgeSec })
const LIMITS = { openCpu: 30, closeCpu: 15, mem: 35 }

describe("decide", () => {
  test("닫힘에서는 60초 창에서 CPU 30% 이상, 메모리 35% 이상일 때만 열린다", () => {
    assert.equal(decide(closed(), input(40, 50), T0, LIMITS).open, true)
    assert.equal(decide(closed(), input(40, 50, 30), T0, LIMITS).open, false, "짧은 창으로는 열지 않는다")
    assert.equal(decide(closed(), input(25, 50), T0, LIMITS).open, false)
    assert.equal(decide(closed(), input(40, 30), T0, LIMITS).reason, "memory")
  })
  test("열림은 CPU 15% 와 30% 사이에서 유지되고, 15% 아래나 메모리 35% 아래면 닫힌다", () => {
    assert.equal(decide(open(), input(20, 50), T0, LIMITS).open, true)
    const cpu = decide(open(), input(10, 50), T0, LIMITS)
    assert.deepEqual([cpu.open, cpu.reason], [false, "cpu"])
    const mem = decide(open(), input(60, 30), T0, LIMITS)
    assert.deepEqual([mem.open, mem.reason], [false, "memory"])
  })
  test("CPU 와 메모리가 둘 다 모자라면 까닭은 memory 다", () => {
    assert.equal(decide(open(), input(5, 20), T0, LIMITS).reason, "memory")
    assert.equal(decide(closed(), input(5, 20), T0, LIMITS).reason, "memory")
  })
  test("닫힘은 CPU 15% 와 30% 사이에서 유지된다", () => {
    const next = decide(closed(), input(20, 50), T0, LIMITS)
    assert.deepEqual([next.open, next.reason], [false, "cpu"])
  })
  test("짧은 측정이면 창이 60초보다 짧아도 열리지만 기준값은 같다", () => {
    assert.equal(decide(closed(), { ...input(40, 50, 10), shortCheck: true }, T0, LIMITS).open, true)
    assert.equal(decide(closed(), { ...input(25, 50, 10), shortCheck: true }, T0, LIMITS).open, false)
    assert.equal(decide(open(), { ...input(10, 50, 10), shortCheck: true }, T0, LIMITS).open, false, "닫힘 판단에는 영향이 없다")
  })
  test("직전 상태가 없거나 마지막 표본이 2분보다 오래된 열림은 닫힘에서 다시 판단한다", () => {
    assert.equal(decide(null, input(20, 50), T0, LIMITS).open, false)
    assert.equal(decide(open(), input(20, 50, 60, 180), T0, LIMITS).open, false)
    assert.equal(decide(open(), input(40, 50, 60, 180), T0, LIMITS).open, true)
  })
  test("메모리로 닫혔으면 CPU 만으로 본 상태를 cpuOpen 에 따로 적고, 열림과 닫힘이 같으면 적지 않는다", () => {
    const memory = decide(open(), input(60, 30), T0, LIMITS)
    assert.deepEqual([memory.open, memory.cpuOpen], [false, true])
    assert.equal(decide(memory, input(20, 30), T0, LIMITS).cpuOpen, true, "CPU 15% 와 30% 사이에서는 유지한다")
    const both = decide(memory, input(10, 30), T0, LIMITS)
    assert.equal("cpuOpen" in both, false)
    assert.equal("cpuOpen" in decide(both, input(20, 30), T0, LIMITS), false)
    assert.equal("cpuOpen" in decide(open(), input(60, 50), T0, LIMITS), false)
    assert.equal("cpuOpen" in decide(closed(), input(20, 50), T0, LIMITS), false)
  })
  test("상태가 바뀔 때만 changedAt 이 바뀐다", () => {
    assert.equal(decide(open(T0 - 5000), input(20, 50), T0, LIMITS).changedAt, T0 - 5000)
    assert.equal(decide(open(T0 - 5000), input(5, 50), T0, LIMITS).changedAt, T0)
  })
})

test("cpuIdlePct 는 누적 시간 차이의 노는 비율이다", () => {
  assert.equal(cpuIdlePct({ at: 0, boot: 1, busy: 100, idle: 100 }, { at: 1, boot: 1, busy: 175, idle: 125 }), 25)
  assert.equal(cpuIdlePct({ at: 0, boot: 1, busy: 100, idle: 100 }, { at: 1, boot: 1, busy: 100, idle: 100 }), 0)
})

describe("observe", () => {
  let dir: string
  let busy: number
  let idle: number
  let oldConfig: string | undefined
  let locks: ReturnType<typeof memoryLock>
  beforeEach(() => {
    dir = mkdtempSync(join(tmpdir(), "machine-capacity-"))
    locks = memoryLock()
    // 이 맥의 머신 설정(capacity.open_cpu 등)을 읽지 않고 기본 기준으로 판단한다
    oldConfig = process.env.ORCH_MACHINE_CONFIG
    process.env.ORCH_MACHINE_CONFIG = join(dir, "machine.json")
    busy = 0
    idle = 0
    clock = 0
  })
  afterEach(() => {
    if (oldConfig === undefined) delete process.env.ORCH_MACHINE_CONFIG
    else process.env.ORCH_MACHINE_CONFIG = oldConfig
    rmSync(dir, { recursive: true, force: true })
  })
  let clock: number
  const deps = (boot = 100, mem = 60) => ({
    dir,
    cpuTimes: () => ({ busy, idle }),
    memory: () => ({ freePct: mem }),
    boot: () => boot,
    load: () => 3,
    sleep: async (ms: number) => {
      clock += ms
    },
    clock: () => clock,
  })
  // 주입한 시계를 판단 시각에 맞추고 부른다. 짧은 측정의 대기가 이 시계를 5초씩 옮긴다
  const run = (at: number, d: Parameters<typeof observe>[1]) => {
    clock = at
    return withLocker(locks.lock, () => observe(at, d))
  }

  test("잠금을 놓을 때까지 표본을 기다리고 첫 측정이 실패해도 다음 측정은 진행한다", async () => {
    const file = join(dir, "lock")
    const release = locks.hold(file)
    const error = new Error("표본을 읽지 못했다")
    const first = run(T0, {
      ...deps(),
      cpuTimes: () => {
        throw error
      },
    })
    const failure = assert.rejects(first, error)
    const next = run(T0, deps())
    try {
      assert.equal(locks.waiters(file), 2)
    } finally {
      release()
    }
    await failure
    assert.equal((await next).shortCheck, true)
    assert.equal(locks.waiters(file), 0)
  })

  test("60초 넘게 한가하면 열리고, 판단마다 기록이 남는다", async () => {
    const first = await run(T0, deps())
    assert.deepEqual([first.open, first.cpuIdlePct, first.shortCheck], [false, 0, true], "첫 판단은 짧게 재고, 누적 시간이 그대로라 CPU 여유 0% 로 닫힌다")
    busy += 600
    idle += 400
    // 첫 판단의 짧은 측정이 T0+5초, T0+10초 표본을 남겼다. 60초 앞선 표본 가운데 가장 새 것은 T0+10초 표본이다
    const second = await run(T0 + 70_000, deps())
    assert.deepEqual([second.open, second.cpuIdlePct, second.windowSec], [true, 40, 60])
    const lines = readFileSync(join(dir, "log.jsonl"), "utf8").trim().split("\n")
    assert.equal(lines.length, 2)
    assert.equal(JSON.parse(lines[1]).load1, 3)
  })

  test("부팅 시각이 바뀐 표본은 버린다", async () => {
    await run(T0, deps(100))
    busy = 10
    idle = 90
    const after = await run(T0 + 61_000, deps(200))
    assert.deepEqual([after.windowSec, after.shortCheck], [10, true], "이전 부팅의 표본과 비교하지 않고 짧게 다시 잰다")
    assert.equal(after.open, false)
  })

  test("깨진 상태 파일은 지우고 닫힘에서 다시 시작한다", async () => {
    writeFileSync(join(dir, "state.json"), "{not json")
    const got = await run(T0, deps())
    assert.equal(got.open, false)
    assert.equal(JSON.parse(readFileSync(join(dir, "state.json"), "utf8")).open, false)
  })

  // 부를 때마다 누적 시간을 idlePct 비율로 100 만큼 늘린다. 부르는 간격과 관계없이 그 비율로 CPU 가 논 것처럼 보인다
  const steady = (idlePct: number) => () => {
    busy += 100 - idlePct
    idle += idlePct
    return { busy, idle }
  }

  test("5분 간격으로만 불러도 CPU 여유 80% 가 이어지면 열린다", async () => {
    const got = []
    for (let i = 0; i < 3; i++) got.push(await run(T0 + i * 300_000, { ...deps(), cpuTimes: steady(80) }))
    assert.deepEqual(
      got.map((o) => o.open),
      [true, true, true],
      "남은 표본이 없으면 짧게 두 번 재서 판단한다",
    )
    assert.equal(got[2].cpuIdlePct, 80)
    const last = JSON.parse(readFileSync(join(dir, "log.jsonl"), "utf8").trim().split("\n").at(-1) ?? "")
    assert.deepEqual([last.shortCheck, last.windowSec], [true, 10], "창 대신 짧은 측정을 썼다는 것이 기록에 남는다")
  })

  test("5분 간격으로만 불러도 CPU 여유 10% 면 닫힘을 유지한다", async () => {
    const got = []
    for (let i = 0; i < 3; i++) got.push(await run(T0 + i * 300_000, { ...deps(), cpuTimes: steady(10) }))
    assert.deepEqual(
      got.map((o) => [o.open, o.reason]),
      [
        [false, "cpu"],
        [false, "cpu"],
        [false, "cpu"],
      ],
    )
  })

  test("짧은 두 번의 측정 가운데 하나라도 여유가 모자라면 열지 않는다", async () => {
    let calls = 0
    const cpuTimes = () => {
      calls++
      // 첫 5초는 80% 놀고, 다음 5초는 10% 논다
      const pct = calls <= 2 ? 80 : 10
      busy += 100 - pct
      idle += pct
      return { busy, idle }
    }
    const got = await run(T0, { ...deps(), cpuTimes })
    assert.deepEqual([got.open, got.cpuIdlePct], [false, 10])
  })

  test("남은 표본이 있으면 짧은 측정 없이 60초 창을 기다린다", async () => {
    await run(T0, { ...deps(), cpuTimes: steady(80) })
    const got = await run(T0 + 30_000, { ...deps(), cpuTimes: steady(80) })
    assert.equal(got.windowSec, 30, "60초 앞선 표본이 없으면 가장 오래된 표본과 비교한다")
    const last = JSON.parse(readFileSync(join(dir, "log.jsonl"), "utf8").trim().split("\n").at(-1) ?? "")
    assert.equal(last.shortCheck, undefined)
  })

  test("시계를 되돌려 앞날로 남은 열림과 기록 정리 시각은 믿지 않는다", async () => {
    const day = 24 * 60 * 60_000
    writeFileSync(join(dir, "state.json"), JSON.stringify(open(T0 + 2 * day)))
    writeFileSync(join(dir, "log-pruned"), JSON.stringify(T0 + 2 * day))
    writeFileSync(join(dir, "log.jsonl"), `${JSON.stringify({ at: T0 - 2 * day, open: true })}\n`)
    const d = { ...deps(), cpuTimes: () => ({ busy: (busy += 80), idle: (idle += 20) }) }
    assert.equal((await run(T0, d)).open, false, "CPU 여유 20% 는 이어진 열림에서만 연다")
    assert.equal(readFileSync(join(dir, "log.jsonl"), "utf8").trim().split("\n").length, 1, "이틀 지난 줄이 남았다")
  })

  test("메모리를 읽지 못하면 메모리 free 0 으로 보아 닫힌다", async () => {
    await run(T0, { ...deps(), memory: () => null })
    busy += 100
    idle += 900
    const got = await run(T0 + 61_000, { ...deps(), memory: () => null })
    assert.deepEqual([got.open, got.reason, got.memFreePct], [false, "memory", 0])
  })
  test("메모리 여유가 계정 한도에서 나왔으면 그 한도를 파일과 이유 줄에 남기고, 한도가 없는 옛 파일도 그대로 읽는다", async () => {
    const limited = { ...deps(), memory: () => ({ freePct: 16, limitBytes: 10 * 1024 ** 3 }) }
    const got = await run(T0, limited)
    assert.equal(got.memLimitBytes, 10 * 1024 ** 3)
    assert.match(describeState(got), /메모리 free 16%\(이 계정의 한도 10\.0GB 기준\)$/)
    assert.equal(launchBlock(got), "메모리 여유를 기다린다(free 16%(이 계정의 한도 10.0GB 기준), 기준 35%)")
    assert.deepEqual(await run(clock + 1000, deps()), got, "3초 안에는 저장한 판단을 한도와 함께 다시 쓴다")
    const { memLimitBytes: _, ...old } = got
    writeFileSync(join(dir, "last.json"), JSON.stringify({ at: clock, observed: old }))
    assert.match(describeState(await run(clock + 1000, limited)), /메모리 free 16%$/)
  })
})

describe("터미널이 없는 옛 worker 기록", () => {
  let root: string
  let old: NodeJS.ProcessEnv
  beforeEach(() => {
    old = { ...process.env }
    root = mkdtempSync(join(tmpdir(), "stale-worker-"))
    process.env.ORCH_MACHINE_DIR = root
    process.env.ORCH_MACHINE_CONFIG = join(root, "machine.json")
    process.env.ORCH_CAPACITY_FORCE = "open"
  })
  afterEach(() => {
    for (const key of Object.keys(process.env)) if (!(key in old)) delete process.env[key]
    Object.assign(process.env, old)
    rmSync(root, { recursive: true, force: true })
  })

  const projection = {
    host: { kind: "local", id: "local" },
    stage: { worker: "unsupervised", dispatch: "dispatched" },
    outcome: "in_progress",
    liveness: { verdict: "unverifiable", reason: "missing_status" },
    evidence: { durable: true, liveStatus: "unavailable", lastObservedAt: null },
    resource: { state: "absent", reason: "unsupervised" },
  }
  const record = {
    dispatchId: "ctx_1",
    taskId: "task_1",
    runId: "run_1",
    workerState: "unsupervised",
    dispatchStatus: "dispatched",
    agentTerminalHandle: "term_1",
    terminalState: "retained",
    resource: null,
    projection,
  }
  const live = (id: string) => ({ dispatchId: id, workerState: "ready", dispatchStatus: "dispatched", agentTerminalHandle: `term_${id}` })
  const listed =
    (...handles: string[]): typeof terminalFacts =>
    () =>
      new Map(handles.map((handle) => [handle, { handle, agent: false, connected: false }]))
  // 상한을 1 로 두고 자리를 물어, 막혔으면 이유를 낸다
  const ask = async (rows: Record<string, unknown>[], terminals: typeof terminalFacts, max = 1) => {
    writeFileSync(process.env.ORCH_MACHINE_CONFIG!, JSON.stringify({ capacity: { worker_max: max } }))
    const got = await reserveWorker({ workers: async () => rows, terminals, probe: true })
    return "reason" in got ? got.reason : null
  }

  lockTest("터미널이 목록에 없는 옛 기록은 자리에 세지 않는다", async () => {
    assert.equal(await ask([record], listed()), null)
  })

  lockTest("터미널이 목록에 남아 있으면 연결이 끊겼어도 센다", async () => {
    assert.match((await ask([record], listed("term_1"))) ?? "", /상한 1\/1/)
    const withResource = { ...record, resource: { terminalHandle: "term_resource" } }
    assert.match((await ask([withResource], listed("term_resource"))) ?? "", /상한 1\/1/, "자원 쪽 handle 만 남아 있어도 센다")
  })

  lockTest("터미널 목록을 읽지 못하면 센다", async () => {
    assert.match((await ask([record], () => "터미널 조회 실패")) ?? "", /상한 1\/1/)
  })

  lockTest("관측한 적이 있으면 터미널이 없어도 센다", async () => {
    const observed = { ...record, projection: { ...projection, evidence: { ...projection.evidence, lastObservedAt: "2026-12-28T00:00:00Z" } } }
    assert.match((await ask([observed], listed())) ?? "", /상한 1\/1/)
  })

  lockTest("조건이 하나라도 다르면 터미널이 없어도 센다", async () => {
    const others = {
      "workerState 가 다르다": { ...record, workerState: "ready" },
      "stage 가 다르다": { ...record, projection: { ...projection, stage: { worker: "working" } } },
      "살아 있는지의 답이 다르다": { ...record, projection: { ...projection, liveness: { verdict: "live" } } },
      "관측 칸이 없다": { ...record, projection: { ...projection, evidence: {} } },
      "자원이 있다": { ...record, projection: { ...projection, resource: { state: "present" } } },
      "터미널 handle 이 없다": { ...record, agentTerminalHandle: null },
    }
    for (const [name, row] of Object.entries(others)) assert.match((await ask([row], listed())) ?? "", /상한 1\/1/, name)
  })

  lockTest("옛 기록이 섞여 있어도 살아 있는 worker 의 수는 전과 같다", async () => {
    const rows = [record, live("a"), live("b")]
    assert.match((await ask(rows, listed(), 2)) ?? "", /상한 2\/2/)
    assert.equal(await ask(rows, listed(), 3), null)
  })

  lockTest("옛 기록 모양의 행이 없으면 터미널 목록을 읽지 않는다", async () => {
    let reads = 0
    const terminals = () => (reads++, new Map())
    await ask([live("a")], terminals)
    assert.equal(reads, 0)
  })

  lockTest("옛 기록과 시작 예약을 함께 확인해도 터미널 목록은 한 번만 읽는다", async () => {
    const dir = join(root, "worker-launch")
    mkdirSync(dir)
    const at = Date.now() - 600_000
    writeFileSync(join(dir, "start-closed.json"), JSON.stringify({ pid: 0, identity: "끝난 실행", at, growth: false, startedAt: at, dispatch: null, terminal: "term_closed" }))
    let reads = 0
    const terminals = () => (reads++, new Map())
    assert.equal(await ask([record, { ...record, dispatchId: "ctx_2", agentTerminalHandle: "term_2" }], terminals), null)
    assert.equal(reads, 1)
  })
})
