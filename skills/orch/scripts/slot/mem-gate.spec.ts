// mem-gate.ts 의 main 을 함수로 부른다. 프로세스를 띄우지 않는다.
//   memory_pressure, sysctl, sleep 은 lib/proc.ts 의 run 을 가로챈 가짜 실행기(in-process.ts 의 runner)가 답하고, sleep 은 횟수만 센다.
//   통과한 뒤 이 프로세스를 명령으로 바꾸는 것(process.execve)은 운영체제의 동작이라 보지 않는다. 바꿔 넣은 exec 가 받은 argv 를 본다.
//     없는 명령(127)과 실행할 수 없는 명령(126)은 진짜 execCommand 가 바꾸기 전에 돌려주는 값이라 그대로 부른다.
//     execCommand 자체(형식이 아닌 실행 파일, 바꾼 뒤의 종료 코드)는 lib/proc.spec.ts 의 execCommand 묶음이 본다.
//   진입점(bin/orch.ts)이 `orch slot mem -- <명령>` 을 slot/mem-gate.ts 로 푸는지 함수로 본다.

import assert from "node:assert/strict"
import { mkdirSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { afterEach, beforeEach, describe, test, type TestContext } from "node:test"
import { main as orch } from "../../bin/orch.ts"
import { throughEntry } from "../../tests/helpers/entry-start.ts"
import { inProcess } from "../../tests/helpers/in-process.ts"
import { memoryRoot } from "../../tests/helpers/memory-root.ts"
import { execCommand } from "../lib/proc.ts"
import type { RunResult } from "../lib/proc.ts"
import { main as memGate } from "./mem-gate.ts"

const KEYS = [
  "EASY_FREE_PCT",
  "MIN_FREE_PCT",
  "MAX_SWAP_MB",
  "MAX_WAIT",
  "POLL",
  "ORCH_MEMORY_PLATFORM",
  "ORCH_MEMORY_ROOT",
  "ORCH_CAPACITY_MEM",
  "HEAVY_NEED_GB",
  "HEAVY_NEED_QUEUE",
  "HEAVY_NEED_PID",
]

let tmp: string

beforeEach(() => {
  tmp = realpathSync(mkdtempSync(join(tmpdir(), "mem-gate-")))
})
afterEach(() => rmSync(tmp, { recursive: true, force: true }))

const ok = (stdout: string): RunResult => ({ code: 0, stdout, stderr: "", timedOut: false })
const failed: RunResult = { code: 1, stdout: "", stderr: "", timedOut: false }

type Gate = { frees?: number[]; swapMb?: number; args?: string[]; env?: Record<string, string>; exec?: (argv: string[], label: string) => number; broken?: boolean }

// frees 는 memory_pressure 가 차례로 낼 free 값이다. 마지막 값은 계속 낸다. broken 이면 두 조회가 모두 실패한다.
// 플랫폼은 macOS 로 고정한다. Linux 테스트는 env 로 바꾼다
async function gate({ frees = [50], swapMb = 0, args = [], env = {}, exec, broken = false }: Gate) {
  const queue = [...frees]
  const lines: string[] = []
  const execs: string[][] = []
  let sleeps = 0
  const clear = Object.fromEntries(KEYS.map((key) => [key, undefined]))
  const result = await inProcess(
    () =>
      memGate(args, {
        exec: (argv, label) => {
          execs.push(argv)
          return exec ? exec(argv, label) : 0
        },
        say: (line) => lines.push(line),
      }),
    {
      env: { ...clear, ORCH_MACHINE_CONFIG: join(tmp, "machine.json"), ORCH_MEMORY_PLATFORM: "darwin", POLL: "1", ...env },
      runner: (argv, _opts, refuse) => {
        if (argv[0] === "memory_pressure") return broken ? failed : ok(`System-wide memory free percentage: ${queue.length > 1 ? queue.shift() : queue[0]}%\n`)
        if (argv[0] === "sysctl") return broken ? ok("invalid\n") : ok(`total = 20480.00M  used = ${swapMb}.25M  free = 100.00M  (encrypted)\n`)
        if (argv[0] === "sleep" && argv[1] === "1") {
          sleeps += 1
          return ok("")
        }
        return refuse(argv)
      },
    },
  )
  return { ...result, lines, text: lines.join("\n"), execs, sleeps }
}

describe("mem-gate", () => {
  test("Linux 에서는 /proc 과 cgroup 상한의 여유를 읽어 통과하거나 기다린다", async () => {
    const root = join(tmp, "root")
    mkdirSync(join(root, "proc"), { recursive: true })
    const meminfo = (available: number) => writeFileSync(join(root, "proc/meminfo"), `MemTotal: 1000 kB\nMemAvailable: ${available} kB\n`)
    meminfo(600)
    const linux = { ORCH_MEMORY_PLATFORM: "linux", ORCH_MEMORY_ROOT: root }
    const passed = await gate({ frees: [1], env: linux })
    assert.equal(passed.code, 0, passed.stderr)
    assert.ok(passed.text.includes("mem-gate: ok free=60% swap=0MB"), passed.text)
    meminfo(200)
    const low = await gate({ frees: [99], env: { ...linux, MAX_WAIT: "1" } })
    assert.equal(low.code, 1, low.stderr)
    assert.ok(low.text.includes("mem-gate: timeout free=20% swap=0MB"), low.text)
    meminfo(600)
    const group = join(root, "sys/fs/cgroup/user.slice")
    mkdirSync(group, { recursive: true })
    writeFileSync(join(group, "memory.max"), `${10 * 1024 ** 3}\n`)
    writeFileSync(join(group, "memory.current"), `${8 * 1024 ** 3}\n`)
    mkdirSync(join(root, "proc/self"))
    writeFileSync(join(root, "proc/self/cgroup"), "0::/user.slice\n")
    const limited = await gate({ frees: [99], env: { ...linux, MAX_WAIT: "0" } })
    assert.ok(limited.text.includes("mem-gate: timeout free=20%(이 계정의 한도 10.0GB 기준) swap=0MB"), limited.text)
  })

  test("대기열이 필요한 메모리를 넘기면 % 기준 대신 그 값으로 통과하거나 기다리고, 한도보다 크면 기다리지 않고 2 로 끝난다", async () => {
    const root = memoryRoot(join(tmp, "root"), { limitGb: 10, leftGb: 3.9 })
    const env = { ORCH_MEMORY_PLATFORM: "linux", ORCH_MEMORY_ROOT: root.dir, ORCH_CAPACITY_MEM: "55", MAX_WAIT: "0" }
    for (const need of ["0", "2.3"]) assert.equal((await gate({ env: { ...env, HEAVY_NEED_GB: need } })).code, 0, need)
    const large = await gate({ env: { ...env, ORCH_CAPACITY_MEM: "5", HEAVY_NEED_GB: "4" } })
    assert.deepEqual([large.code, large.text.startsWith("mem-gate: timeout left=3.9GB")], [1, true], large.text)
    const never = await gate({ env: { ...env, MAX_WAIT: "3600", HEAVY_NEED_GB: "9.5" } })
    assert.deepEqual([never.code, never.sleeps], [2, 0])
    assert.match(never.text, /heavy\.memory_gb/)
    // 적지 않은 명령, macOS, 한도 없는 Linux 는 % 기준 그대로다
    assert.equal((await gate({ env })).code, 1)
    assert.equal((await gate({ frees: [50], env: { ...env, ORCH_MEMORY_PLATFORM: "darwin", HEAVY_NEED_GB: "0" } })).code, 1)
    const bare = memoryRoot(join(tmp, "bare"), { leftGb: 13 })
    assert.equal((await gate({ env: { ...env, ORCH_MEMORY_ROOT: bare.dir, HEAVY_NEED_GB: "0" } })).code, 1)
  })

  test("먼저 자리를 잡은 검사의 몫만 빼서, 함께 기다리는 두 검사가 서로를 기다리지 않는다", async () => {
    const root = memoryRoot(join(tmp, "root"), { limitGb: 10, leftGb: 5 })
    const queue = join(tmp, "queue")
    mkdirSync(queue)
    // 산 pid 가 필요해 이 프로세스와 그 부모를 쓴다
    const [first, second] = [process.ppid, process.pid]
    for (const [at, pid] of [first, second].entries()) writeFileSync(join(queue, `${pid}.json`), JSON.stringify({ pid, held: true, held_at: 100 + at, need_gb: 4 }))
    const env = { ORCH_MEMORY_PLATFORM: "linux", ORCH_MEMORY_ROOT: root.dir, MAX_WAIT: "0", HEAVY_NEED_GB: "4", HEAVY_NEED_QUEUE: queue }
    assert.equal((await gate({ env: { ...env, HEAVY_NEED_PID: String(first) } })).code, 0)
    assert.equal((await gate({ env: { ...env, HEAVY_NEED_PID: String(second) } })).code, 1)
    root.left(9)
    assert.equal((await gate({ env: { ...env, HEAVY_NEED_PID: String(second) } })).code, 0)
  })

  test("끝난 pid 의 등록이 남아 있어도 그 몫을 세지 않는다", async () => {
    const root = memoryRoot(join(tmp, "root"), { limitGb: 10, leftGb: 5 })
    const queue = join(tmp, "queue")
    mkdirSync(queue)
    const put = (pid: number, heldAt: number) => writeFileSync(join(queue, `${pid}.json`), JSON.stringify({ pid, held: true, held_at: heldAt, need_gb: 4 }))
    put(process.pid, 101)
    const env = { ORCH_MEMORY_PLATFORM: "linux", ORCH_MEMORY_ROOT: root.dir, MAX_WAIT: "0", HEAVY_NEED_GB: "4", HEAVY_NEED_QUEUE: queue, HEAVY_NEED_PID: String(process.pid) }
    // 운영체제가 쓰지 않는 큰 번호라 늘 끝난 pid 다
    put(999_999_999, 100)
    assert.equal((await gate({ env })).code, 0)
    put(process.ppid, 100)
    assert.equal((await gate({ env })).code, 1)
  })

  test("free 가 EASY_FREE_PCT 이상이면 swap 이 커도 통과한다", async () => {
    const r = await gate({ frees: [40], swapMb: 30000 })
    assert.deepEqual([r.code, r.sleeps], [0, 0], r.stderr)
    assert.ok(r.text.includes("mem-gate: ok free=40% swap=30000MB"), r.text)
  })

  test("free 와 swap 이 기준 안에 들 때까지 기다린다", async () => {
    const r = await gate({ frees: [20, 30, 36], swapMb: 5000 })
    assert.deepEqual([r.code, r.sleeps], [0, 2], r.stderr)
    assert.equal(r.lines.filter((line) => line.startsWith("mem-gate: waiting")).length, 2, r.text)
  })

  test("free 가 EASY_FREE_PCT 아래이고 swap 이 크면 시간을 넘긴 뒤 명령을 실행하지 않는다", async () => {
    const r = await gate({ frees: [36], swapMb: 20000, args: ["--", "touch", join(tmp, "ran")], env: { MAX_WAIT: "2" } })
    assert.equal(r.code, 1, r.stderr)
    assert.ok(r.text.includes("mem-gate: timeout"), r.text)
    assert.deepEqual(r.execs, [])
  })

  // 기본값(EASY_FREE_PCT=37, MIN_FREE_PCT=35, MAX_SWAP_MB=10240)의 경계. 기대값은 옛 mem-gate.py 의
  // `f >= easy or (f >= minimum and s <= maximum)` 판정이다. 가짜 sysctl 은 swap 을 `<n>.25M` 로 내고 정수 부분만 본다.
  // 통과하지 못하는 사례는 MAX_WAIT=0 으로 기다리지 않고 바로 시간 초과 줄을 보게 한다
  for (const [free, swap, pass] of [
    [37, 30000, true],
    [36, 10240, true],
    [36, 10241, false],
    [34, 0, false],
  ] as const) {
    test(`기본값에서 free ${free}% 와 swap ${swap}MB 는 ${pass ? "통과한다" : "통과하지 못한다"}`, async () => {
      const r = await gate({ frees: [free], swapMb: swap, env: { MAX_WAIT: "0" } })
      const line = `mem-gate: ${pass ? "ok" : "timeout"} free=${free}% swap=${swap}MB`
      assert.deepEqual([r.code, r.sleeps], [pass ? 0 : 1, 0], r.stderr)
      assert.ok(r.text.includes(line), `${line} 가 없다: ${r.text}`)
    })
  }

  test("POLL=0 이어도 MAX_WAIT 가 지나면 끝나, 자리를 쥔 채 끝없이 돌지 않는다", async (t) => {
    let clock = 0
    t.mock.method(performance, "now", () => (clock += 50))
    let sleeps = 0
    const r = await inProcess(() => memGate([], { exec: () => 0, say: () => {} }), {
      env: { ...Object.fromEntries(KEYS.map((key) => [key, undefined])), ORCH_MACHINE_CONFIG: join(tmp, "machine.json"), ORCH_MEMORY_PLATFORM: "darwin", POLL: "0", MAX_WAIT: "2" },
      runner: (argv, _opts, refuse) => {
        if (argv[0] === "memory_pressure") return ok("System-wide memory free percentage: 5%\n")
        if (argv[0] === "sysctl") return ok("used = 0.00M\n")
        // 끝나지 않는 코드에서 테스트가 멈추지 않게 한다
        if (argv[0] === "sleep" && ++sleeps < 1000) return ok("")
        return refuse(argv)
      },
    })
    assert.equal(r.code, 1, r.stderr)
    assert.ok(sleeps < 100, `2초 한도를 넘겨 ${sleeps}번 다시 봤다`)
  })

  test("POLL=0 이고 메모리를 재는 시간이 거의 없어도, sleep 을 부르는 데 걸린 시간을 세어 MAX_WAIT 에 끝난다", async (t) => {
    let clock = 0
    t.mock.method(performance, "now", () => clock)
    let sleeps = 0
    const r = await inProcess(() => memGate([], { exec: () => 0, say: () => {} }), {
      env: { ...Object.fromEntries(KEYS.map((key) => [key, undefined])), ORCH_MACHINE_CONFIG: join(tmp, "machine.json"), ORCH_MEMORY_PLATFORM: "darwin", POLL: "0", MAX_WAIT: "2" },
      runner: (argv, _opts, refuse) => {
        if (argv[0] === "memory_pressure") return ok("System-wide memory free percentage: 5%\n")
        if (argv[0] === "sysctl") return ok("used = 0.00M\n")
        // 끝나지 않는 코드에서 테스트가 멈추지 않게 한다
        if (argv[0] !== "sleep" || ++sleeps >= 1000) return refuse(argv)
        clock += 250
        return ok("")
      },
    })
    assert.deepEqual([r.code, sleeps], [1, 8], r.stderr)
  })

  test("쉬는 동안 컴퓨터가 잠들었다 깨도 잠든 시간은 세지 않아 MAX_WAIT 만큼 기다린다", async (t) => {
    let clock = 0
    t.mock.method(performance, "now", () => clock)
    let sleeps = 0
    const r = await inProcess(() => memGate([], { exec: () => 0, say: () => {} }), {
      env: { ...Object.fromEntries(KEYS.map((key) => [key, undefined])), ORCH_MACHINE_CONFIG: join(tmp, "machine.json"), ORCH_MEMORY_PLATFORM: "darwin", POLL: "30", MAX_WAIT: "120" },
      runner: (argv, _opts, refuse) => {
        if (argv[0] === "memory_pressure") return ok("System-wide memory free percentage: 5%\n")
        if (argv[0] === "sysctl") return ok("used = 0.00M\n")
        if (argv[0] !== "sleep") return refuse(argv)
        sleeps++
        clock += 930_000
        return ok("")
      },
    })
    assert.deepEqual([r.code, sleeps], [1, 4], r.stderr)
  })

  // 메모리가 늘 모자랄 때 몇 번 쉬고 포기하는지 센다. sleep 한 번이 restMs, 메모리를 한 번 재는 데 probeMs 가 걸린 것으로 시계가 간다
  async function restsUntilTimeout(t: TestContext, { poll, max, restMs, probeMs }: { poll: number; max: number; restMs: number; probeMs: number }): Promise<number> {
    let clock = 0
    t.mock.method(performance, "now", () => clock)
    let sleeps = 0
    const r = await inProcess(() => memGate([], { exec: () => 0, say: () => {} }), {
      env: { ...Object.fromEntries(KEYS.map((key) => [key, undefined])), ORCH_MACHINE_CONFIG: join(tmp, "machine.json"), ORCH_MEMORY_PLATFORM: "darwin", POLL: String(poll), MAX_WAIT: String(max) },
      runner: (argv, _opts, refuse) => {
        if (argv[0] === "memory_pressure") {
          clock += probeMs
          return ok("System-wide memory free percentage: 5%\n")
        }
        if (argv[0] === "sysctl") return ok("used = 0.00M\n")
        // 끝나지 않는 코드에서 테스트가 멈추지 않게 한다
        if (argv[0] !== "sleep" || ++sleeps > 50) return refuse(argv)
        clock += restMs
        return ok("")
      },
    })
    assert.equal(r.code, 1, r.stderr)
    return sleeps
  }

  for (const [name, given, expected] of [
    ["쉰 시간이 0 으로 재어져도 POLL 만큼은 세어, 자리를 쥔 채 끝없이 기다리지 않는다", { poll: 30, max: 120, restMs: 0, probeMs: 0 }, 4],
    ["쉰 시간이 POLL 보다 60초까지 늦으면 바쁜 것이라 실제로 쉰 시간을 센다", { poll: 30, max: 90, restMs: 90_000, probeMs: 0 }, 1],
    ["메모리를 재는 데 걸린 시간도 120초까지 세어 MAX_WAIT 를 넘기지 않는다", { poll: 30, max: 150, restMs: 30_000, probeMs: 120_000 }, 1],
    ["메모리를 재는 동안 컴퓨터가 잠들었다 깨면 그 시간은 세지 않는다", { poll: 30, max: 120, restMs: 30_000, probeMs: 900_000 }, 4],
  ] as const) {
    test(name, async (t) => {
      assert.equal(await restsUntilTimeout(t, given), expected)
    })
  }

  test("sleep 이 실패하면 쉬지 않은 채 다시 보지 않고 실패한다", async () => {
    // 가짜 실행기는 POLL 이 1 인 sleep 만 답한다
    const r = await gate({ frees: [20, 50], args: ["--", "make"], env: { POLL: "9" } })
    assert.equal(r.code, 1)
    assert.match(r.stderr, /sleep 9 이 종료 코드 \d+ 로 끝났다/)
    assert.deepEqual(r.execs, [])
  })

  for (const need of ["-5", "many", "Infinity"]) {
    test(`대기열이 넘긴 필요한 메모리가 ${need} 처럼 0 이상의 수가 아니면 통과시키거나 기다리지 않고 실패한다`, async () => {
      const root = memoryRoot(join(tmp, "root"), { limitGb: 10, leftGb: 3.9 })
      const r = await gate({ args: ["--", "make"], env: { ORCH_MEMORY_PLATFORM: "linux", ORCH_MEMORY_ROOT: root.dir, MAX_WAIT: "2", HEAVY_NEED_GB: need } })
      assert.deepEqual([r.code, r.sleeps, r.execs], [1, 0, []])
      assert.match(r.stderr, /HEAVY_NEED_GB 는 0 이상의 수여야 한다/)
    })
  }

  test("머신 설정의 메모리 기준이 소수여도 그 값으로 판단한다", async () => {
    writeFileSync(join(tmp, "machine.json"), JSON.stringify({ capacity: { min_mem: 20.5 } }))
    assert.equal((await gate({ frees: [21], env: { MAX_WAIT: "0" } })).code, 0)
    assert.equal((await gate({ frees: [20], env: { MAX_WAIT: "0" } })).code, 1)
  })

  test("대기열처럼 명령 없이 부르면 통과했다고만 알리고, -- 없이 준 글은 명령으로 실행하지 않는다", async () => {
    for (const args of [[], ["echo", "hi"]]) {
      const r = await gate({ frees: [50], args })
      assert.deepEqual([r.code, r.execs], [0, []], args.join(" "))
    }
    assert.equal((await gate({ frees: [5], args: ["make"], env: { MAX_WAIT: "0" } })).code, 1, "인자가 하나여도 메모리를 본다")
  })

  test("통과하면 -- 뒤 명령으로 이 프로세스를 바꾸고, 바꾸지 못해 돌아온 종료 코드를 그대로 낸다", async () => {
    const r = await gate({ frees: [50], args: ["--", "sh", "-c", "echo hi; exit 7"], exec: () => 7 })
    assert.equal(r.code, 7, r.stderr)
    assert.deepEqual(r.execs, [["sh", "-c", "echo hi; exit 7"]])
  })

  test("없는 명령은 127 이다", async () => {
    const r = await gate({ frees: [50], args: ["--", join(tmp, "missing")], exec: execCommand })
    assert.equal(r.code, 127, r.stderr)
    assert.ok(r.stderr.includes("mem-gate: command not found: "), r.stderr)
  })

  test("실행할 수 없는 명령은 126 이다", async () => {
    const command = join(tmp, "no-exec")
    writeFileSync(command, "#!/bin/sh\nexit 0\n")
    const r = await gate({ frees: [50], args: ["--", command], exec: execCommand })
    assert.equal(r.code, 126, r.stderr)
    assert.ok(r.stderr.includes("mem-gate: command is not executable: "), r.stderr)
  })

  test("메모리를 읽지 못하면 명령을 실행하지 않고 1 이다", async () => {
    const r = await gate({ broken: true, args: ["--", "touch", join(tmp, "ran")] })
    assert.equal(r.code, 1, r.stderr)
    assert.ok(r.text.includes("memory probe failed"), r.text)
    assert.deepEqual(r.execs, [])
  })

  // 예외를 종료 코드 1 과 `mem-gate: <이유>` 줄로 바꾸는 것은 직접 실행할 때의 맨 아래 블록이다
  test("정수가 아닌 기준값은 명령을 실행하지 않고 실패한다", async () => {
    const r = await gate({ frees: [50], args: ["--", "touch", join(tmp, "ran")], env: { MIN_FREE_PCT: "many" } })
    assert.equal(r.code, 1)
    assert.ok(r.stderr.includes("MIN_FREE_PCT 는 정수여야 한다: many"), r.stderr)
    assert.deepEqual(r.execs, [])
  })

  test("진입점은 orch slot mem -- <명령> 을 slot/mem-gate.ts 에 인자 그대로 넘긴다", async () => {
    const r = await throughEntry((start) => orch(["slot", "mem", "--", "echo", "hi"], start), tmp)
    assert.equal(r.started[0]?.script, "slot/mem-gate.ts")
    assert.deepEqual(r.started[0]?.args, ["--", "echo", "hi"])
  })
})
