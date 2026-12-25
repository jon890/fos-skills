// 메인 멈춤 알림은 주입한 Orca 목록, 메인, 시각, 받는 곳으로 본다. 루프와 알림 프로세스는 띄우지 않는다.
// 목록의 칸과 값은 2026-12-25 에 테스트용 Claude 터미널에서 `orca worktree ps --json`(Orca 1.4.321)으로 받은 것을 줄였다.
import assert from "node:assert/strict"
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { afterEach, test } from "node:test"
import { LockTimeout } from "../../../../../modules/file-lock.ts"
import type { MainResult } from "../../lib/coordinator/main-coordinator.ts"
import { run, withRun } from "../../lib/proc.ts"
import type { RunResult } from "../../lib/proc.ts"
import { parseMainStuck, type MainStuck } from "./main-stuck.schema.ts"
import {
  CLAIM_WAIT_MS,
  findMainWithin,
  LIMIT_MS,
  notifyTargets,
  readWaits,
  retryMs,
  SETTLE_WAIT_MS,
  stuckText,
  UNSURE_MAX,
  waitsOf,
  watchMainStuck,
  type MainStuckDeps,
  type Wait,
} from "./main-stuck.ts"

const MIN = 60_000
const T0 = Date.parse("2026-12-24T15:50:00Z")
const MAIN = "term_main"
const SECRET = "curl -H token-value"

type Program = { state: string; kind?: string; message?: string } | null
const agent = (address: string, state: string, toolName: string | null, program: Program, stateStartedAt = T0) => ({
  address,
  state,
  toolName,
  toolInput: SECRET,
  programStatus: program,
  stateStartedAt,
  updatedAt: T0 + 99 * MIN,
})
const ps = (...agents: unknown[]) => ({ worktrees: [{ repo: "shop", path: "/work/shop", agents }], truncated: false })

const permission = (since = T0) => agent(MAIN, "waiting", "Bash", { state: "blocked", kind: "permission", message: `approve Bash: ${SECRET}` }, since)
const question = (since = T0) => agent(MAIN, "waiting", "AskUserQuestion", { state: "blocked", kind: "question", message: "answer: 어느 쪽으로 할까요?" }, since)
const longCommand = agent(MAIN, "working", "Bash", { state: "working", message: "Sleeping" })
// 질문 화면을 Esc 로 닫은 뒤. state 는 waiting 으로 남지만 programStatus 는 idle 이다
const dismissed = agent(MAIN, "waiting", "AskUserQuestion", { state: "idle" })

function scene(over: Partial<MainStuckDeps> = {}) {
  const sent: { to: string; text: string }[] = []
  const attempts: string[] = []
  const lines: string[] = []
  const world = { screen: ps(permission()) as unknown, now: T0 + 5 * MIN, record: { stuck: {} } as MainStuck, down: new Map<string, boolean>(), mains: 0, locked: false }
  const target = (id: string) => ({
    id,
    send: (wait: Wait, repo: string) => {
      assert.equal(world.locked, false, "잠금을 잡은 채 보내지 않는다")
      attempts.push(id)
      const unsure = world.down.get(id)
      if (unsure !== undefined) return { ok: false as const, unsure, error: "연결하지 못했다" }
      sent.push({ to: id, text: stuckText(wait, repo) })
      return { ok: true as const }
    },
  })
  const deps: MainStuckDeps = {
    repo: "/work/shop",
    nowMs: () => world.now,
    limits: LIMIT_MS,
    readWaits: () => waitsOf(world.screen),
    findMain: (): MainResult => {
      world.mains += 1
      return { kind: "main", run: "run_1", terminal: MAIN, alive: ["run_1"] }
    },
    targets: () => [target("local"), target("office")],
    read: () => structuredClone(world.record),
    write: (next) => {
      world.record = structuredClone(next)
    },
    lock: (work) => {
      world.locked = true
      try {
        return work()
      } finally {
        world.locked = false
      }
    },
    log: (line) => lines.push(line),
    ...over,
  }
  return { world, sent, attempts, lines, tick: () => watchMainStuck(deps) }
}

test("허락 화면에서 5분이 지나면 이 컴퓨터와 상대 컴퓨터에 한 번씩 알린다", () => {
  const { world, sent, tick } = scene()
  world.now = T0 + 5 * MIN - 1
  tick()
  assert.deepEqual(sent, [])
  world.now = T0 + 5 * MIN
  tick()
  world.now = T0 + 300 * MIN
  tick()
  const text = "shop 저장소의 메인 세션이 2026-12-25 00:50(KST)부터 실행 허락 화면에서 멈춰 있다. Orca 에서 그 세션을 열고 허락(Yes)이나 거절(No)을 누른다."
  assert.deepEqual(sent, [
    { to: "local", text },
    { to: "office", text },
  ])
})

