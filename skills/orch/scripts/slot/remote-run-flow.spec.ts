// heavy-slot 의 원격 실행(slot/remote-run.ts)을 본다. 스펙 docs/features/orch/machine-load/spec.md REQ11~REQ13, REQ16~REQ18. 프로세스를 띄우지 않는다.
//
// 원격으로 보낼지, 결과를 어떻게 받는지, 안 되면 맥으로 어떻게 돌아오는지는 heavy-slot.ts 의 main 을 함수로 불러 본다(in-process.ts 의 inProcess).
//   원격 실행(runRemote)과 `ssh -G`(sshHostname)는 SlotDeps 로 바꿔 넣은 가짜다. 받은 명령줄, 하위 폴더, 지킴이를 남기고 테스트가 정한 결과를 낸다.
//   맥에서 도는 명령과 메모리 대기는 가짜 자식(tests/helpers/heavy-slot-world.ts), queue.lock 은 메모리 잠금이다. git 은 repo-git.ts 의 가짜다.
// 원격 셸 본문(remoteScript), 명령줄 바꾸기(remoteArgv), 끝 표시 읽기(markerReader), 결과 해석(judge), Gradle 해시(gradleHash)는 함수로 본다.
// 원격 셸이 준비와 정리에 쓸 명령을 구성하는 방식과 전송 대상 파일 목록은 remote-run.spec.ts 에서 확인한다.

import assert from "node:assert/strict"
import { existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, symlinkSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { dirname, join } from "node:path"
import { afterEach, beforeEach, describe, test } from "node:test"
import { main as heavySlot, Queue } from "./heavy-slot.ts"
import type { SlotDeps } from "./heavy-slot.ts"
import { gradleHash, heldOutput, judge, markerReader, remoteArgv, remoteScript, sshArgv } from "./remote-run.ts"
import type { RunResult as RemoteResult } from "./remote-run.ts"
import { remoteSettings, remoteTarget } from "../core/remote.ts"
import type { Remote } from "../core/remote.ts"
import type { RunOptions, RunResult, Runner } from "../lib/proc.ts"
import { children, guardedCommand, memoryLock, signals } from "../../tests/helpers/heavy-slot-world.ts"
import type { Decide, Spawned } from "../../tests/helpers/heavy-slot-world.ts"
import { inProcess } from "../../tests/helpers/in-process.ts"
import type { InProcessResult } from "../../tests/helpers/in-process.ts"
import { repoGit } from "../../tests/helpers/repo-git.ts"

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
  "HEAVY_RAISE_SEC",
  "MEM_GATE",
  "ORCH_DIR",
  "ORCH_MACHINE_DIR",
  "ORCH_MACHINE_CONFIG",
  "ORCH_CAPACITY_FORCE",
]
const REMOTE = { host: "homeserver", commands: ["check\\.sh"] }

let tmp: string
let repo: string
let gate: string
let mem: ReturnType<typeof memoryLock>

// 가짜 원격 실행이 받은 것
type Sent = { worktree: string; remote: Remote; argv: string[]; dir: string; guarded: string[] }

type World = {
  // 원격 실행의 결과. 함수면 보낸 것을 보고 정한다. hold 면 테스트가 release 로 끝낼 때까지 돈다
  remote?: RemoteResult | ((sent: Sent) => RemoteResult | "hold")
  java?: number
  ps?: string
  decide?: Decide
  cwd?: string
  deps?: Partial<SlotDeps>
}

type Started = {
  done: Promise<InProcessResult>
  stderr: () => string
  sent: Sent[]
  spawned: Spawned[]
  kills: string[]
  signal: (signal: NodeJS.Signals) => void
  release: (result: RemoteResult) => void
  local: () => Spawned | undefined
}

const isGate = (call: Spawned) => guardedCommand(call).includes(gate)

function env(extra: Record<string, string> = {}): Record<string, string | undefined> {
  const base: Record<string, string | undefined> = Object.fromEntries(CLEAR.map((key) => [key, undefined]))
  return {
    ...base,
    ORCH_MACHINE_DIR: join(tmp, "machine"),
    ORCH_MACHINE_CONFIG: join(tmp, "machine-config.json"),
    HEAVY_SLOT_DIR: join(tmp, "slots"),
    MEM_GATE: gate,
    HEAVY_POLL: "0.02",
    ORCH_KILL_GRACE_SEC: "0.05",
    ...extra,
  }
}

