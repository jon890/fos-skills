// 메인 멈춤 알림은 주입한 Orca 목록, 메인, 시각, 받는 곳으로 본다. 루프와 알림 프로세스는 띄우지 않는다.
// 목록의 칸과 값은 2026-12-25 에 테스트용 Claude 터미널에서 `orca worktree ps --json`(Orca 1.4.321)으로 받은 것을 줄였다.
import assert from "node:assert/strict"
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { afterEach, test } from "node:test"
import type { MainResult } from "../../lib/coordinator/main-coordinator.ts"
import { withRun } from "../../lib/proc.ts"
import type { RunResult } from "../../lib/proc.ts"
import { parseMainStuck, type MainStuck } from "./main-stuck.schema.ts"
import { LIMIT_MS, notifyTargets, stuckText, waitsOf, watchMainStuck, type MainStuckDeps, type Wait } from "./main-stuck.ts"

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
const question = agent(MAIN, "waiting", "AskUserQuestion", { state: "blocked", kind: "question", message: "answer: 어느 쪽으로 할까요?" })
const longCommand = agent(MAIN, "working", "Bash", { state: "working", message: "Sleeping" })
// 질문 화면을 Esc 로 닫은 뒤. state 는 waiting 으로 남지만 programStatus 는 idle 이다
const dismissed = agent(MAIN, "waiting", "AskUserQuestion", { state: "idle" })

