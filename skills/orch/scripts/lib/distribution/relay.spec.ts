// 원격 인스턴스가 맥의 답을 worker 에게 보냈지만 갔는지 모를 때 다시 보내지 않는지 본다. 답이 늦게 worker 의 메일함에 보이면 전한 것으로 적는다.
// 알림은 루프의 분배 단계(loop/steps/distribute.ts)로 보내, Run 으로 가는 알림이 실패한 틱까지 본다.
// 등록한 상대나 기록과 맞지 않는 메시지를 적용하지 않는지, 가져오기와 답이 기록을 어떻게 바꾸는지는 lib 함수를 바로 불러 본다.
// 그 밖의 전달과 끊김은 relay/relay-race.spec.ts 가 본다. 프로세스를 띄우지 않는다.
import assert from "node:assert/strict"
import { mkdirSync, readFileSync, rmSync, writeFileSync } from "node:fs"
import { join } from "node:path"
import { describe, test } from "node:test"
import { bodyHash, FALLBACK_TEXT, WAIT_ASKED, WAIT_UNREACHABLE, type RelayMessage } from "../../core/relay.ts"
import { approvalsFile } from "../board/approvals.ts"
import { readDismissed } from "../coordinator/questions.ts"
import type { RunResult } from "../proc.ts"
import type { StepContext, StepState } from "../../loop/steps/context.ts"
import { distributeStep } from "../../loop/steps/distribute.ts"
import { A, asMac, B, ok, rawBox, syncA, syncB, type Mac } from "../../../tests/helpers/handoff-world.ts"
import { ask, board, cards, DECISION, idOf, MIN, relay, relays, relayTick, relayWorld, subjects, workerState, type RelayWorld } from "../../../tests/helpers/relay-world.ts"
import { relaySyncTick } from "./distribute.ts"
import { readRecords, writeRecord, type Env } from "./handoff-records.ts"
import { handOverStatePath } from "../state-layout.ts"
import {
  answerRelay,
  answerTold,
  askRelay,
  closeOpenForPull,
  closeRelay,
  closeRelaysOfHandoff,
  delivered,
  deliverAnswers,
  handleRelayMessage,
  noticeWorker,
  pullHandoff,
  relayTick as tickRecords,
  renotice,
} from "./relay.ts"
import { writeRelay, type RelayRecord } from "./relay-records.ts"

const answer = (result: unknown): RunResult => ({ code: 0, stdout: JSON.stringify({ ok: true, result }) + "\n", stderr: "", timedOut: false })
const failed = (code: string, message: string): RunResult => ({ code: 1, stdout: JSON.stringify({ ok: false, error: { code, message } }) + "\n", stderr: "", timedOut: false })
const LOST: [string, () => RunResult][] = [
  ["시간을 넘겼으면", () => ({ code: 124, stdout: "", stderr: "", timedOut: true })],
  ["이미 반영됐을 수 있다는 답을 받았으면", () => failed("runtime_unavailable", "the request may already have taken effect")],
]
type Told = { kind: string; text: string }

// 맥이 답을 보냈고 원격은 아직 받지 않았다. reply 는 worker 에게 답을 다는 Orca 명령의 결과이고, null 이면 원래 가짜가 답한다
async function answered() {
  const w: RelayWorld = await relayWorld()
  const id = idOf((await ask(w)).stdout)
  ok(await syncA(w))
  ok(await relay(w.a, "answer", id, "--answer", "1시간"))
  const orca = w.orca.get(w.b.env.ORCA!)!
  const state = { reply: null as (() => RunResult) | null, bodies: [] as string[], arrived: false, offline: false, unreadable: false, told: [] as Told[] }
  w.orca.set(w.b.env.ORCA!, (argv, env) => {
    if (argv[1] === "reply") {
      state.bodies.push(argv[argv.indexOf("--body") + 1])
      if (state.reply) return state.reply()
    }
    if (argv[1] === "send" && argv.includes("--payload")) {
      if (state.offline) return failed("send_failed", "Orca 가 끊겼다")
      const { kind } = JSON.parse(argv[argv.indexOf("--payload") + 1]) as { kind: string }
      state.told.push({ kind, text: argv[argv.indexOf("--body") + 1] })
      return answer({ message: { id: "notice" } })
    }
    if (state.unreadable && argv[1] === "worker-show") return failed("runtime_unavailable", "읽지 못했다")
    if (state.arrived && argv[1] === "inbox" && argv[argv.indexOf("--terminal") + 1] === "dispatch:ctx_1") return answer({ messages: [{ id: "msg_late", body: state.bodies[0] }] })
    return orca(argv, env)
  })
  // 루프의 분배 단계를 한 번 돌리고, 그 틱에 Run 이 실제로 받은 이 질문의 알림을 낸다
  const tick = async (run: string, minutes: number): Promise<Told[]> => {
    state.told = []
    const now = Date.now() + minutes * MIN
    const ctx = { repo: w.b.repo, primary: run, previous: {} } as unknown as StepContext
    const done = await asMac(w, w.b, () =>
      distributeStep(ctx, {} as StepState, { offline: false, relay: (repo, to, deps, log) => relaySyncTick(repo, to, { ...deps, now: () => now }, log), tick: async () => [] }),
    )
    assert.deepEqual(done.errors, {})
    return state.told.filter((n) => /^RELAY-(ANSWER|DELIVERED)$/.test(n.kind) && n.text.includes(id))
  }
  return { w, id, state, tick }
}

const kinds = (told: Told[]) => told.map((n) => n.kind)

for (const [name, lost] of LOST) {
  test(`답을 보내다 ${name} 메일함에 아직 없어도 다시 보내지 않고, 늦게 보이면 전한 것으로 적는다`, async () => {
    const { w, state, tick } = await answered()
    state.reply = lost
    const first = await tick("run_b", 1)
    assert.deepEqual(
      first.map((n) => n.kind),
      ["RELAY-ANSWER"],
    )
    state.reply = null
    assert.deepEqual(kinds(await tick("run_b", 2)), [])
    await syncB(w)
    assert.equal(state.bodies.length, 1, "다시 보내지 않는다")
    state.arrived = true
    assert.deepEqual(kinds(await tick("run_b", 3)), ["RELAY-DELIVERED"])
    assert.ok(relays(w.b)[0].deliveredAt)
    assert.equal(state.bodies.length, 1)
    assert.match(first[0].text, /갔는지 모른다.*받지 않았을 때만/)
  })

  test(`답을 보내다 ${name} 그 뒤 worker 가 끝났을 때 다시 보내지 않고 한 번 더 알린다`, async () => {
    const { w, state, tick } = await answered()
    state.reply = lost
    await tick("run_b", 1)
    state.reply = null
    workerState(w, { ended: true })
    const ended = await tick("run_b", 2)
    assert.deepEqual(
      ended.map((n) => n.kind),
      ["RELAY-ANSWER"],
    )
    assert.deepEqual(kinds(await tick("run_b", 3)), [])
    assert.equal(state.bodies.length, 1, "다시 보내지 않는다")
    assert.match(ended[0].text, /답이 반영됐는지 먼저 보고/)
  })
}

test("갔는지 모르는 답의 알림이 실패하면 답은 다시 보내지 않고 알림만 성공할 때까지 다시 보낸다", async () => {
  const { state, tick } = await answered()
  state.reply = LOST[0][1]
  state.offline = true
  assert.deepEqual(await tick("run_b", 1), [])
  assert.deepEqual(await tick("run_b", 2), [])
  state.reply = null
  state.offline = false
  const late = await tick("run_b", 3)
  assert.deepEqual(kinds(late), ["RELAY-ANSWER"])
  assert.match(late[0].text, /갔는지 모른다.*받지 않았을 때만/)
  assert.deepEqual(await tick("run_b", 4), [], "보낸 뒤에는 다시 알리지 않는다")
  assert.equal(state.bodies.length, 1, "답은 다시 보내지 않는다")
})

test("갔는지 모르는 답의 worker 가 끝난 알림과 주 Run 이 바뀐 알림도 실패하면 다시 보내고, 늘 받았는지 먼저 보라고 한다", async () => {
  const { w, state, tick } = await answered()
  state.reply = LOST[0][1]
  assert.equal((await tick("run_b", 1)).length, 1)
  state.reply = null
  workerState(w, { ended: true })
  state.offline = true
  assert.deepEqual(await tick("run_b", 2), [])
  state.offline = false
  const ended = await tick("run_b", 3)
  assert.match(ended[0]?.text ?? "", /답이 반영됐는지 먼저 보고/)
  assert.deepEqual(await tick("run_b", 4), [])
  state.offline = true
  assert.deepEqual(await tick("run_b2", 5), [])
  state.offline = false
  const moved = await tick("run_b2", 6)
  assert.deepEqual(kinds(moved), ["RELAY-ANSWER"])
  assert.match(moved[0].text, /답이 반영됐는지 먼저 보고/)
  assert.deepEqual(await tick("run_b2", 7), [])
  assert.equal(state.bodies.length, 1)
})

