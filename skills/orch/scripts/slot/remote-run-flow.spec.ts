// heavy-slot 의 원격 실행(slot/remote-run.ts)을 본다. 스펙 docs/features/orch/machine-load/spec.md REQ11~REQ13, REQ16~REQ18. 프로세스를 띄우지 않는다.
//
// 원격으로 보낼지, 결과를 어떻게 받는지, 안 되면 맥으로 어떻게 돌아오는지는 heavy-slot.ts 의 main 을 함수로 불러 본다(in-process.ts 의 inProcess).
//   원격 실행(runRemote)과 `ssh -G`(sshHostname)는 SlotDeps 로 바꿔 넣은 가짜다. 받은 명령줄, 하위 폴더, 지킴이를 남기고 테스트가 정한 결과를 낸다.
//   맥에서 도는 명령과 메모리 대기는 가짜 자식(tests/helpers/heavy-slot-world.ts), queue.lock 은 메모리 잠금이다. git 은 repo-git.ts 의 가짜다.
// 원격 셸 본문(remoteScript), 명령줄 바꾸기(remoteArgv), 끝 표시 읽기(markerReader), 결과 해석(judge), Gradle 해시(gradleHash)는 함수로 본다.
// 원격 셸이 준비와 정리에 쓸 명령을 구성하는 방식과 전송 대상 파일 목록은 remote-run.spec.ts 에서 확인한다.

import assert from "node:assert/strict"
import { existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { dirname, join } from "node:path"
import { afterEach, beforeEach, describe, test } from "node:test"
import { main as heavySlot, Queue } from "./heavy-slot.ts"
import type { SlotDeps } from "./heavy-slot.ts"
import { gradleHash, judge, markerReader, remoteArgv, remoteScript, sshArgv } from "./remote-run.ts"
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
    if (argv[0] === "ps") return { code: 0, stdout: `${process.pid} 1 node heavy-slot.ts\n`, stderr: "", timedOut: false }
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
    assert.match(got.stderr, /원격 homeserver 가 안 돼 맥에서 돈다: 원격 메모리가 모자라 받지 않았다/)
    assert.deepEqual(
      records().map((row) => [row.result, row.reason]),
      [["unavailable", "원격 메모리가 모자라 받지 않았다"]],
    )
    assert.equal(got.started.sent.length, 1, "거절된 검사는 다시 원격으로 보내지 않는다")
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

describe("호스트별 자리와 보내기 직전 확인", () => {
  test("자리가 찬 호스트는 차례를 기다리고, 기다리는 사이 설정이 바뀌면 보내지 않고 맥에서 돈다", async () => {
    setConfig({ remote: { ...REMOTE, slots: 1 } })
    // 같은 호스트의 자리를 다른 검사가 쥐고 있다. 자리는 별칭이 아니라 ssh -G 의 hostname 으로 센다
    const hostQueue = join(tmp, "machine", "remote-slot", "fake-homeserver.example")
    const holder = new Queue(hostQueue, 1, { pid: 999_100, alive: () => true, mode: "remote", lock: mem.lock })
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

  test("옵션이 섞인 셸 호출도 처음과 같은 방법으로 다시 판정해, 설정이 그대로면 원격으로 보낸다", async () => {
    setConfig({ remote: { host: "homeserver", commands: ["^\\./check\\.sh"] }, heavy: { require_slot: ["check"] } })
    const got = await slot(["--", "bash", "-euo", "pipefail", "-c", "./check.sh"])
    assert.equal(got.code, 0, got.stderr)
    assert.doesNotMatch(got.stderr, /설정의 remote 가 바뀌었다/)
    assert.equal(got.started.sent.length, 1)
    assert.equal(got.started.local(), undefined)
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
    assert.deepEqual(
      records().map((row) => [row.result, row.reason]),
      [["stopped", "신호 SIGTERM"]],
    )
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
    const other = new Queue(hostQueue, 2, { pid: 999_101, alive: () => true, mode: "remote", lock: mem.lock })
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
    assert.deepEqual(judge(75, false, null), { kind: "unavailable", reason: "원격 메모리가 모자라 받지 않았다" })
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
