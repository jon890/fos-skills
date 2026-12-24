// 머신 설정의 메모리 시작 기준(capacity.min_mem)을 검사 대기열의 열림과 닫힘, worker 띄우기, 메모리 대기가 같이 쓰는지 확인한다.
// 임시 머신 폴더와 가짜 측정값만 쓴다. 실제 대기열과 이 컴퓨터의 설정을 건드리지 않는다.
import assert from "node:assert/strict"
import { mkdtempSync, realpathSync, rmSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { afterEach, beforeEach, test } from "node:test"
import { inProcess } from "../../../tests/helpers/in-process.ts"
import { machineProblems } from "../../core/machine-config.ts"
import { main as memGate } from "../../slot/mem-gate.ts"
import type { RunResult } from "../proc.ts"
import type { State } from "./capacity-state.schema.ts"
import { decide, launchBlock, thresholds } from "./machine-capacity.ts"
import { slotMax, workerMax } from "./machine-config.ts"

let root: string
let config: string

beforeEach(() => {
  root = realpathSync(mkdtempSync(join(tmpdir(), "min-mem-")))
  config = join(root, "machine.json")
})
afterEach(() => rmSync(root, { recursive: true, force: true }))

const write = (capacity: Record<string, unknown>) => writeFileSync(config, JSON.stringify({ capacity }))
const ok = (stdout: string): RunResult => ({ code: 0, stdout, stderr: "", timedOut: false })

type Verdict = { opens: boolean; staysOpen: boolean; launches: boolean; passes: boolean }

// free 와 swap 하나를 네 곳에 똑같이 물어본다. MAX_WAIT=0 이라 메모리 대기는 기다리지 않고 통과 여부만 낸다
async function ask(free: number, { swapMb = 0, env = {} }: { swapMb?: number; env?: Record<string, string> } = {}): Promise<{ verdict: Verdict; stderr: string }> {
  let verdict: Verdict | undefined
  const result = await inProcess(
    () => {
      const input = { cpuIdlePct: 90, memFreePct: free, windowSec: 60, lastSampleAgeSec: 5 }
      const state = (open: boolean): State => ({ open, changedAt: 0, reason: open ? null : "memory", lastSampleAt: 0 })
      verdict = {
        opens: decide(state(false), input, 1).open,
        staysOpen: decide(state(true), input, 1).open,
        launches: launchBlock({ open: true, reason: null, cpuIdlePct: 90, memFreePct: free, load1: 0, windowSec: 60 }) === null,
        passes: memGate([], { exec: () => 0, say: () => {} }) === 0,
      }
      return 0
    },
    {
      env: {
        ORCH_MACHINE_CONFIG: config,
        ORCH_MACHINE_DIR: join(root, "machine"),
        ORCH_CAPACITY_MEM: undefined,
        EASY_FREE_PCT: undefined,
        MIN_FREE_PCT: undefined,
        MAX_SWAP_MB: undefined,
        MAX_WAIT: "0",
        ORCH_MEMORY_PLATFORM: "darwin",
        ...env,
      },
      runner: (argv, _opts, refuse) => {
        if (argv[0] === "memory_pressure") return ok(`System-wide memory free percentage: ${free}%\n`)
        if (argv[0] === "sysctl") return ok(`total = 20480.00M  used = ${swapMb}.25M  free = 100.00M  (encrypted)\n`)
        return refuse(argv)
      },
    },
  )
  assert.ok(verdict, result.stderr)
  return { verdict, stderr: result.stderr }
}

const all = (value: boolean): Verdict => ({ opens: value, staysOpen: value, launches: value, passes: value })

test("설정이 없으면 대기열, worker 띄우기, 메모리 대기가 모두 35% 를 기준으로 판단한다", async () => {
  assert.deepEqual(await ask(35), { verdict: all(true), stderr: "" })
  assert.deepEqual(await ask(34), { verdict: all(false), stderr: "" })
})

test("capacity.min_mem 을 적으면 대기열, worker 띄우기, 메모리 대기가 모두 그 값을 기준으로 판단한다", async () => {
  for (const min of [15, 60]) {
    write({ min_mem: min })
    assert.deepEqual((await ask(min)).verdict, all(true), `기준 ${min} 과 같으면 시작한다`)
    assert.deepEqual((await ask(min - 1)).verdict, all(false), `기준 ${min} 보다 낮으면 기다린다`)
  }
})

test("메모리 대기는 swap 이 커도 최소 기준보다 2 높은 free 면 통과한다", async () => {
  write({ min_mem: 15 })
  assert.equal((await ask(17, { swapMb: 30000 })).verdict.passes, true)
  assert.equal((await ask(16, { swapMb: 30000 })).verdict.passes, false)
})

test("환경 변수 ORCH_CAPACITY_MEM 이 설정보다 앞서고 네 곳에 모두 적용된다", async () => {
  write({ min_mem: 60 })
  const env = { ORCH_CAPACITY_MEM: "20" }
  assert.deepEqual((await ask(20, { env })).verdict, all(true))
  assert.deepEqual((await ask(19, { env })).verdict, all(false))
})

test("값이 빈 환경 변수는 없는 것으로 보고 설정과 기본값의 보호를 끄지 않는다", async () => {
  write({ min_mem: 60 })
  for (const value of ["", " "]) assert.deepEqual((await ask(1, { env: { ORCH_CAPACITY_MEM: value } })).verdict, all(false), JSON.stringify(value))
  const names = ["ORCH_CAPACITY_OPEN_CPU", "ORCH_CAPACITY_CLOSE_CPU", "ORCH_MACHINE_CONFIG"]
  const old = names.map((name) => process.env[name])
  Object.assign(process.env, { ORCH_CAPACITY_OPEN_CPU: "", ORCH_CAPACITY_CLOSE_CPU: "", ORCH_MACHINE_CONFIG: join(root, "none.json") })
  try {
    const limits = thresholds()
    assert.deepEqual([limits.openCpu, limits.closeCpu], [30, 15])
  } finally {
    for (const [i, name] of names.entries()) {
      if (old[i] === undefined) delete process.env[name]
      else process.env[name] = old[i]
    }
  }
})

test("메모리 대기의 MIN_FREE_PCT 와 EASY_FREE_PCT 는 설정보다 앞선다", async () => {
  write({ min_mem: 60 })
  assert.equal((await ask(25, { env: { MIN_FREE_PCT: "25" } })).verdict.passes, true)
  assert.equal((await ask(25, { swapMb: 30000, env: { EASY_FREE_PCT: "25" } })).verdict.passes, true)
})

test("파일을 직접 고쳐 범위를 벗어나면 한 번 알리고 35% 를 쓰며, 다른 상한 설정은 그대로 읽는다", async () => {
  write({ min_mem: 0, slot_max: 2, worker_max: 1, open_cpu: 20, close_cpu: 10 })
  const first = await ask(34)
  assert.deepEqual(first.verdict, all(false))
  assert.match(first.stderr, /^INVALID-CONFIG .*capacity\.min_mem: 5 이상 100 이하의 수여야 한다\. 메모리 기준은 기본값\(35\)을 쓴다\n$/)
  assert.deepEqual(await ask(35), { verdict: all(true), stderr: "" }, "같은 오류는 다시 알리지 않는다")
  const old = process.env.ORCH_MACHINE_CONFIG
  process.env.ORCH_MACHINE_CONFIG = config
  try {
    assert.deepEqual([slotMax(), workerMax()], [2, 1])
    const limits = thresholds()
    assert.deepEqual([limits.openCpu, limits.closeCpu], [20, 10])
  } finally {
    if (old === undefined) delete process.env.ORCH_MACHINE_CONFIG
    else process.env.ORCH_MACHINE_CONFIG = old
  }
})

test("capacity.min_mem 은 5 이상 100 이하의 수만 받는다", () => {
  for (const value of [0, 4.9, 101, -1, "20", null, true]) {
    assert.deepEqual(machineProblems({ capacity: { min_mem: value } }), ["capacity.min_mem: 5 이상 100 이하의 수여야 한다"], String(value))
  }
  for (const value of [5, 12.5, 100]) assert.deepEqual(machineProblems({ capacity: { min_mem: value } }), [])
})