test("갔는지 모르는 답의 worker 가 끝난 뒤 주 Run 이 바뀌어도 받았는지 먼저 보라고 한다", async () => {
  const { w, state, tick } = await answered()
  state.reply = LOST[0][1]
  await tick("run_b", 1)
  workerState(w, { ended: true })
  assert.equal((await tick("run_b", 2)).length, 1)
  state.unreadable = true
  assert.deepEqual(await tick("run_b", 3), [], "상태를 읽지 못한 틱이 다시 알리지 않는다")
  state.unreadable = false
  const moved = await tick("run_b2", 4)
  assert.deepEqual(kinds(moved), ["RELAY-ANSWER"])
  assert.match(moved[0].text, /답이 반영됐는지 먼저 보고/)
  assert.equal(state.bodies.length, 1)
})

test("갔는지 모르는 답은 주 Run 이 바뀌어 다시 알릴 때도 화면을 먼저 확인하라고 한다", async () => {
  const { state, tick } = await answered()
  state.reply = LOST[0][1]
  await tick("run_b", 1)
  const again = await tick("run_b2", 2)
  assert.deepEqual(
    again.map((n) => n.kind),
    ["RELAY-ANSWER"],
  )
  assert.match(again[0].text, /갔는지 모른다.*받지 않았을 때만/)
  assert.equal(state.bodies.length, 1)
})

test("거절돼 알린 답을 다시 보내다 갔는지 모르게 되면 확인하라고 새로 알리고 멈춘다", async () => {
  const { state, tick } = await answered()
  state.reply = () => failed("send_failed", "거절")
  assert.match((await tick("run_b", 1))[0].text, /다음 틱부터 알림 없이 다시 전한다/)
  state.reply = LOST[0][1]
  assert.match((await tick("run_b", 2))[0].text, /갔는지 모른다/)
  const count = state.bodies.length
  state.reply = null
  assert.deepEqual(kinds(await tick("run_b", 3)), [])
  assert.equal(state.bodies.length, count)
})

test("worker 를 깨웠거나 보냈다는 줄이 있을 때만 답을 전한 것으로 본다", () => {
  for (const [out, want] of [
    ["SENT ctx_1", true],
    ["REPLIED ctx_1", true],
    ["NOTE 다른 Run 의 dispatch 다\nSENT ctx_1", true],
    ["REPLIED ctx_1 no-wake", false],
    ["ENDED ctx_1", false],
    ["RESENT ctx_1", false],
    ["", false],
  ] as const)
    assert.equal(delivered(out), want, out)
})

for (const [name, shown] of [
  ["worker 터미널", { worker: { agentTerminalHandle: "term_w" }, dispatch: { status: "dispatched", assigneeHandle: "term_old" } }],
  ["배정한 터미널", { dispatch: { status: "dispatched", assigneeHandle: "term_w" } }],
] as const)
  test(`답이 ${name}의 메일함에 이미 있으면 다시 보내지 않고 전한 것으로 적는다`, async () => {
    const { w, id, state, tick } = await answered()
    const orca = w.orca.get(w.b.env.ORCA!)!
    w.orca.set(w.b.env.ORCA!, (argv, env) => {
      if (argv[1] === "worker-show") return answer(shown)
      if (argv[1] === "inbox" && argv[argv.indexOf("--terminal") + 1] === "term_w")
        return answer({ messages: [{ id: "msg_0" }, { id: "msg_1", body: `질문 ${id} 에 맥에서 사용자가 답했다.\n\n1시간` }] })
      return orca(argv, env)
    })
    assert.deepEqual(kinds(await tick("run_b", 1)), ["RELAY-DELIVERED"])
    assert.equal(state.bodies.length, 0)
  })

test("worker 의 터미널을 모르면 dispatch 메일함만 보고 답을 전한다", async () => {
  const { w, state, tick } = await answered()
  const orca = w.orca.get(w.b.env.ORCA!)!
  w.orca.set(w.b.env.ORCA!, (argv, env) => {
    if (argv[1] === "worker-show") return answer({ dispatch: { id: "ctx_1", status: "dispatched", runId: "run_b" } })
    if (argv[1] === "inbox" && !argv[argv.indexOf("--terminal") + 1]) return failed("terminal_not_found", "터미널이 비었다")
    return orca(argv, env)
  })
  assert.deepEqual(kinds(await tick("run_b", 1)), ["RELAY-DELIVERED"])
  assert.equal(state.bodies.length, 1)
})

test("끝난 worker 의 메일함에 답이 있으면 다시 띄운 worker 에게 전하기 전에 반영됐는지 먼저 보라고 하고, 없으면 바로 전하라고 한다", async () => {
  for (const arrived of [true, false]) {
    const { w, id, state, tick } = await answered()
    workerState(w, { ended: true, answerable: false })
    state.bodies = [`질문 ${id} 에 맥에서 사용자가 답했다.\n\n1시간`]
    state.arrived = arrived
    const [told] = await tick("run_b", 1)
    assert.equal(told.kind, "RELAY-ANSWER")
    assert.match(told.text, /다시 띄운 worker 에게 전하고/)
    assert.equal(/답이 반영됐는지 먼저 보고/.test(told.text), arrived, told.text)
  }
})

test("질문을 전했다는 안내를 worker 에게 보내지 못하면 이유를 알린다", async () => {
  const w = await relayWorld()
  const notice = () => asMac(w, w.b, () => noticeWorker("ctx_1", "ho-20260101000000-ab12-q1", "run_b"))
  assert.deepEqual(await notice(), [])
  w.worker.set({ dispatches: { ctx_1: { status: "dispatched", run: "run_b", handle: "term_ctx_1", sendFail: true } }, replyTo: [], terminals: [] })
  assert.match((await notice()).join("\n"), /^RELAY-WAIT ho-20260101000000-ab12-q1 worker 에게 안내를 보내지 못했다: ./)
})

test("앞 답을 보내는 사이 코디네이터가 전했다고 적은 답은 보내지 않는다", async () => {
  const { w, state } = await answered()
  ok(await syncB(w))
  await asMac(w, w.b, async () => {
    const [rec] = relays(w.b)
    const second = { ...rec, id: `${rec.handoff}-q2`, state: "answered", answeredBy: "mac", answer: "1일", deliveredAt: undefined } as const
    writeRelay(w.b.repo, { ...rec, deliveredAt: undefined })
    writeRelay(w.b.repo, second)
    state.reply = () => (writeRelay(w.b.repo, { ...second, deliveredAt: new Date().toISOString() }), failed("send_failed", "거절"))
    const before = state.bodies.length
    await deliverAnswers(envOf(w.b, B, A), "run_b")
    assert.equal(state.bodies.length - before, 1)
  })
})

const C = { id: "env-c", environment: "mac-c", coordinator: "term_cccc" }
const peerOf = ({ id, environment, coordinator }: typeof C) => ({ id, environment, coordinator })
// 상대를 둘 둔 저장소의 문맥. 둘째 상대(C)와는 아무것도 주고받지 않았다
const envOf = (mac: Mac, self: typeof C, peer: typeof C): Env => ({ repo: mac.repo, board: mac.board, peers: [peerOf(peer), C], peer: peerOf(peer), selfId: self.id, devices: new Map() })
const stepText = async (w: RelayWorld): Promise<string> => (JSON.parse((await board(w.b, "steps", "issue-7")).stdout) as Array<{ text: string }>)[1].text