test("긴 명령을 돌리는 중이면 몇 시간이 지나도 알리지 않는다", () => {
  const { world, sent, tick } = scene()
  world.screen = ps(longCommand)
  world.now = T0 + 600 * MIN
  tick()
  assert.deepEqual(sent, [])
  assert.equal(world.mains, 0, "멈춘 세션이 없으면 메인을 찾는 조회도 하지 않는다")
})

test("질문 화면에서 5분이 지나면 답을 고르라고 한 번씩 알린다", () => {
  const { world, sent, tick } = scene()
  world.screen = ps(question())
  world.now = T0 + 5 * MIN - 1
  tick()
  assert.deepEqual(sent, [])
  world.now = T0 + 5 * MIN
  tick()
  world.now = T0 + 300 * MIN
  tick()
  const text = "shop 저장소의 메인 세션이 2026-12-25 00:50(KST)부터 질문 화면에서 멈춰 있다. Orca 에서 그 세션을 열고 답을 고른다."
  assert.deepEqual(sent, [
    { to: "local", text },
    { to: "office", text },
  ])
})

test("질문에 답한 뒤 새 질문에서 또 5분 멈추면 다시 한 번씩 알린다", () => {
  const { world, sent, tick } = scene()
  world.screen = ps(question())
  tick()
  assert.equal(sent.length, 2)
  world.screen = ps(longCommand)
  world.now = T0 + 6 * MIN
  tick()
  world.screen = ps(question(T0 + 20 * MIN))
  world.now = T0 + 25 * MIN - 1
  tick()
  assert.equal(sent.length, 2)
  world.now = T0 + 25 * MIN
  tick()
  world.now = T0 + 300 * MIN
  tick()
  assert.deepEqual(
    sent.map((row) => row.to),
    ["local", "office", "local", "office"],
  )
})

test("질문 화면을 Esc 로 닫은 뒤 상태가 waiting 으로 남아도 멈춤으로 보지 않는다", () => {
  const { world, sent, tick } = scene()
  world.screen = ps(dismissed)
  world.now = T0 + 60 * MIN
  tick()
  assert.deepEqual(sent, [])
})

test("풀리면 기록을 지우고, 다시 멈추면 다시 알린다", () => {
  const { world, sent, tick } = scene()
  tick()
  assert.equal(sent.length, 2)
  world.screen = ps(longCommand)
  tick()
  assert.deepEqual(world.record, { stuck: {} })
  world.screen = ps(permission(T0 + 20 * MIN))
  world.now = T0 + 24 * MIN
  tick()
  assert.equal(sent.length, 2)
  world.now = T0 + 25 * MIN
  tick()
  assert.equal(sent.length, 4)
})

test("틱 사이에 풀렸다가 다시 멈춰 화면이 같아 보여도 새 멈춤으로 알린다", () => {
  const { world, sent, tick } = scene()
  tick()
  world.screen = ps(permission(T0 + 6 * MIN))
  world.now = T0 + 11 * MIN
  tick()
  assert.equal(sent.length, 4)
})

test("상대 컴퓨터가 거절하면 10분 뒤에 그곳에만 다시 보내고, 간격을 한 시간까지 늘린다", () => {
  const { world, sent, attempts, lines, tick } = scene()
  world.down.set("office", false)
  const start = world.now
  tick()
  assert.deepEqual(world.record.stuck[MAIN].told, ["local"])
  assert.deepEqual(lines, [`MAIN-STUCK-SENT ${MAIN} local`, "MAIN-STUCK-FAIL office 연결하지 못했다"])
  world.now = start + 10 * MIN - 1
  tick()
  assert.deepEqual(attempts, ["local", "office"])
  world.down.clear()
  world.now = start + 10 * MIN
  tick()
  tick()
  assert.deepEqual(
    sent.map((row) => row.to),
    ["local", "office"],
  )
  assert.deepEqual(
    [1, 2, 3, 4, 9].map((count) => retryMs(count) / MIN),
    [10, 20, 40, 60, 60],
  )
})