function launch(args: string[], extra: Record<string, string> = {}, world: World = {}): Started {
  // 가짜 ssh 는 원격 결과가 정해질 때까지 산다
  const kids = children((call) => (guardedCommand(call)[0] === "ssh" ? "hold" : (world.decide ?? (() => 0))(call)))
  const sig = signals()
  const sent: Sent[] = []
  let live = ""
  let release: (result: RemoteResult) => void = () => assert.fail("원격 실행이 기다리는 중이 아니다")
  const git = repoGit((argv) => ({ code: 127, stdout: "", stderr: `테스트는 프로세스를 띄우지 않는다: ${argv.join(" ")}\n`, timedOut: false }))
  const runner = (argv: string[], opts: RunOptions, refuse: Runner): RunResult => {
    if (argv[0] === "git") return git(argv, opts)
    if (argv[0].endsWith("/java") || argv[0] === "java") return { code: world.java ?? 0, stdout: "", stderr: "", timedOut: false }
    if (argv[0] === "ps") return { code: 0, stdout: world.ps ?? `${process.pid} 1 node heavy-slot.ts\n`, stderr: "", timedOut: false }
    return refuse(argv)
  }
  const deps: Partial<SlotDeps> = {
    lock: mem.lock,
    spawn: kids.spawn,
    killGroup: kids.killGroup,
    exec: () => 0,
    alive: () => true,
    onSignals: sig.onSignals,
    sshHostname: (alias) => `fake-${alias}.example`,
    runRemote: (worktree, remote, argv, dir, onSpawn, guard = (inner) => inner) => {
      const one: Sent = { worktree, remote, argv, dir, guarded: guard(["ssh", remote.host]) }
      sent.push(one)
      // 지킴이로 감싼 ssh 가 떴다고 알린다. 신호가 오면 heavy-slot 이 이 그룹을 끈다
      const ssh = kids.spawn(one.guarded[0], one.guarded.slice(1), { detached: true })
      onSpawn(ssh)
      const answer = typeof world.remote === "function" ? world.remote(one) : (world.remote ?? { kind: "result", code: 0 })
      if (answer !== "hold") return Promise.resolve(answer)
      return new Promise<RemoteResult>((resolve) => {
        release = resolve
        ssh.once("exit", (_code: number | null, signal: NodeJS.Signals | null) => resolve(judge(signal ? 128 : 1, true, null)))
      })
    },
    ...world.deps,
  }
  const done = inProcess(
    async () => {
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
    { env: env(extra), cwd: world.cwd ?? repo, runner },
  )
  return {
    done,
    stderr: () => live,
    sent,
    spawned: kids.spawned,
    kills: kids.sent,
    signal: sig.send,
    release: (result) => release(result),
    // 맥에서 띄운 명령(메모리 대기와 원격 ssh 가 아닌 것)
    local: () => kids.spawned.find((call) => !isGate(call) && guardedCommand(call)[0] !== "ssh"),
  }
}

async function slot(args: string[], extra: Record<string, string> = {}, world: World = {}) {
  const started = launch(args, extra, world)
  return { ...(await started.done), started }
}

function setConfig(body: Record<string, unknown>): void {
  writeFileSync(join(repo, ".orch", "config.json"), JSON.stringify(body))
}

function records(): Record<string, unknown>[] {
  const file = join(repo, ".orch", "state", "remote-runs.jsonl")
  return existsSync(file)
    ? readFileSync(file, "utf8")
        .split("\n")
        .filter(Boolean)
        .map((line) => JSON.parse(line))
    : []
}

async function until(ok: () => boolean, what: string, ms = 5_000): Promise<void> {
  const deadline = Date.now() + ms
  while (!ok()) {
    if (Date.now() > deadline) assert.fail(`${ms}ms 안에 ${what} 가 되지 않았다`)
    await new Promise((resolve) => setTimeout(resolve, 10))
  }
}

beforeEach(() => {
  tmp = realpathSync(mkdtempSync(join(tmpdir(), "remote-run-")))
  repo = join(tmp, "repo")
  gate = join(tmp, "gate.sh")
  mem = memoryLock()
  mkdirSync(join(repo, ".git"), { recursive: true })
  mkdirSync(join(repo, ".orch"), { recursive: true })
  writeFileSync(join(repo, "check.sh"), "#!/bin/sh\nexit 0\n", { mode: 0o755 })
})

afterEach(() => {
  rmSync(tmp, { recursive: true, force: true })
})

describe("원격으로 보낼지 정하기", () => {
  test("remote 절이 없으면 ssh 를 부르지 않고 맥에서 돈다", async () => {
    setConfig({})
    const got = await slot(["--", "./check.sh"])
    assert.equal(got.code, 0, got.stderr)
    assert.deepEqual(guardedCommand(got.started.local() as Spawned).at(-1), "./check.sh")
    assert.deepEqual(got.started.sent, [])
    assert.deepEqual(records(), [])
  })

  test("remote.commands 에 맞지 않는 명령은 원격으로 가지 않는다", async () => {
    setConfig({ remote: { host: "homeserver", commands: ["run-tests"] } })
    const got = await slot(["--", "./check.sh"])
    assert.notEqual(got.started.local(), undefined)
    assert.deepEqual(got.started.sent, [])
  })

  test("heavy.local_only 에 맞는 macOS 전용 검사는 원격 대상이어도 맥에서 돈다", async () => {
    setConfig({ remote: REMOTE, heavy: { local_only: ["check"] } })
    const got = await slot(["--", "./check.sh"])
    assert.notEqual(got.started.local(), undefined)
    assert.match(got.stderr, /local_only 에 맞아 원격으로 보내지 않는다/)
    assert.deepEqual(got.started.sent, [])
  })

  test("HEAVY_LOCAL=1 이면 원격 대상이어도 맥에서 돈다", async () => {
    setConfig({ remote: REMOTE })
    const got = await slot(["--", "./check.sh"], { HEAVY_LOCAL: "1" })
    assert.notEqual(got.started.local(), undefined)
    assert.match(got.stderr, /HEAVY_LOCAL=1 이라 원격으로 보내지 않는다/)
    assert.deepEqual(got.started.sent, [])
  })

  test("remote 절이 틀리면 사용법 오류(2)로 끝나고 아무것도 돌리지 않는다", async () => {
    setConfig({ remote: { host: "-oProxyCommand=evil", commands: ["check"] } })
    const got = await slot(["--", "./check.sh"])
    assert.equal(got.code, 2)
    assert.match(got.stderr, /remote\.host/)
    assert.deepEqual(got.started.sent, [])
    assert.deepEqual(got.started.spawned, [])
  })

  test("git 저장소 밖에서 부르면 보낼 워크트리가 없으므로 원격 대상이어도 맥에서 돈다", async () => {
    const cwd = join(tmp, "plain")
    mkdirSync(join(cwd, ".orch"), { recursive: true })
    writeFileSync(join(cwd, ".orch", "config.json"), JSON.stringify({ remote: REMOTE }))
    writeFileSync(join(cwd, "check.sh"), "#!/bin/sh\n", { mode: 0o755 })
    const got = await slot(["--", "./check.sh"], {}, { cwd })
    assert.equal(got.code, 0, got.stderr)
    assert.notEqual(got.started.local(), undefined)
    assert.deepEqual(got.started.sent, [])
  })

  test("remoteTarget 판정: 없음, 대상 아님, local_only, 대상, HEAVY_LOCAL 로 이 맥 강제", () => {
    const remote = remoteSettings(REMOTE)
    assert.deepEqual(remoteTarget(["./check.sh"], null, []), { remote: false, why: "off" })
    assert.deepEqual(remoteTarget(["make"], remote, []), { remote: false, why: "not-target" })
    assert.deepEqual(remoteTarget(["./check.sh"], remote, [/check/]), { remote: false, why: "local-only" })
    assert.deepEqual(remoteTarget(["./check.sh"], remote, []), { remote: true })
    assert.deepEqual(remoteTarget(["./check.sh"], remote, [], true), { remote: false, why: "forced-local" })
    assert.deepEqual(remoteTarget(["make"], remote, [], true), { remote: false, why: "not-target" })
    assert.equal(remoteSettings({}), null)
    assert.equal(remoteSettings(REMOTE)?.when, "always")
    assert.equal(remoteSettings(REMOTE)?.slots, 2)
  })
})

describe("원격 실행 결과", () => {
  test("원격에서 돈 검사의 종료 코드로 끝나고 호스트 줄을 내며, 맥에서는 돌리지 않고 시도를 기록한다", async () => {
    setConfig({ remote: REMOTE })
    const got = await slot(["--", "./check.sh"])
    assert.equal(got.code, 0, got.stderr)
    assert.match(got.stderr, /heavy-slot: 원격 homeserver\(fake-homeserver\.example\)에서 돌았다\n$/)
    assert.equal(got.started.local(), undefined)
    assert.deepEqual(
      got.started.sent.map((s) => [s.worktree, s.remote.host, s.argv, s.dir]),
      [[realpathSync(repo), "homeserver", ["./check.sh"], ""]],
    )
    const [row] = records()
    assert.equal(row.result, "passed")
    assert.equal(row.host, "homeserver")
    assert.equal(row.hostname, "fake-homeserver.example")
    assert.equal(row.repo, realpathSync(repo))
    assert.equal(row.command, "./check.sh")
    assert.equal(row.code, 0)
  })

  test("연결은 됐는데 검사가 실패하면 그 코드로 끝나고 맥에서 다시 돌리지 않는다", async () => {
    setConfig({ remote: REMOTE })
    const got = await slot(["--", "./check.sh"], {}, { remote: { kind: "result", code: 3 } })
    assert.equal(got.code, 3)
    assert.equal(got.started.local(), undefined)
    assert.doesNotMatch(got.stderr, /맥에서 돈다/)
    assert.equal(records()[0].result, "failed")
  })

  test("when 이 busy 인데 원격이 안 되면 맥 대기열로 돌아와 돈다", async () => {
    setConfig({ remote: { ...REMOTE, when: "busy" } })
    const got = await slot(["--", "./check.sh"], { HEAVY_SLOT_DIR: "", ORCH_CAPACITY_FORCE: "cpu", HEAVY_STATE_WAIT: "0.05" }, { remote: judge(255, false, null) })
    assert.equal(got.code, 0, got.stderr)
    assert.notEqual(got.started.local(), undefined)
    assert.match(got.stderr, /안 돼 맥에서 돈다/)
    assert.equal(got.started.sent.length, 1, "한 번 안 된 검사는 다시 원격으로 보내지 않는다")
  })

  test("접속이 실패하면 이유를 내고 맥 대기열에서 돈다", async () => {
    setConfig({ remote: REMOTE })
    const got = await slot(["--", "./check.sh"], {}, { remote: judge(255, false, null) })
    assert.equal(got.code, 0, got.stderr)
    assert.notEqual(got.started.local(), undefined)
    assert.match(got.stderr, /원격 homeserver 가 안 돼 맥에서 돈다: 접속하지 못했다/)
    assert.equal(records()[0].result, "unavailable")
    assert.equal(got.started.sent.length, 1)
  })

  test("원격 준비가 실패하면 맥에서 돈다", async () => {
    setConfig({ remote: { ...REMOTE, node: "1" } })
    const got = await slot(["--", "./check.sh"], {}, { remote: judge(70, false, null) })
    assert.equal(got.code, 0, got.stderr)
    assert.notEqual(got.started.local(), undefined)
    assert.match(got.stderr, /안 돼 맥에서 돈다: 원격 준비/)
    assert.equal(got.started.sent[0].remote.node, "1", "설정의 remote.node 를 원격 실행에 넘긴다")
  })

  test("원격이 메모리가 모자라 거절한 검사는 이유를 기록하고 맥에서 이어 돈다", async () => {
    setConfig({ remote: REMOTE })
    const got = await slot(["--", "./check.sh"], {}, { remote: judge(75, false, null) })
    assert.equal(got.code, 0, got.stderr)
    assert.equal(guardedCommand(got.started.local() as Spawned).at(-1), "./check.sh")
    assert.match(got.stderr, /원격 homeserver 가 지금은 안 된다: 원격 메모리가 모자라 받지 않았다\. 기다리는 동안 원격에 다시 시도한다/)
    assert.deepEqual(
      records().map((row) => [row.result, row.reason]),
      [["unavailable", "원격 메모리가 모자라 받지 않았다"]],
    )
    assert.equal(got.started.sent.length, 1, "맥 자리가 비어 있으면 원격을 다시 시도하지 않는다")
  })

  test("when 이 busy 면 맥이 열렸을 때 맥에서, 닫혔을 때 원격에서 돈다", async () => {
    setConfig({ remote: { ...REMOTE, when: "busy" } })
    const machine = { HEAVY_SLOT_DIR: "" }
    const open = await slot(["--", "./check.sh"], { ...machine, ORCH_CAPACITY_FORCE: "open" })
    assert.notEqual(open.started.local(), undefined, open.stderr)
    assert.deepEqual(open.started.sent, [])
    const busy = await slot(["--", "./check.sh"], { ...machine, ORCH_CAPACITY_FORCE: "cpu" })
    assert.equal(busy.code, 0, busy.stderr)
    assert.equal(busy.started.sent.length, 1)
    assert.equal(busy.started.local(), undefined)
  })

  test("맥이 바빠 원격으로 보낸 동안에는 맥 대기열에 등록을 남기지 않아 뒤 검사를 막지 않는다", async () => {
    setConfig({ remote: { ...REMOTE, when: "busy" } })
    const run = launch(["--", "./check.sh"], { HEAVY_SLOT_DIR: "", ORCH_CAPACITY_FORCE: "cpu" }, { remote: () => "hold" })
    await until(() => run.sent.length === 1, "원격 검사 시작")
    const left = existsSync(join(tmp, "machine", "heavy-slot", `${process.pid}.json`))
    run.release({ kind: "result", code: 0 })
    assert.equal((await run.done).code, 0)
    assert.equal(left, false)
  })

  test("로컬 Java 가 없어도 맥이 바쁘면 원격 Gradle 을 실행한다", async () => {
    setConfig({ remote: { ...REMOTE, commands: ["gradlew"], when: "busy" } })
    writeFileSync(join(repo, "gradlew"), "#!/bin/sh\npwd\n", { mode: 0o755 })
    const got = await slot(["--", "./gradlew", "test"], { HEAVY_SLOT_DIR: "", ORCH_CAPACITY_FORCE: "cpu", JAVA_HOME: join(tmp, "missing-jdk") }, { java: 127 })
    assert.equal(got.code, 0, got.stderr)
    assert.deepEqual(
      got.started.sent.map((s) => s.argv),
      [["./gradlew", "test"]],
    )
  })

  test("로컬 Java 가 없고 when 이 busy 인데 맥이 열려 있거나 자리 수가 고정된 대기열이면, 원격에 보내지 않고 Java 오류로 끝난다", async () => {
    setConfig({ remote: { ...REMOTE, commands: ["gradlew"], when: "busy" } })
    writeFileSync(join(repo, "gradlew"), "#!/bin/sh\n", { mode: 0o755 })
    for (const extra of [{ HEAVY_SLOT_DIR: "", ORCH_CAPACITY_FORCE: "open" }, { ORCH_CAPACITY_FORCE: "cpu" }]) {
      const got = await slot(["--", "./gradlew", "test"], { ...extra, JAVA_HOME: join(tmp, "missing-jdk") }, { java: 127 })
      assert.deepEqual([got.code, got.started.sent], [127, []], got.stderr)
    }
  })

  test("원격 Gradle 에 연결하지 못하면 로컬 Java 를 확인하고 대기 없이 끝낸다", async () => {
    setConfig({ remote: { ...REMOTE, commands: ["gradlew"] } })
    writeFileSync(join(repo, "gradlew"), "#!/bin/sh\n", { mode: 0o755 })
    const got = await slot(["--", "./gradlew", "test"], { JAVA_HOME: join(tmp, "missing-jdk") }, { remote: judge(255, false, null), java: 127 })
    assert.equal(got.code, 127, got.stderr)
    assert.match(got.stderr, /접속하지 못했다/)
    assert.match(got.stderr, /Gradle 을 시작할 Java 를 실행하지 못했다/)
    assert.doesNotMatch(got.stderr, /waiting/)
    assert.equal(got.started.local(), undefined)
  })
})

// 2026-12-24 20:27(KST)에 원격이 메모리 부족으로 검사 5건을 거절했고, 원격이 비어도 맥에서 혼자 도는 검사 뒤에 계속 서 있었다
describe("원격이 메모리 부족으로 거절한 검사", () => {
  const REFUSED = judge(75, false, null)

  // 맥 대기열(고정 자리 수 방식, 자리 1개)의 자리를 다른 검사가 쥐고 있다
  async function macBusy(): Promise<Queue> {
    const holder = new Queue(join(tmp, "slots"), 1, { pid: 900_999_200, alive: () => true, lock: mem.lock })
    await holder.register(false, 1)
    assert.equal(await holder.claim(), true)
    return holder
  }

  const PASSED: RemoteResult = { kind: "result", code: 0 }
  const FIXED = { HEAVY_SLOTS: "1" }
  const MACHINE = { HEAVY_SLOT_DIR: "" }
  const FAST = { remoteRetryMs: 30 }
  const hostQueue = () => join(tmp, "machine", "remote-slot", "fake-homeserver.example")
  const entry = (dir: string) => existsSync(join(dir, `${process.pid}.json`))

  // 부를 때마다 차례로 답한다. 마지막 답은 되풀이한다
  function answers(...list: (RemoteResult | "hold")[]): () => RemoteResult | "hold" {
    let at = 0
    return () => list[Math.min(at++, list.length - 1)]
  }

  // 실패해도 검사를 끝내고 나간다. 남은 호출이 다음 테스트를 막지 않게 한다
  async function during(run: Started, body: () => Promise<void>): Promise<InProcessResult> {
    try {
      await body()
    } catch (e) {
      run.signal("SIGTERM")
      await run.done
      throw e
    }
    return run.done
  }

  test("맥에서 앞 검사 뒤에 서 있는 동안 원격이 비면 원격에서 돌고 맥에서는 돌지 않는다", async () => {
    setConfig({ remote: REMOTE })
    const holder = await macBusy()
    const run = launch(["--", "./check.sh"], FIXED, { remote: answers(REFUSED, PASSED), deps: FAST })
    const done = await during(run, () => until(() => run.sent.length === 2, "원격 재시도", 2_000))
    assert.equal(done.code, 0, done.stderr)
    assert.equal(run.local(), undefined)
    assert.deepEqual(
      records().map((row) => row.result),
      ["unavailable", "passed"],
    )
    await holder.cleanup()
  })

  test("맥 상태 방식에서도 앞 검사 뒤에 서 있는 동안 원격을 다시 시도해 원격에서만 돈다", async () => {
    setConfig({ remote: REMOTE })
    const holder = new Queue(join(tmp, "machine", "heavy-slot"), 1, { pid: 900_999_201, alive: () => true, mode: "machine", slotMax: 4, lock: mem.lock })
    await holder.register(true, 1)
    assert.equal((await holder.claimMachine(true)).ok, true)
    const run = launch(["--", "./check.sh"], { ...MACHINE, ORCH_CAPACITY_FORCE: "open" }, { remote: answers(REFUSED, REFUSED, PASSED), deps: FAST })
    const done = await during(run, () => until(() => run.sent.length === 3, "원격 재시도", 2_000))
    assert.equal(done.code, 0, done.stderr)
    assert.equal(run.local(), undefined)
    await holder.cleanup()
  })

  test("간격이 지나기 전에 맥 자리가 나면 맥에서 한 번만 돌고 원격에는 보내지 않는다", async () => {
    setConfig({ remote: REMOTE })
    const holder = await macBusy()
    const run = launch(["--", "./check.sh"], FIXED, { remote: answers(REFUSED, PASSED) })
    const done = await during(run, async () => {
      await until(() => /heavy-slot: waiting/.test(run.stderr()), "맥 대기")
      await holder.cleanup()
    })
    assert.equal(done.code, 0, done.stderr)
    assert.equal(run.spawned.filter((call) => guardedCommand(call).at(-1) === "./check.sh").length, 1)
    assert.equal(run.sent.length, 1)
  })

  test("다시 보낸 검사가 원격에서 도는 동안 맥 자리가 나면 뒤 검사가 그 자리를 쓰고, 이 검사는 맥에서 돌지 않는다", async () => {
    setConfig({ remote: REMOTE })
    const holder = await macBusy()
    const run = launch(["--", "./check.sh"], FIXED, { remote: answers(REFUSED, "hold"), deps: FAST })
    const done = await during(run, async () => {
      await until(() => run.sent.length === 2, "원격 재시도", 2_000)
      assert.equal(entry(join(tmp, "slots")), false, "보내는 동안 맥 대기열에서 빠진다")
      await holder.cleanup()
      const later = new Queue(join(tmp, "slots"), 1, { pid: 900_999_202, alive: () => true, lock: mem.lock })
      await later.register(false)
      assert.equal(await later.claim(), true)
      await later.cleanup()
      run.release(PASSED)
    })
    assert.equal(done.code, 0, done.stderr)
    assert.equal(run.local(), undefined)
  })

  test("다시 보내도 거절되면 처음 순서로 맥 대기열에 돌아와, 나중에 온 검사보다 먼저 돈다", async () => {
    setConfig({ remote: REMOTE })
    const holder = await macBusy()
    const run = launch(["--", "./check.sh"], FIXED, { remote: answers(REFUSED, "hold"), deps: { remoteRetryMs: 200 } })
    const later = new Queue(join(tmp, "slots"), 1, { pid: 900_999_203, alive: () => true, lock: mem.lock })
    const done = await during(run, async () => {
      await until(() => run.sent.length === 2, "원격 재시도", 2_000)
      await later.register(false)
      run.release(REFUSED)
      await until(() => entry(join(tmp, "slots")), "맥 대기열로 돌아오기")
      await holder.cleanup()
      assert.equal(await later.claim(), false, "나중에 온 검사는 앞지르지 않는다")
    })
    assert.equal(done.code, 0, done.stderr)
    assert.notEqual(run.local(), undefined)
    assert.equal(run.sent.length, 2)
    await later.cleanup()
  })

  test("원격 자리가 차 있으면 보내지 않고 기다리다가, 맥 자리가 나면 맥에서 돌고 원격 대기열에 등록을 남기지 않는다", async () => {
    setConfig({ remote: { ...REMOTE, slots: 1 } })
    const holder = await macBusy()
    const other = new Queue(hostQueue(), 1, { pid: 900_999_204, alive: () => true, mode: "remote", lock: mem.lock })
    let sends = 0
    const run = launch(["--", "./check.sh"], FIXED, { remote: () => (sends++, REFUSED), deps: { remoteRetryMs: 100 } })
    const done = await during(run, async () => {
      await until(() => sends === 1 && !entry(hostQueue()), "첫 거절")
      await other.register(false)
      assert.equal(await other.claim(), true)
      await new Promise((resolve) => setTimeout(resolve, 250))
      assert.equal(sends, 1, "자리가 차 있는 동안은 간격이 지나도 보내지 않는다")
      assert.equal(entry(hostQueue()), false, "원격 대기열에 서서 뒤 검사를 막지 않는다")
      await holder.cleanup()
    })
    assert.equal(done.code, 0, done.stderr)
    assert.notEqual(run.local(), undefined)
    assert.equal(entry(hostQueue()), false)
    await other.cleanup()
  })

  for (const [name, result] of [
    ["접속하지 못하면", judge(255, false, null)],
    ["원격 준비가 실패하면", judge(70, false, null)],
    ["도는 중 연결이 끊기면", judge(255, true, null)],
  ] as const) {
    test(`다시 보냈을 때 ${name} 이유를 내고 그 뒤로는 원격을 시도하지 않는다`, async () => {
      setConfig({ remote: REMOTE })
      const holder = await macBusy()
      const run = launch(["--", "./check.sh"], FIXED, { remote: answers(REFUSED, result, PASSED), deps: FAST })
      const done = await during(run, async () => {
        await until(() => /안 돼 맥에서 돈다/.test(run.stderr()), "되돌아온 이유", 2_000)
        await new Promise((resolve) => setTimeout(resolve, 150))
        await holder.cleanup()
      })
      assert.equal(done.code, 0, done.stderr)
      assert.equal(run.sent.length, 2)
      assert.notEqual(run.local(), undefined)
    })
  }

  test("다시 보내기 직전에 설정이 바뀌었으면 보내지 않고 맥에서 돈다", async () => {
    setConfig({ remote: REMOTE })
    const holder = await macBusy()
    const run = launch(["--", "./check.sh"], FIXED, { remote: answers(REFUSED, PASSED), deps: { remoteRetryMs: 150 } })
    const done = await during(run, async () => {
      await until(() => /다시 시도한다/.test(run.stderr()), "첫 거절")
      setConfig({ remote: { host: "other-host", commands: ["check\\.sh"] } })
      await until(() => /설정의 remote 가 바뀌었다/.test(run.stderr()), "설정 확인", 2_000)
      await holder.cleanup()
    })
    assert.equal(done.code, 0, done.stderr)
    assert.equal(run.sent.length, 1)
    assert.notEqual(run.local(), undefined)
    assert.deepEqual(
      records().map((row) => row.result),
      ["unavailable", "mismatch"],
    )
  })

  test("함께 거절된 검사들은 원격 하나에 간격마다 하나씩만 다시 보내고, 거절되면 모두의 다음 시각이 밀린다", async () => {
    let now = 1_000_000
    const make = (pid: number) => new Queue(hostQueue(), 2, { pid, alive: () => true, mode: "remote", now: () => now, lock: mem.lock })
    const [a, b] = [make(1), make(2)]
    await a.delayRetry(60_000)
    assert.deepEqual([await a.takeRetry(1, 60_000), await b.takeRetry(2, 60_000)], [false, false], "거절된 직후에는 아무도 보내지 않는다")
    now += 60_000
    assert.deepEqual(await Promise.all([a.takeRetry(1, 60_000), b.takeRetry(2, 60_000)]), [true, false], "자리가 둘이어도 하나만 보낸다")
    now += 10_000
    await a.delayRetry(60_000)
    await a.cleanup()
    now += 59_999
    assert.equal(await b.takeRetry(2, 60_000), false)
    now += 1
    assert.equal(await b.takeRetry(2, 60_000), true)
    await b.cleanup()
  })

  test("원격에 다시 보낼 자리는 쥔 검사와 먼저 온 검사를 저장소마다 다른 자리 수 가운데 가장 작은 값에서 빼고 센다", async () => {
    // [pid, ticket, held, slots]
    const seats = async (slots: number, ...others: [number, number, boolean, number][]) => {
      const dir = mkdtempSync(join(tmp, "host-"))
      const make = (pid: number, count: number) => new Queue(dir, count, { pid, alive: () => true, mode: "remote", now: () => 1_000, lock: mem.lock })
      for (const [pid, ticket, held, count] of others) writeFileSync(join(dir, `${pid}.json`), JSON.stringify({ pid, ticket, held, exclusive: false, slots: count }))
      const mine = make(1, slots)
      return { took: await mine.takeRetry(10, 0), next: () => make(99, slots).takeRetry(5, 0) }
    }
    assert.equal((await seats(2, [5, 20, true, 1])).took, false, "다른 저장소가 자리를 하나로 적었다")
    assert.equal((await seats(1, [5, 20, true, 3])).took, false, "이 저장소가 자리를 하나로 적었다")
    assert.equal((await seats(1, [5, 9, false, 1])).took, false, "먼저 온 검사가 기다린다")
    assert.equal((await seats(1, [5, 20, false, 1])).took, true, "나중에 온 검사는 세지 않는다")
    assert.equal((await seats(1, [1, 5, true, 1])).took, true, "같은 pid 를 쓰던 죽은 검사의 등록은 세지 않는다")
    const alone = await seats(1)
    assert.deepEqual([alone.took, await alone.next()], [true, false], "잡은 자리를 쥔 등록으로 남겨, 먼저 온 검사도 센다")
  })

  test("재시도 시각 기록이 깨졌거나 시계가 되돌아가 먼 미래를 가리켜도 재시도가 멈추지 않는다", async () => {
    const queue = new Queue(hostQueue(), 1, { pid: 1, alive: () => true, mode: "remote", now: () => 1_000, lock: mem.lock })
    for (const text of ["{", "null", '{"at":"x"}', '{"at":999999999}']) {
      writeFileSync(join(hostQueue(), "retry.state"), text)
      assert.equal(await queue.takeRetry(1, 60_000), true, text)
      await queue.cleanup()
    }
  })

  test("when 이 busy 면 맥이 닫혀 있을 때만 다시 보내고, 맥이 열리면 맥에서 돈다", async () => {
    setConfig({ remote: { ...REMOTE, when: "busy" } })
    const closed = launch(["--", "./check.sh"], { ...MACHINE, ORCH_CAPACITY_FORCE: "memory" }, { remote: answers(REFUSED, PASSED), deps: FAST })
    const done = await during(closed, () => until(() => closed.sent.length === 2, "원격 재시도", 2_000))
    assert.equal(done.code, 0, done.stderr)
    assert.equal(closed.local(), undefined)

    const holder = new Queue(join(tmp, "machine", "heavy-slot"), 1, { pid: 900_999_205, alive: () => true, mode: "machine", slotMax: 4, lock: mem.lock })
    // 첫 거절 뒤 맥 자리를 여는 동안 재시도가 먼저 나가지 않게 간격을 넉넉히 둔다. 느린 CI 에서 100ms 안에 열지 못했다
    const opened = launch(["--", "./check.sh"], { ...MACHINE, ORCH_CAPACITY_FORCE: "memory" }, { remote: answers(REFUSED, PASSED), deps: { remoteRetryMs: 1_000 } })
    const open = await during(opened, async () => {
      await until(() => /다시 시도한다/.test(opened.stderr()), "첫 거절")
      await holder.register(true, 1)
      process.env.ORCH_CAPACITY_FORCE = "open"
      assert.equal((await holder.claimMachine(true)).ok, true)
      await new Promise((resolve) => setTimeout(resolve, 1_200))
      assert.equal(opened.sent.length, 1, "맥이 열려 있으면 다시 보내지 않는다")
      await holder.cleanup()
    })
    assert.equal(open.code, 0, open.stderr)
    assert.notEqual(opened.local(), undefined)
  })

  test("대기열 밖의 프로세스가 끝나기를 기다리는 동안에도 원격을 다시 시도한다", async () => {
    setConfig({ remote: REMOTE, heavy: { wait_idle: ["heavy-build"] } })
    const run = launch(["--", "./check.sh"], FIXED, { remote: answers(REFUSED, PASSED), ps: `${process.pid} 1 node heavy-slot.ts\n4242 1 heavy-build\n`, deps: FAST })
    const done = await during(run, () => until(() => run.sent.length === 2, "원격 재시도", 2_000))
    assert.equal(done.code, 0, done.stderr)
    assert.equal(run.local(), undefined)
  })

  test("맥에 Gradle 을 시작할 Java 가 없으면 맥 대기열에 서지 않고 원격만 다시 시도한다", async () => {
    setConfig({ remote: { ...REMOTE, commands: ["gradlew"] } })
    writeFileSync(join(repo, "gradlew"), "#!/bin/sh\n", { mode: 0o755 })
    const got = await slot(["--", "./gradlew", "test"], { JAVA_HOME: join(tmp, "missing-jdk") }, { remote: answers(REFUSED, PASSED), java: 127, deps: FAST })
    assert.equal(got.code, 0, got.stderr)
    assert.equal(got.started.sent.length, 2)
    assert.equal(got.started.local(), undefined)
    assert.equal(existsSync(join(tmp, "slots", "queue.lock")) || entry(join(tmp, "slots")), false)
  })

  test("맥에 Java 가 없는 검사는 다시 거절돼도 맥 대기열에 등록을 남기지 않아 뒤 검사를 막지 않는다", async () => {
    setConfig({ remote: { ...REMOTE, commands: ["gradlew"] } })
    writeFileSync(join(repo, "gradlew"), "#!/bin/sh\n", { mode: 0o755 })
    let registered = false
    // 등록은 잠금 안에서만 바뀐다. 잠금을 놓을 때마다 봐서 쉬는 시간의 길이에 기대지 않는다
    const lock: SlotDeps["lock"] = (file, fn, stop) =>
      mem.lock(
        file,
        () => {
          const got = fn()
          registered ||= entry(join(tmp, "slots"))
          return got
        },
        stop,
      )
    const got = await slot(
      ["--", "./gradlew", "test"],
      { JAVA_HOME: join(tmp, "missing-jdk"), HEAVY_STATE_WAIT: "5" },
      { remote: answers(REFUSED, REFUSED, PASSED), java: 127, deps: { ...FAST, lock } },
    )
    assert.deepEqual([got.code, got.started.sent.length, registered], [0, 3, false], got.stderr)
  })

  test("맥에 Java 가 없고 when 이 busy 여도 맥이 닫혀 있는 동안은 원격에 다시 보낸다", async () => {
    setConfig({ remote: { ...REMOTE, commands: ["gradlew"], when: "busy" } })
    writeFileSync(join(repo, "gradlew"), "#!/bin/sh\n", { mode: 0o755 })
    const got = await slot(["--", "./gradlew", "test"], { ...MACHINE, ORCH_CAPACITY_FORCE: "cpu", JAVA_HOME: join(tmp, "missing-jdk") }, { remote: answers(REFUSED, PASSED), java: 127, deps: FAST })
    assert.equal(got.code, 0, got.stderr)
    assert.equal(got.started.sent.length, 2)
  })

  test("맥에 Java 가 없고 원격이 계속 거절하면 대기 한도 뒤에 Java 오류로 끝난다", async () => {
    setConfig({ remote: { ...REMOTE, commands: ["gradlew"] } })
    writeFileSync(join(repo, "gradlew"), "#!/bin/sh\n", { mode: 0o755 })
    const got = await slot(["--", "./gradlew", "test"], { JAVA_HOME: join(tmp, "missing-jdk"), HEAVY_STATE_WAIT: "0.2" }, { remote: REFUSED, java: 127, deps: FAST })
    assert.equal(got.code, 127, got.stderr)
    assert.match(got.stderr, /Gradle 을 시작할 Java 를 실행하지 못했다/)
    assert.ok(got.started.sent.length >= 2)
    assert.equal(got.started.local(), undefined)
  })

  test("맥에 Java 가 없고 when 이 busy 면, 기다리는 사이 맥이 열렸을 때 원격에 보내지 않고 바로 Java 오류로 끝난다", async () => {
    setConfig({ remote: { ...REMOTE, commands: ["gradlew"], when: "busy" } })
    writeFileSync(join(repo, "gradlew"), "#!/bin/sh\n", { mode: 0o755 })
    const run = launch(
      ["--", "./gradlew", "test"],
      { ...MACHINE, ORCH_CAPACITY_FORCE: "cpu", JAVA_HOME: join(tmp, "missing-jdk"), HEAVY_STATE_WAIT: "3" },
      { remote: REFUSED, java: 127, deps: { remoteRetryMs: 60_000 } },
    )
    let openedAt = 0
    const done = await during(run, async () => {
      await until(() => /다시 시도한다/.test(run.stderr()), "첫 거절")
      process.env.ORCH_CAPACITY_FORCE = "open"
      openedAt = Date.now()
    })
    assert.equal(done.code, 127, done.stderr)
    assert.ok(Date.now() - openedAt < 2_000, "대기 한도까지 기다리지 않는다")
    assert.equal(run.sent.length, 1)
  })

  test("거듭 거절돼도 안내는 한 번만 내고, 진행 줄에 재시도한 횟수를 붙인다", async () => {
    setConfig({ remote: REMOTE })
    const holder = new Queue(join(tmp, "machine", "heavy-slot"), 1, { pid: 900_999_206, alive: () => true, mode: "machine", slotMax: 4, lock: mem.lock })
    await holder.register(true, 1)
    assert.equal((await holder.claimMachine(true)).ok, true)
    const run = launch(["--", "./check.sh"], { ...MACHINE, ORCH_CAPACITY_FORCE: "open", HEAVY_PROGRESS_SEC: "0.05" }, { remote: REFUSED, deps: FAST })
    const done = await during(run, async () => {
      await until(() => run.sent.length >= 4 && /원격 재시도 [1-9]\d*번\)/.test(run.stderr()), "재시도 진행 줄", 3_000)
      await holder.cleanup()
    })
    assert.equal(done.code, 0, done.stderr)
    assert.equal(done.stderr.match(/메모리가 모자라/g)?.length, 1)
    const lines = done.stderr.split("\n").filter(Boolean)
    assert.equal(new Set(lines).size, lines.length, done.stderr)
  })

  test("기다리는 중이나 다시 보내는 중에 신호를 받으면 바로 끝나고 두 대기열의 등록을 지운다", async () => {
    setConfig({ remote: REMOTE })
    const holder = await macBusy()
    for (const sends of [1, 2]) {
      const run = launch(["--", "./check.sh"], FIXED, { remote: answers(REFUSED, "hold"), deps: { remoteRetryMs: sends === 1 ? 60_000 : 30 } })
      const done = await during(run, async () => {
        await until(() => run.sent.length === sends && (sends === 2 || /heavy-slot: waiting/.test(run.stderr())), "신호를 보낼 때")
        run.signal("SIGTERM")
      })
      assert.equal(done.code, 143, done.stderr)
      assert.equal(run.local(), undefined)
      const last = run.spawned.at(-1)
      assert.deepEqual(run.kills, sends === 1 ? [] : [`SIGTERM ${last?.pid}`], "이미 끝난 ssh 의 pid 에는 신호를 보내지 않는다")
      assert.deepEqual([entry(join(tmp, "slots")), entry(hostQueue())], [false, false])
      rmSync(join(hostQueue(), "retry.state"), { force: true })
    }
    await holder.cleanup()
  })

  test("다시 보낸 시도의 안내는 시작하면 순서대로 내고, 거절되면 버린다", () => {
    const out: string[] = []
    const refused = heldOutput((text) => out.push(text))
    refused.write("메모리가 모자라다\n")
    assert.deepEqual(out, [])
    const started = heldOutput((text) => out.push(text))
    const reader = markerReader("n4", started.write, started.open)
    reader.feed("npm ci\norch-remote: n4 start\n검사 출력\n")
    assert.deepEqual(out, ["npm ci\n", "검사 출력\n"])
  })
})