describe("등록한 상대나 기록과 맞지 않는 질문 전달 메시지", () => {
  test("다른 상대가 보냈거나 이쪽 기록과 역할이 다른 메시지는 기록도 바꾸지 않고 답하지도 않으며, 등록을 고치면 되는 것만 다시 본다", async () => {
    const w = await relayWorld()
    const id = idOf((await ask(w)).stdout)
    ok(await syncA(w))
    const handoff = relays(w.a)[0].handoff
    // A 에는 C 로 보낸 질문 기록과, A 가 물은 질문 기록을 더 둔다
    const base = { ...relays(w.a)[0], card: undefined }
    await asMac(w, w.a, () => (writeRelay(w.a.repo, { ...base, id: `${handoff}-q8`, peer: C.id }), writeRelay(w.a.repo, { ...base, id: `${handoff}-q9`, role: "ask" })))
    const none = "ho-20200101000000-none"
    const a = { mac: w.a, self: A, peer: B }
    const b = { mac: w.b, self: B, peer: A }
    const question = { type: "question", id: `${handoff}-q2`, rev: 1, handoff, issue: base.issue, kind: "decision", hash: bodyHash("새 질문"), body: "새 질문" } as const
    const reply = { type: "answer", id, rev: 1, answerType: "answer", hash: bodyHash("1일"), body: "1일" } as const
    const acked = { type: "ack", id, rev: 1, of: "question", result: "open" } as const
    const closed = { type: "closed", id, by: "session" } as const
    type Loose = RelayMessage extends infer M ? (M extends RelayMessage ? Omit<M, "from" | "to"> & { from?: string; to?: string } : never) : never
    const cases: Array<[string, typeof a, Loose, typeof C, "held" | "done"]> = [
      ["보낸 맥이 등록한 상대가 아니다", a, { ...question, from: "env-x" }, B, "held"],
      ["받는 맥이 이 맥이 아니다", a, { ...question, to: "env-x" }, B, "held"],
      ["C 가 B 로 보낸 인계의 질문을 보냈다", a, question, C, "held"],
      ["이 맥이 보내지 않은 인계의 질문이다", a, { ...question, id: `${none}-q1`, handoff: none }, B, "done"],
      ["이 맥이 받은 인계의 질문이다", b, question, A, "done"],
      ["C 의 질문 번호를 B 가 썼다", a, { ...question, id: `${handoff}-q8`, rev: 2 }, B, "held"],
      ["이 맥이 물은 질문 번호의 질문이다", a, { ...question, id: `${handoff}-q9`, rev: 2 }, B, "done"],
      ["A 에 물은 질문에 C 가 답했다", b, reply, C, "held"],
      ["묻지 않은 질문의 답이다", b, { ...reply, id: `${handoff}-q5` }, A, "done"],
      ["이 맥이 받은 질문의 답이다", a, reply, B, "done"],
      ["A 가 받을 질문의 받음을 C 가 보냈다", b, acked, C, "held"],
      ["모르는 질문의 받음이다", b, { ...acked, id: `${handoff}-q5` }, A, "done"],
      ["물은 질문에 답의 받음이 왔다", b, { ...acked, of: "answer" }, A, "done"],
      ["받은 질문에 질문의 받음이 왔다", a, acked, B, "done"],
      ["받은 질문에 닫힘의 받음이 왔다", a, { ...acked, of: "closed" }, B, "done"],
      ["B 의 질문을 C 가 닫았다", a, closed, C, "held"],
      ["이 맥이 물은 질문을 상대가 닫았다", b, closed, A, "done"],
      ["B 로 보낸 인계의 모르는 질문을 C 가 닫았다", a, { ...closed, id: `${handoff}-q5` }, C, "done"],
      ["모르는 인계의 질문을 닫았다", a, { ...closed, id: `${none}-q1` }, B, "done"],
      ["이 맥이 받은 인계의 모르는 질문을 닫았다", b, { ...closed, id: `${handoff}-q5` }, A, "done"],
      ["A 가 넘긴 기능을 C 가 가져간다", b, { type: "pull", id: handoff }, C, "held"],
      ["이 맥이 보낸 인계를 상대가 가져간다", a, { type: "pull", id: handoff }, B, "done"],
    ]
    const state = () => JSON.stringify([w.a, w.b].map((mac) => [relays(mac), readRecords(mac.repo), cards(mac)]))
    const before = [state(), rawBox(w).messages.length]
    for (const [name, at, message, sender, want] of cases) {
      const got = await asMac(w, at.mac, () =>
        handleRelayMessage(envOf(at.mac, at.self, at.peer), {
          messageId: "msg_x",
          message: { from: sender.id, to: at.self.id, ...message } as RelayMessage,
          peer: peerOf(sender),
          runId: "run_x",
          offline: true,
        }),
      )
      assert.equal(got.outcome, want, name)
      assert.match(got.lines.join("\n"), /^HANDOFF-SKIP msg_x [^\n]+$/, name)
      assert.deepEqual([state(), rawBox(w).messages.length], before, name)
    }
  })
})

describe("원격이 묻는 상대와 되물음", () => {
  test("보드 항목의 id 가 바뀌어도 그 이슈를 넘긴 맥에 묻고, 받은 인계가 여럿이면 가장 최근 것을 고른다", async () => {
    const w = await relayWorld()
    const [received] = readRecords(w.b.repo)
    const file = JSON.parse(readFileSync(w.b.board, "utf8")) as { items: Array<Record<string, unknown>> }
    writeFileSync(w.b.board, JSON.stringify({ ...file, items: file.items.map((row) => ({ ...row, id: "renamed" })) }))
    // C 에게서도 받은 적이 있다. 하나는 다른 이슈의 새 인계이고, 하나는 같은 이슈의 오래된 인계다
    const from = (id: string, issue: string, recordedAt: string) => ({ ...received, id, issue, item: "other", peer: C, recordedAt })
    await asMac(w, w.b, () => {
      writeRecord(w.b.repo, from("ho-20260101000000-old1", received.issue, "2026-01-01T00:00:00.000Z"))
      writeRecord(w.b.repo, from("ho-29990101000000-new1", `${received.issue}9`, "2999-01-01T00:00:00.000Z"))
    })
    const asked = await asMac(w, w.b, () => askRelay(envOf(w.b, B, A), { item: "renamed", body: DECISION, kind: "decision" }))
    assert.deepEqual(asked.lines, [`RELAY-SENT ${received.id}-q1 ${A.environment}`])
    assert.equal(subjects(w, "[orch 질문] ")[0].to, A.environment)
    // 보드에서 이슈가 빠져도 받은 항목의 id 로 찾는다
    writeFileSync(w.b.board, JSON.stringify({ ...file, items: file.items.map((row) => ({ ...row, issue: undefined })) }))
    const byId = await asMac(w, w.b, () => askRelay(envOf(w.b, B, A), { item: received.item, body: other("캐시 크기"), kind: "decision" }))
    assert.deepEqual(byId.lines, [`RELAY-SENT ${received.id}-q2 ${A.environment}`])
  })

  test("같은 되물음이 두 번 와도 한 번만 알리고 받음만 다시 보낸다", async () => {
    const w = await relayWorld()
    const id = idOf((await ask(w)).stdout)
    ok(await syncA(w))
    ok(await relay(w.a, "answer", id, "--answer", "얼마나 자주 바뀌나", "--followup"))
    const box = rawBox(w)
    const asked = box.messages.find((m) => m.subject.startsWith("[orch 답] "))!
    writeFileSync(w.box, JSON.stringify({ ...box, next: box.next + 1, messages: [...box.messages, { ...asked, id: `msg_${box.next}`, sequence: box.next }] }))
    const got = await syncB(w)
    assert.equal(got.stdout.match(/^RELAY-FOLLOWUP /gm)?.length, 1, got.stdout)
    assert.equal(relays(w.b)[0].state, "open")
    const acks = subjects(w, "[orch 받음] ").filter((m) => /^of: answer$/m.test(m.body))
    assert.deepEqual(
      acks.map((m) => /^result: (\S+)$/m.exec(m.body)?.[1]),
      ["open", "open"],
    )
  })
})

describe("가져오기와 되돌아온 인계가 닫는 질문", () => {
  test("원격은 가져가는 인계의 열린 질문만 닫아 맥에 알리고 보드 단계를 되돌린다. 알리지 못하면 다시 보낼 차례로 적는다", async () => {
    for (const fail of [false, true]) {
      const w = await relayWorld()
      ok(await board(w.b, "step-add", "issue-7", "구현"))
      ok(await ask(w))
      const [asked] = relays(w.b)
      const other = "ho-20260101000000-othr"
      const keep: RelayRecord[] = [
        { ...asked, id: `${other}-q1`, handoff: other, item: "other", peer: C.id, stepMark: undefined },
        { ...asked, id: `${asked.handoff}-q2`, role: "relay", stepMark: undefined },
        { ...asked, id: `${asked.handoff}-q3`, state: "answered", answeredBy: "mac", stepMark: undefined },
      ]
      await asMac(w, w.b, () => keep.forEach((rec) => writeRelay(w.b.repo, rec)))
      assert.deepEqual(await asMac(w, w.b, () => closeOpenForPull(envOf(w.b, B, A), asked.handoff), fail ? { FAKE_ORCA_FAIL: "1" } : {}), [])
      const after = new Map(relays(w.b).map((rec) => [rec.id, rec]))
      const closed = after.get(asked.id)!
      assert.deepEqual([closed.state, closed.answeredBy, closed.closedBy, closed.resendDue], ["closed", "pull", "pull", fail ? true : undefined])
      assert.ok(Date.parse(closed.closedSentAt!) > 0, "이 시각이 없으면 맥이 받았는지 보지 않는다")
      for (const { id, state } of keep) assert.equal(after.get(id)!.state, state, id)
      const sent = subjects(w, "[orch 질문 닫힘] ")
      assert.deepEqual(
        sent.map((m) => [m.subject.split(" ").at(-1), /^by: (\S+)$/m.exec(m.body)?.[1]]),
        fail ? [] : [[asked.id, "pull"]],
      )
      assert.doesNotMatch(await stepText(w), /wait:/)
    }
  })

  test("맥은 되돌아온 인계의 질문만 닫고, 답을 기다리던 질문만 닫혔다고 알린다", async () => {
    const w = await relayWorld()
    ok(await ask(w))
    ok(await syncA(w))
    const [received] = relays(w.a)
    const other = "ho-20260101000000-othr"
    const answeredId = `${received.handoff}-q2`
    const keep: RelayRecord[] = [
      { ...received, id: `${other}-q1`, handoff: other },
      { ...received, id: `${received.handoff}-q3`, role: "ask" },
      { ...received, id: `${received.handoff}-q4`, state: "closed", closedBy: "session" },
    ]
    const lines = await asMac(w, w.a, () => {
      for (const rec of [...keep, { ...received, id: answeredId, state: "answered" as const, card: undefined }]) writeRelay(w.a.repo, rec)
      return closeRelaysOfHandoff(envOf(w.a, A, B), received.handoff)
    })
    assert.deepEqual(lines, [`RELAY-CLOSED ${received.id} 맥으로 가져왔다`])
    const after = new Map(relays(w.a).map((rec) => [rec.id, rec]))
    for (const id of [received.id, answeredId]) assert.deepEqual([after.get(id)!.state, after.get(id)!.closedBy], ["closed", "pull"])
    for (const { id, state, closedBy } of keep) assert.deepEqual([after.get(id)!.state, after.get(id)!.closedBy], [state, closedBy], id)
    assert.deepEqual(
      cards(w.a).map((card) => [card.state, card.reason]),
      [["cancelled", "returned"]],
    )
  })
})