function scene(over: Partial<MainStuckDeps> = {}) {
  const sent: { to: string; text: string }[] = []
  const lines: string[] = []
  const world = { screen: ps(permission()) as unknown, now: T0 + 5 * MIN, record: { stuck: {} } as MainStuck, down: new Set<string>(), mains: 0 }
  const target = (id: string) => ({
    id,
    send: (wait: Wait, repo: string) => {
      if (world.down.has(id)) return { ok: false as const, error: "연결하지 못했다" }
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
    lock: (work) => work(),
    log: (line) => lines.push(line),
    ...over,
  }
  return { world, sent, lines, tick: () => watchMainStuck(deps) }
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

test("사용자의 답을 기다리는 질문 화면은 기준 시간이 없으면 알리지 않는다", () => {
  const { world, sent, tick } = scene()
  world.screen = ps(question)
  world.now = T0 + 600 * MIN
  tick()
  assert.equal(LIMIT_MS.question, null)
  assert.deepEqual(sent, [])
})

test("질문 화면에 기준 시간을 주면 그 시간 뒤에 답을 고르라고 알린다", () => {
  const { world, sent, tick } = scene({ limits: { permission: 5 * MIN, question: 30 * MIN } })
  world.screen = ps(question)
  world.now = T0 + 29 * MIN
  tick()
  assert.deepEqual(sent, [])
  world.now = T0 + 30 * MIN
  tick()
  assert.match(sent[0].text, /질문 화면에서 멈춰 있다.*답을 고른다/)
})

test("질문 화면을 Esc 로 닫은 뒤 상태가 waiting 으로 남아도 멈춤으로 보지 않는다", () => {
  const { world, sent, tick } = scene({ limits: { permission: 5 * MIN, question: 5 * MIN } })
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

test("상대 컴퓨터에 보내지 못하면 다음 틱에 그곳에만 다시 보낸다", () => {
  const { world, sent, lines, tick } = scene()
  world.down.add("office")
  tick()
  assert.deepEqual(world.record.stuck[MAIN].told, ["local"])
  assert.deepEqual(lines, [`MAIN-STUCK-SENT ${MAIN} local`, "MAIN-STUCK-FAIL office 연결하지 못했다"])
  world.down.clear()
  tick()
  assert.deepEqual(
    sent.map((row) => row.to),
    ["local", "office"],
  )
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
      made.world.record = { stuck: { [MAIN]: { since: T0 + 10 * MIN, told: ["local", "office"] } } }
      work()
    },
  })
  made.world.now = T0 + 16 * MIN
  made.tick()
  assert.deepEqual(made.sent, [])
  assert.deepEqual(made.world.record.stuck[MAIN].told, ["local", "office"])
})

test("Orca 목록이나 메인을 읽지 못하면 기록을 그대로 두고 이유만 로그에 남긴다", () => {
  const failed = scene({ readWaits: () => "orca 가\n끝났다" })
  failed.world.record = { stuck: { [MAIN]: { since: T0, told: ["local"] } } }
  failed.tick()
  assert.deepEqual(failed.lines, ["MAIN-STUCK-SKIP orca 가 끝났다"])
  assert.deepEqual(failed.world.record.stuck[MAIN].told, ["local"])
  const unknown = scene({ findMain: () => ({ kind: "unknown", error: "run-list 실패" }) })
  unknown.tick()
  assert.deepEqual(unknown.lines, ["MAIN-STUCK-SKIP run-list 실패"])
  assert.deepEqual(unknown.sent, [])
})

test("알릴 곳이 하나도 없으면 로그에 남긴다", () => {
  const { lines, tick } = scene({ targets: () => [] })
  tick()
  assert.deepEqual(lines, [`MAIN-STUCK-NOWHERE ${MAIN}`])
})

test("Orca 목록이 잘렸거나 형식이 다르면 멈춤이 없다고 보지 않고 이유를 낸다", () => {
  assert.equal(typeof waitsOf({ worktrees: [], truncated: true }), "string")
  assert.equal(typeof waitsOf(null), "string")
  assert.deepEqual(waitsOf(ps({ address: MAIN, state: "waiting" }, null)), new Map())
})

test("형식이 다른 기록은 알린 적이 없는 것으로 읽는다", () => {
  assert.deepEqual(parseMainStuck([]), { stuck: {} })
  assert.deepEqual(parseMainStuck({ stuck: { a: { since: "x", told: [] }, b: { since: 1, told: ["local", 3] } } }), { stuck: { b: { since: 1, told: ["local"] } } })
})

const roots: string[] = []
afterEach(() => {
  for (const root of roots.splice(0)) rmSync(root, { recursive: true, force: true })
})

test("macOS 알림과 상대 코디네이터 메시지에 저장소와 시각만 넣고 기다리는 명령은 넣지 않는다", () => {
  const root = mkdtempSync(join(tmpdir(), "main-stuck-"))
  roots.push(root)
  const repo = join(root, "repo")
  mkdirSync(join(repo, ".orch"), { recursive: true })
  const peer = { id: "office", environment: "office-env", coordinator: "term_office" }
  writeFileSync(join(repo, ".orch", "peer-boundary.json"), JSON.stringify({ version: 1, peers: [peer] }))
  const policy = join(root, "policy.json")
  writeFileSync(
    policy,
    JSON.stringify({ version: 1, role: "personal", owner: "someone", self: { id: "home", name: "home" }, peers: [{ id: "office", names: ["office-env"], addresses: [] }], repos: [] }),
  )
  const before = { policy: process.env.ORCH_MULTI_MAC_POLICY, dir: process.env.ORCH_DIR }
  process.env.ORCH_MULTI_MAC_POLICY = policy
  process.env.ORCH_DIR = join(repo, ".orch")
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
      assert.deepEqual(
        notifyTargets(repo, "linux").map((target) => target.id),
        ["office"],
      )
    })
  } finally {
    if (before.policy === undefined) delete process.env.ORCH_MULTI_MAC_POLICY
    else process.env.ORCH_MULTI_MAC_POLICY = before.policy
    if (before.dir === undefined) delete process.env.ORCH_DIR
    else process.env.ORCH_DIR = before.dir
  }
  const local = calls.find((argv) => argv[0] === "osascript")!
  const remote = calls.find((argv) => argv.includes("--on"))!
  assert.equal(local.at(-1), "orch: shop 메인 세션이 멈췄다")
  assert.deepEqual(remote.slice(remote.indexOf("--on"), remote.indexOf("--subject")), ["--on", "office-env", "--to", "term_office"])
  assert.match(remote[remote.indexOf("--body") + 1], /^home 컴퓨터의 shop 저장소의 메인 세션이 2026-12-25 00:50\(KST\)부터 .*다음: .*사용자에게 바로 전한다/)
  assert.ok(!JSON.stringify(calls).includes(SECRET))
})