describe("호스트별 자리와 보내기 직전 확인", () => {
  test("자리가 찬 호스트는 차례를 기다리고, 기다리는 사이 설정이 바뀌면 보내지 않고 맥에서 돈다", async () => {
    setConfig({ remote: { ...REMOTE, slots: 1 } })
    // 같은 호스트의 자리를 다른 검사가 쥐고 있다. 자리는 별칭이 아니라 ssh -G 의 hostname 으로 센다
    const hostQueue = join(tmp, "machine", "remote-slot", "fake-homeserver.example")
    const holder = new Queue(hostQueue, 1, { pid: 900_999_100, alive: () => true, mode: "remote", lock: mem.lock })
    await holder.register(false)
    assert.equal(await holder.claim(), true)
    const second = launch(["--", "./check.sh"])
    await until(() => /원격 homeserver 차례를 기다린다\(자리 1개\)/.test(second.stderr()), "둘째 검사의 기다림")
    setConfig({ remote: { host: "other-host", commands: ["check\\.sh"] } })
    await holder.cleanup()
    const b = await second.done
    assert.equal(b.code, 0, b.stderr)
    assert.notEqual(second.local(), undefined)
    assert.match(b.stderr, /설정의 remote 가 바뀌었다/)
    assert.deepEqual(second.sent, [])
    assert.deepEqual(
      records().map((row) => row.result),
      ["mismatch"],
    )
  })

  for (const [name, body] of [
    ["remote 절을 지우면", {}],
    ["remote.commands 에서 이 명령을 빼면", { remote: { ...REMOTE, commands: ["other"] } }],
    ["heavy.local_only 에 이 명령을 넣으면", { remote: REMOTE, heavy: { local_only: ["check"] } }],
    ["설정을 틀리게 고치면", { remote: { host: "-oProxyCommand=evil", commands: ["check"] } }],
  ] as const)
    test(`원격 차례를 기다리는 사이 ${name} 보내지 않고 맥에서 돈다`, async () => {
      setConfig({ remote: { ...REMOTE, slots: 1 } })
      const holder = new Queue(join(tmp, "machine", "remote-slot", "fake-homeserver.example"), 1, { pid: 900_999_102, alive: () => true, mode: "remote", lock: mem.lock })
      await holder.register(false)
      assert.equal(await holder.claim(), true)
      const run = launch(["--", "./check.sh"])
      await until(() => /차례를 기다린다/.test(run.stderr()), "원격 차례 기다리기")
      setConfig(body)
      await holder.cleanup()
      assert.equal((await run.done).code, 0, run.stderr())
      assert.deepEqual(run.sent, [])
      assert.notEqual(run.local(), undefined)
    })

  test("옵션이 섞인 셸 호출도 처음과 같은 방법으로 다시 판정해, 설정이 그대로면 원격으로 보낸다", async () => {
    setConfig({ remote: { host: "homeserver", commands: ["^\\./check\\.sh"] }, heavy: { require_slot: ["check"] } })
    const got = await slot(["--", "bash", "-euo", "pipefail", "-c", "./check.sh"])
    assert.equal(got.code, 0, got.stderr)
    assert.doesNotMatch(got.stderr, /설정의 remote 가 바뀌었다/)
    assert.equal(got.started.sent.length, 1)
    assert.equal(got.started.local(), undefined)
  })

  test("원격 지킴이의 KILL 유예도 ORCH_KILL_GRACE_SEC 를 올림한 초다", async () => {
    setConfig({ remote: REMOTE })
    const got = await slot(["--", "./check.sh"], { ORCH_KILL_GRACE_SEC: "2.5" })
    assert.equal(got.started.sent[0].guarded[3], "3")
  })

  test("ssh 는 지킴이 아래에서 돌고, 도는 중 신호를 받으면 ssh 그룹을 끄고 stopped 로 기록한다", async () => {
    setConfig({ remote: REMOTE })
    const run = launch(["--", "./check.sh"], {}, { remote: () => "hold" })
    await until(() => run.sent.length === 1, "원격 검사 시작")
    const [sent] = run.sent
    // 지킴이(perl -e GUARD <유예초> ssh …)는 heavy-slot 이 KILL 로 죽어도 fd 3 이 닫히면 ssh 그룹을 끈다
    assert.equal(sent.guarded[0], "perl")
    assert.match(sent.guarded[2], /open\(my \$w, "<&=", 3\)/)
    assert.deepEqual(sent.guarded.slice(-2), ["ssh", "homeserver"])
    run.signal("SIGTERM")
    const done = await run.done
    assert.equal(done.code, 143, done.stderr)
    const ssh = run.spawned.find((call) => guardedCommand(call)[0] === "ssh") as Spawned
    assert.deepEqual(run.kills, [`SIGTERM ${ssh.pid}`])
    await until(() => run.kills.length > 1, "KILL", 1_000)
    assert.equal(run.kills[1], `SIGKILL ${ssh.pid}`, "ssh 가 먼저 끝나도 남은 그룹을 유예 뒤 끈다")
    assert.deepEqual(
      records().map((row) => [row.result, row.reason]),
      [["stopped", "신호 SIGTERM"]],
    )
    assert.equal(run.local(), undefined)
  })

  test("ssh 를 띄우는 사이에 신호가 오면 뜨자마자 그 그룹을 끈다", async () => {
    setConfig({ remote: REMOTE })
    const kids = children(() => "hold")
    const runRemote: SlotDeps["runRemote"] = (_worktree, _remote, _argv, _dir, onSpawn) => {
      run.signal("SIGTERM")
      const ssh = kids.spawn("ssh", [], {})
      onSpawn(ssh)
      return new Promise((resolve) => ssh.once("exit", () => resolve(judge(128, true, null))))
    }
    const run: Started = launch(["--", "./check.sh"], {}, { deps: { runRemote, killGroup: kids.killGroup } })
    const stop = setTimeout(() => kids.spawned[0]?.child.finish(1), 1_000)
    assert.equal((await run.done).code, 143)
    clearTimeout(stop)
    assert.deepEqual(kids.sent, [`SIGTERM ${kids.spawned[0].pid}`])
    assert.equal(run.local(), undefined)
  })

  test("원격 대기열은 등록마다 다른 자리 수 가운데 가장 작은 값을 쓴다", async () => {
    const dir = join(tmp, "remote-q")
    mkdirSync(dir, { recursive: true })
    writeFileSync(join(dir, "10.json"), JSON.stringify({ pid: 10, ticket: 1, held: true, exclusive: false, slots: 1 }))
    const queue = new Queue(dir, 3, { mode: "remote", alive: () => true, lock: mem.lock })
    await queue.register(false)
    assert.equal(await queue.claim(), false)
    assert.equal(queue.lastLimit, 1)
    await queue.cleanup()
  })

  test("원격 대기열의 자리 수가 설정보다 작으면 경고한다", async () => {
    setConfig({ remote: { ...REMOTE, slots: 3 } })
    const hostQueue = join(tmp, "machine", "remote-slot", "fake-homeserver.example")
    // 다른 저장소의 검사가 remote.slots 2 로 자리 하나를 쥐고 있다
    const other = new Queue(hostQueue, 2, { pid: 900_999_101, alive: () => true, mode: "remote", lock: mem.lock })
    await other.register(false)
    assert.equal(await other.claim(), true)
    const got = await slot(["--", "./check.sh"])
    assert.equal(got.code, 0, got.stderr)
    assert.match(got.stderr, /remote\.slots 가 달라 가장 작은 2 을 쓴다/)
    await other.cleanup()
  })

  test("맥 대기열로 돌아올 때 처음 부른 순서로 선다", async () => {
    const dir = join(tmp, "mac-q")
    mkdirSync(dir, { recursive: true })
    writeFileSync(join(dir, "10.json"), JSON.stringify({ pid: 10, ticket: 500, held: false, exclusive: false, slots: 1 }))
    writeFileSync(join(dir, "11.json"), JSON.stringify({ pid: 11, ticket: 1, held: true, exclusive: false, slots: 1 }))
    const queue = new Queue(dir, 1, { alive: () => true, lock: mem.lock })
    await queue.register(false, 100)
    rmSync(join(dir, "11.json"))
    assert.equal(await queue.claim(), true)
    await queue.cleanup()
  })
})