test("worker 없이 코디네이터가 물은 질문의 답은 코디네이터에게 한 번만 알린다", async () => {
  const w = await relayWorld()
  const id = idOf((await relay(w.b, "ask", "issue-7", "--question", DECISION)).stdout)
  ok(await syncA(w))
  const told = async (minutes: number) => (await relayTick(w.b, "run_b", minutes)).notices.filter((n) => n.kind === "RELAY-ANSWER").map((n) => n.text)
  // 처음 보는 Run 의 첫 틱은 남은 알림을 모두 다시 내므로, 답이 오기 전에 한 번 돈다
  assert.deepEqual(await told(0), [])
  ok(await relay(w.a, "answer", id, "--answer", "1시간"))
  assert.deepEqual([await told(1), await told(2)], [[`${id} issue-7`], []])
})

test("모르는 답이나 이미 전한 답의 알림은 기록을 바꾸지 않는다", async () => {
  const w = await relayWorld()
  const id = idOf((await ask(w)).stdout)
  await asMac(w, w.b, async () => {
    writeRelay(w.b.repo, { ...relays(w.b)[0], state: "answered", answeredBy: "mac", answer: "1시간", noticedRun: "run_b unsure", deliveredAt: "2026-12-01T00:00:00.000Z" })
    await answerTold(w.b.repo, "run_b2", `${id} issue-7`)
    await answerTold(w.b.repo, "run_b2", `${id}9 issue-7`)
  })
  assert.equal(relays(w.b)[0].noticedRun, "run_b unsure")
})

// 원격(B)이 lib 함수로 바로 묻는다. 상대는 A 와, 아무것도 주고받지 않은 C 둘이다
type AskOpts = Parameters<typeof askRelay>[1]

const askB = (w: RelayWorld, opts: Partial<AskOpts>, extra: NodeJS.ProcessEnv = {}) =>
  asMac(w, w.b, () => askRelay(envOf(w.b, B, A), { item: "issue-7", kind: "decision", body: DECISION, ...opts }), extra)

const write = (w: RelayWorld, mac: Mac, ...records: RelayRecord[]) => asMac(w, mac, () => records.forEach((rec) => writeRelay(mac.repo, rec)))
const other = (body: string) => DECISION.replace("캐시 만료 시간", body)

// 보드에 기능을 하나 더 둔다. 같은 인계에서 온 것처럼 받은 기록도 둔다
async function secondItem(w: RelayWorld): Promise<void> {
  const file = JSON.parse(readFileSync(w.b.board, "utf8")) as { items: Array<Record<string, unknown>> }
  const issue = "https://github.com/jon890/fos-skills/issues/8"
  writeFileSync(w.b.board, JSON.stringify({ ...file, items: [...file.items, { ...file.items[0], id: "issue-8", issue, workers: [] }] }))
  await asMac(w, w.b, () => writeRecord(w.b.repo, { ...readRecords(w.b.repo)[0], id: "ho-20260101000000-othr", item: "issue-8", issue }))
}

const textOf = async (w: RelayWorld, item: string, step: number): Promise<string> =>
  (JSON.parse((await board(w.b, "steps", item)).stdout) as Array<{ number: number; text: string }>).find((row) => row.number === step)!.text

describe("원격이 질문을 보내기 전에 거절하는 것", () => {
  test("고칠 질문이나 물을 상대가 맞지 않으면 거절하고 아무것도 적거나 보내지 않는다", async () => {
    const w = await relayWorld()
    ok(await ask(w))
    const [asked] = relays(w.b)
    const id = (n: number) => `${asked.handoff}-q${n}`
    const [received] = readRecords(w.b.repo)
    await write(w, w.b, { ...asked, id: id(8), role: "relay" }, { ...asked, id: id(9), state: "closed" })
    await secondItem(w)
    await asMac(w, w.b, () =>
      writeRecord(w.b.repo, { ...received, id: "ho-20260101000000-othr", item: "issue-8", issue: "https://github.com/jon890/fos-skills/issues/8", peer: { ...received.peer, id: "env-gone" } }),
    )
    const empty = join(w.root, "no-words.txt")
    writeFileSync(empty, "# 낱말 없음\n")
    const before = JSON.stringify([relays(w.b), rawBox(w).messages.length])
    const cases: Array<[string, Partial<AskOpts>, RegExp, NodeJS.ProcessEnv?]> = [
      ["없는 질문을 고친다", { revise: id(5) }, /이 인스턴스가 보낸 질문 기록이 없다/],
      ["받은 질문을 고친다", { revise: id(8) }, /이 인스턴스가 보낸 질문 기록이 없다/],
      ["닫힌 질문을 고친다", { revise: id(9) }, /이미 닫힌 질문이다/],
      ["항목을 적지 않았다", { item: undefined }, /항목이 없다/],
      ["보드에 없는 항목이다", { item: "issue-9" }, /보드에 항목이 없다/],
      ["넘긴 맥이 등록에서 빠졌다", { item: "issue-8" }, /저장소 경계 설정에 없다/],
      ["사람 없는 인스턴스에 비공개 낱말 목록이 없다", { body: other("새 질문") }, /비공개 낱말 목록이 없어/, { ORCH_PRIVATE_WORDS: empty }],
    ]
    for (const [name, opts, why, extra] of cases) {
      const got = await askB(w, opts, extra)
      assert.equal(got.code, 1, name)
      assert.match(got.lines.join("\n"), why, name)
      assert.equal(JSON.stringify([relays(w.b), rawBox(w).messages.length]), before, name)
    }
    // 사람이 쓰는 인스턴스는 목록이 없어도 묻는다
    writeFileSync(w.b.env.ORCH_MACHINE_CONFIG!, "{}")
    assert.equal((await askB(w, { body: other("새 질문") }, { ORCH_PRIVATE_WORDS: empty })).code, 0)
  })

  test("이 맥이 넘긴 기능은 넘겨받은 기능이 아니라서 묻지 않는다", async () => {
    const w = await relayWorld()
    const before = rawBox(w).messages.length
    const file = JSON.parse(readFileSync(w.a.board, "utf8")) as { items: Array<{ id: string }> }
    const [sent] = readRecords(w.a.repo)
    writeFileSync(w.a.board, JSON.stringify({ ...file, items: [{ id: sent.item, title: "넘긴 기능", status: "wait", issue: sent.issue }] }))
    const got = await asMac(w, w.a, () => askRelay(envOf(w.a, A, B), { item: sent.item, kind: "decision", body: DECISION }))
    assert.match(got.lines.join("\n"), /^RELAY-REFUSED \S+ 넘겨받은 기능이 아니다/)
    assert.deepEqual([relays(w.a), rawBox(w).messages.length], [[], before])
  })
})

