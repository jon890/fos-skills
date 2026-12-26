// heavy-slot.ts 의 대기열 판정, 분류, wait_idle, 명령 수명을 본다. 프로세스를 띄우지 않는다.
//
// 대기열 판정은 Queue 를 import 해 pid 와 생존 판정을 대역으로 바꿔 본다. queue.lock 은 메모리 잠금(tests/helpers/heavy-slot-world.ts)이다.
// `orch slot heavy`(heavy-slot.ts)는 main 을 함수로 부른다(in-process.ts 의 inProcess). 운영체제가 맡는 동작은 SlotDeps 로 바꿔 넣는다.
//   지킴이로 띄운 명령과 메모리 대기(MEM_GATE)는 가짜 자식이다. 띄운 argv 와 옵션을 보고, 종료 코드나 신호로 끝나는 것을 테스트가 정한다.
//   신호는 main 이 건 처리기를 직접 부른다. 그룹 신호(killGroup)는 기록하고 가짜 자식을 끝낸다. 프로세스 교체(exec)는 받은 argv 를 남긴다.
//   ps, git, java -version 은 lib/proc.ts 의 run 을 가로챈 가짜 실행기가 답한다. 저장소는 `.git` 폴더 하나(repo-git.ts)다.
// 운영체제의 동작 자체(perl 지킴이가 부모의 KILL 뒤 명령을 끄는 것, flock 이 옛 heavy-slot.py 의 fcntl 잠금과 서로 막는 것,
// TERM 을 무시한 손자까지 그룹으로 끝나는 것)는 보지 않는다. 우리가 정하는 것(지킴이 argv, 어느 pid 에 어떤 신호를 언제 보내는지,
// 종료 코드, 등록과 반납)을 본다.
// 진입점(bin/orch.ts)이 `orch slot heavy -- <명령>` 을 slot/heavy-slot.ts 로 푸는지 함수로 본다.

