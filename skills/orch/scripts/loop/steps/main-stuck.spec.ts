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
import { CODEX_APPROVAL } from "../../../tests/fixtures/worker-screens.ts"
import {
  CLAIM_WAIT_MS,
  findMainWithin,
  lookAt,
  notifyTargets,
  readLastOutputAt,
  readWaits,
  retryMs,
  SETTLE_WAIT_MS,
  stuckText,
  UNSURE_MAX,
  waitsOf,
  watchMainStuck,
  type Look,
  type MainStuckDeps,
  type Notice,
  type Wait,
} from "./main-stuck.ts"

const MIN = 60_000
const T0 = Date.parse("2026-12-24T15:50:00Z")
const MAIN = "term_main"
const SECRET = "curl -H token-value"

type Program = { state: string; kind?: string; message?: string; observedAt?: number } | null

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

// 하위 에이전트의 허락 창이 열려 있고 메인은 다른 명령을 돌린다. 창이 열린 때는 programStatus 의 observedAt 에만 남고, 에이전트 줄의 시각은 계속 새로 잡힌다(2026-12-28 관찰)
const underAgent = (openedAt: number, startedAt: number) =>
  agent(MAIN, "working", "Bash", { state: "blocked", kind: "permission", message: `approve Bash: ${SECRET}`, observedAt: openedAt }, startedAt)

const longCommand = agent(MAIN, "working", "Bash", { state: "working", message: "Sleeping" })
// 질문 화면을 Esc 로 닫은 뒤. state 는 waiting 으로 남지만 programStatus 는 idle 이다
const dismissed = agent(MAIN, "waiting", "AskUserQuestion", { state: "idle" })