describe("원격이 보낸 질문의 기록", () => {
  test("고정 문장만 보내면 종류와 본문이 무엇이든 알림 종류로 나가고, 본문은 보내지 않는다", async () => {
    const w = await relayWorld()
    assert.equal((await askB(w, { fallback: true, body: "secretword 를 어떻게 할까" })).code, 0)
    const [rec] = relays(w.b)
    assert.deepEqual([rec.kind, rec.body], ["notice", FALLBACK_TEXT])
    assert.doesNotMatch(subjects(w, "[orch 질문] ")[0].body, /secretword/)
  })

  test("dispatch 와 질문 메시지를 모두 줄 때만 답을 전할 worker 로 적는다", async () => {
    const w = await relayWorld()
    const worker = { dispatch: "ctx_1", message: "q_1" }
    for (const [name, opts, want] of [
      ["dispatch 만", { dispatch: "ctx_1" }, undefined],
      ["메시지만", { message: "q_1" }, undefined],
      ["둘 다", worker, worker],
    ] as const) {
      const got = await askB(w, { ...opts, body: other(name) })
      assert.equal(got.code, 0, name)
      const rec = relays(w.b).at(-1)!
      assert.deepEqual(rec.worker, want, name)
      assert.deepEqual(got.notify, want && { dispatch: "ctx_1", id: rec.id }, name)
    }
  })

  test("고쳐 보내면 앞 버전의 받음, 다시 보냄, 무응답, 되물음을 잊고 처음부터 센다. 질문한 worker 는 새로 주지 않으면 그대로다", async () => {
    const w = await relayWorld()
    ok(await ask(w))
    const [asked] = relays(w.b)
    const at = "2026-01-01T00:00:00.000Z"
    await write(w, w.b, { ...asked, sentAt: at, retriedAt: at, ackedAt: at, unreachableAt: at, followup: "되물음", followupHash: bodyHash("되물음") })
    assert.equal((await askB(w, { item: undefined, revise: asked.id, body: other("고친 질문") })).code, 0)
    const [rec] = relays(w.b)
    assert.deepEqual([rec.rev, rec.body, rec.worker], [2, other("고친 질문"), asked.worker])
    assert.notEqual(rec.sentAt, at)
    for (const key of ["retriedAt", "ackedAt", "unreachableAt", "followup", "followupHash", "resendDue"] as const) assert.equal(rec[key], undefined, key)
    assert.equal((await askB(w, { revise: asked.id, body: other("또 고친 질문"), dispatch: "ctx_2", message: "q_2" })).code, 0)
    assert.deepEqual(relays(w.b)[0].worker, { dispatch: "ctx_2", message: "q_2" })
  })

  test("같은 항목의 열린 같은 질문만 같은 질문으로 보고, 다시 물은 worker 를 답을 받을 쪽으로 바꾼다", async () => {
    const w = await relayWorld()
    ok(await ask(w))
    const [asked] = relays(w.b)
    const id = (n: number) => `${asked.handoff}-q${n}`
    // 본문이 같아도 받은 질문, 다른 항목의 질문, 닫힌 질문은 새 질문을 막지 않는다
    for (const [name, change] of [
      ["받은 질문", { role: "relay" }],
      ["다른 항목의 질문", { item: "issue-8" }],
      ["닫힌 질문", { state: "closed" }],
    ] as const) {
      const body = other(name)
      await write(w, w.b, { ...asked, id: id(relays(w.b).length + 1), body, hash: bodyHash(body), stepMark: undefined, ...change })
      assert.match((await askB(w, { body })).lines.join("\n"), /^RELAY-SENT /m, name)
    }
    const count = [relays(w.b).length, rawBox(w).messages.length]
    const same = await askB(w, {})
    assert.deepEqual([same.lines, same.notify], [[`RELAY-SAME ${asked.id}`], undefined])
    assert.deepEqual(relays(w.b)[0].worker, asked.worker, "worker 를 주지 않았으면 그대로 둔다")
    const again = await askB(w, { dispatch: "ctx_2", message: "q_2" })
    assert.deepEqual([again.lines, again.notify], [[`RELAY-SAME ${asked.id}`], { dispatch: "ctx_2", id: asked.id }])
    assert.deepEqual(relays(w.b)[0].worker, { dispatch: "ctx_2", message: "q_2" })
    assert.deepEqual([relays(w.b).length, rawBox(w).messages.length], count, "새 번호를 만들거나 다시 보내지 않는다")
  })

  test("맥에 전한 worker 의 질문은 답하지 않은 질문 목록에서 뺀다. 같은 질문을 다시 물어도 뺀다", async () => {
    const w = await relayWorld()
    const dismissed = () => asMac(w, w.b, () => readDismissed())
    await askB(w, {})
    assert.deepEqual(await dismissed(), {})
    const { id } = relays(w.b)[0]
    await askB(w, { dispatch: "ctx_2", message: "q_2" })
    await askB(w, { body: other("다른 질문"), dispatch: "ctx_3", message: "q_3" })
    await askB(w, {})
    assert.deepEqual(await dismissed(), { q_2: `relayed ${id}`, q_3: `relayed ${relays(w.b)[1].id}` })
  })

  test("닫은 질문 기록이 깨져 적지 못해도 보낸 질문은 보냈다고 답하고, 기록은 덮지 않고 이유를 알린다", async (t) => {
    const w = await relayWorld()
    const file = join(w.b.env.ORCH_MACHINE_DIR!, "questions-dismissed.json")
    mkdirSync(w.b.env.ORCH_MACHINE_DIR!, { recursive: true })
    writeFileSync(file, '{"q_1":')
    const stderr = t.mock.method(process.stderr, "write", () => true)
    const worker = { dispatch: "ctx_2", message: "q_2" }
    const sent = await askB(w, worker)
    const same = await askB(w, worker)
    const { id } = relays(w.b)[0]
    assert.match(sent.lines.join("\n"), new RegExp(`^RELAY-SENT ${id} `, "m"))
    assert.deepEqual(same.lines, [`RELAY-SAME ${id}`])
    for (const got of [sent, same]) assert.deepEqual(got.notify, { dispatch: "ctx_2", id })
    assert.equal(readFileSync(file, "utf8"), '{"q_1":')
    assert.equal(stderr.mock.calls.filter((c) => /q_2 를 닫은 질문으로 적지 못했다/.test(String(c.arguments[0]))).length, 2)
  })
})

describe("질문이 바꾸는 보드 단계", () => {
  test("끝난 단계, 사건 단계, 머지 단계를 건너뛰고 그 기능의 첫 열린 단계에 기다림을 적는다", async () => {
    const w = await relayWorld()
    // 앞에 있는 다른 기능의 단계 정의를 보지 않는다
    await secondItem(w)
    const file = JSON.parse(readFileSync(w.b.board, "utf8")) as { items: Array<Record<string, unknown>> }
    const details = (...lines: Array<[string, boolean]>) => lines.map(([text, done]) => ({ text, done }))
    const [seven, eight] = file.items
    const steps = details(["1. 설계", true], ["2. 리뷰 (#12 merge)", false], ["3. PR 머지", false], ["4. 구현", false], ["5. 배포 확인", false])
    writeFileSync(
      w.b.board,
      JSON.stringify({
        ...file,
        items: [
          { ...eight, details: steps, stages: "merge=4" },
          { ...seven, details: steps, stages: "merge=3" },
        ],
      }),
    )
    assert.equal((await askB(w, {})).code, 0)
    const seen = async (item: string) =>
      (JSON.parse((await board(w.b, "steps", item)).stdout) as Array<{ number: number; text: string }>).filter((row) => row.text.includes("wait:")).map((row) => row.number)
    assert.deepEqual([await seen("issue-7"), await seen("issue-8")], [[4], []])
  })

  test("다른 기능의 질문이나 닫힌 질문이 있어도 그 기능의 첫 질문은 단계를 기다림으로 바꾸고, 열린 질문이 더 있으면 앞의 표시를 둔다", async () => {
    const w = await relayWorld()
    await secondItem(w)
    for (const item of ["issue-7", "issue-8"]) ok(await board(w.b, "step-add", item, "구현"))
    assert.equal((await askB(w, {})).code, 0)
    const [first] = relays(w.b)
    await write(w, w.b, { ...first, id: `${first.handoff}-q7`, item: "issue-8", state: "closed", stepMark: undefined })
    assert.equal((await askB(w, { item: "issue-8" })).code, 0)
    const wait = (text: string) => /\[wait: ([^\]]*)\]/.exec(text)?.[1]
    assert.deepEqual([wait(await textOf(w, "issue-7", 2)), wait(await textOf(w, "issue-8", 2))], [WAIT_ASKED, WAIT_ASKED])
    // 첫 질문이 무응답이면 같은 기능의 새 질문도, 같은 새 질문을 다시 물어도 그 표시를 덮지 않는다
    ok(await board(w.b, "step-mark", "issue-7", "2", "wait", WAIT_UNREACHABLE))
    await askB(w, { body: other("둘째 질문") })
    await askB(w, { body: other("둘째 질문") })
    assert.equal(wait(await textOf(w, "issue-7", 2)), WAIT_UNREACHABLE)
  })

  test("표시하기 전에 끊긴 질문을 다시 물으면 다른 기능의 표시와 관계없이 단계를 기다림으로 바꾸고, 무응답으로 알린 질문은 그대로 둔다", async () => {
    const w = await relayWorld()
    await secondItem(w)
    for (const item of ["issue-7", "issue-8"]) ok(await board(w.b, "step-add", item, "구현"))
    await askB(w, {})
    await askB(w, { item: "issue-8" })
    const [seven] = relays(w.b).filter((r) => r.item === "issue-7")
    const plain = () => board(w.b, "step-mark", "issue-7", "2", "plain")
    // 원래 표시는 적었지만 보드를 바꾸기 전에 끊겼다. 그다음은 원래 표시도 적기 전에 끊겼다
    for (const rec of [seven, { ...seven, stepMark: undefined }]) {
      ok(await plain())
      await write(w, w.b, rec)
      assert.deepEqual((await askB(w, {})).lines, [`RELAY-SAME ${seven.id}`])
      assert.match(await textOf(w, "issue-7", 2), /wait:/)
    }
    // 표시는 나중 질문이 가졌고 앞 질문에는 없다
    ok(await plain())
    await write(w, w.b, { ...seven, stepMark: undefined }, { ...seven, id: `${seven.handoff}-q7`, body: other("나중 질문"), hash: bodyHash(other("나중 질문")) })
    await askB(w, { body: other("나중 질문") })
    assert.match(await textOf(w, "issue-7", 2), /wait:/)
    ok(await plain())
    await write(w, w.b, { ...seven, unreachableAt: "2026-01-01T00:00:00.000Z" }, { ...seven, id: `${seven.handoff}-q7`, state: "closed", stepMark: undefined })
    await askB(w, {})
    assert.doesNotMatch(await textOf(w, "issue-7", 2), /wait:/)
  })

  for (const [name, args, want] of [
    ["스스로 하는 단계", ["auto"], /\[auto\] 구현$/],
    ["물어볼 단계", ["ask"], /\[ask\] 구현$/],
    ["다른 것을 기다리던 단계", ["wait", "배포가 끝나기를 기다린다"], /\[wait: 배포가 끝나기를 기다린다\] 구현$/],
    ["표시가 없던 단계", ["plain"], /^2\. 구현$/],
  ] as const)
    test(`${name}는 무응답으로 바뀌었다가 질문이 닫히면 원래 표시와 조건으로 돌아온다`, async () => {
      const w = await relayWorld()
      ok(await board(w.b, "step-add", "issue-7", "구현"))
      ok(await board(w.b, "step-mark", "issue-7", "2", ...args))
      await askB(w, {})
      const [rec] = relays(w.b)
      await write(w, w.b, { ...rec, sentAt: "2026-01-01T00:00:00.000Z", retriedAt: "2026-01-01T00:30:00.000Z" })
      const lines = await asMac(w, w.b, () => tickRecords(envOf(w.b, B, A), Date.parse("2026-01-01T01:00:00.000Z")))
      assert.match(lines.join("\n"), /^RELAY-UNREACHABLE /)
      assert.ok((await textOf(w, "issue-7", 2)).includes(WAIT_UNREACHABLE))
      assert.equal((await asMac(w, w.b, () => closeRelay(envOf(w.b, B, A), rec.id, "session", "1시간"))).code, 0)
      assert.match(await textOf(w, "issue-7", 2), want)
      assert.equal(relays(w.b)[0].stepMark, undefined)
    })
})