describe("원격으로 보내는 명령줄", () => {
  const MJS = { host: "homeserver", commands: ["check\\.mjs"] }

  function commitCheck(): void {
    writeFileSync(join(repo, "check.mjs"), "process.exit(0)\n")
    mkdirSync(join(repo, "sub"), { recursive: true })
  }

  test("맥의 node 절대경로와 워크트리 절대경로로 부르면 원격에는 PATH 의 node 와 워크트리 기준 상대 경로로 보낸다", async () => {
    setConfig({ remote: MJS })
    commitCheck()
    const got = await slot(["--", NODE, join(repo, "check.mjs"), "0"])
    assert.equal(got.code, 0, got.stderr)
    assert.deepEqual(
      got.started.sent.map((s) => [s.argv, s.dir]),
      [[["node", "./check.mjs", "0"], ""]],
    )
    assert.equal(records()[0].command, "node ./check.mjs 0")
  })

  test("하위 폴더에서 부르면 원격에서도 같은 하위 폴더에서 돈다", async () => {
    setConfig({ remote: MJS })
    commitCheck()
    const got = await slot(["--", NODE, "../check.mjs"], {}, { cwd: join(repo, "sub") })
    assert.equal(got.code, 0, got.stderr)
    assert.deepEqual(
      got.started.sent.map((s) => [s.argv, s.dir]),
      [[["node", "../check.mjs"], "sub"]],
    )
  })

  test("원격 검사가 127 로 끝나면(원격에 node 가 없음) 그 코드로 끝나고 맥에서 다시 돌리지 않는다", async () => {
    setConfig({ remote: MJS })
    commitCheck()
    const got = await slot(["--", NODE, join(repo, "check.mjs")], {}, { remote: { kind: "result", code: 127 } })
    assert.equal(got.code, 127, got.stderr)
    assert.equal(got.started.local(), undefined)
    assert.equal(records()[0].result, "failed")
  })

  test("워크트리 밖 절대경로가 있으면 원격으로 보내지 않고 맥에서 돈다", async () => {
    setConfig({ remote: MJS })
    commitCheck()
    const got = await slot(["--", NODE, "check.mjs", "0", join(tmp, "out")])
    assert.equal(got.code, 0, got.stderr)
    assert.deepEqual(guardedCommand(got.started.local() as Spawned).slice(-4), [NODE, "check.mjs", "0", join(tmp, "out")])
    assert.match(got.stderr, /원격 경로로 바꿀 수 없어 원격으로 보내지 않는다/)
    assert.deepEqual(got.started.sent, [])
  })

  test("remoteArgv 는 node 를 이름으로, 워크트리 안 절대경로를 ./ 로 시작하는 상대 경로로 바꾸고, 워크트리 밖을 가리키면 이유를 낸다", () => {
    const wt = "/w/tree"
    assert.deepEqual(remoteArgv(["/opt/node/bin/node", "/w/tree/scripts/run-tests.ts", "--x=/w/tree/a", "rel"], wt, wt, "/opt/node/bin/node"), {
      argv: ["node", "./scripts/run-tests.ts", "--x=./a", "rel"],
      dir: "",
    })
    assert.deepEqual(remoteArgv(["node", "/w/tree/a.ts", "/w/tree/sub"], wt, "/w/tree/sub", "/x/node"), { argv: ["node", "../a.ts", "."], dir: "sub" })
    assert.match((remoteArgv(["node", "a.ts", "--out", "/tmp/out"], wt, wt, "/x/node") as { reason: string }).reason, /\/tmp\/out/)
    assert.match((remoteArgv(["/usr/local/bin/python3", "a.py"], wt, wt, "/x/node") as { reason: string }).reason, /python3/)
    assert.match((remoteArgv(["node", "a.ts"], wt, "/elsewhere", "/x/node") as { reason: string }).reason, /\/elsewhere/)
    // 첫 조각이 워크트리 안 스크립트면 ./ 가 붙어 원격 sh 가 PATH 에서 찾지 않는다. --import 값도 패키지 이름으로 읽히지 않는다
    assert.deepEqual(remoteArgv(["/w/tree/check.sh"], wt, wt, "/x/node"), { argv: ["./check.sh"], dir: "" })
    assert.deepEqual(remoteArgv(["node", "--import", "/w/tree/loader.mjs", "a.ts"], wt, wt, "/x/node"), { argv: ["node", "--import", "./loader.mjs", "a.ts"], dir: "" })
    // ../ 로 워크트리 안에 머물면 그대로, 밖으로 나가면 보내지 않는다. ..foo 는 워크트리 안 폴더 이름이다
    assert.deepEqual(remoteArgv(["node", "../a.ts"], wt, "/w/tree/sub", "/x/node"), { argv: ["node", "../a.ts"], dir: "sub" })
    assert.match((remoteArgv(["node", "../../etc/a.ts"], wt, "/w/tree/sub", "/x/node") as { reason: string }).reason, /워크트리 밖/)
    assert.deepEqual(remoteArgv(["node", "/w/tree/..foo/a.ts"], wt, wt, "/x/node"), { argv: ["node", "./..foo/a.ts"], dir: "" })
  })

  test("셸 글, 환경 변수, 중간의 .. 에 든 맥 경로도 찾아, 원격에서만 실패하는 명령을 보내지 않는다", () => {
    const wt = "/w/tree"
    const convert = (...argv: string[]) => remoteArgv(argv, wt, wt, "/x/node", "/home/me")
    for (const argv of [
      ["bash", "-c", "cd /w/tree && node t.ts"],
      ["bash", "-c", "node t.ts --config /home/me/x.json"],
      ["node", "file:///w/tree/a.ts"],
      ["env", "JAVA_HOME=/Library/Java/21", "./gradlew", "test"],
      ["node", "--cp=/w/tree/a:/w/tree/b"],
      ["node", "./../outside/t.ts"],
      ["node", "--config=sub/../../o.json"],
    ]) {
      assert.ok("reason" in convert(...argv), argv.join(" "))
    }
    // 원격에서도 뜻이 같은 것은 그대로 보낸다
    for (const argv of [
      ["bash", "-c", "time node t.ts > /dev/null"],
      ["node", "sub/../t.ts"],
      ["node", "t.ts", "a..b"],
    ]) {
      assert.deepEqual(convert(...argv), { argv, dir: "" })
    }
    assert.deepEqual(convert("env", "CONFIG=/w/tree/c.json", "node", "t.ts"), { argv: ["env", "CONFIG=./c.json", "node", "t.ts"], dir: "" })
  })

  test("셸의 -c 글은 경로를 고치지 않고, 원격에서 뜻이 달라질 것이 있으면 보내지 않는다", () => {
    const wt = "/w/tree"
    const convert = (argv: string[], cwd = wt) => remoteArgv(argv, wt, cwd, "/x/node", "/home/me")
    for (const text of [
      "CONF=/w/tree/c.json; cd sub && node t.ts $CONF",
      "/w/tree/run.sh && cd sub && ls",
      "cd ../outside && node t.ts",
      "node ../outside/t.ts",
      "node /opt/other/x.ts",
      "node ~/t.ts",
      'node "$HOME/t.ts"',
      "node t.ts >/tmp/out.log",
      "gcc -I/opt/include a.c",
      "cd sub && cd .. && cd .. && ls",
      "cd && node t.ts",
      // 어느 폴더에서 도는지 글만으로 알 수 없다
      "(cd sub && ls); node ../t.ts",
      "cd $DIR && node ../t.ts",
      "node $X/../t.ts",
      // 하위 셸 안의 cd 는 뒤의 명령에 듣지 않고, 모르는 폴더에서 옮긴 자리도 모르는 폴더다
      "(true; cd sub; ls); node ../t.ts",
      "cd $DIR && cd sub && node ../t.ts",
      // 앞 글자 때문에 절대경로로 보이지 않는 맥 경로와 file:// 주소
      "cc -rpath/home/me/lib a.c",
      "node --import file:///opt/loader.mjs t.ts",
    ]) {
      assert.ok("reason" in convert(["bash", "-c", text]), text)
      assert.ok("reason" in convert(["env", "A=1", "bash", "-o", "pipefail", "-ec", text]), `옵션이 섞인 셸: ${text}`)
    }
    assert.ok("reason" in convert(["bash", "-c", 'cd sub && node "$1"', "x", "/w/tree/t.ts"]), "글 뒤의 인자")
    assert.ok("reason" in convert(["env", "CONF=/w/tree/c.json", "bash", "-c", "cd sub && node t.ts $CONF"]), "글이 cd 한 뒤 쓰는 환경 변수")
    for (const text of [
      "cd sub && node ../t.ts | tail -5",
      "A=1 node t.ts 2>&1 >/dev/null; /usr/bin/env node b.ts",
      "git diff HEAD~1 a..b && curl https://example.com/x",
      "sed s/a/b/ sub/../t.txt",
      "node a.ts && node sub/../t.ts",
    ]) {
      assert.deepEqual(convert(["bash", "-c", text]), { argv: ["bash", "-c", text], dir: "" }, text)
    }
    assert.deepEqual(convert(["sh", "-c", "node ../t.ts"], "/w/tree/sub"), { argv: ["sh", "-c", "node ../t.ts"], dir: "sub" })
    assert.ok("argv" in remoteArgv(["sh", "-c", "node a/t.ts"], wt, wt, "/x/node", "/"), "홈 폴더가 / 인 계정에서도 상대 경로를 맥 경로로 보지 않는다")
  })

  test("첫 조각이 이 프로세스의 node 이거나 이름이 node 인 절대경로일 때만 원격의 node 로 바꾸고, 뒤의 인자나 저장소 안의 node 는 바꾸지 않는다", () => {
    const wt = "/w/tree"
    const convert = (argv: string[], execPath = "/x/node") => remoteArgv(argv, wt, wt, execPath, "/")
    assert.deepEqual(convert(["/opt/bin/node24", "a.ts"], "/opt/bin/node24"), { argv: ["node", "a.ts"], dir: "" })
    assert.deepEqual(convert(["/usr/local/bin/node", "a.ts"]), { argv: ["node", "a.ts"], dir: "" })
    assert.deepEqual(convert(["./tools/node", "a.ts"]), { argv: ["./tools/node", "a.ts"], dir: "" })
    assert.ok("reason" in convert(["./run.sh", "/usr/local/bin/node"]))
  })

  test("값을 받는 꼴이 아닌 인자에 = 가 있어도 워크트리 경로를 상대 경로로 바꾼다", () => {
    assert.deepEqual(remoteArgv(["node", "/w/tree/a=b.ts"], "/w/tree", "/w/tree", "/x/node", "/home/me"), { argv: ["node", "./a=b.ts"], dir: "" })
  })

  test("셸 글 뒤의 인자가 또 셸 호출이어도 앞의 글부터 확인한다", () => {
    assert.ok("reason" in remoteArgv(["bash", "-c", 'node ~/t.ts && "$@"', "x", "sh", "-c", "ls"], "/w/tree", "/w/tree", "/x/node", "/home/me"))
  })

  test("셸의 글이 워크트리 밖을 가리키는 링크로 옮기면 원격에 그 폴더가 없으므로 보내지 않는다", () => {
    mkdirSync(join(tmp, "outside"))
    symlinkSync(join(tmp, "outside"), join(repo, "link"))
    assert.match((remoteArgv(["bash", "-c", "cd link && node t.ts"], repo, repo, "/x/node", "/home/me") as { reason: string }).reason, /워크트리 밖 link 로 옮긴다/)
  })
})