test("상대가 받았는지 알 수 없으면 정한 횟수까지만 다시 보낸다", () => {
  const { world, attempts, tick } = scene()
  world.down.set("office", true)
  for (let hour = 1; hour <= 10; hour++) {
    world.now = T0 + hour * 60 * MIN
    tick()
  }
  assert.equal(attempts.filter((id) => id === "office").length, UNSURE_MAX)
  assert.deepEqual(world.record.stuck[MAIN], { since: T0, told: ["local", "office"], tried: {} })
})

test("보낸 결과를 적는 잠금을 못 잡아도 나머지 곳에 모두 보내고, 다음 틱에 되풀이하지 않는다", () => {
  const waits: number[] = []
  const made = scene({
    lock: (work, waitMs) => {
      waits.push(waitMs)
      if (waitMs === SETTLE_WAIT_MS) throw new LockTimeout("잠금을 잡지 못했다")
      return work()
    },
  })
  const start = made.world.now
  made.tick()
  assert.deepEqual(made.attempts, ["local", "office"])
  assert.equal(made.lines.at(-1), `MAIN-STUCK-UNSAVED ${MAIN} 잠금을 잡지 못했다`)
  assert.deepEqual(waits, [CLAIM_WAIT_MS, SETTLE_WAIT_MS], "받는 곳이 둘이어도 결과를 적는 잠금은 한 번만 기다린다")
  made.world.now = start + 5 * MIN
  made.tick()
  assert.deepEqual(made.attempts, ["local", "office"])
})

test("결과를 적을 때는 다른 루프가 잠금 안에서 목록을 읽는 한도보다 오래 기다린다", () => {
  const listLimit = 10_000
  assert.ok(SETTLE_WAIT_MS > listLimit)
  assert.ok(CLAIM_WAIT_MS < listLimit)
})

test("거절은 횟수와 관계없이 계속 다시 보낸다", () => {
  const { world, attempts, tick } = scene()
  world.down.set("office", false)
  for (let hour = 1; hour <= 10; hour++) {
    world.now = T0 + hour * 60 * MIN
    tick()
  }
  assert.equal(attempts.filter((id) => id === "office").length, 10)
})

test("한 루프가 보내는 중에 다른 루프의 틱이 돌아도 같은 곳에 다시 보내지 않는다", () => {
  const first = scene()
  const local = { id: "local", send: () => ({ ok: true as const }) }
  let other = 0
  const slow = {
    id: "local",
    send: () => {
      const second = scene({ read: () => structuredClone(first.world.record), targets: () => [{ ...local, send: () => ((other += 1), { ok: true as const }) }] })
      second.tick()
      return { ok: true as const }
    },
  }
  const made = scene({ read: () => structuredClone(first.world.record), write: (next) => void (first.world.record = structuredClone(next)), targets: () => [slow] })
  made.tick()
  assert.equal(other, 0)
  assert.deepEqual(first.world.record.stuck[MAIN].told, ["local"])
})

test("메인이 아닌 세션이 허락 화면에 멈춘 것은 알리지 않는다", () => {
  const { world, sent, tick } = scene()
  world.screen = ps(agent("term_other", "waiting", "Bash", { state: "blocked", kind: "permission" }), longCommand)
  tick()
  assert.equal(world.mains, 1)
  assert.deepEqual(sent, [])
})

test("잠금을 기다리는 사이 다른 루프가 알린 새 멈춤은 지우지도 다시 알리지도 않는다", () => {
  const made = scene({
    lock: (work) => {
      made.world.screen = ps(permission(T0 + 10 * MIN))
      made.world.record = { stuck: { [MAIN]: { since: T0 + 10 * MIN, told: ["local", "office"], tried: {} } } }
      return work()
    },
  })
  made.world.now = T0 + 16 * MIN
  made.tick()
  assert.deepEqual(made.sent, [])
  assert.deepEqual(made.world.record.stuck[MAIN].told, ["local", "office"])
})

test("Orca 목록이나 메인을 읽지 못하면 기록을 그대로 두고 이유만 로그에 남긴다", () => {
  const failed = scene({ readWaits: () => "orca 가\n끝났다" })
  failed.world.record = { stuck: { [MAIN]: { since: T0, told: ["local"], tried: {} } } }
  failed.tick()
  assert.deepEqual(failed.lines, ["MAIN-STUCK-SKIP orca 가 끝났다"])
  assert.deepEqual(failed.world.record.stuck[MAIN].told, ["local"])
  const unknown = scene({ findMain: () => ({ kind: "unknown", error: `orca terminal list 가 종료 코드 1 로 끝났다: ${SECRET}` }) })
  unknown.tick()
  assert.deepEqual(unknown.lines, ["MAIN-STUCK-SKIP 메인 세션을 찾지 못했다(종료 코드 1)"])
  const slow = scene({ findMain: () => ({ kind: "unknown", error: "시간 초과" }) })
  slow.tick()
  assert.deepEqual(slow.lines, ["MAIN-STUCK-SKIP 메인 세션을 찾지 못했다(시간 초과)"])
  assert.deepEqual(unknown.sent, [])
})