const LONG_AGO = "2026-01-01T00:00:00.000Z"

// 질문을 맥(A)이 받은 상태. 카드가 열려 있다
async function received() {
  const w = await relayWorld()
  ok(await ask(w))
  ok(await syncA(w))
  const [rec] = relays(w.a)
  const answerA = (text: string, opts: Parameters<typeof answerRelay>[3] = {}, id = rec.id, extra: NodeJS.ProcessEnv = {}) => asMac(w, w.a, () => answerRelay(envOf(w.a, A, B), id, text, opts), extra)
  return { w, rec, answerA }
}

describe("원격 세션이 닫는 질문", () => {
  test("이 인스턴스가 보낸 열린 질문만 닫고, 누가 무엇으로 답했는지 적는다", async () => {
    const w = await relayWorld()
    ok(await ask(w))
    const [asked] = relays(w.b)
    const id = (n: number) => `${asked.handoff}-q${n}`
    await write(w, w.b, { ...asked, id: id(8), role: "relay" }, { ...asked, id: id(9), state: "closed", closedBy: "pull" })
    const close = (at: string) => asMac(w, w.b, () => closeRelay(envOf(w.b, B, A), at, "worker", "1시간"))
    const before = JSON.stringify([relays(w.b), rawBox(w).messages.length])
    for (const [at, why] of [
      [id(5), /^RELAY-REFUSED /],
      [id(8), /^RELAY-REFUSED /],
      [id(9), /^RELAY-ALREADY-CLOSED \S+ 이미 닫힌/],
    ] as const) {
      const got = await close(at)
      assert.equal(got.code, 1, at)
      assert.match(got.lines[0], why)
      assert.equal(JSON.stringify([relays(w.b), rawBox(w).messages.length]), before, at)
    }
    assert.deepEqual((await close(asked.id)).lines, [`RELAY-CLOSED-HERE ${asked.id}`])
    const [rec] = relays(w.b)
    assert.deepEqual([rec.state, rec.answeredBy, rec.closedBy, rec.answer], ["closed", "worker", "worker", "1시간"])
    assert.match(subjects(w, "[orch 질문 닫힘] ")[0].body, /^by: worker$/m)
  })
})

describe("맥이 보내는 답", () => {
  test("받은 적이 없거나 이 맥이 물은 질문이거나 답이 비었으면 거절하고 보내지 않는다", async () => {
    const { w, rec, answerA } = await received()
    const id = (n: number) => `${rec.handoff}-q${n}`
    await write(w, w.a, { ...rec, id: id(8), role: "ask" })
    const before = JSON.stringify([relays(w.a), rawBox(w).messages.length])
    for (const [at, text, code] of [
      [id(5), "1시간", 1],
      [id(8), "1시간", 1],
      [rec.id, " \n ", 2],
    ] as const) {
      const got = await answerA(text, {}, at)
      assert.equal(got.code, code, at)
      assert.match(got.lines[0], /^RELAY-REFUSED /, at)
      assert.equal(JSON.stringify([relays(w.a), rawBox(w).messages.length]), before, at)
    }
  })

  test("결정이 여럿인 질문의 답에 빠진 번호가 있으면 막고, 되물음과 결정 질문이 아닌 것은 번호를 묻지 않는다", async () => {
    const { w, rec, answerA } = await received()
    const many = `${DECISION}\n${other("캐시 크기")}`
    await write(w, w.a, { ...rec, body: many })
    assert.match((await answerA("D1=1시간")).lines[0], /^MISSING D2$/)
    assert.equal((await answerA("둘 다 언제까지인가", { followup: true })).code, 0)
    await write(w, w.a, { ...rec, body: many, kind: "confirm" })
    assert.equal((await answerA("D1=1시간")).code, 0)
  })

  test("다시 답하면 앞 답의 받음과 다시 보냄을 잊고, 되물음은 질문을 열어 두며 최종 답은 맥이 답한 것으로 닫는다", async () => {
    const { w, rec, answerA } = await received()
    const traces = { answerRetriedAt: LONG_AGO, answerAckedAt: LONG_AGO, answerNoticedAt: LONG_AGO, resendDue: true }
    const now = () => relays(w.a)[0]
    const clean = () => (["answerRetriedAt", "answerAckedAt", "answerNoticedAt", "resendDue"] as const).filter((key) => now()[key] !== undefined)
    await write(w, w.a, { ...rec, ...traces })
    await answerA(" 얼마나 자주 바뀌나 ", { followup: true })
    assert.deepEqual([now().state, now().answerType, now().answer, clean()], ["open", "followup", "얼마나 자주 바뀌나", []])
    assert.equal(cards(w.a)[0].state, "open")
    await write(w, w.a, { ...now(), ...traces })
    await answerA("1시간")
    assert.deepEqual([now().state, now().answeredBy, now().answerType, now().answerHash, clean()], ["answered", "mac", "answer", bodyHash("1시간"), []])
    assert.deepEqual([cards(w.a)[0].state, cards(w.a)[0].reason], ["cancelled", "chat"])
    assert.match((await answerA("1일")).lines[0], /이미 닫힌 질문이다/)
  })

  test("보내지 못한 답은 다시 보낼 차례로 적고, 비공개 낱말이 든 답은 보내지 않는다", async () => {
    const { w, rec, answerA } = await received()
    const sent = () => subjects(w, "[orch 답] ").length
    assert.match((await answerA("secretword 로 한다")).lines[0], /^RELAY-PRIVATE /)
    assert.deepEqual([sent(), relays(w.a)[0].blocked, relays(w.a)[0].answer], [0, 1, undefined])
    const failed = await answerA("1시간", {}, rec.id, { FAKE_ORCA_FAIL: "1" })
    assert.equal(failed.code, 0)
    assert.deepEqual([sent(), relays(w.a)[0].resendDue], [0, true])
  })
})

test("보내지 못한 되물음은 다음 틱에 되물음으로 다시 보내고, 받음이 없으면 30분 뒤 한 번 더 보낸 뒤 알린다", async () => {
  const { w, rec, answerA } = await received()
  assert.equal((await answerA("얼마나 자주 바뀌나", { followup: true }, rec.id, { FAKE_ORCA_FAIL: "1" })).code, 0)
  const start = Date.now()
  const tick = (minutes: number) => asMac(w, w.a, () => tickRecords(envOf(w.a, A, B), start + minutes * MIN))
  const questions = subjects(w, "[orch 질문] ").length
  assert.deepEqual([await tick(1), await tick(30), await tick(32), await tick(63)], [[`RELAY-RESENT ${rec.id} 답`], [], [`RELAY-RESENT ${rec.id} 답`], [`RELAY-UNACKED ${rec.id} 답`]])
  const sent = subjects(w, "[orch 답] ")
  assert.deepEqual(
    sent.map((m) => /^type: (\S+)$/m.exec(m.body)?.[1]),
    ["followup", "followup"],
  )
  assert.equal(subjects(w, "[orch 질문] ").length, questions, "받은 질문을 되보내지 않는다")
  assert.equal(relays(w.a)[0].state, "open")
})

test("주 Run 이 바뀔 때 한 질문의 카드를 옮기지 못해도 이유를 알리고, 그 질문과 나머지 질문을 모두 다시 알린다", async () => {
  const w = await relayWorld()
  ok(await ask(w))
  ok(await ask(w, other("캐시 크기")))
  ok(await syncA(w))
  const [first, second] = relays(w.a)
  // 첫 질문의 미리보기 자리에 폴더를 두어 쓰지 못하게 한다
  const preview = cards(w.a).find((card) => card.id === first.card)!.preview.path
  rmSync(preview)
  mkdirSync(preview)
  const lines = await asMac(w, w.a, () => renotice(envOf(w.a, A, B), "run_a2"))
  assert.match(lines[0], new RegExp(`^RELAY-WAIT ${first.id} 카드를 지금 주 Run 으로 옮기지 못했다: .`))
  assert.deepEqual(
    lines.slice(1),
    [first, second].map((rec) => `RELAY-QUESTION ${rec.id} ${B.environment} ${rec.issue}`),
  )
  assert.deepEqual(
    relays(w.a).map((rec) => rec.run),
    ["run_a", "run_a2"],
  )
})