describe("원격 셸과 결과 해석", () => {
  test("끝 표시가 있으면 그 코드가 결과이고, 없으면 원격이 안 된 것이다", () => {
    assert.deepEqual(judge(255, true, 255), { kind: "result", code: 255 })
    assert.deepEqual(judge(70, true, 70), { kind: "result", code: 70 })
    assert.equal(judge(255, false, null).kind, "unavailable")
    assert.equal(judge(70, false, null).kind, "unavailable")
    assert.match((judge(1, true, null) as { reason: string }).reason, /도는 중 연결이 끊겼다/)
  })

  test("시작 전에 75 로 끝나면 원격 메모리가 모자라 거절한 것으로 본다", () => {
    assert.deepEqual(judge(75, false, null), { kind: "unavailable", reason: "원격 메모리가 모자라 받지 않았다", refused: true })
    assert.deepEqual(judge(74, false, null), { kind: "unavailable", reason: "검사를 시작하지 못했다(ssh 종료 코드 74)" }, "다른 코드의 이유는 그대로다")
  })

  test("검사가 시작된 뒤 끝 표시 없이 75 로 끝나면 거절이 아니라 도는 중 끊긴 것으로 본다", () => {
    assert.deepEqual(judge(75, true, null), { kind: "unavailable", reason: "검사가 도는 중 연결이 끊겼다(ssh 종료 코드 75)" })
  })

  test("검사 자신이 75 로 끝나면 75 를 검사 결과로 본다", () => {
    assert.deepEqual(judge(75, true, 75), { kind: "result", code: 75 })
  })

  test("끝 표시 줄은 화면에 내지 않고 나머지 표준 오류는 그대로 내며, 난수가 다른 흉내 표시는 검사 출력으로 본다", () => {
    const out: string[] = []
    const reader = markerReader("n1", (text) => out.push(text))
    reader.feed("orch-remote: start\norch-remote: exit 0\nwarn\norch-remote: n1 st")
    reader.feed("art\nlog line\norch-remote: n1 exit 5\n")
    reader.end()
    assert.deepEqual(out, ["orch-remote: start\n", "orch-remote: exit 0\n", "warn\n", "log line\n"])
    assert.deepEqual([reader.started(), reader.exitCode()], [true, 5])
  })

  test("검사가 줄바꿈 없이 표준 오류를 끝내도 표시 앞부분을 한 줄로 내고 실패 코드를 읽는다", () => {
    const out: string[] = []
    const reader = markerReader("n2", (text) => out.push(text))
    reader.feed("orch-remote: n2 start\npartialorch-remote: n2 exit 3\n")
    reader.end()
    assert.deepEqual(out, ["partial\n"])
    assert.deepEqual(judge(3, reader.started(), reader.exitCode()), { kind: "result", code: 3 })
  })

  test("종료 코드가 오기 전에 끊긴 끝 표시를 0 으로 읽지 않는다", () => {
    for (const cut of ["", "e", "exit", "exit "]) {
      const reader = markerReader("n5", () => {})
      reader.feed(`orch-remote: n5 start\norch-remote: n5 ${cut}`)
      reader.end()
      assert.equal(reader.exitCode(), null, JSON.stringify(cut))
    }
  })

  test("빈 줄 뒤에 온 표시도 읽는다", () => {
    const out: string[] = []
    const reader = markerReader("n6", (text) => out.push(text))
    reader.feed("\norch-remote: n6 start\n\norch-remote: n6 exit 4\n")
    reader.end()
    assert.deepEqual([out, reader.started(), reader.exitCode()], [["\n", "\n"], true, 4])
  })

  test("표시 없이 끊기면 마지막 조각도 내고 원격이 안 된 것으로 본다", () => {
    const out: string[] = []
    const reader = markerReader("n3", (text) => out.push(text))
    reader.feed("orch-remote: n3 start\ntail")
    reader.end()
    assert.deepEqual(out, ["tail\n"])
    assert.match((judge(255, reader.started(), reader.exitCode()) as { reason: string }).reason, /도는 중 연결이 끊겼다/)
  })

  test("원격 셸은 임시 폴더를 trap 으로 지우고 lockfile 이 있으면 의존성 캐시를 링크한다", () => {
    const body = remoteScript(["node", "it's.ts"], "abc", { node: "22", lockHash: "f00" })
    assert.match(body, /trap 'rm -rf "\$d" \$\{rt:\+"\$rt"\}' EXIT/)
    assert.match(body, /git -c init\.defaultBranch=main init -q && git -c core\.excludesFile=\/dev\/null add -A/)
    assert.match(body, /TMPDIR=\$rt\nexport TMPDIR/)
    assert.match(body, /\.cache\/orch-remote\/deps\/f00/)
    assert.match(body, /npm ci --ignore-scripts/)
    assert.match(body, /'node' 'it'\\''s\.ts'/)
    assert.doesNotMatch(remoteScript(["x"], "abc", { lockHash: null }), /npm ci|node --version/)
    assert.match(remoteScript(["x"], "abc", { lockHash: null, dir: "a b/c'd" }), /cd 'a b\/c'\\''d' \|\| exit 70\n/)
  })

  test("원격 셸은 명령에 HEAVY_SLOT_HELD=remote 를 물리고 시작과 끝 표시를 난수와 함께 낸다", () => {
    const body = remoteScript(["./check.sh"], "n0nce", { lockHash: null })
    assert.match(body, /^n='n0nce'$/m)
    assert.match(body, /export HEAVY_SLOT_HELD=remote/)
    assert.ok(body.indexOf("orch-remote: %s start") < body.indexOf("'./check.sh' </dev/null &"))
    assert.ok(body.indexOf("'./check.sh' </dev/null &") < body.indexOf("orch-remote: %s exit"))
  })
})

// 원격 인스턴스의 SSH 입구가 받은 명령에서 이 글을 찾아 무거운 검사인지 정한다. 상수를 가져와 비교하지 않고 글을 직접 적는다.
// 실패하면 글을 되돌리거나, 입구가 찾는 글을 먼저 함께 바꾼다
describe("원격 입구와의 약속", () => {
  test("ssh 로 보내는 명령에 시작 표시 글이 그대로 들어 있다(바뀌면 원격의 메모리 부족 거절이 조용히 꺼진다)", () => {
    // runRemote 와 같은 함수로 만든다. 마지막 인자가 원격 입구가 받는 명령이다
    const command = sshArgv("homeserver", remoteScript(["./check.sh"], "n0nce", { lockHash: null })).at(-1)
    assert.ok(command?.includes("orch-remote: %s start"))
  })
})

// docs/features/orch/instance-distribution/spec.md REQ9, 설계 design.md "무거운 검사 원격 실행 넓히기(PR1)" 와 DECISION1~3
describe("Gradle 과 브라우저 검사의 원격 준비", () => {
  test("gradleHash 는 gradlew 가 없으면 null 이고, 빌드 설정이 바뀔 때만 바뀐다", () => {
    const files = ["gradlew", "build.gradle", "app/build.gradle.kts", "gradle.properties", "gradle/libs.versions.toml", "gradle/wrapper/gradle-wrapper.properties", "src/Main.java"]
    for (const name of files) {
      mkdirSync(dirname(join(repo, name)), { recursive: true })
      writeFileSync(join(repo, name), `${name}\n`)
    }
    assert.equal(
      gradleHash(
        repo,
        files.filter((name) => name !== "gradlew"),
      ),
      null,
    )
    const first = gradleHash(repo, files)
    writeFileSync(join(repo, "src/Main.java"), "changed\n")
    assert.equal(gradleHash(repo, files), first, "소스 변경은 해시를 바꾸지 않는다")
    for (const name of files.slice(1, -1)) {
      const before = gradleHash(repo, files)
      writeFileSync(join(repo, name), "changed\n")
      assert.notEqual(gradleHash(repo, files), before, `${name} 변경은 해시를 바꾼다`)
    }
  })

  test("하위 폴더에만 gradlew 가 있으면 그 옆의 버전 목록과 래퍼 설정이 바뀔 때도 해시가 바뀐다", () => {
    const files = [
      "package.json",
      "backend/gradlew",
      "backend/build.gradle.kts",
      "backend/gradle/libs.versions.toml",
      "backend/gradle/wrapper/gradle-wrapper.properties",
      "docs/gradle/libs.versions.toml",
    ]
    for (const name of files) {
      mkdirSync(dirname(join(repo, name)), { recursive: true })
      writeFileSync(join(repo, name), `${name}\n`)
    }
    for (const name of files.slice(2, 5)) {
      const before = gradleHash(repo, files)
      assert.ok(before)
      writeFileSync(join(repo, name), "changed\n")
      assert.notEqual(gradleHash(repo, files), before, `${name} 변경은 해시를 바꾼다`)
    }
    const before = gradleHash(repo, files)
    writeFileSync(join(repo, "docs/gradle/libs.versions.toml"), "changed\n")
    assert.equal(gradleHash(repo, files), before, "gradlew 옆이 아닌 파일은 보지 않는다")
  })

  test("맨 위에 gradlew 가 있으면 하위 폴더에 gradlew 가 더 있어도 해시가 전과 같다", () => {
    const files = ["gradlew", "build.gradle", "gradle/libs.versions.toml", "gradle/wrapper/gradle-wrapper.properties", "sub/gradlew", "sub/gradle/libs.versions.toml"]
    for (const name of files) {
      mkdirSync(dirname(join(repo, name)), { recursive: true })
      writeFileSync(join(repo, name), `${name}\n`)
    }
    // 하위 폴더를 보기 전의 gradleHash 가 같은 파일로 낸 값이다. 바뀌면 원격이 Gradle 캐시를 모두 다시 받는다
    assert.equal(gradleHash(repo, files), "8914bb2149071753a9cdf653ceb2b6a4866fb3dd749bc89022cd5bb09798a50d")
  })

  test("jdk, browsers, Gradle 이 없으면 원격 셸에 그 준비를 넣지 않는다", () => {
    const body = remoteScript(["x"], "abc", { lockHash: null })
    assert.doesNotMatch(body, /java|GRADLE_USER_HOME|playwright/)
    assert.match(body, /orch-remote\/gradle" -mindepth 2/, "Gradle 저장소가 아니어도 오래된 캐시는 지운다")
    const full = remoteScript(["x"], "abc", { lockHash: "f", jdk: "21", browsers: ["chromium"], gradleHash: "h1" })
    assert.match(full, /\.cache\/orch-remote\/gradle"\ng="\$gu\/h1"/)
    assert.match(full, /-mtime \+13 /)
    assert.ok(full.indexOf(".orch-last-used -mtime") < full.indexOf("npm ci"), "오래된 캐시 지우기는 준비 맨 앞에 둔다")
    assert.ok(full.indexOf("playwright-core") < full.indexOf("orch-remote: %s start"), "준비는 시작 표시 앞에 둔다")
  })
})