test("알릴 곳이 하나도 없으면 로그에 남긴다", () => {
  const { lines, tick } = scene({ targets: () => [] })
  tick()
  assert.deepEqual(lines, [`MAIN-STUCK-NOWHERE ${MAIN}`])
})

test("목록 조회가 실패하면 Orca 가 낸 글은 버리고 종료 코드만 로그 이유로 쓴다", () => {
  const failed = (done: Partial<RunResult>) =>
    withRun(
      () => ({ code: 1, stdout: "", stderr: "", timedOut: false, ...done }),
      () => readWaits(),
    )
  assert.equal(failed({ stdout: SECRET, stderr: SECRET }), "Orca 세션 목록을 읽지 못했다(종료 코드 1)")
  assert.equal(failed({ code: 0, stdout: `{"ok":true,"result":${SECRET}` }), "Orca 세션 목록을 읽지 못했다")
  assert.equal(failed({ code: 0, stdout: JSON.stringify({ ok: false, error: { code: "x", message: SECRET } }) }), "Orca 세션 목록을 읽지 못했다")
})

test("메인을 찾는 조회들은 한도 하나를 나눠 쓰고, 넘기면 이 틱의 판정을 그만둔다", () => {
  const limits: (number | undefined)[] = []
  const result = withRun(
    (_argv, opts) => {
      limits.push(opts?.timeoutMs)
      return { code: 0, stdout: "", stderr: "", timedOut: false }
    },
    () =>
      findMainWithin(() => {
        run(["orca", "first"])
        const until = performance.now() + 60
        while (performance.now() < until);
        run(["orca", "second"])
        return { kind: "none", stale: [] }
      }, 50),
  )
  assert.deepEqual(result, { kind: "unknown", error: "시간 초과" })
  assert.equal(limits.length, 1, "한도를 넘기면 다음 조회를 띄우지 않는다")
  assert.ok(limits[0] !== undefined && limits[0] <= 50)
})

test("메인이 아닌 세션만 오래 기다리면 기록 파일을 잠그지 않고 끝낸다", () => {
  let locks = 0
  const { lines, sent, tick } = scene({
    findMain: () => ({ kind: "main", run: "run_1", terminal: "term_other", alive: ["run_1"] }),
    lock: (work) => {
      locks += 1
      return work()
    },
  })
  tick()
  assert.equal(locks, 0)
  assert.deepEqual([lines, sent], [[], []])
})

test("Orca 목록이 잘렸거나 형식이 다르면 멈춤이 없다고 보지 않고 이유를 낸다", () => {
  assert.equal(typeof waitsOf({ worktrees: [], truncated: true }), "string")
  assert.equal(typeof waitsOf(null), "string")
  assert.deepEqual(waitsOf(ps({ address: MAIN, state: "waiting" }, null)), new Map())
})

test("형식이 다른 기록은 알린 적이 없는 것으로 읽는다", () => {
  assert.deepEqual(parseMainStuck([]), { stuck: {} })
  assert.deepEqual(parseMainStuck({ stuck: { a: { since: "x", told: [] }, b: { since: 1, told: ["local", 3] } } }), { stuck: { b: { since: 1, told: ["local"], tried: {} } } })
})

const roots: string[] = []
afterEach(() => {
  for (const root of roots.splice(0)) rmSync(root, { recursive: true, force: true })
})