describe("등록에서 빠진 상대와 둘 이상의 상대", () => {
  test("다시 보낼 때 그 기록의 상대에게만 보내고, 등록에서 빠진 상대의 것은 보내지 않는다", async () => {
    const w = await relayWorld()
    await askB(w, {})
    const [asked] = relays(w.b)
    const count = rawBox(w).messages.length
    await write(w, w.b, { ...asked, peer: C.id, resendDue: true, stepMark: undefined })
    const tick = () => asMac(w, w.b, () => tickRecords(envOf(w.b, B, A), Date.now()))
    assert.deepEqual(await tick(), [`RELAY-RESENT ${asked.id} 질문`])
    assert.deepEqual([rawBox(w).messages.length, rawBox(w).messages.at(-1)!.to], [count + 1, C.environment])
    await write(w, w.b, { ...asked, peer: "env-gone", resendDue: true, stepMark: undefined })
    assert.match((await tick())[0], /^RELAY-WAIT \S+ 질문을 다시 보내지 못했다: 상대 env-gone 가 저장소 경계 설정에 없다/)
    assert.equal(rawBox(w).messages.length, count + 1)
  })

  test("보드에서 사라진 기능의 질문이 무응답이어도 틱을 멈추지 않고 알린다", async () => {
    const w = await relayWorld()
    await askB(w, {})
    const [asked] = relays(w.b)
    writeFileSync(w.b.board, JSON.stringify({ items: [] }))
    await write(w, w.b, { ...asked, sentAt: LONG_AGO, retriedAt: "2026-01-01T00:30:00.000Z", stepMark: undefined })
    const lines = await asMac(w, w.b, () => tickRecords(envOf(w.b, B, A), Date.now()))
    assert.match(lines.join("\n"), /^RELAY-UNREACHABLE /m)
  })
})

const wait = (text: string) => /\[wait: ([^\]]*)\]/.exec(text)?.[1]

// 상대가 보낸 메시지를 lib 함수로 바로 처리하고, 그 사이 상대에게 보낸 받음의 결과를 함께 낸다
async function handle(w: RelayWorld, mac: Mac, message: Record<string, unknown>, offline = true) {
  const [self, peer] = mac === w.a ? [A, B] : [B, A]
  const before = subjects(w, "[orch 받음] ").length
  const got = await asMac(w, mac, () =>
    handleRelayMessage(envOf(mac, self, peer), { messageId: "msg_x", message: { from: peer.id, to: self.id, ...message } as RelayMessage, peer: peerOf(peer), runId: "run_x", offline }),
  )
  const acks = subjects(w, "[orch 받음] ")
    .slice(before)
    .map((m) => `${/^rev: (\S+)$/m.exec(m.body)![1]} ${/^result: (\S+)$/m.exec(m.body)![1]}`)
  return { ...got, acks }
}

const questionOf = (rec: RelayRecord, change: Partial<RelayRecord> = {}) => {
  const { id, rev, handoff, issue, kind, body } = { ...rec, ...change }
  return { type: "question", id, rev, handoff, issue, kind, body, hash: bodyHash(body) }
}

describe("질문이 여럿일 때의 보드 단계", () => {
  test("무응답은 그 기능의 질문이 이미 표시한 단계에 적고, 다른 기능의 표시나 앞의 열린 단계에 적지 않는다", async () => {
    const w = await relayWorld()
    await secondItem(w)
    for (const text of ["구현", "확인"]) ok(await board(w.b, "step-add", "issue-7", text))
    await askB(w, {})
    const [rec] = relays(w.b)
    const acked = { ...rec, ackedAt: LONG_AGO }
    const id = (n: number) => `${rec.handoff}-q${n}`
    ok(await board(w.b, "step-mark", "issue-7", "2", "plain"))
    await write(
      w,
      w.b,
      { ...acked, item: "issue-8", stepMark: { number: 2, mark: null, condition: null } },
      { ...rec, id: id(2), sentAt: LONG_AGO, retriedAt: "2026-01-01T00:30:00.000Z", stepMark: undefined },
      { ...acked, id: id(3), stepMark: { number: 3, mark: null, condition: null } },
    )
    await asMac(w, w.b, () => tickRecords(envOf(w.b, B, A), Date.now()))
    assert.deepEqual([wait(await textOf(w, "issue-7", 2)), wait(await textOf(w, "issue-7", 3))], [undefined, WAIT_UNREACHABLE])
  })

  test("보드 단계를 바꾸거나 되돌리지 못하면 알리고, 질문은 그대로 이어 간다", async () => {
    const w = await relayWorld()
    await askB(w, {})
    const gone = { ...relays(w.b)[0], stepMark: { number: 99, mark: null, condition: null } }
    await write(w, w.b, { ...gone, sentAt: LONG_AGO, retriedAt: "2026-01-01T00:30:00.000Z" })
    const lines = await asMac(w, w.b, () => tickRecords(envOf(w.b, B, A), Date.now()))
    assert.match(lines.join("\n"), /^RELAY-WAIT \S+ 보드 단계 표시를 바꾸지 못했다: .+\nRELAY-UNREACHABLE /)
    const closed = await asMac(w, w.b, () => closeRelay(envOf(w.b, B, A), gone.id, "session", "1시간"))
    assert.deepEqual([closed.code, relays(w.b)[0].state], [0, "closed"])
    assert.match(closed.lines.join("\n"), /RELAY-WAIT \S+ 보드 단계 표시를 되돌리지 못했다: ./)
  })

  test("열린 질문이 둘이어도 무응답인 질문을 고쳐 보내면 단계는 답을 기다리는 표시로 돌아오고, 다른 질문의 받음은 무응답 표시를 지우지 않는다", async () => {
    const w = await relayWorld()
    ok(await board(w.b, "step-add", "issue-7", "구현"))
    await askB(w, {})
    await askB(w, { body: other("둘째 질문") })
    const [first, second] = relays(w.b)
    await write(w, w.b, { ...first, unreachableAt: LONG_AGO })
    ok(await board(w.b, "step-mark", "issue-7", "2", "wait", WAIT_UNREACHABLE))
    await handle(w, w.b, { type: "ack", id: second.id, rev: 1, of: "question", result: "open" })
    assert.ok(relays(w.b)[1].ackedAt)
    assert.equal(wait(await textOf(w, "issue-7", 2)), WAIT_UNREACHABLE)
    await askB(w, { revise: first.id, body: other("고친 질문") })
    assert.equal(wait(await textOf(w, "issue-7", 2)), WAIT_ASKED)
    // 고치기 전 버전의 늦은 받음은 새 버전이 닿았다는 뜻이 아니다
    await handle(w, w.b, { type: "ack", id: first.id, rev: 1, of: "question", result: "open" })
    assert.equal(relays(w.b)[0].ackedAt, undefined)
    await handle(w, w.b, { type: "ack", id: first.id, rev: 2, of: "question", result: "open" })
    assert.ok(relays(w.b)[0].ackedAt)
  })
})

describe("맥이 받은 질문", () => {
  test("같은 질문이 다시 오면 답했거나 닫힌 기록을 다시 열지 않고 지금 상태로 회신한다", async () => {
    const { w, rec } = await received()
    for (const [state, want] of [
      ["answered", "1 open"],
      ["closed", "1 already-closed"],
    ] as const) {
      await write(w, w.a, { ...rec, state, answer: "1시간", answerSentAt: LONG_AGO })
      const got = await handle(w, w.a, questionOf(rec))
      assert.deepEqual([got.lines, got.acks], [[], [want]], state)
      assert.deepEqual([relays(w.a)[0].state, relays(w.a)[0].answer, cards(w.a).length], [state, "1시간", 1], state)
    }
  })

  test("새 버전이 오면 앞 버전에 보낸 답의 흔적을 모두 지우고 카드를 새 버전으로 바꾼다", async () => {
    const { w, rec } = await received()
    const traces = {
      answer: "1시간",
      answerHash: bodyHash("1시간"),
      answerType: "answer",
      answeredBy: "mac",
      answerSentAt: LONG_AGO,
      answerRetriedAt: LONG_AGO,
      answerAckedAt: LONG_AGO,
      answerNoticedAt: LONG_AGO,
      blocked: 1,
      resendDue: true,
    } as const
    await write(w, w.a, { ...rec, ...traces, state: "answered" })
    const got = await handle(w, w.a, questionOf(rec, { rev: 2, body: other("고친 질문") }))
    assert.deepEqual([got.lines, got.acks], [[`RELAY-QUESTION ${rec.id} ${B.environment} ${rec.issue}`], ["2 open"]])
    const [now] = relays(w.a)
    assert.deepEqual([now.state, now.rev, now.body, now.title], ["open", 2, other("고친 질문"), rec.title])
    for (const key of Object.keys(traces) as Array<keyof typeof traces>) assert.equal(now[key], undefined, key)
    assert.deepEqual(
      cards(w.a).map((card) => card.state),
      ["replaced", "open"],
    )
  })

  test("카드를 올리고 기록하기 전에 끊긴 질문을 다시 처리하면 이미 올린 카드를 쓴다", async () => {
    const { w, rec } = await received()
    rmSync(await asMac(w, w.a, () => handOverStatePath(w.a.repo, "relay", `${rec.id}.json`)))
    assert.deepEqual(relays(w.a), [])
    await handle(w, w.a, questionOf(rec), false)
    assert.deepEqual([relays(w.a)[0].id, relays(w.a)[0].title], [rec.id, rec.title])
    assert.deepEqual(
      cards(w.a).map((card) => card.state),
      ["open"],
    )
  })

  test("승인 파일이 깨져 있어도 받은 질문의 카드를 올리고 받음을 보낸다", async () => {
    const w = await relayWorld()
    await askB(w, {})
    const [asked] = relays(w.b)
    await asMac(w, w.a, () => approvalsFile(w.a.repo).write((path) => writeFileSync(path, "{")))
    const got = await handle(w, w.a, questionOf(asked))
    assert.deepEqual([got.outcome, got.acks], ["done", ["1 open"]], got.lines.join("\n"))
    assert.deepEqual(
      cards(w.a).map((card) => [card.id, card.state]),
      [[`relay-${asked.id}`, "open"]],
    )
  })

  test("닫힘 알림이 두 번 오면 한 번만 알리고 처음 닫은 까닭을 두며, 받음은 다시 보낸다", async () => {
    const { w, rec } = await received()
    const first = await handle(w, w.a, { type: "closed", id: rec.id, by: "worker" })
    assert.deepEqual([first.lines, first.acks, relays(w.a)[0].closedBy], [[`RELAY-CLOSED ${rec.id} 원격 세션에서 답했다`], ["1 applied"], "worker"])
    const again = await handle(w, w.a, { type: "closed", id: rec.id, by: "pull" })
    assert.deepEqual([again.lines, again.acks, relays(w.a)[0].closedBy], [[], ["1 applied"], "worker"])
  })
})