function scene(over: Partial<MainStuckDeps> = {}) {
  const sent: { to: string; text: string }[] = []
  const attempts: string[] = []
  const lines: string[] = []
  const world = {
    screen: ps(permission()) as unknown,
    now: T0 + 5 * MIN,
    record: { stuck: {} } as MainStuck,
    down: new Map<string, boolean>(),
    mains: 0,
    locked: false,
    look: { choice: true } as Look,
    looks: 0,
    output: null as number | null,
  }
  const target = (id: string) => ({
    id,
    send: (wait: Wait, repo: string, notice: Notice) => {
      assert.equal(world.locked, false, "잠금을 잡은 채 보내지 않는다")
      attempts.push(id)
      const unsure = world.down.get(id)
      if (unsure !== undefined) return { ok: false as const, unsure, error: "연결하지 못했다" }
      sent.push({ to: id, text: stuckText(wait, repo, notice) })
      return { ok: true as const }
    },
  })
  const deps: MainStuckDeps = {
    repo: "/work/shop",
    nowMs: () => world.now,
    readWaits: () => waitsOf(world.screen),
    findMain: (): MainResult => {
      world.mains += 1
      return { kind: "main", run: "run_1", terminal: MAIN, alive: ["run_1"] }
    },
    targets: () => [target("local"), target("office")],
    look: (terminal) => {
      assert.equal(terminal, MAIN)
      assert.equal(world.locked, false, "잠금을 잡은 채 화면을 읽지 않는다")
      world.looks += 1
      return world.look
    },
    lastOutputAt: () => world.output,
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

test("화면에 창이 없으면 멈췄다고 알리지 않고, 상태와 시각만 로그에 남긴다", () => {
  const { world, sent, lines, tick } = scene()
  world.look = { choice: false }
  world.output = T0 + 5 * MIN - 2_000
  tick()
  assert.deepEqual(sent, [])
  assert.deepEqual(world.record, { stuck: {} })
  assert.deepEqual(lines, ["MAIN-STUCK-SKIP 화면에 고르는 창이 없다: 종류 permission, 시작 뒤 300초, observedAt 뒤 모름, 마지막 출력 뒤 2초"])
  world.screen = ps(underAgent(T0, T0 + 4 * MIN))
  world.output = null
  tick()
  assert.match(lines[1], /시작 뒤 60초, observedAt 뒤 300초, 마지막 출력 뒤 모름$/)
  assert.ok(!lines.join().includes(SECRET))
})

test("창이 없던 세션에 같은 시작 시각으로 창이 뜨면 그때 멈췄다고 한 번 알린다", () => {
  const { world, sent, tick } = scene()
  world.look = { choice: false }
  tick()
  world.look = { choice: true }
  tick()
  tick()
  assert.equal(sent.length, 2)
  assert.match(sent[0].text, /실행 허락 화면에서 멈춰 있다/)
})

test("창이 없고 출력도 30분 없으면 조용하다고 한 번만 알리고, 뒤에 창이 뜨면 멈췄다고 다시 알린다", () => {
  const { world, sent, lines, tick } = scene()
  world.look = { choice: false }
  world.output = T0
  world.now = T0 + 30 * MIN - 1
  tick()
  assert.deepEqual(sent, [])
  world.now = T0 + 30 * MIN
  tick()
  const text =
    "shop 저장소의 메인 세션이 30분 넘게 조용하다. 2026-12-25 00:50(KST)부터 실행 허락을 기다리는 상태로 나오지만 화면에는 고르는 창이 없어 멈췄는지 확인하지 못했다. 급하지 않으니 깨어 있을 때 Orca 에서 그 세션을 열어 본다."
  assert.deepEqual(sent, [
    { to: "local", text },
    { to: "office", text },
  ])
  assert.deepEqual(lines.slice(-2), [`MAIN-STUCK-SENT ${MAIN} quiet:local`, `MAIN-STUCK-SENT ${MAIN} quiet:office`])
  world.now = T0 + 600 * MIN
  tick()
  assert.equal(sent.length, 2)
  world.look = { choice: true }
  tick()
  tick()
  assert.equal(sent.length, 4)
  assert.match(sent[2].text, /멈춰 있다/)
})

test("조용하다고 알린 뒤에는 화면을 읽지 못해도 급한 알림을 보내지 않고, 창을 보면 알린다", () => {
  const { world, sent, tick } = scene()
  world.look = { choice: false }
  world.output = T0
  world.now = T0 + 30 * MIN
  tick()
  world.look = { error: "화면을 읽지 못했다" }
  tick()
  assert.equal(sent.length, 2)
  world.look = { choice: true }
  tick()
  assert.equal(sent.length, 4)
  assert.match(sent[2].text, /멈춰 있다/)
})

test("조용하다는 알림을 보내지 못했거나 갔는지 모르면, 화면을 읽지 못하는 동안에도 급한 알림 대신 그것을 다시 보낸다", () => {
  for (const unsure of [false, true]) {
    const { world, sent, attempts, tick } = scene()
    world.down.set("office", unsure)
    world.look = { choice: false }
    world.output = T0
    world.now = T0 + 30 * MIN
    tick()
    world.down.clear()
    world.look = { error: "화면을 읽지 못했다" }
    world.now += 9 * MIN
    tick()
    assert.deepEqual(attempts, ["local", "office"], "다시 보내는 간격을 지킨다")
    for (const minute of [1, 60]) {
      world.now += minute * MIN
      tick()
    }
    world.look = { choice: true }
    tick()
    assert.deepEqual(
      sent.map(({ to, text }) => [to, /멈춰 있다/.test(text)]),
      [
        ["local", false],
        ["office", false],
        ["local", true],
        ["office", true],
      ],
    )
    assert.match(sent[1].text, /조용하다/)
  }
})

test("화면을 읽지 못하는 동안, 조용하다는 알림이 가지 않은 곳에는 여전히 조용하면 그것을, 아니면 확인하지 못했다고 알린다", () => {
  // local 에는 조용하다고 알렸고, office 에는 확인하지 못했다는 알림이 거절됐다
  const mixed = scene()
  mixed.world.record = { stuck: { [MAIN]: { since: T0, told: ["quiet:local"], tried: { office: { at: T0 + 60 * MIN, count: 1, unsure: 0 } } } } }
  mixed.world.look = { error: "화면을 읽지 못했다" }
  mixed.world.output = T0
  mixed.world.now = T0 + 61 * MIN
  mixed.tick()
  assert.deepEqual(mixed.sent, [])
  mixed.world.now = T0 + 70 * MIN
  mixed.tick()
  assert.deepEqual(
    mixed.sent.map(({ to, text }) => [to, /확인하지 못했다\. Orca/.test(text)]),
    [["office", true]],
  )
  // office 에 보낸 조용하다는 알림이 거절됐다
  for (const [output, text] of [
    [T0 + 60 * MIN, /화면을 확인하지 못했다/],
    [T0, /30분 넘게 조용하다/],
    [null, /화면을 확인하지 못했다/],
  ] as const) {
    const made = scene()
    made.world.record = { stuck: { [MAIN]: { since: T0, told: ["quiet:local"], tried: { "quiet:office": { at: T0 + 30 * MIN, count: 1, unsure: 0 } } } } }
    made.world.look = { error: "화면을 읽지 못했다" }
    made.world.output = output
    made.world.now = T0 + 40 * MIN - 1
    made.tick()
    assert.deepEqual(made.sent, [], "다시 보내는 간격을 지킨다")
    for (const minute of [61, 62, 200]) {
      made.world.now = T0 + minute * MIN
      made.tick()
    }
    assert.deepEqual(
      made.sent.map(({ to }) => to),
      ["office"],
    )
    assert.match(made.sent[0].text, text)
  }
})

test("다른 루프가 확인하지 못했다고 보내는 중인 곳에 조용하다고 또 보내지 않는다", () => {
  const shared = { record: { stuck: { [MAIN]: { since: T0, told: ["quiet:local"], tried: { "quiet:office": { at: T0 + 30 * MIN, count: 1, unsure: 0 } } } } } as MainStuck }
  const store = { read: () => structuredClone(shared.record), write: (next: MainStuck) => void (shared.record = structuredClone(next)) }
  const unread = { error: "화면을 읽지 못했다" }
  // 이 루프는 기록을 읽고 조용하다는 알림을 골랐다. 잠금을 잡기 전에 다른 루프가 보내기 시작한다
  const made = scene({
    ...store,
    look: () => unread,
    lastOutputAt: () => {
      shared.record.stuck[MAIN].tried.office = { at: T0 + 61 * MIN, count: 1, unsure: 0 }
      return T0
    },
  })
  made.world.now = T0 + 61 * MIN
  made.tick()
  assert.deepEqual(made.attempts, [])
})

test("마지막 출력 시각을 모르면 조용하다고 알리지 않는다", () => {
  const { world, sent, tick } = scene()
  world.look = { choice: false }
  world.now = T0 + 600 * MIN
  tick()
  assert.deepEqual(sent, [])
})

test("이미 멈췄다고 알린 곳에는 창이 사라진 뒤 조용하다고 또 알리지 않는다", () => {
  const { world, sent, tick } = scene()
  world.down.set("office", false)
  tick()
  world.down.clear()
  world.look = { choice: false }
  world.output = T0
  world.now = T0 + 60 * MIN
  tick()
  assert.deepEqual(
    sent.map(({ to, text }) => [to, /조용하다/.test(text)]),
    [
      ["local", false],
      ["office", true],
    ],
  )
})

test("화면을 읽지 못하면 확인하지 못했다고 적어 한 번 알리고 이유를 로그에 남긴다", () => {
  const { world, sent, lines, tick } = scene()
  world.look = { error: "화면을 읽지 못했다(시간 초과)" }
  tick()
  world.look = { choice: true }
  tick()
  const text =
    "shop 저장소의 메인 세션이 2026-12-25 00:50(KST)부터 실행 허락을 기다리는 것으로 보이지만 화면을 확인하지 못했다. Orca 에서 그 세션을 열고, 창이 떠 있으면 허락(Yes)이나 거절(No)을 누른다."
  assert.deepEqual(sent, [
    { to: "local", text },
    { to: "office", text },
  ])
  assert.equal(lines[0], `MAIN-STUCK-UNSEEN ${MAIN} 화면을 읽지 못했다(시간 초과)`)
  const wait = (waitsOf(ps(question())) as Map<string, Wait>).get(MAIN)!
  assert.match(stuckText(wait, "shop", "unseen"), /질문의 답을 기다리는 것으로 보이지만 화면을 확인하지 못했다.*답을 고른다\.$/)
})

test("모두 알린 멈춤과 다시 보낼 때가 아닌 멈춤은 화면을 다시 읽지 않는다", () => {
  const { world, tick } = scene()
  world.down.set("office", false)
  tick()
  tick()
  assert.equal(world.looks, 1)
  world.down.clear()
  world.now += 10 * MIN
  tick()
  world.now += 600 * MIN
  tick()
  assert.equal(world.looks, 2)
})

test("화면을 본 뒤 새로 멈췄으면 그 틱에는 알리지 않고 다음 틱에 화면을 다시 본다", () => {
  let locks = 0
  const made = scene({
    lock: (work) => {
      locks += 1
      if (locks === 1) made.world.screen = ps(permission(T0 + MIN))
      return work()
    },
  })
  made.world.now = T0 + 10 * MIN
  made.tick()
  assert.deepEqual(made.sent, [])
  made.tick()
  assert.equal(made.world.looks, 2)
  assert.equal(made.sent.length, 2)
})

const answered =
  (done: Partial<RunResult>, calls: string[][] = []) =>
  (argv: string[]) => {
    calls.push(argv)
    return { code: 0, stdout: "", stderr: "", timedOut: false, ...done }
  }

const drawn = (screen: string, source = "screen") => ({ stdout: JSON.stringify({ ok: true, result: { terminal: { handle: MAIN, source, tail: screen.split("\n") } } }) })

// 명령과 경로는 꾸민 글이다
const CLAUDE_PERMISSION = `⏺ 예시 명령을 돌린다.
───────────────
 Bash command
   example-tool --sample
   Run the sample

 Do you want to proceed?
 ❯ 1. Yes
   2. No, and tell Claude what to do differently (esc)`
const CLAUDE_QUESTION = `⏺ 확인할 것이 있다.
───────────────
 ☐ 색
 어느 색으로 할까요?
 ❯ 1. 파랑
      예시 설명
   2. 초록
   3. Type something.
 Enter to select · ↑/↓ to navigate · Esc to cancel`
// 하위 에이전트의 창은 화면 아래쪽에 그 에이전트 이름과 함께 뜬다. 위에는 메인의 작업 줄이 있다. 이름을 그리는 자리는 꾸민 것이다
const CLAUDE_AGENT_PERMISSION = `⏺ Bash(example-tool --watch)
  ⎿  Running… (6m 2s)
✳ Thinking… (6m 10s · ↓ 1k tokens)
───────────────
 Bash command · from sample-agent agent
   example-tool --sample

 Do you want to proceed?
 ❯ 1. Yes
   2. No, and tell Claude what to do differently (esc)`
const GROK_PERMISSION = `  example-tool --sample
  A permission rule may apply to this action, so always-approve leaves it to you.
  Yes, proceed
  No, reject`
const CLAUDE_RUNNING = `⏺ Bash(example-tool --watch)
  ⎿  Running… (6m 2s)
✳ Thinking… (6m 10s · ↓ 1k tokens)
───────────────
❯
───────────────
  ⏵⏵ auto mode on`

test("에이전트마다 고르는 창을 알아보고, 명령이 도는 화면에서는 창이 없다고 본다", () => {
  for (const [label, screen, choice] of [
    ["Claude Code 허락", CLAUDE_PERMISSION, true],
    ["Claude Code 질문", CLAUDE_QUESTION, true],
    ["Claude Code 하위 에이전트의 허락", CLAUDE_AGENT_PERMISSION, true],
    ["창 아래에 에이전트 목록이 있다", `${CLAUDE_AGENT_PERMISSION}\n\n  ⏺ main\n  ◯ sample-agent  예시 작업`, true],
    ["에이전트 목록의 기호가 ● 다", `${CLAUDE_AGENT_PERMISSION}\n  ● main\n  ◯ sample-agent`, true],
    ["하위 에이전트를 보고 있다", `${CLAUDE_AGENT_PERMISSION}\n  ◯ main\n  ● sample-agent`, true],
    ["입력란 아래에 에이전트 목록이 있다", `${CLAUDE_RUNNING}\n  ⏺ main\n  ◯ sample-agent`, false],
    ["지나간 창 아래에 main 으로 시작하는 답변이 있다", `${CLAUDE_PERMISSION}\n⏺ main 브랜치를 합쳤다.`, false],
    ["Codex", CODEX_APPROVAL, true],
    ["Grok", GROK_PERMISSION, true],
    ["Grok, 첫 줄이 Always allow", `  Always allow: example-tool\n${GROK_PERMISSION}`, true],
    ["명령이 도는 Claude Code", CLAUDE_RUNNING, false],
  ] as const) {
    const calls: string[][] = []
    assert.deepEqual(
      withRun(answered(drawn(screen), calls), () => lookAt(MAIN)),
      { choice },
      label,
    )
    assert.deepEqual(calls[0].slice(1, 5), ["terminal", "read", "--terminal", MAIN])
    assert.ok(calls[0].includes("--screen"))
  }
})

test("Orca 가 화면을 그리지 못했거나 조회가 실패하면 창이 없다고 보지 않고, 화면 글을 뺀 이유를 낸다", () => {
  const look = (done: Partial<RunResult>) => withRun(answered(done), () => lookAt(MAIN))
  assert.deepEqual(look(drawn(CLAUDE_RUNNING, "screen-unavailable")), { error: "Orca 가 화면을 그리지 못했다" })
  assert.deepEqual(look(drawn("")), { error: "Orca 가 화면을 그리지 못했다" })
  assert.deepEqual(look({ code: 1, stdout: SECRET, stderr: SECRET }), { error: "화면을 읽지 못했다(종료 코드 1)" })
  assert.deepEqual(look({ code: 124, timedOut: true }), { error: "화면을 읽지 못했다(시간 초과)" })
})

test("마지막 출력 시각은 그 터미널의 것만 읽고, 없거나 읽지 못하면 모르는 것으로 둔다", () => {
  const read = (done: Partial<RunResult>) => withRun(answered(done), () => readLastOutputAt(MAIN))
  const list = (...terminals: unknown[]) => ({ stdout: JSON.stringify({ ok: true, result: { terminals } }) })
  assert.equal(read(list({ handle: "term_other", lastOutputAt: 5 }, { handle: MAIN, lastOutputAt: T0 })), T0)
  assert.equal(read(list({ handle: MAIN })), null)
  assert.equal(read(list({ handle: "term_other", lastOutputAt: 5 })), null)
  assert.equal(read({ code: 1 }), null)
})

test("하위 에이전트의 창이 열려 있으면 메인이 다른 명령을 돌려도 창이 열린 때부터 5분 뒤 한 번 알리고, 메인이 멈췄다고 하지 않는다", () => {
  const { world, sent, tick } = scene()
  const at = (minute: number, openedAt = T0) => {
    world.now = T0 + minute * MIN
    // 에이전트 줄의 시작 시각은 늘 방금이다
    world.screen = ps(underAgent(openedAt, world.now - 1_000))
    tick()
  }
  at(4)
  assert.deepEqual(sent, [])
  for (const minute of [5, 6, 60]) at(minute)
  const text =
    "shop 저장소의 메인 세션에 2026-12-25 00:50(KST)부터 실행 허락을 기다리는 창이 열려 있다. 메인은 다른 일을 하는 중일 수 있지만, 창을 닫지 않으면 새 메시지를 받지 못하게 될 수 있다. Orca 에서 그 세션을 열고 허락(Yes)이나 거절(No)을 누른다."
  assert.deepEqual(sent, [
    { to: "local", text },
    { to: "office", text },
  ])
  // 창을 닫으면 programStatus 가 working 으로 바뀌고, 다음 창은 observedAt 이 다르다
  world.screen = ps(longCommand)
  tick()
  assert.deepEqual(world.record, { stuck: {} })
  at(64, T0 + 60 * MIN)
  assert.equal(sent.length, 2)
  at(65, T0 + 60 * MIN)
  assert.equal(sent.length, 4)
})

test("메인이 오래 돌리던 명령 위로 방금 열린 창은 명령의 시작 시각으로 세지 않는다", () => {
  const { world, sent, tick } = scene()
  world.now = T0 + 60 * MIN
  world.screen = ps(underAgent(world.now - MIN, T0))
  tick()
  assert.deepEqual(sent, [])
})

test("메인이 일하는 중이면 화면을 읽지 못한 알림에도 멈췄다고 적지 않는다", () => {
  const wait = (waitsOf(ps(underAgent(T0, T0 + MIN))) as Map<string, Wait>).get(MAIN)!
  assert.match(stuckText(wait, "shop", "unseen"), /기다리는 것으로 보이지만 화면을 확인하지 못했다\. 메인은 다른 일을 하는 중일 수 있지만/)
  for (const notice of ["seen", "unseen"] as const) assert.doesNotMatch(stuckText(wait, "shop", notice), /멈춰|멈췄/)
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
      for (const target of targets) assert.equal(target.send(wait, "shop", "seen").ok, true)
      for (const target of targets) assert.equal(target.send(wait, "shop", "quiet").ok, true)
      assert.equal(targets[0].send({ ...wait, busy: true }, "shop", "seen").ok, true)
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
          () => targets[1].send(wait, "shop", "seen"),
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
  const [quietLocal, quietRemote] = [calls.filter((argv) => argv[0] === "osascript")[1], calls.filter((argv) => argv.includes("--on"))[1]]
  assert.equal(calls.filter((argv) => argv[0] === "osascript")[2].at(-1), "orch: shop 메인 세션에 답할 창이 열려 있다")
  assert.ok(local.join(" ").includes("sound name"))
  assert.ok(!quietLocal.join(" ").includes("sound name"), "급하지 않은 알림은 소리를 내지 않는다")
  assert.equal(quietLocal.at(-1), "orch: shop 메인 세션이 조용하다")
  assert.equal(quietRemote[quietRemote.indexOf("--subject") + 1], "MAIN-QUIET 거실 맥 shop")
  assert.match(quietRemote[quietRemote.indexOf("--body") + 1], /^거실 맥 컴퓨터의 shop 저장소의 메인 세션이 30분 넘게 조용하다\. .*다음: 급하지 않다\. 사용자를 깨우지 않고/)
  assert.ok(!JSON.stringify(calls).includes(SECRET))
})