test("사람 없는 인스턴스면 이 컴퓨터의 알림을 빼고, macOS 알림과 상대 코디네이터 메시지에 저장소와 시각만 넣고 기다리는 명령은 넣지 않는다", () => {
  const root = mkdtempSync(join(tmpdir(), "main-stuck-"))
  roots.push(root)
  const repo = join(root, "repo")
  mkdirSync(join(repo, ".orch"), { recursive: true })
  const peer = { id: "office", environment: "office-env", coordinator: "term_office" }
  writeFileSync(join(repo, ".orch", "peer-boundary.json"), JSON.stringify({ version: 1, peers: [peer] }))
  const policy = join(root, "policy.json")
  writeFileSync(
    policy,
    JSON.stringify({ version: 1, role: "personal", owner: "someone", self: { id: "mac-a1", name: "거실 맥" }, peers: [{ id: "office", names: ["office-env"], addresses: [] }], repos: [] }),
  )
  const before = { policy: process.env.ORCH_MULTI_MAC_POLICY, dir: process.env.ORCH_DIR, machine: process.env.ORCH_MACHINE_CONFIG }
  process.env.ORCH_MULTI_MAC_POLICY = policy
  process.env.ORCH_DIR = join(repo, ".orch")
  // 테스트를 돌리는 컴퓨터의 설정을 읽지 않는다
  const machine = join(root, "machine.json")
  process.env.ORCH_MACHINE_CONFIG = machine
  writeFileSync(machine, "{}")
  const calls: string[][] = []
  const answer = (argv: string[]): RunResult => {
    calls.push(argv)
    return { code: 0, stdout: argv[0] === "osascript" ? "" : JSON.stringify({ ok: true, result: { message: { id: "msg_1" } } }), stderr: "", timedOut: false }
  }
  try {
    const wait = (waitsOf(ps(permission())) as Map<string, Wait>).get(MAIN)!
    withRun(answer, () => {
      const targets = notifyTargets(repo, "darwin")
      assert.deepEqual(
        targets.map((target) => target.id),
        ["local", "office"],
      )
      for (const target of targets) assert.equal(target.send(wait, "shop").ok, true)
      const failures: [Partial<RunResult>, boolean, string][] = [
        [{ code: 126, stderr: "orch 두 맥 경계: 허용 저장소가 아니다\n" }, false, "두 맥 경계의 거부는 보내지 않은 것이다"],
        [{ code: 127, stderr: "orch 두 맥 경계: PATH 에서 래퍼가 아닌 진짜 orca 를 찾지 못했다\n" }, false, "orca 가 없으면 보내지 않은 것이다"],
        [{ code: 1, stdout: JSON.stringify({ ok: false, error: { code: "denied" } }) }, false, "거절 답을 받으면 보내지 않은 것이다"],
        [{ code: 127, stderr: "node: not found" }, true, "실행한 orca 가 스스로 낸 127 은 알 수 없다"],
        [{ code: 124, timedOut: true }, true, "시간 초과는 알 수 없다"],
      ]
      for (const [done, unsure, why] of failures) {
        const sent = withRun(
          () => ({ code: 0, stdout: "", stderr: "", timedOut: false, ...done }),
          () => targets[1].send(wait, "shop"),
        )
        assert.equal(!sent.ok && sent.unsure, unsure, why)
      }
      assert.deepEqual(
        notifyTargets(repo, "linux").map((target) => target.id),
        ["office"],
      )
      writeFileSync(machine, JSON.stringify({ machine: { unattended: true } }))
      assert.deepEqual(
        notifyTargets(repo, "darwin").map((target) => target.id),
        ["office"],
      )
    })
  } finally {
    if (before.policy === undefined) delete process.env.ORCH_MULTI_MAC_POLICY
    else process.env.ORCH_MULTI_MAC_POLICY = before.policy
    if (before.dir === undefined) delete process.env.ORCH_DIR
    else process.env.ORCH_DIR = before.dir
    if (before.machine === undefined) delete process.env.ORCH_MACHINE_CONFIG
    else process.env.ORCH_MACHINE_CONFIG = before.machine
  }
  const local = calls.find((argv) => argv[0] === "osascript")!
  const remote = calls.find((argv) => argv.includes("--on"))!
  assert.equal(local.at(-1), "orch: shop 메인 세션이 멈췄다")
  assert.deepEqual(remote.slice(remote.indexOf("--on"), remote.indexOf("--subject")), ["--on", "office-env", "--to", "term_office"])
  assert.equal(remote[remote.indexOf("--subject") + 1], "MAIN-STUCK 거실 맥 shop")
  assert.ok(!remote.join(" ").includes("mac-a1"), "받은 사람이 모르는 컴퓨터 id 를 쓰지 않는다")
  assert.match(remote[remote.indexOf("--body") + 1], /^거실 맥 컴퓨터의 shop 저장소의 메인 세션이 2026-12-25 00:50\(KST\)부터 .*다음: .*사용자에게 바로 전한다/)
  assert.ok(!JSON.stringify(calls).includes(SECRET))
})