describe("원격이 받은 답과 맥이 받은 받음", () => {
  test("고치기 전 버전의 답은 적용하지 않고 stale 로, 같은 답이 다시 오면 applied 로 회신한다", async () => {
    const w = await relayWorld()
    await askB(w, {})
    const { id } = relays(w.b)[0]
    await askB(w, { revise: id, body: other("고친 질문") })
    const reply = (rev: number, body = "1시간") => ({ type: "answer", id, rev, answerType: "answer", hash: bodyHash(body), body })
    assert.deepEqual((await handle(w, w.b, reply(1))).acks, ["1 stale"])
    assert.equal(relays(w.b)[0].state, "open")
    assert.deepEqual((await handle(w, w.b, reply(2))).acks, ["2 applied"])
    assert.deepEqual((await handle(w, w.b, reply(2))).acks, ["2 applied"])
    assert.deepEqual((await handle(w, w.b, reply(2, "1일"))).acks, ["2 already-closed"])
    assert.equal(relays(w.b)[0].answer, "1시간")
  })

  test("답의 받음은 버전과 답의 종류가 맞을 때만 받은 것으로 적고, 이미 닫혔다는 받음은 한 번만 늦은 답으로 알린다", async () => {
    const { w, rec } = await received()
    const answered = { ...rec, rev: 2, state: "answered", answer: "1시간", answerSentAt: LONG_AGO } as const
    for (const [answerType, rev, result, acked, late] of [
      ["answer", 1, "applied", false, false],
      ["answer", 2, "open", false, false],
      ["answer", 2, "applied", true, false],
      ["answer", 2, "stale", true, false],
      ["answer", 2, "already-closed", true, true],
      ["followup", 2, "applied", false, false],
      ["followup", 2, "open", true, false],
    ] as const) {
      const name = `${answerType} ${rev} ${result}`
      await write(w, w.a, { ...answered, answerType })
      const got = await handle(w, w.a, { type: "ack", id: rec.id, rev, of: "answer", result })
      const [now] = relays(w.a)
      assert.deepEqual([got.lines, now.answerAckedAt !== undefined, now.state], [late ? [`RELAY-LATE ${rec.id}`] : [], acked, late ? "closed" : "answered"], name)
      assert.equal(cards(w.a)[0].state, late || cards(w.a)[0].reason === "late" ? "cancelled" : "open", name)
    }
    await write(w, w.a, { ...answered, answerType: "answer", answerAckedAt: LONG_AGO })
    assert.deepEqual((await handle(w, w.a, { type: "ack", id: rec.id, rev: 2, of: "answer", result: "already-closed" })).lines, [])
    assert.equal(relays(w.a)[0].answerAckedAt, LONG_AGO)
  })
})

test("다시 보낼 차례인 질문, 닫힘 알림, 답은 바로 보내고 보낸 때부터 처음처럼 다시 센다", async () => {
  const { w, rec } = await received()
  const [asked] = relays(w.b)
  const now = Date.parse("2026-02-01T00:00:00.000Z")
  const stamp = new Date(now).toISOString()
  const old = "2026-01-01T00:30:00.000Z"
  const id = (n: number) => `${asked.handoff}-q${n}`
  await write(
    w,
    w.b,
    { ...asked, sentAt: LONG_AGO, retriedAt: old, ackedAt: undefined, resendDue: true },
    { ...asked, id: id(2), state: "closed", closedSentAt: LONG_AGO, closedRetriedAt: old, resendDue: true, stepMark: undefined },
  )
  await write(w, w.a, { ...rec, state: "answered", answer: "1시간", answerSentAt: LONG_AGO, answerRetriedAt: old, resendDue: true })
  const tick = (mac: Mac, self: typeof C, peer: typeof C, at = now) => asMac(w, mac, () => tickRecords(envOf(mac, self, peer), at))
  assert.deepEqual(await tick(w.b, B, A), [`RELAY-RESENT ${id(1)} 질문`, `RELAY-RESENT ${id(2)} 닫힘 알림`])
  assert.deepEqual(await tick(w.a, A, B), [`RELAY-RESENT ${rec.id} 답`])
  const [question, closed] = relays(w.b)
  const [reply] = relays(w.a)
  assert.deepEqual([question.sentAt, question.retriedAt, question.resendDue], [stamp, undefined, undefined])
  assert.deepEqual([closed.closedSentAt, closed.closedRetriedAt, closed.resendDue], [stamp, undefined, undefined])
  assert.deepEqual([reply.answerSentAt, reply.answerRetriedAt, reply.resendDue], [stamp, undefined, undefined])
  assert.deepEqual([await tick(w.b, B, A, now + 29 * MIN), await tick(w.a, A, B, now + 29 * MIN)], [[], []])
})

describe("가져오기 요청", () => {
  test("원격은 되돌림을 마친 인계의 요청을 무시하고, 다시 온 요청이면 앞 실패를 잊는다", async () => {
    const w = await relayWorld()
    await askB(w, {})
    const [record] = readRecords(w.b.repo)
    const put = (change: object) => asMac(w, w.b, () => writeRecord(w.b.repo, { ...record, ...change }))
    await put({ pullDoneAt: LONG_AGO })
    assert.deepEqual((await handle(w, w.b, { type: "pull", id: record.id })).lines, [])
    assert.equal(relays(w.b)[0].state, "open")
    await put({ pullRequestedAt: LONG_AGO, pullFailedReason: "비공개 낱말" })
    assert.deepEqual((await handle(w, w.b, { type: "pull", id: record.id })).lines, [`HANDOFF-PULL-RECEIVED ${record.item} ${record.id}`])
    const [now] = readRecords(w.b.repo)
    assert.deepEqual([now.pullRequestedAt, now.pullFailedReason], [LONG_AGO, undefined])
  })

  test("맥은 받은 인계나 등록에서 빠진 상대의 인계를 요청하지 않는다. 보내지 못한 요청은 알리고, 다시 요청하면 처음부터 센다", async () => {
    const w = await relayWorld()
    const [sent] = readRecords(w.a.repo)
    const env = (over: Partial<Env> = {}): Env => ({ ...envOf(w.a, A, B), devices: new Map([[B.id, [B.device]]]), ...over })
    const pull = (id: string, over: Partial<Env> = {}, open = [sent.id], extra: NodeJS.ProcessEnv = {}) => asMac(w, w.a, () => pullHandoff(env(over), id, new Set(open)), extra)
    const got = "ho-20260101000000-recv"
    await asMac(w, w.a, () => writeRecord(w.a.repo, { ...sent, id: got, role: "receive" }))
    const count = rawBox(w).messages.length
    for (const [name, done, why] of [
      ["받은 인계", await pull(got, {}, [got]), /이 맥이 보낸 인계가 아니다/],
      ["등록에서 빠진 상대", await pull(sent.id, { peers: [C] }), /저장소 경계 설정에 없다/],
    ] as const) {
      assert.equal(done.code, 1, name)
      assert.match(done.lines[0], why, name)
    }
    const record = () => readRecords(w.a.repo).find((r) => r.id === sent.id)!
    assert.deepEqual([rawBox(w).messages.length, record().pullRequestedAt], [count, undefined])
    assert.match((await pull(sent.id, {}, [sent.id], { FAKE_ORCA_FAIL: "1" })).lines[0], /^HANDOFF-REFUSED 가져오기 요청을 보내지 못했다/)
    await asMac(w, w.a, () => writeRecord(w.a.repo, { ...record(), pullRequestedAt: LONG_AGO, pullRetriedAt: LONG_AGO, pullNoticedAt: LONG_AGO, pullSettledAt: LONG_AGO }))
    assert.deepEqual(await pull(sent.id), { code: 0, lines: [`HANDOFF-PULL ${sent.item} ${sent.id} ${B.environment}`] })
    const now = record()
    assert.notEqual(now.pullRequestedAt, LONG_AGO)
    assert.deepEqual([now.pullRetriedAt, now.pullNoticedAt, now.pullSettledAt, rawBox(w).messages.length], [undefined, undefined, undefined, count + 1])
  })
})