import assert from "node:assert/strict"
import { EventEmitter } from "node:events"
import { closeSync, existsSync, mkdirSync, mkdtempSync, openSync, readdirSync, readFileSync, realpathSync, rmSync, unlinkSync, utimesSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { basename, join } from "node:path"
import { afterEach, beforeEach, describe, test, type TestContext } from "node:test"
import {
  classify,
  compileHeavy,
  docsOnly,
  findWatched,
  laneOf,
  launchArgv,
  main as heavySlot,
  mayGoAhead,
  needOf,
  overrideNow,
  progressMinute,
  Queue,
  QOS_ARGS,
  waitProgressLine,
  weightOf,
} from "./heavy-slot.ts"
import type { Heavy, SlotDeps } from "./heavy-slot.ts"
import { DEFAULT_HOLD_MAX_SEC, holdMaxSec, memoryAlerts, overHeld } from "../lib/machine/heavy-hold.ts"
import { withRun } from "../lib/proc.ts"
import { withPidTable } from "../lib/process.ts"
import type { RunOptions, RunResult, Runner } from "../lib/proc.ts"
import { main as orch } from "../../bin/orch.ts"
import { throughEntry } from "../../tests/helpers/entry-start.ts"
import { children, guardedCommand, memoryLock, signals } from "../../tests/helpers/heavy-slot-world.ts"
import type { Decide, Spawned } from "../../tests/helpers/heavy-slot-world.ts"
import { inProcess } from "../../tests/helpers/in-process.ts"
import type { InProcessResult } from "../../tests/helpers/in-process.ts"
import { memoryRoot } from "../../tests/helpers/memory-root.ts"
import { linkedWorktree, repoGit } from "../../tests/helpers/repo-git.ts"

const NODE = process.execPath
const CLEAR = [
  "HEAVY_SLOT_DIR",
  "HEAVY_SLOT_HELD",
  "HEAVY_SLOTS",
  "HEAVY_EXCLUSIVE",
  "HEAVY_LOCAL",
  "HEAVY_POLL",
  "HEAVY_IDLE_WAIT",
  "HEAVY_STATE_WAIT",
  "HEAVY_PROGRESS_SEC",
  "HEAVY_RAISE_SEC",
  "HEAVY_MEM_ALERT_SEC",
  "ORCH_MEMORY_PLATFORM",
  "ORCH_MEMORY_ROOT",
  "ORCH_CAPACITY_MEM",
  "MEM_GATE",
  "ORCH_DIR",
  "ORCH_MACHINE_DIR",
  "ORCH_MACHINE_CONFIG",
  "ORCH_CAPACITY_FORCE",
]

// 한 저장소의 명령 이름 대신 같은 꼴의 일반 명령으로 만든 분류 설정이다
const SAMPLE = {
  exclusive: ["local-ci", "playwright", "browser"],
  normal: ["scenario", "baseline"],
  light: [
    "^(pnpm( -s)?( exec)? )?(tsc|oxlint|oxfmt)\\b",
    "^pnpm( -s)? (type-check|lint|format(:changed)?)\\b",
    "^pnpm( -s)? (test|vitest)( run)? (?!-)\\S+",
    "^(pnpm( -s)? exec |npx )?vitest( run)? (?!-)\\S+",
    "^node (--check|-c) ",
    "^(echo|cd|git|ls|cat|true|test|\\[)(\\s|$)",
  ],
}

let tmp: string
let slots: string
let gate: string
let mem: ReturnType<typeof memoryLock>

const ok = (stdout = ""): RunResult => ({ code: 0, stdout, stderr: "", timedOut: false })

// 머신 폴더와 머신 설정은 늘 임시 폴더를 쓴다. 실제 ~/.cache/orch 와 ~/.config/orch 를 건드리지 않는다.
// 신호로 멈춘 heavy-slot 은 TERM 을 무시한 자손을 끄려고 KILL 유예가 지난 뒤 KILL 을 보낸다. 테스트는 유예를 짧게 줄인다
function baseEnv(extra: Record<string, string> = {}): Record<string, string | undefined> {
  const env: Record<string, string | undefined> = Object.fromEntries(CLEAR.map((key) => [key, undefined]))
  return { ...env, ORCH_MACHINE_DIR: join(tmp, "machine"), ORCH_MACHINE_CONFIG: join(tmp, "machine-config.json"), ORCH_KILL_GRACE_SEC: "0.05", ...extra }
}

function machineSlots(): string {
  return join(tmp, "machine", "heavy-slot")
}

function machineConfig(capacity: Record<string, number>): void {
  writeFileSync(join(tmp, "machine-config.json"), JSON.stringify({ capacity }))
}

function slotEnv(extra: Record<string, string> = {}): Record<string, string | undefined> {
  return baseEnv({ HEAVY_SLOT_DIR: slots, MEM_GATE: gate, ...extra })
}

// 바뀐 파일을 묻는 git 의 답. files 는 기준과 갈라진 뒤 바뀐 파일, untracked 는 추적하지 않는 파일이다. fail 에 든 git 명령은 실패한다. 다른 명령이면 null 이다
function changedGit(files: string[], untracked: string[] = [], fail = ""): (argv: string[]) => RunResult | null {
  const answers: Record<string, string> = {
    "symbolic-ref": "origin/main\n",
    "merge-base": "abc123\n",
    diff: files.map((file) => `${file}\0`).join(""),
    "ls-files": untracked.map((file) => `${file}\0`).join(""),
  }
  return (argv) => {
    const name = argv.find((word) => word in answers)
    if (name === undefined) return null
    return name === fail ? { ...ok(), code: 128 } : ok(answers[name])
  }
}

type World = {
  // ps -axo pid=,ppid=,command= 의 답. 함수면 부를 때마다 묻는다. 기본은 이 프로세스 한 줄이다
  ps?: () => RunResult
  // java -version 의 종료 코드. 부른 argv 와 옵션은 calls 에 남는다
  java?: (argv: string[], opts: RunOptions) => number
  // git symbolic-ref --short -q HEAD 의 답
  branch?: string
  // 기준 브랜치와 갈라진 곳부터 바뀐 파일과 추적하지 않는 파일. 없으면 바뀐 파일을 묻는 git 이 실패한다
  changed?: string[]
  // 메모리 대기와 명령을 어떻게 끝낼지. 기본은 메모리 대기 0, 명령 0 이다
  decide?: Decide
  // 프로세스 교체(exec)가 바꾸지 못하고 돌려줄 종료 코드. 기본은 0 이다
  execCode?: (argv: string[]) => number
  deps?: Partial<SlotDeps>
}

type Started = {
  done: Promise<InProcessResult>
  // 지금까지 낸 표준 오류
  stderr: () => string
  spawned: Spawned[]
  sent: string[]
  calls: string[][]
  execs: string[][]
  signal: (signal: NodeJS.Signals) => void
  // 명령(메모리 대기가 아닌 것)을 띄웠는지
  command: () => Spawned | undefined
}

const isGate = (call: Spawned) => guardedCommand(call).includes(gate)

// heavy-slot 의 main 을 이 프로세스에서 부른다. 끝나기를 기다리지 않고 돌려준다
function launch(args: string[], opts: { env: Record<string, string | undefined>; cwd?: string } & World): Started {
  const kids = children(opts.decide ?? (() => 0))
  const sig = signals()
  const calls: string[][] = []
  const execs: string[][] = []
  let live = ""
  const git = repoGit((argv) => ({ code: 127, stdout: "", stderr: `테스트는 프로세스를 띄우지 않는다: ${argv.join(" ")}\n`, timedOut: false }))
  const runner = (argv: string[], runOpts: RunOptions, refuse: Runner): RunResult => {
    calls.push(argv)
    if (argv[0] === "ps") return opts.ps ? opts.ps() : ok(`${process.pid} 1 node heavy-slot.ts\n`)
    if (basename(argv[0]) === "java") return { code: opts.java ? opts.java(argv, runOpts) : 0, stdout: "", stderr: "", timedOut: false }
    if (argv[0] === "git" && argv.includes("symbolic-ref") && opts.branch) return ok(`${opts.branch}\n`)
    const answer = opts.changed && argv[0] === "git" ? changedGit(opts.changed)(argv) : null
    if (answer) return answer
    if (argv[0] === "git") return git(argv, runOpts)
    return refuse(argv)
  }
  const deps: Partial<SlotDeps> = {
    lock: mem.lock,
    spawn: kids.spawn,
    killGroup: kids.killGroup,
    exec: (argv) => {
      execs.push(argv)
      return opts.execCode ? opts.execCode(argv) : 0
    },
    alive: () => true,
    onSignals: sig.onSignals,
    ...opts.deps,
  }
  const done = inProcess(
    async () => {
      // inProcess 가 받는 표준 오류를 테스트도 도중에 읽게 한 벌 더 남긴다
      const write = process.stderr.write
      process.stderr.write = ((data: string | Uint8Array, ...rest: unknown[]) => {
        live += typeof data === "string" ? data : Buffer.from(data).toString()
        return write.call(process.stderr, data, ...(rest as []))
      }) as typeof write
      try {
        return await heavySlot(args, deps)
      } finally {
        process.stderr.write = write
      }
    },
    { env: opts.env, cwd: opts.cwd ?? tmp, runner },
  )
  // 진짜 자식은 끝날 때까지 이벤트 루프를 붙든다. 가짜 자식은 그러지 않고 부른 쪽 감시의 타이머는 unref 라, main 이 끝날 때까지 대신 붙든다
  const hold = setInterval(() => {}, 1_000)
  const release = () => clearInterval(hold)
  done.then(release, release)
  return {
    done,
    stderr: () => live,
    spawned: kids.spawned,
    sent: kids.sent,
    calls,
    execs,
    signal: sig.send,
    command: () => kids.spawned.find((call) => !isGate(call)),
  }
}

function slot(args: string[], opts: { env: Record<string, string | undefined>; cwd?: string } & World) {
  const started = launch(args, opts)
  return started.done.then((result) => ({ ...result, started }))
}

function entries(dir = slots): string[] {
  return existsSync(dir) ? readdirSync(dir).filter((name) => name.endsWith(".json")) : []
}

async function until(check: () => boolean, what: string, ms = 5_000): Promise<void> {
  const deadline = Date.now() + ms
  while (!check()) {
    if (Date.now() > deadline) assert.fail(`${ms}ms 안에 ${what} 가 되지 않았다`)
    await new Promise((resolve) => setTimeout(resolve, 10))
  }
}

function config(dir: string, heavy: Record<string, unknown>): void {
  mkdirSync(join(dir, ".orch"), { recursive: true })
  writeFileSync(join(dir, ".orch/config.json"), JSON.stringify({ heavy }))
}

// 도중에 실패해도 명령을 끝내고 나간다. 남은 호출이 뒤의 테스트를 막지 않게 한다
async function during(run: Started, body: () => Promise<void>): Promise<InProcessResult> {
  try {
    await body()
  } catch (e) {
    try {
      run.signal("SIGTERM")
      await run.done
    } catch {
      // 신호 처리기를 걸기 전에 끝났다. 처음 오류를 낸다
    }
    throw e
  }
  return run.done
}

// 명령이 뜰 때까지 기다렸다가 그 명령을 돌려준다
async function running(started: Started): Promise<Spawned> {
  await until(() => started.command() !== undefined, "명령 시작")
  return started.command() as Spawned
}

beforeEach(() => {
  tmp = realpathSync(mkdtempSync(join(tmpdir(), "heavy-slot-")))
  slots = join(tmp, "slots")
  gate = join(tmp, "gate.sh")
  mem = memoryLock()
})

afterEach(() => {
  rmSync(tmp, { recursive: true, force: true })
})

describe("Queue", () => {
  // [pid, ticket, held, exclusive]
  function rows(...list: [number, number, boolean, boolean][]): void {
    mkdirSync(slots, { recursive: true })
    for (const [pid, ticket, held, exclusive] of list) {
      writeFileSync(join(slots, `${pid}.json`), JSON.stringify({ pid, ticket, held, exclusive, slots: 3 }))
    }
  }

  const queue = (count: number, opts: ConstructorParameters<typeof Queue>[2] = {}) => new Queue(slots, count, { lock: mem.lock, ...opts })

  function claim(pid: number): Promise<boolean> {
    return queue(3, { pid, alive: () => true }).claim()
  }

  test("먼저 등록한 것이 먼저이고 등록 시각은 pid 보다 앞선다", async () => {
    rows([100, 5, false, false], [20, 1, false, false], [30, 2, false, false], [40, 3, false, false])
    assert.equal(await claim(100), false)
    assert.equal(await claim(20), true)
  })

  test("자리를 쥔 것은 기다리는 줄에 세지 않는다", async () => {
    rows([10, 1, true, false], [100, 2, false, false])
    assert.equal(await claim(100), true)
  })

  test("앞에 기다리는 exclusive 가 있으면 normal 은 들어가지 못한다", async () => {
    rows([10, 1, false, true], [100, 2, false, false])
    assert.equal(await claim(100), false)
    assert.equal(await claim(10), true)
    assert.equal(await claim(100), false)
  })

  test("exclusive 는 모든 자리가 빌 때 들어간다", async () => {
    rows([10, 1, true, false], [100, 2, false, true])
    assert.equal(await claim(100), false)
    unlinkSync(join(slots, "10.json"))
    assert.equal(await claim(100), true)
  })

  test("exclusive 는 자리가 비어도 먼저 온 검사가 기다리면 앞지르지 않는다", async () => {
    rows([10, 1, false, false], [100, 2, false, true])
    assert.equal(await claim(100), false)
  })

  test("이미 자리를 쥔 검사가 다시 잡으려 하면 자리를 하나 더 주지 않고 실패한다", async () => {
    rows([10, 1, true, false], [20, 2, false, false])
    await assert.rejects(claim(10), /already holds a slot/)
    await assert.rejects(queue(3, { pid: 10, alive: () => true, mode: "machine" }).claimMachine(true), /already holds a slot/)
  })

  test("대기열 폴더의 등록 파일 이름이 pid 가 아니면 지우거나 건너뛰지 않고 실패한다", async () => {
    mkdirSync(slots, { recursive: true })
    writeFileSync(join(slots, "backup.json"), "{}")
    await assert.rejects(queue(3).register(false), /queue entry name is not a pid/)
    assert.equal(existsSync(join(slots, "backup.json")), true)
  })

  test("끝난 pid 의 등록은 회수한다", async () => {
    rows([10, 1, true, true])
    const q = queue(3, { alive: (pid) => pid === process.pid })
    await q.register(false)
    assert.equal(await q.claim(), true)
    await q.cleanup()
    assert.deepEqual(entries(), [])
  })

  test("끝난 pid 가 쓰다 만 등록도 회수한다", async () => {
    mkdirSync(slots, { recursive: true })
    writeFileSync(join(slots, "10.json"), "{")
    const q = queue(3, { alive: (pid) => pid === process.pid })
    await q.register(false)
    assert.equal(existsSync(join(slots, "10.json")), false)
    assert.equal(await q.claim(), true)
    await q.cleanup()
  })

  // 등록 파일을 쓴 시각과 그 pid 를 지금 쓰는 프로세스의 시작 시각(ps 의 lstart)을 정하고, 자리 하나짜리 대기열에서 잡아 본다.
  // pid 는 모두 살아 있다고 답한다
  async function claimBehind(body: string, wroteAt: string, startedAt: string, command = "vim notes.md", code = 0): Promise<boolean> {
    mkdirSync(slots, { recursive: true })
    const file = join(slots, "900004242.json")
    writeFileSync(file, body)
    utimesSync(file, new Date(wroteAt), new Date(wroteAt))
    const lstart = new Date(startedAt).toUTCString().replace(/^(\w+), (\d+) (\w+) (\d+) (\S+) GMT$/, "$1 $3 $2 $5 $4")
    return await withPidTable({ signal: () => {} }, () =>
      withRun(
        (argv) => {
          if (argv[0] !== "ps" || !argv.includes("900004242")) return { ...ok(), code: 1 }
          return { ...ok(` 900004242 ${lstart} ${command}\n`), code }
        },
        async () => {
          const q = queue(1)
          await q.register(false)
          const got = await q.claim()
          await q.cleanup()
          return got
        },
      ),
    )
  }
  const HELD = JSON.stringify({ pid: 900_004_242, ticket: 1, held: true, exclusive: false, slots: 1 })

  test("자리를 쥔 채 죽은 검사의 pid 를 다른 프로세스가 다시 쓰면 그 등록을 회수한다", async () => {
    assert.equal(await claimBehind(HELD, "2026-12-01T00:00:00Z", "2026-12-01T03:00:00Z"), true)
    assert.equal(existsSync(join(slots, "900004242.json")), false)
  })

  test("pid 를 다시 쓴 프로세스의 경로에 slot 이 들어 있어도 대기열 명령이 아니면 회수한다", async () => {
    assert.equal(await claimBehind(HELD, "2026-12-01T00:00:00Z", "2026-12-01T03:00:00Z", "node /w/bugs-slot/server.js"), true)
  })

  test("깨진 등록도 그 pid 를 다른 프로세스가 다시 쓰고 있으면 회수해, 뒤의 검사가 모두 실패하지 않는다", async () => {
    assert.equal(await claimBehind("{", "2026-12-01T00:00:00Z", "2026-12-01T03:00:00Z"), true)
  })

  test("검사가 죽고 몇 초 만에 다른 프로세스가 pid 를 다시 써도 회수하고, 대기열 명령이면 산 검사로 본다", async () => {
    assert.equal(await claimBehind(HELD, "2026-12-01T00:00:00Z", "2026-12-01T00:00:05Z"), true)
    assert.equal(await claimBehind(HELD, "2026-12-01T00:00:00Z", "2026-12-01T00:00:06Z", "node /x/bin/orch.ts slot heavy -- pnpm test"), false)
  })

  test("이미 산 것으로 확인한 pid 도 기다리는 동안 다른 프로그램이 다시 쓰면 회수한다", async () => {
    mkdirSync(slots, { recursive: true })
    const file = join(slots, "900004242.json")
    writeFileSync(file, HELD)
    const wrote = new Date("2026-12-01T00:00:00Z")
    utimesSync(file, wrote, wrote)
    let reused = false
    await withPidTable({ signal: () => {} }, () =>
      withRun(
        (argv) => {
          if (argv[0] !== "ps" || !argv.includes("900004242")) return { ...ok(), code: 1 }
          return ok(reused ? "900004242 Tue Dec  1 03:00:00 2026 vim notes.md\n" : "900004242 Mon Nov 30 23:59:50 2026 node /x/bin/orch.ts slot heavy -- make\n")
        },
        async () => {
          const q = queue(1)
          await q.register(false)
          assert.equal(await q.claim(), false)
          reused = true
          assert.equal(await q.claim(), true)
          await q.cleanup()
        },
      ),
    )
  })

  test("등록이 몇 개든 ps 를 한 번만 불러 물려받은 pid 를 가리고, 그사이 끝난 pid 때문에 1 로 끝나도 나온 줄을 쓴다", async () => {
    mkdirSync(slots, { recursive: true })
    const wrote = new Date("2026-12-01T00:00:00Z")
    const pids = Array.from({ length: 20 }, (_, i) => 900_004_300 + i)
    const file = (pid: number) => join(slots, `${pid}.json`)
    for (const pid of pids) {
      writeFileSync(file(pid), JSON.stringify({ pid, ticket: pid, held: true, exclusive: false, slots: 1 }))
      utimesSync(file(pid), wrote, wrote)
    }
    // 앞의 둘은 다른 프로그램이 물려받았고, 셋째는 ps 가 내지 않는다. 나머지는 등록을 쓰기 전에 시작한 검사다
    const listed = pids
      .filter((pid) => pid !== pids[2])
      .map((pid) => (pid < pids[2] ? `${pid} Tue Dec  1 03:00:00 2026 vim notes.md` : `${pid} Mon Nov 30 23:59:50 2026 node /x/heavy-slot.ts -- make`))
    const asked: string[][] = []
    await withPidTable({ signal: () => {} }, () =>
      withRun(
        (argv) => {
          asked.push(argv)
          return { ...ok(`${listed.join("\n")}\n`), code: 1 }
        },
        () => queue(1).register(false),
      ),
    )
    assert.equal(asked.length, 1)
    assert.equal(asked[0][asked[0].indexOf("-p") + 1].split(",").length, 20)
    assert.deepEqual(
      pids.filter((pid) => !existsSync(file(pid))),
      pids.slice(0, 2),
    )
  })

  test("ps 가 실패하면 출력이 있어도 등록을 남긴다", async () => {
    assert.equal(await claimBehind(HELD, "2026-12-01T00:00:00Z", "2026-12-01T03:00:00Z", "vim notes.md", 127), false)
    assert.equal(existsSync(join(slots, "900004242.json")), true)
  })

  test("등록을 쓰기 전에 시작한 프로세스는 오래 자리를 쥐어도 회수하지 않는다", async () => {
    assert.equal(await claimBehind(HELD, "2026-12-01T03:00:00Z", "2026-12-01T00:00:00Z"), false)
    assert.equal(existsSync(join(slots, "900004242.json")), true)
  })

  // 시계가 바뀌면 산 검사의 시작 시각도 등록을 쓴 시각보다 늦게 나온다(Linux 는 앞으로, macOS 는 뒤로 갈 때)
  for (const [name, command] of [
    ["orch slot heavy 이면", "node /x/bin/orch.ts slot heavy -- pnpm test"],
    ["heavy-slot.ts 이면", "node /x/slot/heavy-slot.ts -- pnpm test"],
    ["비어 있으면", ""],
  ] as const) {
    test(`시작 시각이 등록보다 늦게 나와도 그 pid 의 명령줄이 ${name} 산 검사로 보고 남긴다`, async () => {
      assert.equal(await claimBehind(HELD, "2026-12-01T00:00:00Z", "2026-12-01T03:00:00Z", command), false)
      assert.equal(existsSync(join(slots, "900004242.json")), true)
    })
  }

  test("죽었지만 부모가 거두지 않은 좀비의 등록은 회수하고, 자는 프로세스의 등록은 남긴다", async () => {
    const proc = join(tmp, "proc")
    for (const [state, free] of [
      ["Z b) S", false],
      ["Z", true],
    ] as const) {
      rows([900_004_242, 1, true, true])
      mkdirSync(join(proc, "900004242"), { recursive: true })
      writeFileSync(join(proc, "900004242", "stat"), `900004242 (node) x) ${state} 1 900004242 900004242 0\n`)
      const got = await withPidTable({ signal: () => {} }, () =>
        withRun(
          () => ({ ...ok(), code: 1 }),
          async () => {
            const q = queue(3, { proc })
            await q.register(false)
            const claimed = await q.claim()
            await q.cleanup()
            return claimed
          },
        ),
      )
      assert.equal(got, free, state)
    }
  })

  test("죽은 검사가 남긴 등록과 pid 가 같아도 자기 등록으로 새로 쓴다", async () => {
    mkdirSync(slots, { recursive: true })
    for (const stale of ["{", JSON.stringify({ pid: process.pid, ticket: 1, held: true, exclusive: true, slots: 7 })]) {
      writeFileSync(join(slots, `${process.pid}.json`), stale)
      const q = queue(1, { alive: () => true })
      await q.register(false)
      assert.equal(await q.claim(), true, stale)
      await q.cleanup()
    }
  })

  test("등록 시각이 같으면 pid 가 작은 것이 먼저다", async () => {
    rows([100, 1, false, true], [200, 1, false, false])
    assert.equal(await claim(200), false)
    assert.equal(await claim(100), true)
    // 폴더를 읽은 순서나 글자 순서가 아니라 pid 의 크기로 정한다
    unlinkSync(join(slots, "100.json"))
    unlinkSync(join(slots, "200.json"))
    const pids = Array.from({ length: 12 }, (_, i) => 1_005 - i)
    rows(...pids.map((pid): [number, number, boolean, boolean] => [pid, 1, false, true]))
    for (const pid of pids) assert.equal(await claim(pid), pid === 994, String(pid))
  })

  test("자기 등록이 없으면 자리를 잡지 않고 실패한다", async () => {
    mkdirSync(slots, { recursive: true })
    await assert.rejects(queue(3).claim(), /queue entry is missing/)
  })

  test("명령의 따옴표가 등록을 깨거나 기다리는 등록을 숨기지 않고, 명령은 인자를 그대로 받는다", async () => {
    // 앞에 기다리는 exclusive 등록. alive 가 늘 참이라 회수되지 않는다
    const other = 900_999_001
    rows([other, 1, false, true])
    const quoted = [`a'b`, 'c"d', `'; echo injected; '`, '"$(touch x)"', '\\"']
    const command = [NODE, "-e", "process.exit(0)", ...quoted]
    const run = launch(["--", ...command], { env: slotEnv({ HEAVY_POLL: "0.02" }) })
    await until(() => run.stderr().includes("heavy-slot: waiting"), "앞의 exclusive 를 기다림")
    const own = entries().filter((name) => name !== `${other}.json`)
    assert.deepEqual(own, [`${process.pid}.json`], `등록이 하나가 아니다: ${entries().join(", ")}`)
    const row = JSON.parse(readFileSync(join(slots, own[0]), "utf8")) as { held: boolean; exclusive: boolean }
    assert.deepEqual([row.held, row.exclusive], [false, false])
    assert.equal(run.command(), undefined, "앞에 exclusive 가 기다리는데 명령을 실행했다")
    unlinkSync(join(slots, `${other}.json`))
    const r = await run.done
    assert.equal(r.code, 0, r.stderr)
    // 명령은 셸을 거치지 않고 인자 그대로 지킴이에 넘어간다
    assert.deepEqual(guardedCommand(run.command() as Spawned).slice(-command.length), command)
    assert.deepEqual(entries(), [])
  })

  test("자리를 잡으면 등록에 잡은 시각과 명령줄을 적고, 기다리는 등록에는 적지 않는다", async () => {
    rows([10, 1, true, true])
    const waiting = queue(3, { alive: () => true, command: "pnpm test", now: () => 5_000 })
    await waiting.register(false)
    assert.equal(await waiting.claim(), false)
    const before = JSON.parse(readFileSync(waiting.entry, "utf8")) as Record<string, unknown>
    assert.deepEqual([before.held_at, before.command], [undefined, undefined])
    unlinkSync(join(slots, "10.json"))
    assert.equal(await waiting.claim(), true)
    const after = JSON.parse(readFileSync(waiting.entry, "utf8")) as Record<string, unknown>
    assert.deepEqual([after.held, after.held_at, after.command], [true, 5_000, "pnpm test"])
    await waiting.cleanup()

    const machine = queue(3, { alive: () => true, command: "pnpm test", now: () => 5_000, mode: "machine", raiseMs: 0 })
    await machine.register(false)
    assert.equal((await machine.claimMachine(true)).ok, true)
    const { held_at, command } = JSON.parse(readFileSync(machine.entry, "utf8")) as Record<string, unknown>
    assert.deepEqual([held_at, command], [5_000, "pnpm test"])
    await machine.cleanup()
  })

  test("반납할 때 잠금을 잡지 못해도 자기 등록을 지워, 이 pid 가 끝날 때까지 뒤 검사가 기다리지 않는다", async () => {
    let broken = false
    const lock: SlotDeps["lock"] = (file, fn, stop) => (broken ? Promise.reject(new Error("perl 을 띄우지 못했다")) : mem.lock(file, fn, stop))
    for (const mode of ["fixed", "machine"] as const) {
      broken = false
      const q = queue(3, { alive: () => true, mode, lock })
      await q.register(false)
      assert.equal(entries().length, 1)
      broken = true
      await q.cleanup()
      assert.deepEqual(entries(), [], mode)
    }
  })

  test("원격에 다시 보낸 검사는 자리 하나만 쥐어, 자리가 남은 원격에 뒤 검사가 함께 돈다", async () => {
    const [again, next] = [20, 30].map((pid) => queue(2, { pid, alive: () => true, mode: "remote" }))
    assert.equal(await again.takeRetry(1, 0), true)
    await next.register(false)
    assert.equal(await next.claim(), true)
  })

  test("다른 HEAVY_SLOTS 로 쓰는 대기열에는 등록하지 않는다", async () => {
    rows([10, 1, false, false])
    await assert.rejects(queue(2, { alive: () => true }).register(false), /different HEAVY_SLOTS/)
    assert.deepEqual(entries(), ["10.json"])
  })
})

describe("분류", () => {
  const heavy: Heavy = compileHeavy(SAMPLE)
  const none: Heavy = compileHeavy({})

  for (const [argv, expected] of [
    [["pnpm", "type-check"], "light"],
    [["bash", "-c", "cd /x && pnpm exec tsc -p tsconfig.json && pnpm exec oxlint src"], "light"],
    [["pnpm", "test", "tests/unit/a.test.cjs"], "light"],
    [["pnpm", "test"], "normal"],
    [["pnpm", "build"], "normal"],
    [["pnpm", "lint", "&&", "pnpm", "build"], "normal"],
    [["bash", "scripts/local-ci.sh"], "exclusive"],
    [["node", "tools/browser-check.ts"], "exclusive"],
    [["pnpm", "exec", "vitest", "run", "tests/scenario-region.test.cjs"], "normal"],
    [["sh", "-c", "git status; "], "light"],
    [["python3", "-c", "true"], "normal"],
    // 셸 호출에 옵션이 섞이면 heavy.require_slot 이 있는 저장소에서만 글을 꺼내 본다
    [["bash", "-euo", "pipefail", "-c", "true"], "normal"],
  ] as const) {
    test(`${argv.join(" ")} 는 ${expected} 다`, () => {
      assert.equal(classify([...argv], heavy), expected)
    })
  }

  test("exclusive 와 light 에 함께 맞으면 exclusive 다", () => {
    assert.equal(classify(["echo", "browser"], heavy), "exclusive")
  })

  test("heavy 설정이 없으면 pnpm type-check 도 normal 이다", () => {
    assert.equal(classify(["pnpm", "type-check"], none), "normal")
  })

  test("조각을 나눈 뒤 time 과 괄호를 떼고 본다", () => {
    assert.equal(classify(["bash", "-c", "(time pnpm type-check) | cat"], heavy), "light")
    assert.equal(classify(["/usr/bin/time", "-l", "git", "status"], heavy), "light")
  })

  test("heavy.require_slot 이 있는 저장소에서는 줄바꿈, &, 명령 치환 뒤에 숨은 무거운 명령도 찾고, 없는 저장소의 분류는 바꾸지 않는다", () => {
    const light = ["^(ls|echo)\\b"]
    for (const text of ["ls\nbrowser-check", "ls & browser-check", "echo $(browser-check)", "echo `browser-check`", "ls <(browser-check)"]) {
      assert.equal(classify(["bash", "-c", text], compileHeavy({ light, require_slot: ["browser"] })), "normal", text)
      assert.equal(classify(["bash", "-c", text], compileHeavy({ light })), "light", text)
    }
    assert.equal(classify(["bash", "-c", "ls 2>&1 && echo a >&2"], compileHeavy({ light, require_slot: ["browser"] })), "light", "리다이렉션의 & 에서는 나누지 않는다")
  })

  test("조각이 없는 명령은 light 가 아니다", () => {
    assert.equal(classify(["bash", "-c", " ; "], heavy), "normal")
  })
})

describe("설정", () => {
  test("고정 방식의 자리 수는 명령 옵션, 환경 변수, 기본값 순이고 저장소 heavy.slots 는 쓰지 않는다", async () => {
    const cases: { count: number; settings: Record<string, unknown>; env: Record<string, string>; args: string[] }[] = [
      { count: 3, settings: {}, env: {}, args: [] },
      { count: 3, settings: { slots: 2 }, env: {}, args: [] },
      { count: 4, settings: { slots: 2 }, env: { HEAVY_SLOTS: "4" }, args: [] },
      { count: 5, settings: { slots: 2 }, env: { HEAVY_SLOTS: "4" }, args: ["--slots", "5"] },
      { count: 5, settings: {}, env: { HEAVY_SLOTS: "4" }, args: ["--slots=5"] },
    ]
    for (const { count, settings, env, args } of cases) {
      config(tmp, settings)
      // 다른 자리 수로 쓰는 대기열이면 등록하지 못하고 실패한다. 이미 있는 등록의 자리 수와 같아야 통과한다
      const existing = new Queue(slots, count, { pid: 900_999_002, alive: () => true, lock: mem.lock })
      await existing.register(false)
      try {
        const result = await slot([...args, "--", "true"], { env: slotEnv(env) })
        assert.equal(result.code, 0, `${count}: ${result.stderr}`)
        assert.equal(result.stderr, `heavy-slot: 맥 공용 대기열이 아닌 ${slots} 를 쓴다\n`)
      } finally {
        await existing.cleanup()
      }
    }
  })

  test("저장소의 자리 수가 잘못되면 등록하기 전에 2 로 끝난다", async () => {
    config(tmp, { slots: 0 })
    const result = await slot(["--", "true"], { env: slotEnv() })
    assert.equal(result.code, 2, result.stderr)
    assert.match(result.stderr, /heavy\.slots/)
    assert.deepEqual(entries(), [])
  })

  test("첫 -- 나 옵션이 아닌 첫 인자부터를 명령으로 읽고, 그 뒤의 옵션 꼴 인자는 명령에 남긴다", async () => {
    const held = baseEnv({ HEAVY_SLOT_HELD: "parent" })
    for (const [args, command] of [
      [
        ["make", "--long", "--", "-x"],
        ["make", "--long", "--", "-x"],
      ],
      [["--long", "--excl", "make"], ["make"]],
      [["--slot-dir", slots, "--slots=2", "--", "-x"], ["-x"]],
      [
        ["-", "a"],
        ["-", "a"],
      ],
    ]) {
      const r = await slot(args, { env: held })
      assert.deepEqual([r.code, r.started.execs], [0, [command]], `${args.join(" ")}\n${r.stderr}`)
    }
  })

  test("--slot-dir 는 HEAVY_SLOT_DIR 보다 앞선다", async () => {
    const other = join(tmp, "other-slots")
    const run = launch(["--slot-dir", other, "--", "true"], { env: slotEnv(), decide: (call) => (isGate(call) ? 0 : "hold") })
    const done = await during(run, async () => {
      const { child } = await running(run)
      assert.deepEqual([entries(other), entries()], [[`${process.pid}.json`], []])
      child.finish(0)
    })
    assert.equal(done.code, 0)
  })

  test("모르거나 여럿에 맞는 옵션, 값이 빠지거나 틀린 옵션, 빠진 명령은 아무것도 실행하지 않고 2 로 끝난다", async () => {
    for (const args of [
      [],
      ["--"],
      ["--slots", "2"],
      ["-x", "make"],
      ["--nope", "--", "make"],
      ["--slot", "2", "--", "make"],
      ["--exclusive=1", "--", "make"],
      ["--slots"],
      ...["0", "-1", "1.5", "1e1", "two", "", "99999999999999999999"].map((count) => ["--slots", count, "--", "make"]),
    ]) {
      const r = await slot(args, { env: baseEnv({ HEAVY_SLOT_HELD: "parent" }) })
      assert.deepEqual([r.code, r.started.execs], [2, []], args.join(" "))
    }
    for (const flag of ["-h", "--help"]) {
      const r = await slot([flag], { env: slotEnv() })
      assert.deepEqual([r.code, r.started.spawned, r.stdout.includes("--exclusive")], [0, [], true], flag)
    }
  })

  test("heavy.light 에 맞는 명령은 대기열과 메모리 대기를 거치지 않고 이 프로세스를 명령으로 바꾼다", async () => {
    config(tmp, SAMPLE)
    const r = await slot(["--", "true"], { env: slotEnv() })
    assert.equal(r.code, 0, r.stderr)
    assert.deepEqual(r.started.execs, [["true"]])
    assert.deepEqual(r.started.spawned, [], "가벼운 명령인데 메모리 대기를 거쳤다")
    assert.equal(existsSync(slots), false, "가벼운 명령인데 대기열 폴더를 만들었다")
  })

  test("heavy 설정이 없으면 같은 명령도 자리를 쓰고 메모리 대기를 거친다", async () => {
    const r = await slot(["--", "true"], { env: slotEnv() })
    assert.equal(r.code, 0, r.stderr)
    assert.deepEqual(
      r.started.spawned.map((call) => isGate(call)),
      [true, false],
      "메모리 대기 뒤에 명령을 띄운다",
    )
    assert.deepEqual(guardedCommand(r.started.spawned[0]), ["bash", gate])
    assert.deepEqual(r.started.execs, [])
    assert.deepEqual(entries(), [])
  })

  test("heavy.light 의 정규식이 틀리면 등록하지 않고 2 로 끝난다", async () => {
    config(tmp, { light: ["("] })
    const r = await slot(["--", "true"], { env: slotEnv() })
    assert.equal(r.code, 2, r.stderr)
    assert.match(r.stderr, /^heavy-slot: 설정 파일의 heavy\.light\[0\] 는 정규식으로 읽혀야 한다\(.+\): "\("$/m)
    assert.deepEqual(entries(), [])
  })

  // 직접 실행할 때 main 이 던진 예외를 1 과 `heavy-slot: <이유>` 줄로 바꾸는 것은 heavy-slot.ts 맨 아래 블록이다
  for (const [name, value] of [
    ["HEAVY_POLL", "soon"],
    ["HEAVY_IDLE_WAIT", "-1"],
    ["HEAVY_RAISE_SEC", " "],
  ] as const) {
    test(`${name}=${value} 처럼 0 이상의 초가 아니면 등록하지 않고 실패한다`, async () => {
      const r = await slot(["--", "true"], { env: slotEnv({ [name]: value }) })
      assert.equal(r.code, 1, r.stderr)
      assert.ok(r.stderr.includes(`${name} 는 0 이상의 초여야 한다: ${value}`), r.stderr)
      assert.deepEqual(r.started.spawned, [], "틀린 값인데 메모리 대기를 거쳤다")
      assert.deepEqual(entries(), [])
    })
  }

  test("heavy.light 에 맞는 명령의 없음과 실행 불가는 프로세스 교체가 정한다", async () => {
    config(tmp, { light: ["light-"] })
    const missing = join(tmp, "light-missing")
    const r = await slot(["--", missing], { env: slotEnv(), execCode: (argv) => (argv[0] === missing ? 127 : 126) })
    assert.equal(r.code, 127, r.stderr)
    assert.equal(existsSync(slots), false, "가벼운 명령인데 대기열 폴더를 만들었다")
  })

  test("heavy 의 값이 문자열 목록이 아니면 2 다", async () => {
    config(tmp, { wait_idle: "image-build" })
    const r = await slot(["--exclusive", "--", "true"], { env: slotEnv() })
    assert.equal(r.code, 2, r.stderr)
    assert.match(r.stderr, /heavy\.wait_idle 는 정규식 문자열 목록이어야 한다/)
    assert.deepEqual(entries(), [])
  })
})

describe("명령 수명", () => {
  test("--exclusive, HEAVY_EXCLUSIVE=1, heavy.exclusive 는 가벼운 명령이어도 exclusive 로 자리를 잡고, 아무것도 없으면 아니다", async () => {
    for (const [name, options, extra, heavy, exclusive] of [
      ["옵션", ["--exclusive"], {}, {}, true],
      ["옵션과 light", ["--exclusive"], {}, { light: ["^sleep"] }, true],
      ["환경 변수", [], { HEAVY_EXCLUSIVE: "1" }, {}, true],
      ["환경 변수와 light", [], { HEAVY_EXCLUSIVE: "1" }, { light: ["^sleep"] }, true],
      ["설정", [], {}, { exclusive: ["^sleep"] }, true],
      ["없음", [], { HEAVY_EXCLUSIVE: "0" }, {}, false],
    ] as [string, string[], Record<string, string>, Record<string, unknown>, boolean][]) {
      config(tmp, heavy)
      const run = launch([...options, "--", "sleep", "1"], { env: slotEnv(extra), decide: (call) => (isGate(call) ? 0 : "hold") })
      const done = await during(run, async () => {
        const command = await running(run)
        const row = JSON.parse(readFileSync(join(slots, `${process.pid}.json`), "utf8"))
        assert.deepEqual([row.held, row.exclusive], [true, exclusive], name)
        command.child.finish(0)
      })
      assert.equal(done.code, 0)
    }
  })

  test("MEM_GATE 가 없으면 이 저장소의 mem-gate 로 메모리를 기다리고, 필요한 메모리를 적지 않았으면 그 값을 넘기지 않는다", async () => {
    const r = await slot(["--", "true"], { env: slotEnv({ MEM_GATE: "" }) })
    assert.equal(r.code, 0, r.stderr)
    const [first, command] = r.started.spawned
    assert.match(guardedCommand(first).join(" "), /slot\/mem-gate\.ts$/)
    assert.equal(first.options.env?.HEAVY_NEED_GB, undefined)
    assert.equal(guardedCommand(command).at(-1), "true")
  })

  test("컴퓨터 설정의 안전 상한이 틀리면 아무것도 띄우지 않고 2 로 끝난다", async () => {
    machineConfig({ slot_max: 0 })
    const bad = await slot(["--", "true"], { env: baseEnv({ MEM_GATE: gate }) })
    assert.deepEqual([bad.code, bad.started.spawned, bad.started.execs], [2, [], []], bad.stderr)
    assert.equal((await slot(["--", "true"], { env: slotEnv() })).code, 0, "안전 상한을 쓰지 않는 고정 방식은 그 설정에 막히지 않는다")
  })

  test("Gradle 의 JAVA_HOME 이 잘못되면 자리가 찼어도 기다리지 않고 실패한다", async () => {
    const holder = new Queue(slots, 1, { pid: 900_999_003, alive: () => true, lock: mem.lock })
    await holder.register(false)
    assert.equal(await holder.claim(), true)
    try {
      // 없는 java 는 run 이 127 로 답한다
      const r = await slot(["--slots", "1", "--", "./gradlew", "test"], { env: slotEnv({ JAVA_HOME: "./missing-jdk" }), java: () => 127 })
      assert.equal(r.code, 127, r.stderr)
      assert.match(r.stderr, /Gradle 을 시작할 Java 를 실행하지 못했다/)
      assert.deepEqual(
        r.started.calls.filter((argv) => basename(argv[0]) === "java"),
        [["./missing-jdk/bin/java", "-version"]],
      )
      assert.deepEqual(entries(), ["900999003.json"])
      assert.deepEqual(r.started.spawned, [])
    } finally {
      await holder.cleanup()
    }
  })

  test("Java 없는 맥에서 원격을 기다리는 동안 컴퓨터가 잠들었다 깨도 잠든 시간으로 끝내지 않고 원격에 다시 보낸다", async (t) => {
    mkdirSync(join(tmp, ".git"))
    mkdirSync(join(tmp, ".orch"))
    writeFileSync(join(tmp, ".orch/config.json"), JSON.stringify({ remote: { host: "homeserver", commands: ["gradlew"] } }))
    const now = Date.now.bind(Date)
    let slept = 0
    t.mock.method(Date, "now", () => now() + slept)
    let sends = 0
    const run = launch(["--", "./gradlew", "test"], {
      env: slotEnv({ JAVA_HOME: "./missing-jdk", HEAVY_POLL: "0.1", HEAVY_STATE_WAIT: "1800" }),
      java: () => 127,
      deps: {
        sshHostname: () => "homeserver.example",
        runRemote: () => Promise.resolve(++sends === 1 ? { kind: "unavailable", reason: "원격 메모리가 모자라 받지 않았다", refused: true } : { kind: "result", code: 0 }),
      },
    })
    await until(() => run.stderr().includes("다시 시도한다"), "첫 거절")
    await new Promise((resolve) => setTimeout(resolve, 30))
    slept = 8 * 3600 * 1000
    const r = await run.done
    assert.equal(r.code, 0, r.stderr)
    assert.equal(sends, 2)
    assert.doesNotMatch(r.stderr, /Gradle 을 시작할 Java 를 실행하지 못했다/)
  })

  test("Gradle 실행과 사전 확인에 같은 작업 폴더와 env 의 JAVA_HOME 을 쓴다", async () => {
    const cwd = join(tmp, "project")
    mkdirSync(join(cwd, "jdk home", "bin"), { recursive: true })
    writeFileSync(join(cwd, "gradlew"), "#!/bin/sh\n", { mode: 0o755 })
    const order: string[] = []
    const seen: { cwd?: string; javaHome?: string }[] = []
    const command = ["/usr/bin/env", "JAVA_HOME=./jdk home", "./gradlew", "test"]
    const r = await slot(["--", ...command], {
      cwd,
      env: slotEnv({ JAVA_HOME: "/missing-parent-jdk" }),
      java: (argv, opts) => {
        order.push("java")
        seen.push({ cwd: opts.cwd, javaHome: opts.env?.JAVA_HOME })
        assert.deepEqual(argv, ["./jdk home/bin/java", "-version"])
        return 0
      },
      decide: (call) => {
        order.push(isGate(call) ? "gate" : "command")
        return 0
      },
    })
    assert.equal(r.code, 0, r.stderr)
    assert.deepEqual(order, ["java", "gate", "command"])
    assert.deepEqual(seen, [{ cwd, javaHome: "./jdk home" }])
    const launched = r.started.command() as Spawned
    assert.deepEqual(guardedCommand(launched).slice(-command.length), command)
    assert.equal(launched.options.env?.JAVA_HOME, "/missing-parent-jdk", "명령은 env 명령이 JAVA_HOME 을 바꾼다")
  })

  test("메모리 대기의 실패와 명령의 종료 코드를 내고 자리를 반납한다", async () => {
    const cmd = ["--exclusive", "--", NODE, "-e", "process.exit(7)"]
    const failed = await slot(cmd, { env: slotEnv(), decide: (call) => (isGate(call) ? 9 : 7) })
    assert.equal(failed.code, 9)
    assert.equal(failed.started.command(), undefined, "메모리 대기가 실패했는데 명령을 띄웠다")
    assert.equal((await slot(cmd, { env: slotEnv(), decide: (call) => (isGate(call) ? 0 : 7) })).code, 7)
    assert.deepEqual(entries(), [])
  })

  test("없는 명령은 띄우지 않고 127, 실행할 수 없으면 126 이며 자리를 반납한다", async () => {
    const missing = await slot(["--exclusive", "--", join(tmp, "missing")], { env: slotEnv() })
    assert.equal(missing.code, 127, missing.stderr)
    assert.match(missing.stderr, /heavy-slot: command not found: /)
    const noExec = join(tmp, "no-exec")
    writeFileSync(noExec, "#!/bin/sh\nexit 0\n", { mode: 0o644 })
    const denied = await slot(["--exclusive", "--", noExec], { env: slotEnv() })
    assert.equal(denied.code, 126, denied.stderr)
    assert.ok(denied.stderr.includes(`heavy-slot: command is not executable: ${noExec}`), denied.stderr)
    assert.equal(missing.started.command(), undefined)
    assert.equal(denied.started.command(), undefined)
    assert.deepEqual(entries(), [])
  })

  test("명령이 신호로 죽거나 종료 코드 없이 끝나면 성공으로 알리지 않는다", async () => {
    for (const [signal, code] of [
      ["SIGKILL", 137],
      [null, 1],
    ] as const) {
      const run = launch(["--", "true"], { env: slotEnv(), decide: (call) => (isGate(call) ? 0 : "hold") })
      const { child } = await running(run)
      child.emit("exit", null, signal)
      assert.equal((await run.done).code, code)
    }
  })

  test("지킴이를 띄우지 못하면 까닭마다 다른 코드로 끝나고 자리를 반납하며, 띄운 뒤의 오류로는 명령을 끝난 것으로 보지 않는다", async () => {
    for (const [reason, code] of [
      ["ENOENT", 127],
      ["EACCES", 126],
      ["EAGAIN", 1],
    ] as const) {
      const spawn = (() => {
        const child = new EventEmitter()
        setImmediate(() => child.emit("error", Object.assign(new Error(reason), { code: reason })))
        return child
      }) as unknown as SlotDeps["spawn"]
      const run = launch(["--", "true"], { env: slotEnv(), deps: { spawn } })
      let ended = false
      void run.done.then(() => (ended = true))
      await until(() => ended, `${reason} 로 끝나기`, 1_000)
      assert.deepEqual([(await run.done).code, entries()], [code, []], reason)
    }
    const run = launch(["--", "true"], { env: slotEnv(), decide: (call) => (isGate(call) ? 0 : "hold") })
    const { child } = await running(run)
    child.emit("error", Object.assign(new Error("kill"), { code: "ENOENT" }))
    child.finish(3)
    assert.equal((await run.done).code, 3)
  })

  test("Gradle 명령일 때만 Java 를 확인한다", async () => {
    for (const name of ["gradle", "gradlew"]) writeFileSync(join(tmp, name), "#!/bin/sh\n", { mode: 0o755 })
    const asked = async (command: string[], extra: Record<string, string> = {}) => {
      const r = await slot(["--", ...command], { env: { ...slotEnv(extra), ...(extra.JAVA_HOME ? {} : { JAVA_HOME: undefined }) }, java: () => 127 })
      return [r.code, r.started.calls.filter((argv) => basename(argv[0]) === "java").map((argv) => argv[0])]
    }
    assert.deepEqual(await asked(["true"], { JAVA_HOME: "/jdk" }), [0, []])
    assert.deepEqual(await asked([join(tmp, "gradle"), "test"]), [127, ["java"]])
    assert.deepEqual(await asked(["env", "JAVA_HOME=/other", join(tmp, "gradlew"), "test"], { JAVA_HOME: "/jdk" }), [127, ["/other/bin/java"]])
    assert.deepEqual(await asked(["env", "A=1"]), [0, []], "env 뒤에 명령이 없다")
    // gradlew 와 같이 AIX 의 JDK 자리를 먼저 본다
    mkdirSync(join(tmp, "jre/sh"), { recursive: true })
    writeFileSync(join(tmp, "jre/sh/java"), "", { mode: 0o755 })
    assert.deepEqual(await asked([join(tmp, "gradle"), "test"], { JAVA_HOME: tmp }), [127, [join(tmp, "jre/sh/java")]])
  })

  test("중첩 호출은 대기열과 메모리 대기를 거치지 않고 이 프로세스를 명령으로 바꾼다", async () => {
    const r = await slot(["--", NODE, "-e", "process.exit(7)"], { env: baseEnv({ HEAVY_SLOT_HELD: "parent", MEM_GATE: "/missing" }), execCode: () => 7 })
    assert.equal(r.code, 7, r.stderr)
    assert.deepEqual(r.started.execs, [[NODE, "-e", "process.exit(7)"]])
    assert.deepEqual(r.started.spawned, [])
  })

  test("명령에는 HEAVY_SLOT_HELD 로 자기 pid 를 물려 안쪽 heavy-slot 이 대기열을 건너뛰게 한다", async () => {
    const r = await slot(["--exclusive", "--", "true"], { env: slotEnv() })
    assert.equal(r.code, 0, r.stderr)
    assert.equal((r.started.command() as Spawned).options.env?.HEAVY_SLOT_HELD, String(process.pid))
  })

  test("명령은 신호를 받으면 그룹에 TERM 을 보내고 명령이 끝난 뒤에 자리를 반납한다", async () => {
    const run = launch(["--exclusive", "--", "true"], { env: slotEnv(), decide: (call) => (isGate(call) ? 0 : "hold") })
    const command = await running(run)
    assert.deepEqual(entries(), [`${process.pid}.json`], "명령이 도는 동안 자리를 쥔다")
    run.signal("SIGTERM")
    const r = await run.done
    assert.equal(r.code, 143, r.stderr)
    assert.deepEqual(run.sent, [`SIGTERM ${command.pid}`])
    assert.deepEqual(entries(), [])
  })
})

describe("신호", () => {
  test("명령을 돌리는 중에 SIGINT 를 받으면 명령을 끝내고 130 으로 끝난다", async () => {
    const run = launch(["--exclusive", "--", "true"], { env: slotEnv(), decide: (call) => (isGate(call) ? 0 : "hold") })
    const command = await running(run)
    run.signal("SIGINT")
    const r = await run.done
    assert.equal(r.code, 130, r.stderr)
    assert.deepEqual(run.sent, [`SIGTERM ${command.pid}`])
    assert.deepEqual(entries(), [])
  })

  test("ps 가 신호로 죽고 heavy-slot 도 TERM 을 받았으면 1 이 아니라 143 이다", async () => {
    config(tmp, { wait_idle: ["anything"] })
    let run: Started | undefined = undefined
    // 터미널의 신호가 그룹 전체에 간 것처럼, ps 를 기다리는 동안 heavy-slot 에도 TERM 이 오고 ps 는 TERM 으로 죽는다
    run = launch(["--", NODE, "-e", ""], {
      env: slotEnv(),
      ps: () => {
        run?.signal("SIGTERM")
        return { code: 143, stdout: "", stderr: "", timedOut: false }
      },
    })
    const r = await run.done
    assert.equal(r.code, 143, r.stdout + r.stderr)
    assert.deepEqual(entries(), [])
  })

  test("자리를 잡는 사이에 신호가 오면 메모리 대기와 명령을 띄우지 않고 등록을 지운다", async () => {
    let run: Started | undefined = undefined
    const lock: SlotDeps["lock"] = async (file, fn, stop) => {
      const got = await mem.lock(file, fn, stop)
      if (got === true) run?.signal("SIGTERM")
      return got
    }
    run = launch(["--", "true"], { env: slotEnv(), deps: { lock } })
    assert.equal((await run.done).code, 143)
    assert.deepEqual([run.spawned, run.sent, entries()], [[], [], []])
  })

  test("명령이 끝나고 자리를 반납하는 사이 신호가 오면, 다른 프로세스가 다시 쓸 수 있는 끝난 명령의 pid 에 신호를 보내지 않는다", async () => {
    let returned = false
    const lock: SlotDeps["lock"] = async (file, fn, stop) => {
      if (run.command() && !returned) {
        returned = true
        run.signal("SIGTERM")
      }
      return mem.lock(file, fn, stop)
    }
    const run: Started = launch(["--", "true"], { env: slotEnv(), deps: { lock } })
    assert.equal((await run.done).code, 0)
    await new Promise((resolve) => setTimeout(resolve, 100))
    assert.deepEqual([returned, run.sent, entries()], [true, [], []])
  })

  test("INT, TERM, HUP 에 같은 처리기를 건다", async (t) => {
    const handlers = new Map<string, (signal: NodeJS.Signals) => void>()
    const on = process.on.bind(process) as (name: string, handler: (...args: unknown[]) => void) => NodeJS.Process
    t.mock.method(process, "on", (name: string, handler: (signal: NodeJS.Signals) => void) => {
      if (!name.startsWith("SIG")) return on(name, handler as (...args: unknown[]) => void)
      handlers.set(name, handler)
      return process
    })
    const kids = children((call) => (isGate(call) ? 0 : "hold"))
    const deps = { lock: mem.lock, spawn: kids.spawn, killGroup: kids.killGroup, alive: () => true }
    const done = inProcess(() => heavySlot(["--", "true"], deps), { env: slotEnv(), cwd: tmp, runner: () => ok() })
    await until(() => kids.spawned.length === 2, "명령 시작")
    const names = [...handlers.keys()].sort()
    // 처리기가 빠져도 명령을 끝내 테스트가 멈추지 않게 한다
    const hup = handlers.get("SIGHUP")
    if (hup) hup("SIGHUP")
    else kids.spawned[1].child.finish(0)
    assert.deepEqual([(await done).code, names], [129, ["SIGHUP", "SIGINT", "SIGTERM"]])
  })

  test("메모리 대기를 끄는 사이 그 대기가 성공으로 끝나도 명령을 띄우지 않는다", async () => {
    const run = launch(["--", "true"], {
      env: slotEnv(),
      decide: () => "hold",
      deps: { killGroup: () => run.spawned[0].child.finish(0) },
    })
    await until(() => run.spawned.length === 1, "메모리 대기")
    run.signal("SIGTERM")
    const stop = setTimeout(() => run.command()?.child.finish(0), 1_000)
    const done = await run.done
    clearTimeout(stop)
    assert.deepEqual([done.code, run.command()], [143, undefined])
    assert.deepEqual(entries(), [])
  })

  for (const [stopped, code] of [
    [true, 143],
    [false, 1],
  ] as const)
    test(`wait_idle 을 보는 ps 가 신호로 죽었을 때 heavy-slot 이 신호를 ${stopped ? "받았으면 143" : "받지 않았으면 성공이 아니라 1"} 로 끝난다`, async () => {
      config(tmp, { wait_idle: ["anything"] })
      let asked = 0
      // 첫 ps 는 부른 쪽을 찾는 것이고, 등록한 뒤의 둘째가 wait_idle 을 본다
      const run: Started = launch(["--", "true"], {
        env: slotEnv(),
        ps: () => {
          if (++asked < 2) return ok()
          if (stopped) setTimeout(() => run.signal("SIGTERM"), 10)
          return { code: 143, stdout: "", stderr: "", timedOut: false }
        },
      })
      assert.equal((await run.done).code, code)
      assert.deepEqual([asked, run.spawned, entries()], [2, [], []])
    })

  test("queue.lock 을 다른 쪽이 쥐면 등록을 기다리고, 놓으면 명령을 실행한다", async () => {
    mkdirSync(slots, { recursive: true })
    const lockFile = join(realpathSync(slots), "queue.lock")
    const release = mem.hold(lockFile)
    const run = launch(["--exclusive", "--", "true"], { env: slotEnv() })
    await until(() => mem.waiters(lockFile) === 1, "잠금 기다림")
    assert.deepEqual(entries(), [], "잠금을 잡지 않고 등록했다")
    assert.deepEqual(run.spawned, [])
    release()
    const r = await run.done
    assert.equal(r.code, 0, r.stderr)
    assert.notEqual(run.command(), undefined)
    assert.deepEqual(entries(), [])
  })

  test("queue.lock 을 다른 쪽이 쥔 동안 SIGTERM 을 받으면 기다림을 멈추고 143 으로 끝난다", async () => {
    mkdirSync(slots, { recursive: true })
    const lockFile = join(realpathSync(slots), "queue.lock")
    const release = mem.hold(lockFile)
    const run = launch(["--exclusive", "--", "true"], { env: slotEnv() })
    await until(() => mem.waiters(lockFile) === 1, "잠금 기다림")
    run.signal("SIGTERM")
    const r = await run.done
    assert.equal(r.code, 143, r.stderr)
    assert.equal(mem.waiters(lockFile), 0, "잠금 기다림이 남았다")
    assert.deepEqual(run.spawned, [])
    assert.deepEqual(entries(), [])
    release()
  })
})

describe("wait_idle", () => {
  // 이 프로세스(heavy-slot)와 그 밖의 프로세스 줄. [pid, ppid, 명령줄]
  const table = (...rows: [number, number, string][]) => ok(rows.map(([pid, ppid, command]) => `${pid} ${ppid} ${command}`).join("\n") + "\n")
  const MARK = "idle-image-build"

  test("맞는 프로세스가 끝날 때까지 자리를 잡지 않고, 끝나면 명령을 실행한다", async () => {
    config(tmp, { wait_idle: [MARK] })
    let busy = true
    const run = launch(["--", "true"], {
      env: slotEnv({ HEAVY_POLL: "0.02" }),
      ps: () => (busy ? table([process.pid, 1, "node heavy-slot.ts"], [900_004_242, 1, `docker build ${MARK}`]) : table([process.pid, 1, "node heavy-slot.ts"])),
    })
    await until(() => run.stderr().includes("waiting for idle"), "wait_idle 대기")
    assert.equal(entries().length, 1)
    const row = JSON.parse(readFileSync(join(slots, entries()[0]), "utf8")) as { held: boolean }
    assert.equal(row.held, false, "무거운 프로세스가 도는데 자리를 잡았다")
    assert.deepEqual(run.spawned, [], "무거운 프로세스가 도는데 명령을 실행했다")
    busy = false
    const r = await run.done
    assert.equal(r.code, 0, r.stderr)
    assert.match(r.stderr, new RegExp(`heavy-slot: waiting for idle: docker build ${MARK}`))
    assert.notEqual(run.command(), undefined)
    assert.deepEqual(entries(), [])
  })

  test("wait_idle 에 여러 개를 적으면 그중 하나에만 맞는 프로세스가 돌아도 시작하지 않는다", async () => {
    config(tmp, { wait_idle: ["other-build", MARK] })
    const r = await slot(["--", "true"], {
      env: slotEnv({ HEAVY_IDLE_WAIT: "0" }),
      ps: () => table([process.pid, 1, "node heavy-slot.ts"], [900_004_242, 1, `docker build ${MARK}`]),
    })
    assert.equal(r.code, 124, r.stderr)
    assert.equal(r.started.command(), undefined)
  })

  test("맞지 않는 프로세스, 다른 heavy-slot 의 여러 자식, 서로를 부모로 적은 프로세스 줄 때문에는 기다리지 않는다", async () => {
    config(tmp, { wait_idle: [MARK] })
    const holder = new Queue(slots, 3, { pid: 5000, alive: () => true, lock: mem.lock })
    await holder.register(false)
    const r = await slot(["--", "true"], {
      env: slotEnv({ HEAVY_POLL: "0.02", HEAVY_IDLE_WAIT: "0.1" }),
      ps: () =>
        table(
          [900_004_242, 1, "vim notes.md"],
          [process.pid, 4001, "node heavy-slot.ts"],
          [4001, 4002, "sh"],
          [4002, 4001, "sh"],
          [5000, 5003, "node heavy-slot.ts -- sh"],
          [5001, 5000, MARK],
          [5002, 5000, MARK],
          [5003, 5000, MARK],
        ),
    })
    assert.equal(r.code, 0, r.stdout + r.stderr)
    assert.doesNotMatch(r.stderr, /waiting for idle/)
    await holder.cleanup()
  })

  test("맥 공용 대기열에서는 기다리는 동안 등록에 idle 을 남기고, 자리를 잡으려 할 때 지운다", async () => {
    config(tmp, { wait_idle: [MARK] })
    let busy = true
    const run = launch(["--long", "--", "true"], {
      env: baseEnv({ MEM_GATE: gate, ORCH_CAPACITY_FORCE: "memory", HEAVY_POLL: "0.02" }),
      ps: () => (busy ? table([process.pid, 1, "node heavy-slot.ts"], [900_004_242, 1, `docker build ${MARK}`]) : table([process.pid, 1, "node heavy-slot.ts"])),
    })
    const row = () => JSON.parse(readFileSync(join(machineSlots(), `${process.pid}.json`), "utf8")) as { idle?: boolean; lane: string }
    await until(() => run.stderr().includes("waiting for idle"), "wait_idle 대기")
    await until(() => row().idle === true, "idle 표시")
    busy = false
    await until(() => run.stderr().includes("이 컴퓨터가 바쁘다"), "맥 상태 대기")
    assert.deepEqual([row().idle, row().lane], [undefined, "long"])
    run.signal("SIGTERM")
    assert.equal((await run.done).code, 143)
  })

  test("자기 명령줄이 wait_idle 에 맞아도 기다리지 않는다", async () => {
    config(tmp, { wait_idle: [MARK] })
    const r = await slot(["--", NODE, "-e", "", MARK], {
      env: slotEnv({ HEAVY_POLL: "0.02", HEAVY_IDLE_WAIT: "1" }),
      ps: () => table([process.pid, 1, `node heavy-slot.ts -- node -e '' ${MARK}`]),
    })
    assert.equal(r.code, 0, r.stdout + r.stderr)
    assert.doesNotMatch(r.stderr, /waiting for idle/)
  })

  test("자기가 프로세스 목록을 읽으려고 띄운 ps 가 wait_idle 에 맞아도 기다리지 않는다", async () => {
    config(tmp, { wait_idle: ["ps -axo"] })
    const r = await slot(["--", "true"], {
      env: slotEnv({ HEAVY_IDLE_WAIT: "0" }),
      ps: () => table([process.pid, 1, "node heavy-slot.ts"], [900_004_242, process.pid, "ps -axo pid=,ppid=,command="]),
    })
    assert.equal(r.code, 0, r.stdout + r.stderr)
  })

  test("다른 heavy-slot 이 자리를 쥐고 돌리는 명령은 기다리지 않는다", async () => {
    config(tmp, { wait_idle: [MARK] })
    // 다른 heavy-slot(5000)이 등록돼 있고, 그 자식(5001)이 맞는 명령을 돌린다
    const holder = new Queue(slots, 3, { pid: 5000, alive: () => true, lock: mem.lock })
    await holder.register(false)
    assert.equal(await holder.claim(), true)
    const r = await slot(["--", NODE, "-e", ""], {
      env: slotEnv({ HEAVY_POLL: "0.02", HEAVY_IDLE_WAIT: "1" }),
      ps: () => table([process.pid, 1, "node heavy-slot.ts"], [5000, 1, "node heavy-slot.ts -- sh"], [5001, 5000, `perl -e guard ${MARK}`]),
    })
    assert.equal(r.code, 0, r.stdout + r.stderr)
    assert.doesNotMatch(r.stderr, /waiting for idle/)
    await holder.cleanup()
  })

  test("등록된 heavy-slot 의 조상만 명령줄이 맞아도 기다리지 않는다", async () => {
    config(tmp, { wait_idle: [MARK] })
    // 표지는 상위 프로세스(4999, heavy-slot 을 띄운 node)의 명령줄에만 있다
    const holder = new Queue(slots, 3, { pid: 5000, alive: () => true, lock: mem.lock })
    await holder.register(false)
    assert.equal(await holder.claim(), true)
    const r = await slot(["--", NODE, "-e", ""], {
      env: slotEnv({ HEAVY_POLL: "0.02", HEAVY_IDLE_WAIT: "1" }),
      ps: () => table([process.pid, 1, "node heavy-slot.ts"], [4999, 1, `node -e spawn ${MARK}`], [5000, 4999, "node heavy-slot.ts -- sh"], [5001, 5000, "perl -e guard"]),
    })
    assert.equal(r.code, 0, r.stdout + r.stderr)
    assert.doesNotMatch(r.stderr, /waiting for idle/)
    await holder.cleanup()
  })

  test("등록되지 않은 프로세스는 조상이 같아도 기다린다", async () => {
    config(tmp, { wait_idle: [MARK] })
    // 맞는 프로세스(900006001)가 이 heavy-slot 과 같은 부모(900006000)를 가져도 자기의 조상이나 자손이 아니면 기다린다
    const r = await slot(["--", NODE, "-e", ""], {
      env: slotEnv({ HEAVY_POLL: "0.02", HEAVY_IDLE_WAIT: "0.05" }),
      ps: () => table([900_006_000, 1, "zsh"], [process.pid, 900_006_000, "node heavy-slot.ts"], [900_006_001, 900_006_000, `docker build ${MARK}`]),
    })
    assert.equal(r.code, 124, r.stdout + r.stderr)
  })

  test("HEAVY_IDLE_WAIT 를 넘으면 대기 초과 줄을 내고 등록을 지운 뒤 124 로 끝난다", async () => {
    config(tmp, { wait_idle: [MARK] })
    // 초 자리는 원문(` 0.10`)이 아니라 읽은 값이다
    const r = await slot(["--", NODE, "-e", ""], {
      env: slotEnv({ HEAVY_POLL: "0.02", HEAVY_IDLE_WAIT: " 0.10" }),
      ps: () => table([process.pid, 1, "node heavy-slot.ts"], [900_004_242, 1, `docker build ${MARK}`]),
    })
    assert.equal(r.code, 124, r.stdout + r.stderr)
    assert.match(r.stdout, new RegExp(`^heavy-slot: wait_idle 대기가 0.1초를 넘었다: docker build ${MARK}\\. 다음: 그 프로세스가 끝난 뒤`, "m"))
    assert.deepEqual(r.started.spawned, [])
    assert.deepEqual(entries(), [])
  })

  test("기다리는 동안 컴퓨터가 잠들었다 깨도 잠든 시간은 HEAVY_IDLE_WAIT 에 넣지 않는다", async (t) => {
    config(tmp, { wait_idle: [MARK] })
    const now = Date.now.bind(Date)
    let slept = 0
    t.mock.method(Date, "now", () => now() + slept)
    let busy = true
    let looks = 0
    const run = launch(["--", "true"], {
      env: slotEnv({ HEAVY_POLL: "0.1", HEAVY_IDLE_WAIT: "1800" }),
      ps: () => {
        looks++
        return busy ? table([process.pid, 1, "node heavy-slot.ts"], [900_004_242, 1, `docker build ${MARK}`]) : table([process.pid, 1, "node heavy-slot.ts"])
      },
    })
    await until(() => run.stderr().includes("waiting for idle"), "wait_idle 대기")
    await new Promise((resolve) => setTimeout(resolve, 30))
    slept = 8 * 3600 * 1000
    const seen = looks
    let ended = false
    void run.done.then(() => (ended = true))
    await until(() => looks >= seen + 2 || ended, "깬 뒤 다시 보기")
    busy = false
    const r = await run.done
    assert.equal(r.code, 0, r.stdout + r.stderr)
    assert.deepEqual(entries(), [])
  })

  test("기다리는 동안 시계가 되돌아가도 HEAVY_IDLE_WAIT 를 넘기면 끝난다", async (t) => {
    config(tmp, { wait_idle: [MARK] })
    const now = Date.now.bind(Date)
    let reads = 0
    // 읽을 때마다 1분씩 되돌아간다
    t.mock.method(Date, "now", () => now() - reads++ * 60_000)
    const run = launch(["--", "true"], { env: slotEnv({ HEAVY_POLL: "0.02", HEAVY_IDLE_WAIT: "0.1" }), ps: () => table([process.pid, 1, "node heavy-slot.ts"], [900_004_242, 1, MARK]) })
    const stop = setTimeout(() => run.signal("SIGTERM"), 1_000)
    assert.equal((await run.done).code, 124)
    clearTimeout(stop)
  })

  test("wait_idle 을 적지 않은 저장소의 검사는 ps 를 읽지 못해도 돈다", async () => {
    const r = await slot(["--", "true"], { env: slotEnv(), ps: () => ({ code: 127, stdout: "", stderr: "ps: not found\n", timedOut: false }) })
    assert.equal(r.code, 0, r.stderr)
    assert.notEqual(r.started.command(), undefined)
  })

  test("ps 를 읽지 못하면 등록을 지우고 실패한다", async () => {
    config(tmp, { wait_idle: ["anything"] })
    const r = await slot(["--", NODE, "-e", ""], { env: slotEnv(), ps: () => ({ code: 3, stdout: "", stderr: "broken\n", timedOut: false }) })
    assert.equal(r.code, 1, r.stdout + r.stderr)
    assert.match(r.stderr, /프로세스 목록을 읽지 못했다\(ps 종료 코드 3\): broken/)
    assert.deepEqual(entries(), [])
  })
})

describe("기본 대기열 폴더", () => {
  let repo: string
  let child: string

  function runSlot(extra: Record<string, string> = {}, cwd = child) {
    return slot(["--exclusive", "--", NODE, "-e", ""], { env: baseEnv({ MEM_GATE: gate, ORCH_CAPACITY_FORCE: "open", ...extra }), cwd })
  }

  beforeEach(() => {
    repo = join(tmp, "repo")
    child = join(tmp, "child")
    mkdirSync(join(repo, ".git"), { recursive: true })
    linkedWorktree(repo, child)
  })

  test("기본은 맥 공용 폴더를 쓰고 저장소에는 아무것도 만들지 않는다", async () => {
    const r = await runSlot()
    assert.equal(r.code, 0, r.stderr)
    assert.ok(existsSync(machineSlots()))
    assert.deepEqual(readdirSync(repo), [".git"])
    assert.deepEqual(readdirSync(child), [".git"])
  })

  test("같은 워크트리의 하위 폴더에서는 기다리고 다른 워크트리에서는 자리를 잡는다", async () => {
    const subdir = join(child, "subdir")
    mkdirSync(subdir)
    const holder = new Queue(slots, 3, { pid: 900_999_004, alive: () => true, worktree: realpathSync(child), lock: mem.lock })
    await holder.register(false)
    assert.equal(await holder.claim(), true)
    const env = slotEnv({ HEAVY_SLOTS: "3", HEAVY_POLL: "0.02" })
    const args = ["--", NODE, "-e", ""]
    const other = await slot(args, { env, cwd: repo })
    assert.equal(other.code, 0, other.stderr)
    const waiting = launch(args, { env, cwd: subdir })
    try {
      await until(() => waiting.stderr().includes("heavy-slot: waiting"), "같은 워크트리의 자리 대기")
      const row = JSON.parse(readFileSync(join(slots, `${process.pid}.json`), "utf8")) as { worktree: string }
      assert.equal(row.worktree, realpathSync(child), "하위 폴더도 워크트리 루트로 센다")
      assert.equal(waiting.command(), undefined)
    } finally {
      await holder.cleanup()
    }
    const done = await waiting.done
    assert.equal(done.code, 0, done.stderr)
  })

  test("ORCH_DIR 는 기본 대기열 폴더를 바꾸지 않는다", async () => {
    const r = await runSlot({ ORCH_DIR: "custom-orch" })
    assert.equal(r.code, 0, r.stderr)
    assert.ok(existsSync(machineSlots()))
    assert.doesNotMatch(r.stderr, /맥 공용 대기열이 아닌/)
    assert.equal(existsSync(join(repo, "custom-orch")), false)
  })

  test("명시한 slot 폴더가 ORCH_DIR 보다 앞선다", async () => {
    const shared = join(tmp, "shared")
    const r = await runSlot({ ORCH_DIR: "unused", HEAVY_SLOT_DIR: shared })
    assert.equal(r.code, 0, r.stderr)
    assert.match(r.stderr, new RegExp(`맥 공용 대기열이 아닌 ${shared} 를 쓴다`))
    assert.equal(existsSync(join(repo, "unused")), false)
  })
})

describe("맥 상태 방식의 자리 잡기", () => {
  const T = 1_800_000_000_000
  let now = T
  const clock = () => now
  // cleanup 을 부르지 못하고 죽은 검사의 pid
  const dead = new Set<number>()
  // 살아 있는 pid 하나를 쓰고 alive 를 주입해 dead 에 넣지 않은 가짜 pid 들이 살아 있게 한다
  function queue(pid: number, weight = 1, opts: { worktree?: string; slotMax?: number; lane?: "short" | "long" } = {}): Queue {
    return new Queue(slots, 0, {
      pid,
      alive: (other) => !dead.has(other),
      now: clock,
      mode: "machine",
      weight,
      slotMax: opts.slotMax ?? 4,
      raiseMs: 120_000,
      worktree: opts.worktree,
      lane: opts.lane,
      lock: mem.lock,
    })
  }
  function allowance(): { capacity: number; raisedAt: number } {
    const file = join(slots, "allowance.state")
    return existsSync(file) ? JSON.parse(readFileSync(file, "utf8")) : { capacity: 0, raisedAt: 0 }
  }
  beforeEach(() => {
    now = T
    dead.clear()
  })

  test("닫힘이면 잡지 않고 busy 이며 허용량을 잡힌 무게 합으로 낮춘다", async () => {
    const a = queue(101)
    await a.register(false)
    assert.deepEqual(await a.claimMachine(false), { ok: false, why: "busy", head: true, stateOnly: true })
    assert.equal(allowance().capacity, 0)
  })

  test("닫힘이면서 안전 상한에도 막혔으면 stateOnly 가 거짓이라 넘기기 시간에 넣지 않는다", async () => {
    const holder = queue(100, 1, { slotMax: 1 })
    const next = queue(101, 1, { slotMax: 1 })
    await holder.register(false)
    await next.register(false)
    assert.equal((await holder.claimMachine(true)).ok, true)
    now = T + 600_000
    assert.deepEqual(await next.claimMachine(false), { ok: false, why: "busy", head: true, stateOnly: false })
  })

  test("열림이면 맨 앞이 허용량을 늘려 잡고, 2분 안에는 더 늘리지 않으며, 지나면 늘린다", async () => {
    const a = queue(101)
    const b = queue(102)
    await a.register(false)
    await b.register(false)
    assert.deepEqual(await a.claimMachine(true), { ok: true, head: true })
    assert.deepEqual(allowance(), { capacity: 1, raisedAt: T, last: "short" })
    now = T + 60_000
    assert.deepEqual(await b.claimMachine(true), { ok: false, why: "queue", head: true })
    now = T + 120_000
    assert.deepEqual(await b.claimMachine(true), { ok: true, head: true })
    assert.equal(allowance().capacity, 2)
  })

  test("반납된 자리를 이어받는 것은 2분을 기다리지 않는다", async () => {
    const a = queue(101)
    const b = queue(102)
    await a.register(false)
    await b.register(false)
    assert.equal((await a.claimMachine(true)).ok, true)
    await a.cleanup()
    assert.equal(allowance().capacity, 1, "기다리는 b 가 있어 허용량을 그대로 둔다")
    assert.equal((await b.claimMachine(true)).ok, true)
  })

  test("기다림 없이 반납한 자리는 2분 동안 남아 다음 검사가 기다리지 않고, 지나면 줄어든다", async () => {
    const a = queue(101)
    await a.register(false)
    assert.equal((await a.claimMachine(true)).ok, true)
    await a.cleanup()
    assert.deepEqual(allowance(), { capacity: 1, raisedAt: T, warmUntil: T + 120_000, last: "short" })
    now = T + 30_000
    const b = queue(102)
    await b.register(false)
    assert.deepEqual(await b.claimMachine(true), { ok: true, head: true }, "이어받기는 2분을 기다리지 않는다")
    await b.cleanup()
    now = T + 30_000 + 120_000
    const c = queue(103)
    const d = queue(104)
    await c.register(false)
    await d.register(false)
    assert.equal((await c.claimMachine(true)).ok, true, "기한이 지나도 raisedAt 에서 2분이 지나 늘릴 수 있다")
    assert.deepEqual(await d.claimMachine(true), { ok: false, why: "queue", head: true }, "남겨 둔 자리는 하나뿐이다")
  })

  test("줄을 모르는 옛 버전의 검사는 짧은 줄로 세어, 뒤에 온 짧은 줄의 검사가 앞지르지 않는다", async () => {
    mkdirSync(slots, { recursive: true })
    writeFileSync(join(slots, "90.json"), JSON.stringify({ pid: 90, ticket: 1, exclusive: false, held: false, slots: 0, weight: 1 }))
    const [late, long] = [queue(101), queue(102, 1, { lane: "long" })]
    await late.register(false, 2)
    await long.register(false, 3)
    const got = await late.claimMachine(true)
    assert.deepEqual([got.ok, got.head, late.waitReason], [false, false, "앞선 검사"])
    assert.equal((await long.claimMachine(true)).head, true, "오래 걸리는 줄에서는 앞선 검사로 세지 않는다")
  })

  test("늘린 시각이 간격보다 먼 미래로 적혀 있으면 깨진 기록으로 보고, 그 시각까지 멈추지 않는다", async () => {
    mkdirSync(slots, { recursive: true })
    writeFileSync(join(slots, "allowance.state"), JSON.stringify({ capacity: 3, raisedAt: T + 86_400_000, last: "short" }))
    const a = queue(101)
    const b = queue(102)
    await a.register(false)
    await b.register(false)
    assert.deepEqual(await a.claimMachine(true), { ok: true, head: true })
    assert.deepEqual(allowance(), { capacity: 1, raisedAt: T, last: "short" })
    assert.deepEqual(await b.claimMachine(true), { ok: false, why: "queue", head: true }, "깨진 허용량을 이어 쓰지 않고 간격을 지킨다")
    now = T - 5_000
    assert.deepEqual(await b.claimMachine(true), { ok: false, why: "queue", head: true }, "시계가 조금 되돌아간 것으로는 간격을 건너뛰지 않는다")
  })

  test("같은 워크트리 규칙으로만 막힌 앞 검사는 뒤 검사의 늘리기를 막지 않는다", async () => {
    const holder = queue(100, 1, { worktree: "/w/a" })
    await holder.register(false)
    assert.equal((await holder.claimMachine(true)).ok, true)
    const same = queue(101, 1, { worktree: "/w/a" })
    const other = queue(102, 1, { worktree: "/w/b" })
    await same.register(false)
    await other.register(false)
    now = T + 120_000
    assert.deepEqual(await same.claimMachine(true), { ok: false, why: "queue", head: true })
    assert.deepEqual(await other.claimMachine(true), { ok: true, head: true })
  })

  test("30분 넘기기는 닫힌 까닭이 cpu 일 때만 쓴다", () => {
    assert.equal(overrideNow(true, "cpu"), true)
    assert.equal(overrideNow(true, "memory"), false)
    assert.equal(overrideNow(false, "cpu"), false)
  })

  test("1분이 지나기 전에는 진행 줄을 내지 않고, 같은 분은 한 번만 고른다", () => {
    assert.equal(progressMinute(59_000, 0, 60_000), null)
    assert.equal(progressMinute(60_000, 0, 60_000), 1)
    assert.equal(progressMinute(90_000, 1, 60_000), null)
    assert.equal(progressMinute(120_000, 1, 60_000), 2)
    assert.equal(progressMinute(180_000, 0, 60_000), 3, "폴이 늦으면 지난 분을 몰아서 내지 않고 지금 분만 고른다")
    assert.equal(progressMinute(10_000, 0, 0), null)
  })

  test("진행 줄에 기다린 분, 앞에 있는 개수, 이유를 적는다", () => {
    assert.equal(waitProgressLine(2, 1, "이 컴퓨터가 바쁘다(CPU 여유 5%, 메모리 free 50%)"), "heavy-slot: 2분째 차례를 기다린다(앞 1개, 이 컴퓨터가 바쁘다(CPU 여유 5%, 메모리 free 50%))")
  })

  test("자리를 못 잡으면 진행 줄에 쓸 앞 개수와 이유를 남긴다", async () => {
    const closed = queue(101)
    await closed.register(false)
    assert.equal((await closed.claimMachine(false)).ok, false)
    assert.deepEqual([closed.waitAhead, closed.waitReason], [0, "이 컴퓨터가 바쁘다"])
    await closed.cleanup()

    const holder = queue(201, 1, { slotMax: 1 })
    await holder.register(false)
    assert.equal((await holder.claimMachine(true)).ok, true)
    const next = queue(202, 1, { slotMax: 1 })
    await next.register(false)
    now = T + 600_000
    assert.equal((await next.claimMachine(true)).ok, false)
    assert.deepEqual([next.waitAhead, next.waitReason], [0, "자리 한도"])

    const third = queue(203)
    await third.register(false)
    assert.equal((await third.claimMachine(true)).ok, false)
    assert.deepEqual([third.waitAhead, third.waitReason], [1, "앞선 검사"])
  })

  test("같은 워크트리에 막히면 진행 줄의 이유는 같은 워크트리다", async () => {
    const tree = queue(301, 1, { worktree: "/repo" })
    const same = queue(302, 1, { worktree: "/repo" })
    await tree.register(false)
    assert.equal((await tree.claimMachine(true)).ok, true)
    await same.register(false)
    now = T + 600_000
    assert.equal((await same.claimMachine(true)).ok, false)
    assert.equal(same.waitReason, "같은 워크트리")
    assert.equal(same.waitAhead, 0)
  })

  test("앞에 기다리는 무거운 검사를 뒤의 가벼운 검사가 앞지르지 않는다", async () => {
    const holder = queue(100)
    await holder.register(false)
    assert.equal((await holder.claimMachine(true)).ok, true)
    now = T + 120_000
    const heavy = queue(101, 3)
    const light = queue(102, 1)
    await heavy.register(false)
    await light.register(false)
    now = T + 130_000
    assert.deepEqual(await light.claimMachine(true), { ok: false, why: "queue", head: false }, "뒤는 허용량을 늘리지 못한다")
    now = T + 240_000
    assert.deepEqual(await heavy.claimMachine(true), { ok: true, head: true })
    assert.equal(allowance().capacity, 4)
  })

  test("워크트리가 서로 다르면 앞에 기다리는 검사를 줄이 같든 다르든 순서에서 빼지 않는다", async () => {
    const holder = queue(100, 1, { worktree: "/w/z" })
    await holder.register(false)
    assert.equal((await holder.claimMachine(true)).ok, true)
    const long = queue(101, 1, { worktree: "/w/a", lane: "long" })
    const heavy = queue(102, 4, { worktree: "/w/b" })
    const light = queue(103, 1, { worktree: "/w/c" })
    for (const each of [long, heavy, light]) await each.register(false)
    await long.markIdle(true)
    now = T + 200_000
    const got = await light.claimMachine(true)
    assert.deepEqual([got.ok, got.head, light.waitReason], [false, false, "앞선 검사"])
  })

  test("앞에 기다리는 검사 둘이 같은 워크트리여도 둘의 무게를 모두 세어, 뒤 검사가 남은 허용량을 먼저 쓰지 않는다", async () => {
    mkdirSync(slots, { recursive: true })
    writeFileSync(join(slots, "allowance.state"), JSON.stringify({ capacity: 2, raisedAt: T, last: "short" }))
    const [first, same, late] = [queue(101, 1, { worktree: "/w/a" }), queue(102, 1, { worktree: "/w/a" }), queue(103, 1, { worktree: "/w/b" })]
    for (const each of [first, same, late]) await each.register(false)
    assert.equal((await late.claimMachine(true)).ok, false)
    assert.equal((await first.claimMachine(true)).ok, true)
    assert.equal((await late.claimMachine(true)).ok, true)
  })

  test("무게를 적지 않은 옛 등록은 1 로 세어, 도는 동안에도 뒤 검사가 안전 상한까지 들어온다", async () => {
    mkdirSync(slots, { recursive: true })
    writeFileSync(join(slots, "90.json"), JSON.stringify({ pid: 90, ticket: 1, exclusive: false, held: true, slots: 0 }))
    const [a, b] = [queue(101, 1, { slotMax: 2 }), queue(102, 1, { slotMax: 2 })]
    await a.register(false)
    await b.register(false)
    assert.equal((await a.claimMachine(true)).ok, true)
    now = T + 600_000
    assert.equal((await b.claimMachine(true)).ok, false)
  })

  test("반납할 때 기다리는 검사가 없으면 허용량을 남은 무게와 방금 반납한 무게로 낮추고, 있으면 그대로 두며, 늘리지는 않는다", async () => {
    const all = [queue(101), queue(102), queue(103)]
    for (const [at, each] of all.entries()) {
      now = T + at * 120_000
      await each.register(false)
      assert.equal((await each.claimMachine(true)).ok, true)
    }
    const [a, b, c] = all
    const waiter = queue(104)
    await waiter.register(false)
    writeFileSync(join(slots, "allowance.state"), JSON.stringify({ capacity: 6, raisedAt: T, last: "short" }))
    await a.cleanup()
    assert.equal(allowance().capacity, 6, "기다리는 검사가 있다")
    await waiter.cleanup()
    await b.cleanup()
    assert.equal(allowance().capacity, 2, "c 의 무게와 b 가 반납한 무게")
    writeFileSync(join(slots, "allowance.state"), JSON.stringify({ capacity: 0, raisedAt: T, last: "short" }))
    await c.cleanup()
    assert.equal(allowance().capacity, 0)
  })

  test("앞서 늘어난 허용량이 남은 채 기다리는 검사 없이 반납하면, 도는 무게와 방금 반납한 무게까지만 남겨 다음 검사가 한꺼번에 시작하지 않는다", async () => {
    const [stay, done] = [queue(101, 2), queue(102)]
    for (const [at, each] of [stay, done].entries()) {
      now = T + at * 120_000
      await each.register(false)
      assert.equal((await each.claimMachine(true)).ok, true)
    }
    writeFileSync(join(slots, "allowance.state"), JSON.stringify({ capacity: 6, raisedAt: now, last: "short" }))
    await done.cleanup()
    assert.equal(allowance().capacity, 3)
  })

  test("자리를 잡지 못하고 떠난 검사는 남겨 둘 자리를 만들지 않는다", async () => {
    const [a, b] = [queue(101), queue(102)]
    await a.register(false)
    assert.equal((await a.claimMachine(true)).ok, true)
    await b.register(false)
    const before = allowance()
    await b.cleanup()
    assert.deepEqual(allowance(), before)
  })

  // 2분 간격으로 허용량을 3 까지 늘린 세 검사가 돌고, 뒤 검사 104 가 기다리는 동안 셋이 모두 끝난 상태를 만든다
  async function leftWaiting(): Promise<Queue> {
    const running = [queue(101), queue(102), queue(103)]
    for (const [at, each] of running.entries()) {
      now = T + at * 120_000
      await each.register(false)
      assert.equal((await each.claimMachine(true)).ok, true)
    }
    const waiter = queue(104)
    await waiter.register(false)
    for (const each of running) await each.cleanup()
    assert.deepEqual(allowance(), { capacity: 3, raisedAt: T + 240_000, last: "short" }, "기다리는 검사가 있어 그대로 둔다")
    return waiter
  }

  // 나중에 함께 온 검사 셋 가운데 바로 시작한 수
  async function burst(): Promise<number> {
    const late = [queue(201), queue(202), queue(203)]
    for (const each of late) await each.register(false)
    let started = 0
    for (const each of late) if ((await each.claimMachine(true)).ok) started++
    return started
  }

  test("앞 검사가 끝나기를 기다리던 검사가 자리를 잡지 못하고 떠나면, 늘어난 허용량이 남지 않아 나중에 온 검사가 한꺼번에 시작하지 않는다", async () => {
    const waiter = await leftWaiting()
    await waiter.cleanup()
    assert.deepEqual(allowance(), { capacity: 0, raisedAt: T + 240_000, last: "short" })
    now = T + 3_600_000
    assert.equal(await burst(), 1)
  })

  test("기다리던 검사가 떠나도 다른 검사가 아직 기다리면 허용량을 낮추지 않고, 마지막 검사가 떠날 때 도는 검사의 무게까지만 낮춘다", async () => {
    const waiter = await leftWaiting()
    const [other, last] = [queue(105, 2), queue(106)]
    await other.register(false)
    await last.register(false)
    const before = allowance()
    await waiter.cleanup()
    assert.deepEqual(allowance(), before)
    assert.equal((await other.claimMachine(true)).ok, true, "남은 허용량을 이어받는다")
    await last.cleanup()
    assert.deepEqual(allowance(), { capacity: 2, raisedAt: T + 240_000, last: "short" })
  })

  test("남겨 둔 자리의 기한 안에 온 검사가 기다리다 떠나면 기한과 자리를 그대로 두고, 기한이 지난 뒤 떠나면 낮춘다", async () => {
    const a = queue(101)
    await a.register(false)
    assert.equal((await a.claimMachine(true)).ok, true)
    await a.cleanup()
    const warm = { capacity: 1, raisedAt: T, warmUntil: T + 120_000, last: "short" }
    assert.deepEqual(allowance(), warm, "기다리는 검사 없이 끝나면 방금 반납한 자리를 남긴다")
    now = T + 30_000
    const heavy = queue(102, 2)
    await heavy.register(false)
    assert.equal((await heavy.claimMachine(true)).ok, false, "남은 자리보다 무거워 기다린다")
    now = T + 119_999
    await heavy.cleanup()
    assert.deepEqual(allowance(), warm)
    const slow = queue(103, 2)
    await slow.register(false)
    now = T + 120_000
    await slow.cleanup()
    assert.deepEqual(allowance(), { capacity: 0, raisedAt: T, last: "short" })
  })

  test("기다리던 검사가 반납하지 못하고 죽어도, 나중에 온 검사가 한꺼번에 시작하지 않는다", async () => {
    await leftWaiting()
    dead.add(104)
    now = T + 3_600_000
    assert.equal(await burst(), 1)
  })

  test("죽은 검사의 pid 를 물려받은 검사가 와도 남은 허용량을 낮춘다", async () => {
    await leftWaiting()
    await queue(104).register(false)
    assert.equal(allowance().capacity, 0)
  })

  test("죽은 검사의 등록이 있어도 다른 검사가 기다리거나 남겨 둔 자리의 기한이 지나지 않았으면 허용량을 그대로 둔다", async () => {
    await leftWaiting()
    await queue(105).register(false)
    dead.add(104)
    const before = allowance()
    await queue(106).register(false)
    assert.deepEqual(allowance(), before, "105 가 기다린다")

    dead.add(105).add(106)
    const warm = { capacity: 1, raisedAt: T, warmUntil: now + 1, last: "short" }
    writeFileSync(join(slots, "allowance.state"), JSON.stringify(warm))
    await queue(107).register(false)
    assert.deepEqual(allowance(), warm)
  })

  test("안전 상한을 넘지 않고, exclusive 는 혼자 돈다", async () => {
    const a = queue(101, 1, { slotMax: 1 })
    const b = queue(102, 1, { slotMax: 1 })
    await a.register(false)
    await b.register(false)
    assert.equal((await a.claimMachine(true)).ok, true)
    now = T + 600_000
    assert.deepEqual(await b.claimMachine(true), { ok: false, why: "queue", head: true })
    await a.cleanup()
    await b.cleanup()
    const c = queue(103)
    const d = queue(104)
    await c.register(true)
    await d.register(false)
    now = T + 900_000
    assert.equal((await c.claimMachine(true)).ok, true)
    assert.deepEqual(await d.claimMachine(true), { ok: false, why: "queue", head: true })
  })

  test("CPU 로 닫혔을 때 바로 잡는 것은 도는 검사가 없을 때의 맨 앞 하나뿐이다", async () => {
    const [a, b, c] = [queue(101), queue(102), queue(103)]
    for (const each of [a, b, c]) await each.register(false)
    assert.equal((await b.claimMachine(false, { override: false, cpuBusy: true })).ok, false, "맨 앞이 아니다")
    assert.equal((await a.claimMachine(false, { override: false, cpuBusy: false })).ok, false, "메모리로 닫혔다")
    assert.deepEqual(await a.claimMachine(false, { override: false, cpuBusy: true }), { ok: true, head: true, first: true })
    assert.equal((await b.claimMachine(false, { override: false, cpuBusy: true })).ok, false, "이미 도는 검사가 있다")
    await a.cleanup()
    assert.equal((await b.claimMachine(false, { override: false, cpuBusy: true })).ok, true, "늘리기 간격을 기다리지 않는다")
    await b.cleanup()
    await c.cleanup()
    const alone = queue(104)
    await alone.register(true)
    assert.equal((await alone.claimMachine(false, { override: false, cpuBusy: true })).ok, true, "exclusive 도 맨 앞이면 혼자 돈다")
  })

  test("바로 시작한 검사는 앞 검사가 남긴 큰 허용량을 자기 무게로 줄여, 맥이 열려도 뒤의 검사가 한꺼번에 들어오지 않는다", async () => {
    const alone = queue(101)
    await alone.register(true)
    assert.equal((await alone.claimMachine(true)).ok, true)
    assert.equal(allowance().capacity, 4, "exclusive 는 안전 상한만큼 센다")
    await alone.cleanup()
    now = T + 10_000
    const first = queue(102)
    await first.register(false)
    assert.equal((await first.claimMachine(false, { override: false, cpuBusy: true })).ok, true)
    assert.equal(allowance().capacity, 1)
    const next = queue(103)
    await next.register(false)
    assert.equal((await next.claimMachine(true)).ok, false, "늘린 뒤 2분이 지나지 않았다")
    now = T + 10_000 + 120_000
    assert.equal((await next.claimMachine(true)).ok, true)
  })

  test("오래 걸리는 일이 도는 동안에도 모듈 검사 줄의 맨 앞 하나는 CPU 가 바빠도 시작하고, 둘째는 기다린다", async () => {
    const [stack, a, b] = [queue(101, 1, { lane: "long" }), queue(102), queue(103)]
    for (const each of [stack, a, b]) await each.register(false)
    assert.equal((await stack.claimMachine(false, { override: false, cpuBusy: true })).ok, true)
    assert.equal((await b.claimMachine(false, { override: false, cpuBusy: true })).ok, false, "줄 안에서는 온 순서를 지킨다")
    assert.deepEqual(await a.claimMachine(false, { override: false, cpuBusy: false }), { ok: false, why: "busy", head: true, stateOnly: false }, "메모리가 모자라면 기다린다")
    assert.deepEqual(await a.claimMachine(false, { override: false, cpuBusy: true }), { ok: true, head: true, first: true })
    assert.equal((await b.claimMachine(false, { override: false, cpuBusy: true })).ok, false, "바쁠 때는 줄마다 하나다")
    assert.equal(b.waitAhead, 0, "앞 개수는 자기 줄만 센다")
  })

  test("자리가 하나뿐이면 두 줄이 번갈아 잡는다", async () => {
    const one = { slotMax: 1 }
    const [a, b, c] = [queue(101, 1, one), queue(102, 1, one), queue(103, 1, one)]
    const [x, y] = [queue(201, 1, { ...one, lane: "long" }), queue(202, 1, { ...one, lane: "long" })]
    const all = [a, b, c, x, y]
    for (const each of all) await each.register(false)
    const order: number[] = []
    for (let left = [...all]; left.length > 0;) {
      let took: Queue | undefined
      for (const each of left) if (!took && (await each.claimMachine(false, { override: false, cpuBusy: true })).ok) took = each
      assert.ok(took, `아무도 잡지 못했다: ${left.map((q) => q.pid)}`)
      order.push(took.pid)
      await took.cleanup()
      left = left.filter((q) => q !== took)
    }
    assert.deepEqual(order, [101, 201, 102, 202, 103])
  })

  test("무거운 일이 기다리면 다른 줄이 자리를 계속 이어받지 않고 비켜 준다", async () => {
    const holder = queue(101)
    const stack = queue(201, 4, { lane: "long" })
    const next = queue(102)
    await holder.register(false)
    assert.equal((await holder.claimMachine(true)).ok, true)
    await stack.register(false)
    await next.register(false)
    now = T + 200_000
    assert.equal((await stack.claimMachine(true)).ok, false, "안전 상한을 넘어 아직 못 들어간다")
    assert.equal((await next.claimMachine(true)).ok, false)
    assert.equal(next.waitReason, "다른 줄의 차례")
    await holder.cleanup()
    assert.equal((await next.claimMachine(true)).ok, false, "마지막에 잡은 줄이라 양보한다")
    assert.equal((await stack.claimMachine(true)).ok, true)
  })

  test("먼저 온 exclusive 는 두 줄 모두의 뒤 검사를 막고, 두 줄이 비면 혼자 돈다", async () => {
    const [stack, alone, a, late] = [queue(101, 1, { lane: "long" }), queue(102), queue(103), queue(104, 1, { lane: "long" })]
    await stack.register(false)
    await alone.register(true)
    await a.register(false)
    await late.register(false)
    assert.equal((await stack.claimMachine(false, { override: false, cpuBusy: true })).ok, true)
    for (const each of [alone, a, late]) assert.equal((await each.claimMachine(false, { override: false, cpuBusy: true })).ok, false)
    await stack.cleanup()
    for (const each of [a, late]) {
      assert.equal((await each.claimMachine(false, { override: false, cpuBusy: true })).ok, false)
      assert.equal(each.waitReason, "앞에 exclusive 검사가 있다")
    }
    assert.equal((await alone.claimMachine(false, { override: false, cpuBusy: true })).ok, true)
  })

  test("exclusive 는 도는 검사가 없어도 다른 줄에서 먼저 기다리는 검사를 앞지르지 않는다", async () => {
    const [stack, alone] = [queue(101, 1, { lane: "long" }), queue(102)]
    await stack.register(false)
    await alone.register(true)
    assert.equal((await alone.claimMachine(true)).ok, false)
    assert.equal((await stack.claimMachine(true)).ok, true)
  })

  test("안전 상한을 낮추기 전에 늘려 둔 허용량으로 새 상한을 넘기지 않는다", async () => {
    mkdirSync(slots, { recursive: true })
    writeFileSync(join(slots, "allowance.state"), JSON.stringify({ capacity: 4, raisedAt: T, last: "short" }))
    const [a, b] = [queue(101, 1, { slotMax: 1 }), queue(102, 1, { slotMax: 1 })]
    await a.register(false)
    await b.register(false)
    assert.equal((await a.claimMachine(true)).ok, true)
    assert.equal((await b.claimMachine(true)).ok, false)
  })

  test("남은 허용량을 이어받으면 허용량과 늘린 시각을 바꾸지 않아, 다음 검사의 늘리기 간격이 다시 시작되지 않는다", async () => {
    mkdirSync(slots, { recursive: true })
    writeFileSync(join(slots, "allowance.state"), JSON.stringify({ capacity: 2, raisedAt: T - 600_000, last: "short" }))
    const a = queue(101)
    await a.register(false)
    assert.equal((await a.claimMachine(true)).ok, true)
    assert.deepEqual(allowance(), { capacity: 2, raisedAt: T - 600_000, last: "short" })
  })

  test("닫힘만 아니면 들어갈 수 있었던 때만 넘기기 시간에 넣는다", async () => {
    const stateOnly = async (capacity: number, raisedAt: number, slotMax: number, held = 0) => {
      rmSync(slots, { recursive: true, force: true })
      mkdirSync(slots, { recursive: true })
      if (held) writeFileSync(join(slots, "90.json"), JSON.stringify({ pid: 90, ticket: 1, exclusive: false, held: true, slots: 0, weight: held, lane: "short" }))
      writeFileSync(join(slots, "allowance.state"), JSON.stringify({ capacity, raisedAt }))
      const q = queue(101, 1, { slotMax })
      await q.register(false)
      return (await q.claimMachine(false)).stateOnly
    }
    assert.equal(await stateOnly(1, T, 4), true, "남은 허용량이 딱 자기 무게다")
    assert.equal(await stateOnly(0, T - 119_999, 4), false, "아직 늘릴 수 없다")
    assert.equal(await stateOnly(0, T - 120_000, 1), true, "간격이 막 지났고 안전 상한이 딱 자기 무게다")
    assert.equal(await stateOnly(4, T, 1, 1), false, "허용량이 남았어도 안전 상한에 막혔다")
  })

  test("내 줄만 도는 동안 다른 줄이 기다리면, 마지막에 잡은 줄이 다른 줄이었어도 양보한다", async () => {
    mkdirSync(slots, { recursive: true })
    writeFileSync(join(slots, "allowance.state"), JSON.stringify({ capacity: 4, raisedAt: T, last: "short" }))
    const [mine, next, rival] = [queue(101), queue(102), queue(201, 1, { lane: "long" })]
    await mine.register(false)
    assert.equal((await mine.claimMachine(true)).ok, true)
    await next.register(false)
    await rival.register(false)
    writeFileSync(join(slots, "allowance.state"), JSON.stringify({ capacity: 4, raisedAt: T, last: "long" }))
    assert.equal((await next.claimMachine(true)).ok, false)
    assert.equal(next.waitReason, "다른 줄의 차례")
    assert.equal((await rival.claimMachine(true)).ok, true)
  })

  test("다른 줄에서 먼저 기다리는 같은 워크트리의 검사에 막힌 검사는 자기 줄의 뒤를 막지 않는다", async () => {
    const [holder, first, same, other] = [queue(101, 1, { lane: "long" }), queue(102, 1, { lane: "long", worktree: "/w/a" }), queue(103, 1, { worktree: "/w/a" }), queue(104, 1, { worktree: "/w/b" })]
    for (const each of [holder, first, same, other]) await each.register(false)
    assert.equal((await holder.claimMachine(false, { override: false, cpuBusy: true })).ok, true)
    assert.equal((await same.claimMachine(false, { override: false, cpuBusy: true })).ok, false)
    assert.equal((await other.claimMachine(false, { override: false, cpuBusy: true })).ok, true)
  })

  test("다른 줄의 맨 앞이 wait_idle 로 기다리는 동안에는 양보하지 않고, 그 기다림이 끝나면 양보한다", async () => {
    const [done, a] = [queue(101), queue(102)]
    const stack = queue(201, 1, { lane: "long" })
    await done.register(false)
    assert.equal((await done.claimMachine(false, { override: false, cpuBusy: true })).ok, true)
    await a.register(false)
    await stack.register(false)
    await done.cleanup()
    await stack.markIdle(true)
    await stack.markIdle(false)
    assert.equal((await a.claimMachine(false, { override: false, cpuBusy: true })).ok, false, "차례를 기다리는 다른 줄에는 양보한다")
    await stack.markIdle(true)
    assert.equal((await a.claimMachine(false, { override: false, cpuBusy: true })).ok, true)
  })

  test("wait_idle 로 기다리다 원격에 다녀와 새로 등록한 뒤에도 기다리면 idle 을 다시 남긴다", async () => {
    const stack = queue(201, 1, { lane: "long" })
    const idle = () => JSON.parse(readFileSync(stack.entry, "utf8")).idle
    await stack.register(false)
    await stack.markIdle(true)
    await stack.cleanup()
    await stack.register(false)
    assert.equal(idle(), undefined)
    await stack.markIdle(true)
    assert.equal(idle(), true)
  })

  test("뒤에 온 exclusive 나 앞의 exclusive 에 막힌 검사에는 양보하지 않아 서로 기다리며 멈추지 않는다", async () => {
    const last = (lane: string) => writeFileSync(join(slots, "allowance.state"), JSON.stringify({ capacity: 0, raisedAt: 0, last: lane }))
    const [stack, alone] = [queue(201, 1, { lane: "long" }), queue(101)]
    last("long")
    await stack.register(false)
    await alone.register(true)
    assert.equal((await stack.claimMachine(false, { override: false, cpuBusy: true })).ok, true, "exclusive 는 앞의 stack 을 기다린다")
    await stack.cleanup()
    await alone.cleanup()
    const [a, only, late] = [queue(102), queue(103), queue(202, 1, { lane: "long" })]
    last("short")
    await a.register(false)
    await only.register(true)
    await late.register(false)
    assert.equal((await a.claimMachine(false, { override: false, cpuBusy: true })).ok, true, "late 는 exclusive 를, exclusive 는 a 를 기다린다")
  })

  test("맨 앞의 exclusive 는 마지막에 잡은 줄이어도 뒤에 온 다른 줄에 양보하지 않아, 둘이 서로 기다리며 멈추지 않는다", async () => {
    const [alone, late] = [queue(101), queue(201, 1, { lane: "long" })]
    await alone.register(true)
    await late.register(false)
    writeFileSync(join(slots, "allowance.state"), JSON.stringify({ capacity: 0, raisedAt: 0, last: "short" }))
    assert.equal((await late.claimMachine(true)).ok, false, "앞의 exclusive 를 기다린다")
    assert.equal((await alone.claimMachine(true)).ok, true)
  })

  test("다른 줄만 돌고 있으면 마지막에 잡은 줄이어도 바로 시작하고, 닫힘으로 거절되거나 이어받아도 마지막 줄 기록이 남는다", async () => {
    const [x, y] = [queue(201, 1, { lane: "long" }), queue(202, 1, { lane: "long" })]
    const [a, b, c] = [queue(101), queue(102), queue(103)]
    await x.register(false)
    assert.equal((await x.claimMachine(false, { override: false, cpuBusy: true })).ok, true)
    await a.register(false)
    assert.equal((await a.claimMachine(false, { override: false, cpuBusy: true })).ok, true)
    await y.register(false)
    await b.register(false)
    await a.cleanup()
    assert.equal((await y.claimMachine(false, { override: false, cpuBusy: true })).ok, false)
    assert.equal((await b.claimMachine(false, { override: false, cpuBusy: true })).ok, true, "모듈 검사 줄이 비었으니 마지막에 잡았어도 시작한다")
    await c.register(false)
    assert.equal((await y.claimMachine(false, { override: false, cpuBusy: true })).why, "busy")
    writeFileSync(join(slots, "allowance.state"), JSON.stringify({ capacity: 4, raisedAt: 0, last: "short" }))
    assert.equal((await y.claimMachine(false, { override: false, cpuBusy: true })).why, "busy")
    assert.equal(allowance().capacity, 2, "허용량을 잡힌 무게로 낮춰 쓴다")
    assert.equal(JSON.parse(readFileSync(join(slots, "allowance.state"), "utf8")).last, "short", "닫힘으로 거절돼도 남는다")
    await x.cleanup()
    assert.equal((await y.claimMachine(true)).ok, true, "반납한 자리를 이어받는다")
    assert.equal(JSON.parse(readFileSync(join(slots, "allowance.state"), "utf8")).last, "long")
  })

  test("줄을 모르는 옛 버전의 등록에는 양보하지 않아 서로 기다리며 멈추지 않는다", async () => {
    const stack = queue(201, 1, { lane: "long", slotMax: 1 })
    await stack.register(false)
    writeFileSync(join(slots, "102.json"), JSON.stringify({ pid: 102, ticket: Number.MAX_SAFE_INTEGER, exclusive: false, held: false, slots: 0, weight: 1 }))
    writeFileSync(join(slots, "allowance.state"), JSON.stringify({ capacity: 0, raisedAt: 0, last: "long" }))
    assert.equal((await stack.claimMachine(false, { override: false, cpuBusy: true })).ok, true)
  })

  test("heavy.long 에 맞는 조각이 있으면 오래 걸리는 줄이고 나머지는 짧은 줄이다", () => {
    const heavy = compileHeavy({ long: ["local-stack\\.ts .*up"] })
    assert.equal(laneOf(["sh", "-c", "true && node local-stack.ts app up"], heavy), "long")
    assert.equal(laneOf(["node", "local-stack.ts", "app", "down"], heavy), "short")
  })

  test("override 면 닫힘이어도 잡는다", async () => {
    const a = queue(101)
    await a.register(false)
    assert.equal((await a.claimMachine(false, { override: true })).ok, true)
  })

  test("weightOf 는 맞는 무게 가운데 가장 큰 값이고 안전 상한으로 줄이며 경고한다", () => {
    const heavy = compileHeavy({ weights: { gradlew: 2, playwright: 3 } })
    assert.deepEqual(weightOf(["sh", "-c", "./gradlew test && playwright test"], heavy, 4), { weight: 3 })
    assert.deepEqual(weightOf(["sh", "-c", "playwright test && ./gradlew test"], heavy, 4), { weight: 3 }, "나중에 맞는 값이 더 작아도 큰 값이다")
    assert.deepEqual(weightOf(["true"], heavy, 4), { weight: 1 })
    const capped = weightOf(["playwright"], heavy, 2)
    assert.equal(capped.weight, 2)
    assert.match(capped.warning ?? "", /무게 3 가 안전 상한 2 보다 커서 2 로 센다/)
    assert.throws(() => compileHeavy({ weights: ["gradlew"] }), /heavy\.weights 는 정규식에서 양의 정수로 가는 객체/)
    assert.throws(() => compileHeavy({ weights: { gradlew: 0 } }), /양의 안전한 정수/)
  })
})

describe("문서만 바꾼 검사", () => {
  const docs = (files: string[], untracked: string[] = [], fail = "") =>
    withRun(
      (argv) => changedGit(files, untracked, fail)(argv) ?? { ...ok(), code: 1 },
      () => docsOnly("/r"),
    )

  test("바뀐 파일이 모두 Markdown 일 때만 문서만 바꾼 것이다", () => {
    assert.equal(docs(["docs/a.md", "README.md"]), true)
    assert.equal(docs([], ["docs/new.md"]), true, "새로 만든 문서만 있어도 문서만 바꾼 것이다")
    assert.equal(docs(["docs/a.md", "src/a.ts"]), false, "코드가 섞였다")
    assert.equal(docs(["docs/a.md"], ["src/new.ts"]), false, "추적하지 않는 코드가 섞였다")
    assert.equal(docs(["docs/a.mdx"]), false, "mdx 는 코드가 든다")
    assert.equal(docs([]), false, "바뀐 파일이 없다")
  })

  for (const fail of ["symbolic-ref", "merge-base", "diff", "ls-files"])
    test(`git ${fail} 이 실패해 바뀐 파일을 읽지 못하면 문서만 바꾼 것으로 보지 않는다`, () => {
      assert.equal(docs(["docs/a.md"], [], fail), false)
    })

  test("exclusive, 무겁다고 적은 명령, 오래 걸리는 줄, 무게가 큰 명령은 앞당기지 않는다", () => {
    const heavy = compileHeavy({ exclusive: ["browser"], normal: ["scenario"], light: ["^lint"], require_slot: ["^gradlew"], long: ["stack"], weights: { big: 3 } })
    assert.equal(mayGoAhead(["node", "check.ts", "--fast"], heavy), true)
    for (const command of ["browser", "scenario", "lint", "gradlew test", "stack up", "big test"]) assert.equal(mayGoAhead(command.split(" "), heavy), false, command)
  })

  test("이어 붙인 명령 가운데 하나만 저장소가 무겁다고 적은 명령이어도, 문서만 바꿨다고 앞당기지 않는다", () => {
    const heavy = compileHeavy({ normal: ["scenario"] })
    assert.equal(mayGoAhead(["bash", "-c", "node check.ts && node scenario.ts"], heavy), false)
  })

  for (const [name, changed, first, options = [], heavy = {}] of [
    ["문서만 바꿨으면 먼저 기다리던 exclusive 보다 앞에", ["docs/a.md"], true],
    ["문서와 코드를 함께 바꿨으면 먼저 기다리던 exclusive 뒤에", ["docs/a.md", "src/a.ts"], false],
    ["바뀐 파일을 읽지 못했으면 먼저 기다리던 exclusive 뒤에", undefined, false],
    ["문서만 바꿨어도 --exclusive 로 부르면 먼저 기다리던 exclusive 뒤에", ["docs/a.md"], false, ["--exclusive"]],
    ["문서만 바꿨어도 --long 으로 부르면 먼저 기다리던 exclusive 뒤에", ["docs/a.md"], false, ["--long"]],
    ["문서만 바꿨어도 저장소가 무겁다고 적은 명령이면 먼저 기다리던 exclusive 뒤에", ["docs/a.md"], false, [], { normal: ["check"] }],
  ] as Array<[string, string[] | undefined, boolean, string[]?, Record<string, unknown>?]>)
    test(`${name} 서고, 도는 exclusive 가 끝나기 전에는 어느 쪽도 시작하지 않는다`, async () => {
      const other = (pid: number) => new Queue(machineSlots(), 0, { pid, alive: () => true, mode: "machine", worktree: join(tmp, `other-${pid}`), slotMax: 4, raiseMs: 0, lock: mem.lock })
      const [holder, waiter] = [other(900_999_021), other(900_999_022)]
      await holder.register(true)
      assert.equal((await holder.claimMachine(true)).ok, true)
      await waiter.register(true)
      const repo = join(tmp, "docs-repo")
      mkdirSync(join(repo, ".git"), { recursive: true })
      config(repo, heavy)
      const run = launch([...options, "--", "node", "check.ts", "--fast"], {
        env: baseEnv({ MEM_GATE: gate, ORCH_CAPACITY_FORCE: "open", HEAVY_POLL: "0.01", HEAVY_RAISE_SEC: "0" }),
        cwd: repo,
        changed,
      })
      await until(() => run.stderr().includes("heavy-slot: waiting"), "차례 기다리기")
      assert.deepEqual(run.spawned, [], "도는 exclusive 와 겹쳐 돌지 않는다")
      assert.equal(run.stderr().includes("바뀐 파일이 모두 Markdown 이라"), first)
      const ticket = (pid: number): number => JSON.parse(readFileSync(join(machineSlots(), `${pid}.json`), "utf8")).ticket
      assert.equal(ticket(process.pid) < ticket(900_999_022), first)
      await holder.cleanup()
      if (first) assert.equal((await run.done).code, 0, "먼저 온 exclusive 가 아직 기다려도 돈다")
      else {
        await new Promise((resolve) => setTimeout(resolve, 60))
        assert.deepEqual(run.spawned, [])
        await waiter.cleanup()
        assert.equal((await run.done).code, 0)
      }
      await waiter.cleanup()
    })

  test("30분 넘게 기다린 검사는 앞지르지 않는다", async () => {
    const waiter = new Queue(machineSlots(), 0, { pid: 900_999_023, alive: () => true, mode: "machine", worktree: join(tmp, "old"), slotMax: 4, raiseMs: 0, lock: mem.lock })
    await waiter.register(true, (Date.now() - 31 * 60_000) * 1e6)
    const repo = join(tmp, "docs-repo")
    mkdirSync(join(repo, ".git"), { recursive: true })
    const run = launch(["--", "true"], { env: baseEnv({ MEM_GATE: gate, ORCH_CAPACITY_FORCE: "open", HEAVY_POLL: "0.01", HEAVY_RAISE_SEC: "0" }), cwd: repo, changed: ["docs/a.md"] })
    await until(() => run.stderr().includes("heavy-slot: waiting"), "차례 기다리기")
    assert.deepEqual(run.spawned, [])
    await waiter.cleanup()
    assert.equal((await run.done).code, 0)
  })
})

describe("맥 상태 방식의 실행", () => {
  function gitRepo(name: string): string {
    const dir = join(tmp, name)
    mkdirSync(join(dir, ".git"), { recursive: true })
    return dir
  }

  test("맥에서 돈 실행 한 번은 그 저장소의 local-checks.jsonl 에 실행 시간과 종료 코드 한 줄을 남기고 중첩 실행은 남기지 않는다", async () => {
    machineConfig({ slot_max: 1 })
    const repo = gitRepo("checks")
    // orch 를 쓰는 저장소만 기록한다. state 폴더가 없으면 만들지 않는다(기본 대기열 폴더 테스트)
    mkdirSync(join(repo, ".orch", "state"), { recursive: true })
    const env = baseEnv({ MEM_GATE: gate, ORCH_CAPACITY_FORCE: "open", HEAVY_POLL: "0.02", HEAVY_RAISE_SEC: "0" })
    const done = await slot(["--", "sh", "-c", "exit 3"], { env, cwd: repo, branch: "main", decide: (call) => (isGate(call) ? 0 : 3) })
    assert.equal(done.code, 3, done.stderr)
    const file = join(repo, ".orch", "state", "local-checks.jsonl")
    const rows = readFileSync(file, "utf8")
      .trim()
      .split("\n")
      .map((line) => JSON.parse(line))
    assert.equal(rows.length, 1)
    assert.equal(rows[0].code, 3)
    assert.equal(rows[0].branch, "main")
    assert.equal(rows[0].worktree, realpathSync(repo))
    assert.ok(rows[0].ran_sec >= 0 && rows[0].waited_sec >= 0)
    assert.equal(rows[0].lane, "short")
    const long = await slot(["--long", "--", "true"], { env, cwd: repo, branch: "main" })
    assert.equal(long.code, 0, long.stderr)
    assert.equal(JSON.parse(readFileSync(file, "utf8").trim().split("\n")[1]).lane, "long")
    writeFileSync(join(repo, ".orch", "config.json"), JSON.stringify({ heavy: { long: ["local-stack"] } }))
    const byConfig = await slot(["--", "sh", "-c", "local-stack up"], { env, cwd: repo, branch: "main" })
    assert.equal(byConfig.code, 0, byConfig.stderr)
    assert.equal(JSON.parse(readFileSync(file, "utf8").trim().split("\n")[2]).lane, "long", "heavy.long 설정만으로 오래 걸리는 줄에 선다")
    const nested = await slot(["--", "sh", "-c", "exit 0"], { env: baseEnv({ MEM_GATE: gate, HEAVY_SLOT_HELD: "parent" }), cwd: repo, branch: "main" })
    assert.equal(nested.code, 0, nested.stderr)
    assert.equal(readFileSync(file, "utf8").trim().split("\n").length, 3)
  })

  test("CPU 로 닫혀 차례를 기다리는 동안 간격마다 앞 개수와 이유를 다시 알린다", async () => {
    const holder = new Queue(machineSlots(), 0, { pid: 900_999_007, alive: () => true, mode: "machine", weight: 1, worktree: gitRepo("cpu-a"), lock: mem.lock })
    await holder.register(false)
    assert.equal((await holder.claimMachine(true)).ok, true)
    const run = launch(["--", "true"], {
      env: baseEnv({ MEM_GATE: gate, ORCH_CAPACITY_FORCE: "cpu", HEAVY_POLL: "0.01", HEAVY_PROGRESS_SEC: "0.05", HEAVY_STATE_WAIT: "30" }),
    })
    const line = (minute: number) => `${minute}분째 차례를 기다린다(앞 0개, 이 컴퓨터가 바쁘다(CPU 여유 5%, 메모리 free 50%))`
    await until(() => run.stderr().includes(line(1)), "1분째 진행 줄")
    await until(() => run.stderr().includes(line(2)), "2분째 진행 줄")
    run.signal("SIGTERM")
    const done = await run.done
    assert.equal(done.code, 143)
    assert.equal(done.stderr.split("\n").filter((row) => row.includes(` ${line(1)}`)).length, 1)
    assert.match(done.stderr, /heavy-slot: 이 컴퓨터가 바쁘다\(CPU 여유 5%, 메모리 free 50%\)/)
    assert.deepEqual(run.spawned, [])
    await holder.cleanup()
  })

  test("도는 검사가 없으면 CPU 로 닫혀 있어도 맨 앞 하나는 바로 돌고, 메모리로 닫혔으면 기다린다", async () => {
    const env = { MEM_GATE: gate, HEAVY_POLL: "0.02", HEAVY_STATE_WAIT: "600", HEAVY_RAISE_SEC: "600" }
    const cpu = await slot(["--", "true"], { env: baseEnv({ ...env, ORCH_CAPACITY_FORCE: "cpu" }) })
    assert.equal(cpu.code, 0, cpu.stderr)
    assert.match(cpu.stderr, /도는 검사가 없어 CPU 가 바빠도 시작한다\(CPU 여유 5%, 메모리 free 50%\)/)
    const mem = launch(["--", "true"], { env: baseEnv({ ...env, ORCH_CAPACITY_FORCE: "memory" }) })
    await until(() => mem.stderr().includes("이 컴퓨터가 바쁘다"), "메모리 대기")
    assert.deepEqual(mem.spawned, [])
    mem.signal("SIGTERM")
    await mem.done
  })

  test("안전 상한이 찬 맥 공용 대기열에서는 다른 저장소의 검사도 자리 한도라고 알리며 기다리고, 반납되면 돈다", async () => {
    machineConfig({ slot_max: 1 })
    const holder = new Queue(machineSlots(), 0, { pid: 900_999_005, alive: () => true, mode: "machine", weight: 1, slotMax: 1, worktree: gitRepo("a"), lock: mem.lock })
    await holder.register(false)
    assert.equal((await holder.claimMachine(true)).ok, true)
    const run = launch(["--", "true"], {
      env: baseEnv({ MEM_GATE: gate, ORCH_CAPACITY_FORCE: "open", HEAVY_POLL: "0.01", HEAVY_PROGRESS_SEC: "0.05", HEAVY_RAISE_SEC: "600" }),
      cwd: gitRepo("queued"),
    })
    await until(() => run.stderr().includes("1분째 차례를 기다린다(앞 0개, 자리 한도)"), "자리 한도 진행 줄")
    assert.match(run.stderr(), /heavy-slot: waiting/)
    assert.deepEqual(run.spawned, [])
    await holder.cleanup()
    const done = await run.done
    assert.equal(done.code, 0, done.stderr)
    assert.notEqual(run.command(), undefined)
  })

  test("기준보다 오래 자리를 쥔 검사가 있으면 진행 줄마다 그 PID, 경과 시간, 작업 공간을 한 줄로 알리고, 기준 안이면 알리지 않는다", async () => {
    machineConfig({ slot_max: 1 })
    const place = gitRepo("long")
    const holder = new Queue(machineSlots(), 0, { pid: 900_999_006, alive: () => true, mode: "machine", weight: 1, slotMax: 1, worktree: place, lock: mem.lock })
    await holder.register(false)
    assert.equal((await holder.claimMachine(true)).ok, true)
    const file = join(machineSlots(), "900999006.json")
    const waitWith = async (heldMinutes: number) => {
      writeFileSync(file, JSON.stringify({ ...JSON.parse(readFileSync(file, "utf8")), held_at: Date.now() - heldMinutes * 60_000 }))
      const run = launch(["--", "true"], {
        env: baseEnv({ MEM_GATE: gate, ORCH_CAPACITY_FORCE: "open", HEAVY_POLL: "0.01", HEAVY_PROGRESS_SEC: "0.05", HEAVY_RAISE_SEC: "600", HEAVY_HOLD_MAX: "1800" }),
        cwd: gitRepo("queued"),
      })
      await until(() => run.stderr().includes("2분째 차례를 기다린다"), "둘째 진행 줄")
      assert.deepEqual(run.spawned, [], "점유자를 알려도 차례와 승인은 그대로다")
      run.signal("SIGTERM")
      return (await run.done).stderr
    }
    const long = await waitWith(95)
    assert.ok(long.includes(`heavy-slot: 오래 쥔 검사: pid 900999006, 95분째, 작업 공간 ${place}\n`), long)
    assert.doesNotMatch(await waitWith(10), /오래 쥔 검사/)
    await holder.cleanup()
  })

  test("CPU 로 닫혔으면 넘기기 시간 뒤 돌고, 메모리로 닫혔으면 넘기지 않는다", async () => {
    const holder = new Queue(machineSlots(), 0, { pid: 900_999_008, alive: () => true, mode: "machine", weight: 1, worktree: gitRepo("cpu-b"), lock: mem.lock })
    await holder.register(false)
    assert.equal((await holder.claimMachine(true)).ok, true)
    const cpu = await slot(["--", "true"], { env: baseEnv({ MEM_GATE: gate, ORCH_CAPACITY_FORCE: "cpu", HEAVY_POLL: "0.02", HEAVY_STATE_WAIT: "0.1", HEAVY_RAISE_SEC: "0" }) })
    assert.equal(cpu.code, 0, cpu.stderr)
    assert.match(cpu.stderr, /heavy-slot: 이 컴퓨터가 바쁘다\(CPU 여유 5%, 메모리 free 50%\)/)
    assert.match(cpu.stderr, /맥 상태 대기가 0분을 넘어 CPU 기준을 넘긴다/)
    const blocked = launch(["--", "true"], { env: baseEnv({ MEM_GATE: gate, ORCH_CAPACITY_FORCE: "memory", HEAVY_POLL: "0.02", HEAVY_STATE_WAIT: "0.1", HEAVY_RAISE_SEC: "0" }) })
    await new Promise((resolve) => setTimeout(resolve, 300))
    assert.deepEqual(blocked.spawned, [], "메모리로 닫힌 동안은 기다린다")
    blocked.signal("SIGTERM")
    const done = await blocked.done
    assert.equal(done.code, 143)
    assert.doesNotMatch(done.stderr, /CPU 기준을 넘긴다/)
    await holder.cleanup()
    assert.deepEqual(entries(machineSlots()), [])
  })

  test("안전 상한에도 막힌 동안은 CPU 로 닫혀 있어도 넘기기 시간에 넣지 않는다", async () => {
    machineConfig({ slot_max: 1 })
    const holder = new Queue(machineSlots(), 0, { pid: 900_999_009, alive: () => true, mode: "machine", weight: 1, slotMax: 1, worktree: gitRepo("cap"), lock: mem.lock })
    await holder.register(false)
    assert.equal((await holder.claimMachine(true)).ok, true)
    const run = launch(["--", "true"], {
      env: baseEnv({ MEM_GATE: gate, ORCH_CAPACITY_FORCE: "cpu", HEAVY_POLL: "0.01", HEAVY_STATE_WAIT: "0.03", HEAVY_RAISE_SEC: "0", HEAVY_MEM_ALERT_SEC: "0.03" }),
    })
    await until(() => run.stderr().includes("이 컴퓨터가 바쁘다"), "맥 상태 대기")
    await new Promise((resolve) => setTimeout(resolve, 200))
    assert.equal(JSON.parse(readFileSync(join(machineSlots(), `${process.pid}.json`), "utf8")).mem_alert, undefined, "CPU 로 기다린 시간은 메모리 알림에 넣지 않는다")
    run.signal("SIGTERM")
    assert.doesNotMatch((await run.done).stderr, /CPU 기준을 넘긴다/)
    await holder.cleanup()
  })

  test("CPU 로 닫혀 기다리는 동안 컴퓨터가 잠들었다 깨도 잠든 시간으로 CPU 기준을 넘기지 않는다", async (t) => {
    const holder = new Queue(machineSlots(), 1, { pid: 5000, alive: () => true, mode: "machine", slotMax: 4, raiseMs: 0, lock: mem.lock })
    await holder.register(false)
    assert.equal((await holder.claimMachine(true)).ok, true)
    const now = Date.now.bind(Date)
    let slept = 0
    t.mock.method(Date, "now", () => now() + slept)
    const run = launch(["--", "true"], { env: baseEnv({ MEM_GATE: gate, ORCH_CAPACITY_FORCE: "cpu", HEAVY_POLL: "0.1", HEAVY_RAISE_SEC: "0" }) })
    await until(() => run.stderr().includes("이 컴퓨터가 바쁘다"), "맥 상태 대기")
    await new Promise((resolve) => setTimeout(resolve, 30))
    slept = 8 * 3600 * 1000
    await new Promise((resolve) => setTimeout(resolve, 400))
    assert.doesNotMatch(run.stderr(), /CPU 기준을 넘긴다/)
    assert.equal(run.command(), undefined, "30분을 기다리지 않고 둘째 검사를 시작했다")
    run.signal("SIGTERM")
    assert.equal((await run.done).code, 143)
    await holder.cleanup()
  })

  for (const [name, heavy, force] of [
    ["wait_idle 의 프로세스를 기다리다", { wait_idle: ["idle-build"] }, "open"],
    ["맥 상태가 닫혀 기다리다", {}, "memory"],
  ] as const)
    test(`${name} 원격에 다시 보낸 검사는, 원격에서 도는 동안 맥 공용 대기열에 등록을 남기지 않아 뒤 검사를 막지 않는다`, async () => {
      const repo = gitRepo("again")
      mkdirSync(join(repo, ".orch"))
      writeFileSync(join(repo, ".orch", "config.json"), JSON.stringify({ heavy, remote: { host: "homeserver", commands: ["true"] } }))
      let sends = 0
      let finish = () => {}
      const run = launch(["--", "true"], {
        env: baseEnv({ MEM_GATE: gate, ORCH_CAPACITY_FORCE: force, HEAVY_POLL: "0.01" }),
        cwd: repo,
        ps: () => ok(`${process.pid} 1 node heavy-slot.ts\n900004242 1 idle-build\n`),
        deps: {
          remoteRetryMs: 0,
          sshHostname: () => null,
          runRemote: () => {
            if (++sends === 1) return Promise.resolve({ kind: "unavailable", reason: "메모리 부족", refused: true })
            return new Promise((resolve) => (finish = () => resolve({ kind: "result", code: 0 })))
          },
        },
      })
      const done = await during(run, async () => {
        await until(() => sends === 2, "원격 재시도")
        const left = entries(machineSlots())
        finish()
        assert.deepEqual(left, [])
      })
      assert.deepEqual([done.code, run.command()], [0, undefined], done.stderr)
    })

  test("원격 호스트 이름의 대소문자가 달라도 같은 대기열에 서서, 다른 저장소의 검사가 쥔 자리를 함께 센다", async () => {
    const repo = gitRepo("host-case")
    mkdirSync(join(repo, ".orch"))
    writeFileSync(join(repo, ".orch", "config.json"), JSON.stringify({ remote: { host: "homeserver", commands: ["true"] } }))
    const holder = new Queue(join(tmp, "machine", "remote-slot", "build.example"), 1, { pid: 900_999_010, alive: () => true, mode: "remote", lock: mem.lock })
    await holder.register(false)
    assert.equal(await holder.claim(), true)
    let sends = 0
    const run = launch(["--", "true"], {
      env: baseEnv({ MEM_GATE: gate, HEAVY_POLL: "0.01" }),
      cwd: repo,
      deps: { sshHostname: () => "Build.Example", runRemote: () => (sends++, Promise.resolve({ kind: "result", code: 0 })) },
    })
    const done = await during(run, async () => {
      await until(() => sends > 0 || run.stderr().includes("차례를 기다린다"), "원격 차례 대기")
      const early = sends
      await holder.cleanup()
      assert.equal(early, 0, "자리가 찼는데 원격에 보냈다")
    })
    assert.deepEqual([done.code, sends], [0, 1], done.stderr)
  })

  test("맥 공용 폴더에서 준 자리 수는 경고하고 쓰지 않는다", async () => {
    const r = await slot(["--", "true"], { env: baseEnv({ MEM_GATE: gate, ORCH_CAPACITY_FORCE: "open", HEAVY_SLOTS: "2" }) })
    assert.equal(r.code, 0, r.stderr)
    assert.match(r.stderr, /맥 공용 대기열은 자리 수를 맥 상태와 안전 상한으로 정한다\. HEAVY_SLOTS 값 2 은 쓰지 않는다/)
  })

  test("heavy.weights 에 맞는 명령은 등록에 무게를 적는다", async () => {
    config(tmp, { weights: { sleep: 2 } })
    const env = baseEnv({ MEM_GATE: gate, ORCH_CAPACITY_FORCE: "open" })
    const run = launch(["--", "sleep", "1"], { env, decide: (call) => (isGate(call) ? 0 : "hold") })
    const command = await running(run)
    const row = JSON.parse(readFileSync(join(machineSlots(), entries(machineSlots())[0]), "utf8"))
    assert.equal(row.weight, 2)
    command.child.finish(0)
    const r = await run.done
    assert.equal(r.code, 0, r.stderr)
    config(tmp, { weights: { sleep: 0 } })
    const bad = await slot(["--", "true"], { env })
    assert.equal(bad.code, 2)
  })
})

describe("필요한 메모리", () => {
  let root: ReturnType<typeof memoryRoot>
  let saved: Record<string, string | undefined>
  // 한도 10GB 에 3.9GB 가 남았다. % 기준으로는 39% 다
  beforeEach(() => {
    root = memoryRoot(join(tmp, "root"), { limitGb: 10, leftGb: 3.9 })
    saved = { ORCH_MEMORY_PLATFORM: process.env.ORCH_MEMORY_PLATFORM, ORCH_MEMORY_ROOT: process.env.ORCH_MEMORY_ROOT }
    Object.assign(process.env, linux())
  })
  afterEach(() => {
    for (const [key, value] of Object.entries(saved)) {
      if (value === undefined) delete process.env[key]
      else process.env[key] = value
    }
  })
  const linux = () => ({ ORCH_MEMORY_PLATFORM: "linux", ORCH_MEMORY_ROOT: root.dir })
  const T = 1_800_000_000_000
  let now = T
  const queue = (pid: number, needGb?: number, opts: { lane?: "short" | "long"; slotMax?: number; weight?: number; worktree?: string; raiseMs?: number } = {}) =>
    new Queue(slots, 0, {
      pid,
      needGb,
      alive: () => true,
      now: () => now,
      mode: "machine",
      slotMax: opts.slotMax ?? 4,
      raiseMs: opts.raiseMs ?? 0,
      weight: opts.weight,
      worktree: opts.worktree,
      lane: opts.lane,
      lock: mem.lock,
    })
  const env = (extra: Record<string, string> = {}) => baseEnv({ MEM_GATE: gate, HEAVY_POLL: "0.02", HEAVY_RAISE_SEC: "0", ...linux(), ...extra })
  const stop = async (run: Started) => {
    run.signal("SIGTERM")
    return run.done
  }

  test("여러 정규식이나 조각에 맞으면 가장 큰 값이고, 맞는 것이 없으면 정하지 않은 것이다", () => {
    const heavy = compileHeavy({ memory_gb: { gradlew: 2.3, "gradlew test": 4, oxlint: 0 } })
    assert.equal(needOf(["./gradlew", "test"], heavy), 4)
    assert.equal(needOf(["bash", "-c", "oxlint && ./gradlew build"], heavy), 2.3)
    assert.equal(needOf(["oxlint"], heavy), 0)
    assert.equal(needOf(["pnpm", "test"], heavy), undefined)
  })

  test("한도 10GB 에 3.9GB 가 남으면 % 기준으로 닫혔어도 0GB 와 2.3GB 검사는 시작하고 4GB 검사는 기다린다", async () => {
    config(tmp, { memory_gb: { light: 0, middle: 2.3, large: 4 } })
    for (const name of ["light", "middle"]) {
      const done = await slot(["--", "true", name], { env: env({ ORCH_CAPACITY_FORCE: "memory" }) })
      assert.equal(done.code, 0, `${name}: ${done.stderr}`)
      assert.notEqual(done.started.command(), undefined)
    }
    // % 기준으로 열려 있어도 4GB 는 들어가지 않는다
    const large = launch(["--", "true", "large"], { env: env({ ORCH_CAPACITY_FORCE: "open" }) })
    await until(() => large.stderr().includes("이 컴퓨터가 바쁘다(CPU 여유 50%, 남은 메모리 3.9GB, 필요 4GB 와 여유 1GB)"), "4GB 대기")
    assert.deepEqual(large.spawned, [])
    root.left(5)
    assert.equal((await large.done).code, 0)
  })

  test("필요한 메모리를 적지 않은 명령은 % 기준을 따른다", async () => {
    config(tmp, { memory_gb: { light: 0 } })
    const closed = launch(["--", "true", "other"], { env: env({ ORCH_CAPACITY_FORCE: "memory" }) })
    await until(() => closed.stderr().includes("이 컴퓨터가 바쁘다(CPU 여유 50%, 메모리 free 10%)"), "% 대기")
    assert.deepEqual(closed.spawned, [])
    await stop(closed)
    assert.equal((await slot(["--", "true", "other"], { env: env({ ORCH_CAPACITY_FORCE: "open" }) })).code, 0)
  })

  test("macOS 와 한도가 없는 Linux 는 필요한 메모리를 적어도 % 기준 그대로다", async () => {
    config(tmp, { memory_gb: { light: 0, huge: 99 } })
    const bare = memoryRoot(join(tmp, "bare"), { leftGb: 3.9 })
    for (const extra of [{ ORCH_MEMORY_PLATFORM: "darwin" }, { ORCH_MEMORY_ROOT: bare.dir }]) {
      assert.equal((await slot(["--", "true", "huge"], { env: env({ ORCH_CAPACITY_FORCE: "open", ...extra }) })).code, 0)
      const closed = launch(["--", "true", "light"], { env: env({ ORCH_CAPACITY_FORCE: "memory", ...extra }) })
      await until(() => closed.stderr().includes("이 컴퓨터가 바쁘다(CPU 여유 50%, 메모리 free 10%)"), "% 대기")
      assert.deepEqual(closed.spawned, [])
      await stop(closed)
    }
  })

  test("필요한 양에 1GB 를 더한 것이 한도보다 크면 등록하지 않고 이유와 고칠 설정을 내고 2 로 끝난다", async () => {
    config(tmp, { memory_gb: { huge: 9.5, fits: 9 } })
    const huge = await slot(["--", "true", "huge"], { env: env({ ORCH_CAPACITY_FORCE: "open" }) })
    assert.equal(huge.code, 2)
    assert.match(huge.stderr, /필요한 메모리 9\.5GB 와 여유 1GB 를 더하면 이 서버의 메모리 한도 10\.0GB 보다 커서 .*heavy\.memory_gb/)
    assert.deepEqual([huge.started.spawned, entries(machineSlots())], [[], []])
    root.left(10)
    assert.equal((await slot(["--", "true", "fits"], { env: env({ ORCH_CAPACITY_FORCE: "open" }) })).code, 0, "한도와 같으면 시작한다")
    // 기다리는 동안 한도가 줄어도 끝난다
    root.left(3)
    const waiting = launch(["--", "true", "fits"], { env: env({ ORCH_CAPACITY_FORCE: "open" }) })
    await until(() => waiting.stderr().includes("이 컴퓨터가 바쁘다"), "대기")
    root.limit(8)
    assert.equal((await waiting.done).code, 2)
  })

  test("4GB 검사 둘을 잇달아 부르면 앞 검사가 아직 메모리를 쓰지 않았어도 둘의 몫이 들어갈 때만 뒤 검사가 시작한다", async () => {
    root.left(8.9)
    const first = queue(101, 4)
    const second = queue(102, 4)
    await first.register(false, 1)
    await second.register(false, 2)
    assert.equal((await first.claimMachine(true)).ok, true)
    const waits = await second.claimMachine(true)
    assert.deepEqual([waits.ok, waits.why, waits.memory], [false, "busy", true])
    root.left(9)
    assert.equal((await second.claimMachine(true)).ok, true)
  })

  test("앞 검사가 이미 쓴 메모리는 두 번 세지 않고, 덜 쓰더라도 시작한 지 10분이 지나면 몫을 남기지 않는다", async () => {
    now = T
    const first = queue(101, 4)
    const second = queue(102, 2)
    root.left(9)
    await first.register(false, 1)
    assert.equal((await first.claimMachine(true)).ok, true)
    await first.markStarted()
    await second.register(false, 2)
    // 앞 검사의 자손이 3GB 를 썼으니 남은 몫은 1GB 다. 3 + 1 이상이 필요하다
    root.process(201, 101, 1)
    root.process(202, 201, 2)
    root.process(203, 1, 5)
    root.left(3.9)
    assert.equal((await second.claimMachine(true)).ok, false)
    now = T + 10 * 60_000 - 1
    assert.equal((await second.claimMachine(true)).ok, false)
    root.left(4)
    assert.equal((await second.claimMachine(true)).ok, true)
    await second.cleanup()
    root.left(3)
    await second.register(false, 2)
    now = T + 10 * 60_000 - 1
    assert.equal((await second.claimMachine(true)).ok, false)
    now = T + 10 * 60_000
    assert.equal((await second.claimMachine(true)).ok, true)
    now = T
  })

  test("자리를 쥔 채 죽은 검사가 좀비로 남거나 그 pid 를 다른 프로그램이 다시 쓰면, 원격으로 보낼지 볼 때도 자리를 잡을 때도 그 몫을 세지 않는다", async () => {
    root.left(5)
    const dead = 900_004_242
    for (const [state, line] of [
      ["Z", `${dead} Mon Nov 30 23:59:50 2026 node /x/bin/orch.ts slot heavy -- make\n`],
      ["S", `${dead} Tue Dec  1 03:00:00 2026 vim notes.md\n`],
    ]) {
      mkdirSync(join(root.dir, "proc", String(dead)), { recursive: true })
      writeFileSync(join(root.dir, "proc", String(dead), "stat"), `${dead} (node) ${state} 1 ${dead} ${dead} 0\n`)
      const file = join(slots, `${dead}.json`)
      const wrote = new Date("2026-12-01T00:00:00Z")
      mkdirSync(slots, { recursive: true })
      await withPidTable({ signal: () => {} }, () =>
        withRun(
          () => ok(line),
          async () => {
            const mine = new Queue(slots, 0, { pid: 101, needGb: 4, mode: "machine", slotMax: 4, raiseMs: 0, lock: mem.lock, proc: join(root.dir, "proc") })
            await mine.register(false, 2)
            writeFileSync(file, JSON.stringify({ pid: dead, ticket: 1, held: true, held_at: 1, exclusive: false, slots: 0, lane: "short", need_gb: 4 }))
            utimesSync(file, wrote, wrote)
            assert.equal(mine.judge()?.ok, true, `${state} 판단`)
            assert.equal((await mine.claimMachine(true)).ok, true, `${state} 자리`)
            await mine.cleanup()
          },
        ),
      )
    }
  })

  test("맨 앞 검사가 메모리를 기다리면 허용량이 남아 있어도 0GB 가 아닌 뒤 검사는 줄이 달라도 앞지르지 않는다", async () => {
    root.left(10)
    const one = queue(90)
    const two = queue(91)
    await one.register(false, 1)
    await two.register(false, 2)
    assert.equal((await one.claimMachine(true)).ok, true)
    assert.equal((await two.claimMachine(true)).ok, true)
    const large = queue(101, 4)
    await large.register(false, 3)
    await one.cleanup()
    await two.cleanup()
    root.left(3.9)
    const later = [queue(102, 2), queue(103), queue(104, 2, { lane: "long" })]
    for (const [at, each] of later.entries()) await each.register(false, 4 + at)
    for (const each of later) assert.equal((await each.claimMachine(true)).ok, false, String(each.pid))
    const head = await large.claimMachine(true)
    assert.deepEqual([head.ok, head.memory], [false, true])
    root.left(8)
    // 두 줄이 번갈아 도는 규칙은 그대로라 다른 줄의 검사가 먼저 들어갈 수 있다
    for (let i = 0; i < 2 && !(await large.claimMachine(true)).ok; i++) await later[2].claimMachine(true)
    assert.equal(JSON.parse(readFileSync(large.entry, "utf8")).held, true)
  })

  test("적지 않은 맨 앞 검사가 % 기준으로 메모리를 기다리면 0GB 검사는 먼저 시작하고 2GB 검사는 기다린다", async () => {
    const front = queue(101)
    const middle = queue(102, 2)
    const light = queue(103, 0)
    for (const [at, each] of [front, middle, light].entries()) await each.register(false, 1 + at)
    assert.equal((await front.claimMachine(false, { memoryClosed: true })).memory, true)
    assert.equal((await middle.claimMachine(true, { memoryClosed: true })).ok, false)
    assert.equal((await light.claimMachine(true, { memoryClosed: true })).ok, true)
  })

  // 짧은 줄이 마지막에 돌아 last 가 short 로 남고, 도는 검사는 없는 상태
  const lastShort = async () => {
    const before = queue(90, 0)
    await before.register(false, 1)
    assert.equal((await before.claimMachine(true)).ok, true)
    await before.cleanup()
  }

  test("늦게 온 다른 줄의 맨 앞이 메모리가 모자라 시작할 수 없으면 양보하지 않는다", async () => {
    await lastShort()
    const light = queue(101, 0)
    const large = queue(102, 4, { lane: "long" })
    await light.register(false, 2)
    await large.register(false, 3)
    assert.equal((await large.claimMachine(true)).ok, false)
    assert.equal((await light.claimMachine(true)).ok, true)
  })

  test("늦게 온 다른 줄의 맨 앞이 필요한 메모리를 적지 않았고 % 기준으로 닫혔어도 양보하지 않는다", async () => {
    root.left(3)
    await lastShort()
    const light = queue(101, 0)
    const other = queue(102, undefined, { lane: "long" })
    await light.register(false, 2)
    await other.register(false, 3)
    assert.equal((await other.claimMachine(false, { memoryClosed: true })).ok, false)
    assert.equal((await light.claimMachine(true, { memoryClosed: true })).ok, true)
  })

  test("늦게 온 다른 줄의 맨 앞이 그보다 먼저 온 내 줄의 뒤 검사 때문에 메모리를 기다려도 양보하지 않는다", async () => {
    await lastShort()
    const light = queue(101, 0)
    const large = queue(102, 4)
    const other = queue(103, 2, { lane: "long" })
    for (const [at, each] of [light, large, other].entries()) await each.register(false, 2 + at)
    assert.equal((await other.claimMachine(true)).ok, false)
    assert.equal((await light.claimMachine(true)).ok, true)
  })

  test("늦게 온 다른 줄의 맨 앞이 메모리로 시작할 수 있으면 지금처럼 양보한다", async () => {
    root.left(5)
    await lastShort()
    const light = queue(101, 0)
    const large = queue(102, 4, { lane: "long" })
    await light.register(false, 2)
    await large.register(false, 3)
    assert.equal((await light.claimMachine(true)).why, "queue")
    assert.equal((await large.claimMachine(true)).ok, true)
  })

  test("늦게 온 다른 줄의 맨 앞이 적은 메모리가 넉넉하면 % 기준으로 닫혔어도 양보한다", async () => {
    root.left(5)
    await lastShort()
    const light = queue(101, 0)
    const other = queue(102, 0, { lane: "long" })
    await light.register(false, 2)
    await other.register(false, 3)
    assert.equal((await light.claimMachine(true, { memoryClosed: true })).ok, false)
    assert.equal((await other.claimMachine(true, { memoryClosed: true })).ok, true)
  })

  test("0GB 로 적은 앞 검사도 여유 1GB 가 없어 기다리면, 필요한 메모리를 적지 않은 뒤 검사가 앞지르지 않는다", async () => {
    root.left(0.5)
    const front = queue(101, 0)
    const back = queue(102, undefined, { lane: "long" })
    await front.register(false, 1)
    await back.register(false, 2)
    assert.equal((await front.claimMachine(true)).ok, false)
    assert.equal((await back.claimMachine(true)).ok, false)
    root.left(1)
    assert.equal((await front.claimMachine(true)).ok, true)
  })

  test("when 이 busy 인 원격 검사는 % 기준이 아니라 필요한 메모리가 모자랄 때 원격으로 간다", async () => {
    mkdirSync(join(tmp, ".git"))
    mkdirSync(join(tmp, ".orch"))
    writeFileSync(join(tmp, ".orch/config.json"), JSON.stringify({ heavy: { memory_gb: { light: 0, large: 4 } }, remote: { host: "homeserver", commands: ["true"], when: "busy" } }))
    for (const [name, force, remote] of [
      ["large", "open", true],
      ["light", "memory", false],
      ["light", "open", false],
    ] as const) {
      let sends = 0
      const deps: Partial<SlotDeps> = {
        sshHostname: () => null,
        runRemote: () => {
          sends++
          return Promise.resolve({ kind: "result", code: 0 })
        },
      }
      const run = launch(["--", "true", name], { env: env({ ORCH_CAPACITY_FORCE: force }), deps })
      const stop = setTimeout(() => run.signal("SIGTERM"), 1_000)
      const r = await run.done
      clearTimeout(stop)
      assert.deepEqual([r.code, sends, run.command() === undefined], [0, remote ? 1 : 0, remote], name)
    }
  })

  test("이 컴퓨터의 한도보다 큰 검사가 원격에서 메모리 부족으로 거절되면 2 로 끝내지 않고 원격에 다시 보낸다", async () => {
    mkdirSync(join(tmp, ".git"))
    mkdirSync(join(tmp, ".orch"))
    writeFileSync(join(tmp, ".orch/config.json"), JSON.stringify({ heavy: { memory_gb: { huge: 9.5 } }, remote: { host: "homeserver", commands: ["true"] } }))
    let sends = 0
    const deps: Partial<SlotDeps> = {
      sshHostname: () => null,
      remoteRetryMs: 30,
      runRemote: () => Promise.resolve(++sends === 1 ? { kind: "unavailable", reason: "메모리 부족", refused: true } : { kind: "result", code: 0 }),
    }
    const r = await slot(["--", "true", "huge"], { env: env({ ORCH_CAPACITY_FORCE: "open" }), deps })
    assert.deepEqual([r.code, sends, r.started.spawned], [0, 2, []], r.stderr)
  })

  test("필요한 메모리가 넉넉하고 도는 검사가 없으면 CPU 로 닫혀 있어도 맨 앞 하나는 바로 돈다", async () => {
    config(tmp, { memory_gb: { light: 0 } })
    const run = launch(["--", "true", "light"], { env: env({ ORCH_CAPACITY_FORCE: "cpu", HEAVY_RAISE_SEC: "600" }) })
    const stop = setTimeout(() => run.signal("SIGTERM"), 1_000)
    assert.equal((await run.done).code, 0, run.stderr())
    clearTimeout(stop)
  })

  test("CPU 와 메모리가 함께 모자라면 기다린 시간으로 CPU 기준을 넘기지 않는다", async () => {
    config(tmp, { memory_gb: { large: 4 } })
    const run = launch(["--", "true", "large"], { env: env({ ORCH_CAPACITY_FORCE: "cpu", HEAVY_POLL: "0.01", HEAVY_STATE_WAIT: "0.03" }) })
    await until(() => run.stderr().includes("이 컴퓨터가 바쁘다"), "대기")
    await new Promise((resolve) => setTimeout(resolve, 200))
    assert.doesNotMatch((await stop(run)).stderr, /CPU 기준을 넘긴다/)
    assert.deepEqual(run.spawned, [])
  })

  test("macOS 에서 메모리로 닫혔으면 나도 시작할 수 없으므로, 늦게 온 다른 줄의 맨 앞에 지금처럼 양보하고 다른 줄의 차례로 기다린다", async () => {
    process.env.ORCH_MEMORY_PLATFORM = "darwin"
    await lastShort()
    const mine = queue(101)
    const rival = queue(102, undefined, { lane: "long" })
    await mine.register(false, 2)
    await rival.register(false, 3)
    const got = await mine.claimMachine(false, { memoryClosed: true })
    assert.deepEqual([got.ok, got.why, got.memory, mine.waitReason], [false, "queue", true, "다른 줄의 차례"])
  })

  test("먼저 온 다른 줄의 맨 앞이 메모리를 기다리면 0GB 가 아닌 가벼운 검사는 기다린다", async () => {
    await lastShort()
    const large = queue(101, 4, { lane: "long" })
    const light = queue(102, 2)
    await large.register(false, 2)
    await light.register(false, 3)
    assert.equal((await large.claimMachine(true)).ok, false)
    assert.equal((await light.claimMachine(true)).ok, false)
  })

  test("wait_idle 로 쉬는 앞 검사는 메모리가 모자라도 뒤 검사를 막지 않는다", async () => {
    const large = queue(101, 4, { lane: "long" })
    const light = queue(102, 2)
    await large.register(false, 1)
    await light.register(false, 2)
    assert.equal((await light.claimMachine(true)).ok, false)
    await large.markIdle(true)
    assert.equal((await light.claimMachine(true)).ok, true)
  })

  // 먼저 온 검사부터 차례로 등록한다
  const line = async (...all: Queue[]) => {
    for (const [at, each] of all.entries()) await each.register(false, 10 + at)
  }

  for (const lane of ["short", "long"] as const) {
    test(`앞 검사가 메모리를 기다리는 동안 ${lane} 줄의 0GB 검사는 먼저 시작하고, 그 사이에 선 2GB 검사와 적지 않은 검사는 기다린다`, async () => {
      const large = queue(101, 4)
      const [middle, plain, light] = [queue(102, 2, { lane }), queue(103, undefined, { lane }), queue(104, 0, { lane })]
      await line(large, middle, plain, light)
      for (const each of [large, middle, plain]) assert.equal((await each.claimMachine(true)).ok, false, String(each.pid))
      assert.equal((await light.claimMachine(true)).ok, true)
      for (const each of [large, middle, plain]) assert.equal((await each.claimMachine(true)).ok, false, `앞지른 뒤 ${each.pid}`)
    })
  }

  test("0GB 검사는 앞 검사가 메모리를 기다려도 남은 메모리가 1GB 이상일 때만 시작한다", async () => {
    const light = queue(102, 0)
    await line(queue(101, 4), light)
    root.left(0.9)
    const got = await light.claimMachine(true)
    assert.deepEqual([got.ok, got.memory], [false, undefined], "맨 앞이 아니라 알림 시간을 세지 않는다")
    root.left(1)
    assert.equal((await light.claimMachine(true)).ok, true)
  })

  test("앞 검사가 메모리가 아니라 자리나 CPU 때문에 기다리면 0GB 검사도 순서를 지킨다", async () => {
    root.left(9)
    const holder = queue(100, 0, { weight: 2 })
    await holder.register(false, 1)
    assert.equal((await holder.claimMachine(true)).ok, true)
    const wide = queue(101, 4, { weight: 3 })
    const light = queue(102, 0)
    await line(wide, light)
    assert.equal((await wide.claimMachine(true)).ok, false)
    assert.equal((await light.claimMachine(true)).ok, false, "앞 검사가 자리를 기다린다")
    root.left(3.9)
    assert.equal((await wide.claimMachine(true)).memory, undefined)
    assert.equal((await light.claimMachine(true)).ok, false, "앞 검사가 메모리와 자리를 함께 기다린다")
    await holder.cleanup()
    root.left(9)
    assert.equal((await light.claimMachine(false, { cpuBusy: true })).ok, false, "앞 검사가 CPU 를 기다린다")
  })

  test("메모리를 기다리는 앞 검사를 앞질러도 CPU, 안전 상한, 늘리기 간격, 같은 워크트리, exclusive 규칙은 지킨다", async () => {
    now = T
    const wait = 120_000
    const large = queue(101, 4, { worktree: "/w/a", raiseMs: wait })
    const same = queue(102, 0, { worktree: "/w/a", raiseMs: wait })
    const lights = [103, 104, 105, 106, 107].map((pid) => queue(pid, 0, { raiseMs: wait }))
    await line(large, same, ...lights)
    assert.equal((await same.claimMachine(true)).ok, false)
    assert.equal(same.waitReason, "같은 워크트리")
    assert.equal((await lights[0].claimMachine(false)).ok, false, "닫혔다")
    assert.equal((await lights[1].claimMachine(true)).ok, false, "0GB 검사끼리는 온 순서를 지킨다")
    for (const [at, each] of lights.entries()) {
      now = T + at * wait
      assert.equal((await each.claimMachine(true)).ok, at < 4, `${at + 1}번째`)
      if (at < 3) assert.equal((await lights[at + 1].claimMachine(true)).ok, false, "2분 안에는 더 늘리지 않는다")
    }
    for (const each of lights) await each.cleanup()
    const alone = queue(108, 0)
    const after = queue(109, 0)
    await alone.register(true, 30)
    await after.register(false, 31)
    now = T + 10 * wait
    assert.equal((await alone.claimMachine(true)).ok, false, "exclusive 는 앞 검사를 모두 기다린다")
    assert.equal((await after.claimMachine(true)).ok, false, "앞에 exclusive 가 있다")
    now = T
  })

  test("메모리를 기다리는 앞 검사를 앞지르는 0GB 검사끼리도 두 줄이 번갈아 잡는다", async () => {
    await lastShort()
    const one = { slotMax: 1 }
    const large = queue(101, 4, one)
    const [a, b] = [queue(102, 0, one), queue(103, 0, one)]
    const [x, y] = [queue(201, 0, { ...one, lane: "long" }), queue(202, 0, { ...one, lane: "long" })]
    await line(large, a, b, x, y)
    const order: number[] = []
    for (let left = [a, b, x, y]; left.length > 0;) {
      let took: Queue | undefined
      for (const each of left) if (!took && (await each.claimMachine(true)).ok) took = each
      assert.ok(took, `아무도 잡지 못했다: ${left.map((q) => q.pid)}`)
      order.push(took.pid)
      await took.cleanup()
      left = left.filter((q) => q !== took)
    }
    assert.deepEqual(order, [201, 102, 202, 103])
  })

  test("wait_idle 로 쉬는 앞 검사는 메모리가 모자라도 메모리를 기다리는 것이 아니라, 같은 줄의 0GB 검사가 앞지르지 않는다", async () => {
    const [large, light] = [queue(101, 4), queue(102, 0)]
    await line(large, light)
    await large.markIdle(true)
    assert.equal((await light.claimMachine(true)).ok, false)
    await large.markIdle(false)
    assert.equal((await light.claimMachine(true)).ok, true, "자리를 잡으려 하면 메모리를 기다리는 것이다")
  })

  test("필요한 메모리를 적지 않은 앞 검사가 메모리가 아니라 늘리기 간격을 기다리면 0GB 검사가 남은 자리를 먼저 쓰지 않는다", async () => {
    now = T
    const [wide, light] = [queue(101, undefined, { weight: 2, raiseMs: 120_000 }), queue(102, 0, { raiseMs: 120_000 })]
    await line(wide, light)
    writeFileSync(join(slots, "allowance.state"), JSON.stringify({ capacity: 1, raisedAt: T, last: "short" }))
    assert.equal((await wide.claimMachine(true)).ok, false, "남은 자리보다 무겁다")
    assert.equal((await light.claimMachine(true)).ok, false)
  })

  test("메모리를 기다리는 앞 검사를 앞지를 때, 먼저 온 0GB 검사는 그 앞 검사와 워크트리가 같아 막혔을 때만 함께 앞지른다", async () => {
    const [large, middle] = [queue(101, 4, { worktree: "/w/a" }), queue(102, 2, { worktree: "/w/b" })]
    const [first, light] = [queue(103, 0, { worktree: "/w/c" }), queue(104, 0, { worktree: "/w/d" })]
    await line(large, middle, first, light)
    assert.equal((await light.claimMachine(true)).ok, false, "먼저 온 0GB 검사가 지금 시작할 수 있다")
    await first.cleanup()
    const same = queue(105, 0, { worktree: "/w/a" })
    await same.register(false, 12)
    assert.equal((await same.claimMachine(true)).ok, false, "같은 워크트리의 앞 검사를 기다린다")
    assert.equal((await light.claimMachine(true)).ok, true, "시작할 수 없는 0GB 검사 뒤에 서지 않는다")
  })

  test("앞 검사가 메모리와 함께 뒤에 온 검사의 자리에도 막혔으면, 그 자리가 0GB 검사의 것이 아닌 한 0GB 검사가 앞지르지 않는다", async () => {
    const holder = queue(100, 0, { worktree: "/w/a" })
    await holder.register(false, 1)
    assert.equal((await holder.claimMachine(true)).ok, true)
    const [large, other, light] = [queue(101, 4, { weight: 3, worktree: "/w/a" }), queue(102, 1, { weight: 2 }), queue(103, 0)]
    await line(large, other, light)
    assert.equal((await other.claimMachine(true)).ok, true, "앞 검사는 같은 워크트리에 막혀 있다")
    await holder.cleanup()
    assert.equal((await large.claimMachine(true)).memory, undefined, "안전 상한에도 막혀 메모리 대기로 세지 않는다")
    assert.equal((await light.claimMachine(true)).ok, false)
  })

  test("다른 줄에서 먼저 온 검사가 % 기준으로 메모리를 기다리면, 필요한 메모리가 넉넉한 2GB 검사도 앞지르지 않는다", async () => {
    const [plain, middle] = [queue(101), queue(102, 2, { lane: "long" })]
    await line(plain, middle)
    assert.equal((await plain.claimMachine(false, { memoryClosed: true })).ok, false)
    assert.equal((await middle.claimMachine(true, { memoryClosed: true })).ok, false)
    assert.equal(middle.waitReason, "앞선 검사가 메모리를 기다린다")
  })

  for (const [name, needGb, memoryClosed] of [
    ["필요한 메모리가 모자라", 4, false],
    ["% 기준의 메모리로 닫혀", undefined, true],
  ] as const)
    test(`늦게 온 다른 줄의 맨 앞이 ${name} 시작하지 못하면 2GB 검사도 양보하지 않아, 둘 다 멈추지 않는다`, async () => {
      await lastShort()
      const [mine, rival] = [queue(101, 2), queue(102, needGb, { lane: "long" })]
      await line(mine, rival)
      assert.equal((await rival.claimMachine(!memoryClosed, { memoryClosed })).ok, false)
      assert.equal((await mine.claimMachine(true, { memoryClosed })).ok, true)
    })

  test("뒤에 온 검사의 메모리가 모자란 것은 먼저 온 검사의 시작도, 다른 줄에 하는 양보도 막지 않는다", async () => {
    const [mine, large] = [queue(101, 2), queue(102, 4)]
    await line(mine, large)
    assert.equal((await mine.claimMachine(true)).ok, true, "같은 줄의 뒤 검사가 메모리를 기다린다")
    await mine.cleanup()
    await large.cleanup()
    const [next, rival, last] = [queue(103, 2), queue(104, 2, { lane: "long" }), queue(105, 4, { lane: "long" })]
    await line(next, rival, last)
    assert.equal((await next.claimMachine(true)).ok, false)
    assert.equal(next.waitReason, "다른 줄의 차례")
    assert.equal((await rival.claimMachine(true)).ok, true)
  })

  // 늘리기 간격이 2분이고, 앞서 무게 weight 로 돈 검사가 10초 전에 시작해 지금 막 자리를 돌려준 상태. 기다리는 all 이 있어 허용량은 weight 로 남는다
  const released = async (weight: number, ...all: Queue[]) => {
    now = T
    rmSync(join(slots, "allowance.state"), { force: true })
    const before = queue(90, 0, { weight, raiseMs: 120_000 })
    await before.register(false, 1)
    await line(...all)
    assert.equal((await before.claimMachine(true)).ok, true)
    now = T + 10_000
    await before.cleanup()
    assert.equal(capacity(), weight)
  }
  const capacity = () => JSON.parse(readFileSync(join(slots, "allowance.state"), "utf8")).capacity
  const spaced = (pid: number, needGb?: number, opts: Parameters<typeof queue>[2] = {}) => queue(pid, needGb, { ...opts, raiseMs: 120_000 })

  for (const lane of ["short", "long"] as const)
    test(`메모리가 모자란 ${lane} 줄의 뒤 검사가 먼저 물어도, 먼저 온 검사는 반납된 자리를 간격 없이 이어받는다`, async () => {
      const [b, c] = [spaced(101, 2), spaced(102, 4, { lane })]
      await released(1, b, c)
      const refused = await c.claimMachine(true)
      assert.deepEqual([refused.ok, refused.why], [false, "busy"])
      let waited = 0
      for (; !(await b.claimMachine(true)).ok && waited < 300; waited += 5) now += 5_000
      assert.equal(waited, 0, `${waited}초 늦게 시작했다`)
    })

  test("메모리가 모자란 뒤 검사는 먼저 온 검사가 쓸 자리만 남겨, 메모리가 풀려도 뒤의 검사들이 한꺼번에 시작하지 않는다", async () => {
    const [b, c, d] = [spaced(101, 2), spaced(102, 4), spaced(103, 0)]
    await released(4, b, c, d)
    assert.equal((await c.claimMachine(true)).ok, false)
    assert.equal(capacity(), 1, "b 의 무게만 남긴다")
    root.left(10)
    const got = []
    for (const each of [b, c, d]) got.push((await each.claimMachine(true)).ok)
    assert.deepEqual(got, [true, false, false])
  })

  test("맨 앞 검사가 메모리를 기다리면 허용량을 낮춰, 메모리가 풀려도 뒤의 검사들이 한꺼번에 시작하지 않는다", async () => {
    const [large, ...later] = [spaced(101, 4), spaced(102, 2), spaced(103, 2)]
    await released(4, large, ...later)
    assert.equal((await large.claimMachine(true)).ok, false)
    assert.equal(capacity(), 0)
    root.left(10)
    now = T + 120_000
    const got = []
    for (const each of [large, ...later]) got.push((await each.claimMachine(true)).ok)
    assert.deepEqual(got, [true, false, false])
  })

  test("먼저 온 검사도 메모리가 모자라면 뒤 검사가 그 자리를 남기지 않는다", async () => {
    for (const [needGb, memoryClosed] of [
      [4, false],
      [undefined, true],
    ] as const) {
      const [front, back] = [spaced(101, needGb), spaced(102, 4)]
      await released(1, front, back)
      assert.equal((await back.claimMachine(true, { memoryClosed })).ok, false)
      assert.equal(capacity(), 0, String(needGb))
      for (const each of [front, back]) await each.cleanup()
    }
  })

  test("뒤 검사는 먼저 온 검사가 지금 이어받을 수 있는 자리만 남긴다", async () => {
    const wide = () => spaced(101, 2, { weight: 3 })
    const large = () => spaced(101, 4)
    for (const [name, left, kept, ...earlier] of [
      ["남은 허용량보다 무겁다", 1, 0, wide()],
      ["같은 줄의 무거운 검사 뒤에 막혔다", 1, 0, wide(), spaced(103, 2)],
      ["무거운 검사와 줄이 다르다", 1, 1, wide(), spaced(103, 2, { lane: "long" })],
      ["둘이 이어받을 수 있다", 4, 2, spaced(101, 2), spaced(103, 2)],
      ["두 줄에서 하나씩 이어받을 수 있다", 4, 2, spaced(101, 2), spaced(103, 2, { lane: "long" })],
      ["어느 줄이 먼저 잡아도 이어받을 수 있다", 2, 2, spaced(101, 2), spaced(103, 2, { lane: "long", weight: 2 })],
      ["같은 워크트리는 하나만 시작한다", 3, 1, spaced(101, 2, { worktree: "/w/a" }), spaced(103, 2, { worktree: "/w/a" })],
      ["메모리를 기다리는 검사 뒤에 막혔다", 2, 0, large(), spaced(103, 2)],
      ["0GB 검사는 메모리를 기다리는 검사를 앞지른다", 1, 1, large(), spaced(103, 0)],
    ] as const) {
      // 마지막에 돈 줄이 짧은 줄이라, 긴 줄의 c 는 다른 줄에 양보하지 않고 메모리로 거절된다
      const c = spaced(102, 4, { lane: "long" })
      await released(left, ...earlier, c)
      assert.equal((await c.claimMachine(true)).ok, false, name)
      assert.equal(capacity(), kept, name)
      for (const each of [...earlier, c]) await each.cleanup()
    }
    const long = [spaced(101, 2, { weight: 3, lane: "long" }), spaced(102, 4, { lane: "long" })]
    await released(1, ...long)
    assert.equal((await long[1].claimMachine(true)).ok, false)
    assert.equal(capacity(), 0, "긴 줄에서도 남은 허용량보다 무겁다")
    for (const each of long) await each.cleanup()
  })

  test("wait_idle 로 쉬는 앞 검사가 있으면 그 무게까지 남겨 뒤의 검사가 이어받고, 이어받을 검사가 없으면 남기지 않는다", async () => {
    for (const [weight, left, kept, starts] of [
      [1, 2, 2, true],
      [1, 1, 0, false],
      [3, 3, 0, false],
    ] as const) {
      const [idle, b, c] = [spaced(101, 4, { weight }), spaced(103, 2), spaced(102, 4)]
      await released(left, idle, b, c)
      await idle.markIdle(true)
      assert.equal((await c.claimMachine(true)).ok, false)
      assert.equal(capacity(), kept, `무게 ${weight}, 허용량 ${left}`)
      assert.equal((await b.claimMachine(true)).ok, starts)
      for (const each of [idle, b, c]) await each.cleanup()
    }
    const [resting, c] = [spaced(101, 2), spaced(102, 4)]
    await released(1, resting, c)
    await resting.markIdle(true)
    assert.equal((await c.claimMachine(true)).ok, false)
    assert.equal(capacity(), 0, "쉬는 검사는 지금 자리를 잡지 않는다")
  })

  test("같은 워크트리에 막힌 앞 검사가 있어도, 그 뒤의 먼저 온 검사는 반납된 자리를 간격 없이 이어받는다", async () => {
    const [first, same, third] = [spaced(101, 2, { worktree: "/w/a" }), spaced(103, 1, { worktree: "/w/a" }), spaced(104, 0)]
    const c = spaced(102, 4)
    await released(2, first, same, third, c)
    assert.equal((await c.claimMachine(true)).ok, false)
    assert.equal(capacity(), 2)
    const got = []
    for (const each of [first, same, third]) got.push((await each.claimMachine(true)).ok)
    assert.deepEqual(got, [true, false, true])
  })

  test("메모리를 기다리는 앞 검사와 워크트리가 같은 0GB 검사의 자리는 남기지 않아, 메모리가 풀려도 뒤 검사들이 한꺼번에 시작하지 않는다", async () => {
    const [x, y] = [spaced(101, 4, { worktree: "/w/a" }), spaced(103, 0, { worktree: "/w/a", weight: 3 })]
    const [c, d] = [spaced(102, 4, { lane: "long" }), spaced(104, 0, { lane: "long" })]
    await released(3, x, y, c, d)
    assert.equal((await c.claimMachine(true)).ok, false)
    assert.equal(capacity(), 0)
    root.left(10)
    const got = []
    for (const each of [c, x, d, y]) got.push((await each.claimMachine(true)).ok)
    assert.deepEqual(got, [false, false, false, false])
  })

  test("도는 검사가 끝나야 들어갈 앞 검사의 자리는 남기지 않아, 메모리가 풀려도 뒤 검사가 간격 없이 시작하지 않는다", async () => {
    for (const [weight, kept] of [
      [3, 1],
      [2, 3],
    ] as const) {
      const [holder, b, c] = [spaced(100, 0), spaced(101, 2, { weight }), spaced(102, 4, { lane: "long" })]
      await released(3, holder, b, c)
      assert.equal((await holder.claimMachine(true)).ok, true)
      assert.equal((await c.claimMachine(true)).ok, false)
      assert.equal(capacity(), kept, `무게 ${weight}`)
      if (weight === 2) assert.equal((await b.claimMachine(true)).ok, true)
      root.left(10)
      assert.equal((await c.claimMachine(true)).ok, false, `무게 ${weight}`)
      root.left(3.9)
      for (const each of [holder, b, c]) await each.cleanup()
    }
  })

  test("CPU 가 바빠 닫혔으면 메모리도 모자란 뒤 검사는 먼저 온 검사가 기다려도 허용량을 낮춘다", async () => {
    for (const state of [{}, { override: true }]) {
      const [b, c] = [spaced(101, 2), spaced(102, 4)]
      await released(1, b, c)
      assert.equal((await c.claimMachine(false, { cpuBusy: true, ...state })).ok, false)
      assert.equal(capacity(), 0)
      for (const each of [b, c]) await each.cleanup()
    }
  })

  test("같은 워크트리의 도는 검사에 막힌 앞 검사의 자리는 따로 남기지 않는다", async () => {
    const [holder, same, c] = [spaced(100, 0, { worktree: "/w/a" }), spaced(101, 2, { worktree: "/w/a" }), spaced(102, 4)]
    await released(2, holder, same, c)
    assert.equal((await holder.claimMachine(true)).ok, true)
    assert.equal((await c.claimMachine(true)).ok, false)
    assert.equal(capacity(), 1, "도는 검사의 자리를 이어받는다")
    await holder.cleanup()
    assert.equal((await same.claimMachine(true)).ok, true)
  })

  test("남겨 둔 자리의 기한은 메모리가 모자란 뒤 검사가 물어도 그대로다", async () => {
    now = T
    const before = spaced(90, 0)
    await before.register(false, 1)
    assert.equal((await before.claimMachine(true)).ok, true)
    now = T + 10_000
    await before.cleanup()
    const [b, c] = [spaced(101, 2), spaced(102, 4)]
    await line(b, c)
    const saved = readFileSync(join(slots, "allowance.state"), "utf8")
    assert.equal(JSON.parse(saved).warmUntil, T + 130_000)
    now = T + 129_999
    assert.equal((await c.claimMachine(true)).ok, false)
    assert.equal(readFileSync(join(slots, "allowance.state"), "utf8"), saved)
    now = T + 130_000
    assert.equal((await c.claimMachine(true)).ok, false)
    assert.deepEqual(JSON.parse(readFileSync(join(slots, "allowance.state"), "utf8")), { capacity: 0, raisedAt: T, last: "short" })
  })

  test("앞지른 0GB 검사가 안전 상한을 채워도 앞 검사는 메모리를 기다리는 것으로 센다", async () => {
    const wide = queue(101, 4, { weight: 4 })
    const lights = [queue(102, 0), queue(103, 0, { lane: "long" })]
    await line(wide, ...lights)
    for (const each of lights) assert.equal((await each.claimMachine(true)).ok, true, String(each.pid))
    assert.equal((await wide.claimMachine(true)).memory, true)
    root.left(9)
    assert.equal((await wide.claimMachine(true)).memory, undefined, "메모리가 비면 자리를 기다리는 것이다")
  })

  test("필요한 메모리를 적지 않은 앞 검사도, 앞지른 0GB 검사가 안전 상한을 채운 동안 메모리를 기다리는 것으로 센다", async () => {
    const plain = queue(101, undefined, { weight: 4 })
    const light = queue(102, 0)
    await line(plain, light)
    assert.equal((await light.claimMachine(true, { memoryClosed: true })).ok, true)
    assert.equal((await plain.claimMachine(false, { memoryClosed: true })).memory, true)
  })

  test("메모리 한도가 없으면 뒤에 온 0GB 검사가 도는 자리도 안전 상한에 넣어 지금처럼 센다", async () => {
    process.env.ORCH_MEMORY_PLATFORM = "darwin"
    const light = queue(102, 0)
    await light.register(false, 2)
    assert.equal((await light.claimMachine(true)).ok, true)
    const wide = queue(101, 4, { weight: 4 })
    await wide.register(false, 1)
    assert.equal((await wide.claimMachine(false, { memoryClosed: true })).memory, undefined)
    const next = queue(103, 0)
    await next.register(false, 3)
    assert.equal((await next.claimMachine(true, { memoryClosed: true })).ok, false)
  })

  // 도는 0GB 검사(90초)가 끝나기를 기다리고, 두 줄의 양보로 하나가 더 돌고, 늘리기 간격(120초)을 기다린 합
  const MAX_DELAY_SEC = 90 + 90 + 120
  // 0GB 검사가 두 줄에 끝없이 들어오고 저마다 90초를 돈다. 메모리가 빈 뒤 앞 검사가 시작하기까지 걸린 시간(초)을 낸다
  const delayAfterFree = async (weight: number, lane: "short" | "long", slotMax: number, freeAt: number): Promise<number> => {
    now = T
    root.left(3.9)
    const opts = { slotMax, raiseMs: 120_000 }
    const large = queue(101, 4, { ...opts, weight, lane })
    await large.register(false, 1)
    let running: { q: Queue; until: number }[] = []
    let waiting: Queue[] = []
    let pid = 1000
    let overtook = 0
    try {
      for (let sec = 0; sec <= freeAt + 1200; sec += 5) {
        now = T + sec * 1000
        if (sec === freeAt) root.left(9)
        for (const one of running.filter((each) => each.until <= sec)) await one.q.cleanup()
        running = running.filter((each) => each.until > sec)
        while (waiting.length < 4) {
          const light = queue(pid, 0, { ...opts, lane: pid % 2 ? "long" : "short" })
          await light.register(false, pid++)
          waiting.push(light)
        }
        // 0GB 검사가 늘 먼저 물어보는 가장 나쁜 순서다
        for (const light of waiting) {
          if (!(await light.claimMachine(true)).ok) continue
          running.push({ q: light, until: sec + 90 })
          if (sec < freeAt) overtook++
        }
        waiting = waiting.filter((each) => !running.some((one) => one.q === each))
        const got = await large.claimMachine(true)
        if (sec < freeAt) assert.equal(got.memory, true, `${sec}초에 메모리를 기다린 시간을 세지 않았다`)
        if (got.ok) {
          assert.ok(overtook > 0, "앞지른 검사가 없다")
          return sec - freeAt
        }
      }
      return Infinity
    } finally {
      for (const each of [large, ...waiting, ...running.map((one) => one.q)]) await each.cleanup()
      now = T
    }
  }

  test("0GB 검사가 이어서 들어와도 메모리가 비면 앞 검사는 도는 검사가 끝나고 늘리기 간격이 지나는 대로 시작한다", async () => {
    for (const slotMax of [1, 2, 4])
      for (const weight of [1, 2, 4].filter((each) => each <= slotMax))
        for (const lane of ["short", "long"] as const)
          for (const freeAt of [300, 345, 400]) {
            const delay = await delayAfterFree(weight, lane, slotMax, freeAt)
            assert.ok(delay <= MAX_DELAY_SEC, `상한 ${slotMax}, 무게 ${weight}, ${lane} 줄, ${freeAt}초: ${delay}초`)
          }
  })

  test("필요한 메모리를 적지 않은 검사는 한도가 있는 서버에서도 필요한 메모리로 판단하지 않는다", async () => {
    const other = queue(101)
    await other.register(false, 1)
    assert.equal(other.judge(), null)
    assert.equal(queue(102, 4).judge()?.ok, false)
  })

  test("다시 등록해도 메모리 알림 표시가 남는다", async () => {
    const large = queue(101, 4)
    const alert = () => JSON.parse(readFileSync(large.entry, "utf8")).mem_alert
    await large.register(false, 1)
    await large.alertMemory({ need: "4GB 와 여유 1GB", left: "3.9GB" })
    const before = alert()
    assert.equal(before.need, "4GB 와 여유 1GB")
    await large.cleanup()
    await large.register(false, 1)
    assert.deepEqual(alert(), before)
  })

  test("등록은 이름을 바꿔 고쳐 잠금 없이 읽는 쪽이 반쯤 쓴 내용을 보지 않는다", async () => {
    const first = queue(101, 4)
    await first.register(false, 1)
    root.left(9)
    // 고치기 전에 연 파일은 고친 뒤에도 옛 내용 그대로다. 제자리에 쓰면 새 내용으로 바뀐다
    const kept = async (change: () => Promise<unknown>) => {
      const old = readFileSync(first.entry, "utf8")
      const fd = openSync(first.entry, "r")
      try {
        await change()
        assert.equal(readFileSync(fd, "utf8"), old)
        assert.notEqual(readFileSync(first.entry, "utf8"), old)
      } finally {
        closeSync(fd)
      }
    }
    await kept(() => first.claimMachine(true))
    await kept(() => first.markStarted())
    assert.deepEqual(
      readdirSync(slots).filter((name) => name.startsWith("101")),
      ["101.json"],
    )
  })

  test("같은 줄에 도는 검사가 있어도 % 기준의 메모리로만 닫혔으면 0GB 검사가 시작한다", async () => {
    config(tmp, { memory_gb: { light: 0 } })
    const holder = new Queue(machineSlots(), 0, { pid: 900_999_012, alive: () => true, mode: "machine", slotMax: 4, lock: mem.lock })
    await holder.register(false)
    assert.equal((await holder.claimMachine(true)).ok, true)
    const run = launch(["--", "true", "light"], { env: env({ ORCH_CAPACITY_FORCE: "memory" }) })
    await until(() => run.command() !== undefined || run.stderr().includes("이 컴퓨터가 바쁘다"), "시작이나 대기")
    const busy = run.stderr().includes("이 컴퓨터가 바쁘다")
    if (busy) await stop(run)
    assert.equal(busy, false, run.stderr())
    assert.equal((await run.done).code, 0)
    await holder.cleanup()
  })

  test("CPU 로 닫혔으면 필요한 메모리가 넉넉해도 CPU 기준을 따르고, 메모리가 모자라면 바로 시작하는 예외도 쓰지 않는다", async () => {
    const large = queue(101, 4)
    await large.register(false, 1)
    const got = await large.claimMachine(false, { cpuBusy: true, override: true })
    assert.deepEqual([got.ok, got.memory], [false, true])
    await large.cleanup()
    const holder = queue(102, 0)
    const light = queue(103, 0)
    await holder.register(false, 1)
    await light.register(false, 2)
    assert.equal((await holder.claimMachine(true)).ok, true)
    const cpu = await light.claimMachine(false, { cpuBusy: true })
    assert.deepEqual([cpu.ok, cpu.why, cpu.memory], [false, "busy", undefined])
  })

  // 대기열이 한 번 쉬는 30초를 바로 지나가게 한다. 시계는 쉴 때만 간다. reach(n) 은 n 번 쉰 시간을 모두 센 뒤 다음 쉼에서 멈춘 때다
  const REST_MS = 30_000
  const rests = (t: TestContext) => {
    const real = globalThis.setTimeout
    let clock = Date.now()
    let done = 0
    let limit = 0
    let held: (() => void) | null = null
    const finish = (fn: () => void) => {
      clock += REST_MS
      done++
      fn()
    }
    t.mock.method(Date, "now", () => clock)
    t.mock.method(globalThis, "setTimeout", ((fn: () => void, ms?: number, ...args: unknown[]) => {
      if (ms !== REST_MS) return real(fn, ms, ...args)
      if (done < limit) return real(() => finish(fn), 0)
      held = () => finish(fn)
      return real(() => {}, 0)
    }) as typeof setTimeout)
    return {
      reach: async (n: number) => {
        limit = n
        const go = held
        held = null
        go?.()
        for (let i = 0; i < 5000 && !(done === n && held !== null); i++) await new Promise((resolve) => real(resolve, 1))
        assert.deepEqual([done, held !== null], [n, true])
      },
    }
  }
  const row = () => JSON.parse(readFileSync(join(machineSlots(), `${process.pid}.json`), "utf8"))

  test("대기열에서 메모리를 기다린 시간이 14분이면 알림을 적지 않고 15분이면 필요한 양과 남은 양을 한 번 적는다", async (t) => {
    config(tmp, { memory_gb: { large: 4 } })
    const clock = rests(t)
    const run = launch(["--", "true", "large"], { env: env({ ORCH_CAPACITY_FORCE: "open", HEAVY_POLL: "30" }) })
    await clock.reach(28)
    assert.equal(row().mem_alert, undefined)
    await clock.reach(30)
    assert.deepEqual(row().mem_alert, { command: "true large", need: "4GB 와 여유 1GB", left: "3.9GB" })
    await stop(run)
  })

  test("알림을 적은 뒤에도 계속 메모리를 기다리면 다시 적지 않아, 처음 적은 남은 양이 그대로다", async (t) => {
    config(tmp, { memory_gb: { large: 4 } })
    const clock = rests(t)
    const run = launch(["--", "true", "large"], { env: env({ ORCH_CAPACITY_FORCE: "open", HEAVY_POLL: "30" }) })
    // 실패해도 띄운 검사를 멈춘다. 남겨 두면 테스트 프로세스가 끝나지 않는다
    try {
      await clock.reach(30)
      assert.equal(row().mem_alert.left, "3.9GB")
      root.left(3.5)
      await clock.reach(33)
      assert.equal(row().mem_alert.left, "3.9GB")
    } finally {
      await stop(run)
    }
  })

  test("자리를 잡은 뒤 메모리 대기에서 기다린 시간도 세고, CPU 로 기다린 시간은 세지 않는다", async () => {
    config(tmp, { memory_gb: { middle: 2 } })
    let gateChild: Spawned | undefined
    const run = launch(["--", "true", "middle"], {
      env: env({ ORCH_CAPACITY_FORCE: "open", HEAVY_MEM_ALERT_SEC: "0.1" }),
      decide: (call) => {
        if (!isGate(call)) return "hold"
        gateChild = call
        return "hold"
      },
    })
    await until(() => entries(machineSlots()).length > 0 && row().mem_alert !== undefined, "알림 표시")
    assert.equal(row().mem_alert.need, "2GB 와 여유 1GB")
    assert.equal(row().started_at, undefined)
    const gateEnv = gateChild?.options.env ?? {}
    assert.deepEqual([gateEnv.HEAVY_NEED_GB, gateEnv.HEAVY_NEED_QUEUE, gateEnv.HEAVY_NEED_PID], ["2", machineSlots(), String(process.pid)])
    gateChild?.child.finish(0)
    const command = await running(run)
    assert.equal(typeof row().started_at, "number")
    assert.equal((command.options.env ?? {}).HEAVY_NEED_GB, undefined)
    command.child.finish(0)
    assert.equal((await run.done).code, 0)

    const holder = new Queue(machineSlots(), 0, { pid: 900_999_011, alive: () => true, mode: "machine", lock: mem.lock })
    await holder.register(false)
    assert.equal((await holder.claimMachine(true)).ok, true)
    const cpu = launch(["--", "true", "middle"], { env: env({ ORCH_CAPACITY_FORCE: "cpu", HEAVY_MEM_ALERT_SEC: "0.05" }) })
    await until(() => cpu.stderr().includes("이 컴퓨터가 바쁘다"), "CPU 대기")
    await new Promise((resolve) => setTimeout(resolve, 300))
    assert.equal(row().mem_alert, undefined)
    await stop(cpu)
    await holder.cleanup()
  })

  test("macOS 의 % 기준에서도 메모리를 오래 기다리면 여유 기준과 남은 비율을 적는다", async () => {
    const run = launch(["--", "true", "other"], { env: env({ ORCH_CAPACITY_FORCE: "memory", ORCH_MEMORY_PLATFORM: "darwin", HEAVY_MEM_ALERT_SEC: "0.05" }) })
    await until(() => entries(machineSlots()).length > 0 && row().mem_alert !== undefined, "알림 표시")
    assert.deepEqual(row().mem_alert, { command: "true other", need: "여유 35%", left: "10%" })
    await stop(run)
  })

  test("알림이 적힌 산 등록만 온 차례로, 준 워크트리의 것만 낸다", () => {
    const dir = join(tmp, "alerts")
    mkdirSync(dir)
    const alert = { command: "large", need: "4GB 와 여유 1GB", left: "3.9GB" }
    const put = (pid: number, extra: Record<string, unknown>) => writeFileSync(join(dir, `${pid}.json`), JSON.stringify({ pid, ...extra }))
    put(11, { ticket: 2, worktree: "/repo/a", mem_alert: alert })
    put(12, { ticket: 1, worktree: "/repo/a", mem_alert: alert })
    put(13, { ticket: 3, worktree: "/other", mem_alert: alert })
    put(14, { ticket: 4, worktree: "/repo/a" })
    put(15, { ticket: 5, worktree: "/repo/a", mem_alert: alert })
    const got = memoryAlerts(dir, (pid) => pid !== 15, new Set(["/repo/a"]))
    assert.deepEqual(got, [
      { id: "12@1", pid: 12, ...alert },
      { id: "11@2", pid: 11, ...alert },
    ])
  })
})

describe("낮은 등급과 부른 쪽 감시", () => {
  test("launchArgv 는 darwin 이고 taskpolicy 가 있을 때만 앞에 붙인다", () => {
    assert.deepEqual(launchArgv(["make"], "darwin", "/usr/sbin/taskpolicy"), ["/usr/sbin/taskpolicy", ...QOS_ARGS, "make"])
    assert.deepEqual(QOS_ARGS, ["-c", "utility"])
    assert.deepEqual(launchArgv(["make"], "linux", "/usr/sbin/taskpolicy"), ["make"])
    assert.deepEqual(launchArgv(["make"], "darwin", null), ["make"])
  })

  test("launchArgv 는 linux 이고 nice 가 있으면 nice -n 10 을 앞에 붙인다", () => {
    assert.deepEqual(launchArgv(["make"], "linux", null, "/usr/bin/nice"), ["/usr/bin/nice", "-n", "10", "make"])
    assert.deepEqual(launchArgv(["make"], "linux", null, null), ["make"], "nice 가 없으면 그대로 돌린다")
    assert.deepEqual(launchArgv(["make"], "darwin", null, "/usr/bin/nice"), ["make"])
    assert.deepEqual(launchArgv(["make"], "darwin", "/usr/sbin/taskpolicy", "/usr/bin/nice"), ["/usr/sbin/taskpolicy", ...QOS_ARGS, "make"], "macOS 는 지금처럼 taskpolicy 다")
  })

  test("findWatched 는 가장 가까운 에이전트 조상만, 없으면 orch 진입점과 그것을 부른 프로세스를 고른다", () => {
    const rows = (agent: string) => [
      { pid: 10, ppid: 9, command: "node heavy-slot.ts -- make" },
      { pid: 9, ppid: 8, command: "node /x/skills/orch/bin/orch.ts slot heavy -- make" },
      { pid: 8, ppid: 7, command: "/bin/zsh -c orch slot heavy -- make" },
      { pid: 7, ppid: 1, command: agent },
    ]
    assert.deepEqual(findWatched(rows("claude --plugin-dir x"), 10), [{ pid: 7, label: "claude" }])
    assert.deepEqual(findWatched(rows("/usr/local/bin/codex exec"), 10), [{ pid: 7, label: "codex" }])
    assert.deepEqual(findWatched(rows("node /opt/lib/node_modules/@anthropic-ai/claude-code/cli.js"), 10), [{ pid: 7, label: "claude" }])
    assert.deepEqual(findWatched(rows("node --max-old-space-size=4096 /opt/lib/node_modules/@anthropic-ai/claude-code/cli.js"), 10), [{ pid: 7, label: "claude" }])
    assert.deepEqual(findWatched(rows("/sbin/launchd-child"), 10), [
      { pid: 9, label: "orch 진입점" },
      { pid: 8, label: "orch 를 부른 프로세스" },
    ])
    assert.deepEqual(
      findWatched(rows("vim /x/claude-code/notes.md"), 10).map(({ pid }) => pid),
      [9, 8],
      "에이전트의 경로를 인자로 연 다른 프로그램은 에이전트가 아니다",
    )
    assert.deepEqual(findWatched([{ pid: 10, ppid: 1, command: "node heavy-slot.ts" }], 10), [])
    assert.deepEqual(findWatched([{ pid: 10, ppid: 9, command: "node heavy-slot.ts" }], 10), [], "부모 줄을 읽지 못했다")
    const direct = (self: string, parent: string) => [
      { pid: 10, ppid: 9, command: self },
      { pid: 9, ppid: 8, command: parent },
      { pid: 8, ppid: 9, command: "sh" },
    ]
    assert.deepEqual(findWatched(direct("node heavy-slot.ts", "make check"), 10), [], "orch 를 거치지 않고 부르면 부모가 끝나도 명령을 끄지 않는다")
    assert.deepEqual(findWatched(direct("node /x/claude-code/heavy-slot.ts", "codex"), 10), [{ pid: 9, label: "codex" }], "자기 명령줄은 보지 않는다")
  })

  test("에이전트 없이 orch 명령으로 부르면 진입점, 실행기(bin/orch), 그것을 부른 프로세스를 모두 감시한다", () => {
    const watched = (launcher: string, shell = 7) =>
      findWatched(
        [
          { pid: 10, ppid: 9, command: "/opt/node/bin/node /x/skills/orch/scripts/slot/heavy-slot.ts -- make" },
          { pid: 9, ppid: 8, command: "/opt/node/bin/node --disable-warning=ExperimentalWarning /x/skills/orch/bin/orch.ts slot heavy -- make" },
          { pid: 8, ppid: shell, command: launcher },
          { pid: 7, ppid: 6, command: "/bin/zsh -c /x/bin/orch slot heavy -- make" },
          { pid: 6, ppid: 1, command: "/sbin/terminal" },
        ],
        10,
      ).map(({ pid }) => pid)
    for (const launcher of [
      "node /x/bin/orch slot heavy -- make",
      "node /home/me/.local/bin/orch slot heavy -- make",
      "node /old/skills/orch/bin/orch.ts slot heavy -- make",
      // ps 는 인자를 공백으로 이어 낸다. 폴더 이름에 공백이 있어도 실행기로 본다
      "node /home/me/Application Support/plugins/bin/orch slot heavy -- make",
      "/opt/My Tools/bin/node --no-warnings /home/me/Application Support/plugins/bin/orch slot heavy -- make",
      "node /x/bin/orch",
    ]) {
      assert.deepEqual(watched(launcher), [9, 8, 7], launcher)
    }
    assert.deepEqual(watched("node /x/bin/orch slot heavy -- make", 1), [9, 8])
    // 셸이나, 실행기 경로를 인자로 받은 다른 스크립트는 실행기가 아니라 부른 프로세스다. 그 위는 보지 않는다
    for (const caller of ["/bin/zsh -c /x/bin/orch slot heavy -- make", "node /w/run.js /x/bin/orch slot heavy", "node /x/bin/orch-other a"]) {
      assert.deepEqual(watched(caller), [9, 8], caller)
    }
  })

  test("명령은 새 세션의 지킴이 아래에서 fd 3 파이프를 쥐고 띄워, heavy-slot 이 KILL 로 죽어도 지킴이가 명령을 끝낼 수 있게 한다", async () => {
    const r = await slot(["--exclusive", "--", "true"], { env: slotEnv({ ORCH_KILL_GRACE_SEC: "3" }) })
    assert.equal(r.code, 0, r.stderr)
    const command = r.started.command() as Spawned
    assert.equal(command.command, "perl")
    assert.equal(command.args[0], "-e")
    assert.match(command.args[1], /open\(my \$w, "<&=", 3\)/)
    assert.equal(command.args[2], "3", "지킴이의 KILL 유예는 ORCH_KILL_GRACE_SEC 다")
    assert.equal(guardedCommand(command).at(-1), "true")
    assert.equal(command.options.detached, true)
    assert.deepEqual(command.options.stdio, ["inherit", "inherit", "inherit", "pipe"])
  })

  test("명령만 낮은 등급으로 띄우고 메모리 대기는 그대로 띄운다", async () => {
    const r = await slot(["--", "true"], { env: slotEnv() })
    const [first, command] = r.started.spawned
    const argv = guardedCommand(command)
    if (process.platform === "darwin") assert.deepEqual(argv, ["/usr/sbin/taskpolicy", ...QOS_ARGS, "true"])
    else assert.deepEqual([basename(argv[0]), ...argv.slice(1)], ["nice", "-n", "10", "true"])
    assert.deepEqual(guardedCommand(first), ["bash", gate])
  })

  test("명령이 TERM 에 먼저 끝나도 남은 자손을 끄도록 유예 뒤 그룹에 KILL 을 보내고, 잇달아 온 신호는 처음 신호로 끝낸다", async () => {
    const run = launch(["--", "true"], { env: slotEnv(), decide: (call) => (isGate(call) ? 0 : "hold") })
    const { pid } = await running(run)
    run.signal("SIGTERM")
    run.signal("SIGINT")
    assert.equal((await run.done).code, 143)
    await until(() => run.sent.length > 1, "KILL", 1_000)
    await new Promise((resolve) => setTimeout(resolve, 100))
    assert.deepEqual(run.sent, [`SIGTERM ${pid}`, `SIGKILL ${pid}`])
  })

  test("TERM 을 무시하는 명령도 유예 뒤 그룹에 KILL 을 보낸다", async () => {
    const run = launch(["--exclusive", "--", "true"], { env: slotEnv({ ORCH_KILL_GRACE_SEC: "0.05" }), decide: (call) => (isGate(call) ? 0 : "ignore-term") })
    const command = await running(run)
    run.signal("SIGTERM")
    const r = await run.done
    assert.equal(r.code, 143, r.stderr)
    assert.deepEqual(run.sent, [`SIGTERM ${command.pid}`, `SIGKILL ${command.pid}`])
    assert.deepEqual(entries(), [])
  })

  test("HUP 을 받으면 명령을 끝내고 129 로 끝나며 등록을 지운다", async () => {
    const run = launch(["--exclusive", "--", "true"], { env: slotEnv(), decide: (call) => (isGate(call) ? 0 : "hold") })
    const command = await running(run)
    run.signal("SIGHUP")
    const done = await run.done
    assert.equal(done.code, 129, done.stderr)
    assert.deepEqual(run.sent, [`SIGTERM ${command.pid}`])
    assert.deepEqual(entries(), [])
  })

  test("부른 에이전트가 사라지면 명령을 끝내고 129 로 끝난다", async () => {
    // 이 heavy-slot 의 부모가 명령줄 첫 낱말이 claude 인 에이전트(900007777)다
    let agentAlive = true
    const run = launch(["--exclusive", "--", "true"], {
      env: slotEnv({ HEAVY_POLL: "0.02" }),
      ps: () => ok(`${process.pid} 900007777 node heavy-slot.ts\n900007777 1 claude --plugin-dir x\n`),
      decide: (call) => (isGate(call) ? 0 : "hold"),
      deps: { alive: (pid) => (pid === 900_007_777 ? agentAlive : true) },
    })
    const command = await running(run)
    await new Promise((resolve) => setTimeout(resolve, 250))
    assert.deepEqual(run.sent, [], "살아 있는 동안에는 끄지 않는다")
    agentAlive = false
    const done = await run.done
    assert.equal(done.code, 129, done.stderr)
    assert.match(done.stderr, /heavy-slot: 부른 쪽\(claude 900007777\)이 사라져 끝낸다/)
    assert.deepEqual(run.sent, [`SIGTERM ${command.pid}`])
    assert.deepEqual(entries(), [])
  })

  // 띄운 자식만 KILL 로 끝냈을 때의 프로세스 모양이다. 명령이 하나인 `bash -c "orch ..."` 는 bash 가 실행기로 바뀌어 셸이 남지 않는다
  for (const [shape, caller, dead] of [
    ['bash -c "orch slot heavy -- make" 의 실행기', "/usr/bin/some-parent", 900_007_002],
    ["직접 띄운 orch slot heavy -- make 의 실행기", "node parent.js", 900_007_002],
    ['bash -c "orch slot heavy -- make; true" 의 셸', "bash -c orch slot heavy -- make; true", 900_007_003],
    ["진입점", "bash -c orch slot heavy -- make; true", 900_007_001],
  ] as const) {
    test(`${shape} 이 죽으면 명령을 끝내고 자리를 돌려준다`, async () => {
      let killed = false
      const run = launch(["--exclusive", "--", "true"], {
        env: slotEnv({ HEAVY_POLL: "0.02" }),
        ps: () =>
          ok(
            [
              `${process.pid} 900007001 node /x/skills/orch/scripts/slot/heavy-slot.ts`,
              "900007001 900007002 node /x/skills/orch/bin/orch.ts slot heavy -- make",
              "900007002 900007003 node /x/bin/orch slot heavy -- make",
              `900007003 1 ${caller}`,
            ].join("\n"),
          ),
        decide: (call) => (isGate(call) ? 0 : "hold"),
        deps: { alive: (pid) => !(killed && pid === dead) },
      })
      const command = await running(run)
      killed = true
      // 끝나지 않는 코드에서 테스트가 멈추지 않게 한다
      const stop = setTimeout(() => command.child.finish(0), 1_000)
      const done = await run.done
      clearTimeout(stop)
      assert.equal(done.code, 129, done.stderr)
      assert.match(done.stderr, new RegExp(`\\(orch .* ${dead}\\)이 사라져 끝낸다`))
      assert.deepEqual(entries(), [])
    })
  }
})

describe("진입점", () => {
  test("진입점은 orch slot heavy -- <명령> 을 slot/heavy-slot.ts 에 인자 그대로 넘긴다", async () => {
    const r = await throughEntry((start) => orch(["slot", "heavy", "--", "pnpm", "test", "--full"], start), tmp)
    assert.equal(r.started[0]?.script, "slot/heavy-slot.ts")
    // 감싼 명령은 --full 을 떼지 않고 그대로 넘긴다
    assert.deepEqual(r.started[0]?.args, ["--", "pnpm", "test", "--full"])
  })
})

describe("자리 보유 상한", () => {
  let dir: string
  beforeEach(() => {
    dir = realpathSync(mkdtempSync(join(tmpdir(), "heavy-hold-")))
  })
  afterEach(() => rmSync(dir, { recursive: true, force: true }))

  function entry(pid: number, row: Record<string, unknown>): void {
    writeFileSync(join(dir, `${pid}.json`), JSON.stringify({ pid, ticket: 1, exclusive: false, slots: 3, ...row }))
  }

  test("상한을 넘겨 자리를 쥔 살아 있는 등록만 오래 쥔 차례로 낸다", () => {
    const now = 10_000_000
    entry(11, { held: true, held_at: now - 3_600_000, command: "pnpm build" })
    entry(12, { held: true, held_at: now - 7_200_000, command: "pnpm ci" })
    // 상한 안, 기다리는 중, 잡은 시각이 없는 옛 등록, 죽은 pid, 깨진 파일은 내지 않는다
    entry(13, { held: true, held_at: now - 60_000, command: "short" })
    entry(14, { held: false })
    entry(15, { held: true })
    entry(16, { held: true, held_at: now - 7_200_000, command: "dead" })
    writeFileSync(join(dir, "17.json"), "{")
    writeFileSync(join(dir, "queue.lock"), "")
    const found = overHeld(dir, 1800, now, (pid) => pid !== 16)
    assert.deepEqual(found, [
      { pid: 12, heldAt: now - 7_200_000, command: "pnpm ci" },
      { pid: 11, heldAt: now - 3_600_000, command: "pnpm build" },
    ])
  })

  test("상한과 같은 시간만 쥐었으면 넘긴 것이 아니고, 폴더가 없으면 빈 목록이다", () => {
    entry(11, { held: true, held_at: 0, command: "x" })
    assert.deepEqual(
      overHeld(dir, 1800, 1_800_000, () => true),
      [],
    )
    assert.deepEqual(
      overHeld(join(dir, "missing"), 1800, 1_800_000, () => true),
      [],
    )
  })

  test("worktrees 를 주면 그 워크트리의 등록만 낸다", () => {
    const now = 10_000_000
    writeFileSync(join(dir, "101.json"), JSON.stringify({ pid: 101, held: true, held_at: 0, command: "a", worktree: "/repo/a" }))
    writeFileSync(join(dir, "102.json"), JSON.stringify({ pid: 102, held: true, held_at: 0, command: "b", worktree: "/other/b" }))
    const got = overHeld(dir, 60, now, () => true, new Set(["/repo/a"]))
    assert.deepEqual(
      got.map((h) => h.pid),
      [101],
    )
  })

  test("HEAVY_HOLD_MAX 가 양수가 아니면 기본 30분이다", () => {
    const saved = process.env.HEAVY_HOLD_MAX
    try {
      process.env.HEAVY_HOLD_MAX = "600"
      assert.equal(holdMaxSec(), 600)
      for (const bad of ["0", "-5", "abc", ""]) {
        process.env.HEAVY_HOLD_MAX = bad
        assert.equal(holdMaxSec(), DEFAULT_HOLD_MAX_SEC)
      }
      assert.equal(DEFAULT_HOLD_MAX_SEC, 1800)
    } finally {
      if (saved === undefined) delete process.env.HEAVY_HOLD_MAX
      else process.env.HEAVY_HOLD_MAX = saved
    }
  })
})
