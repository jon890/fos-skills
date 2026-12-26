// 원격 인스턴스가 맥의 답을 worker 에게 보냈지만 갔는지 모를 때 다시 보내지 않는지 본다. 답이 늦게 worker 의 메일함에 보이면 전한 것으로 적는다.
// 알림은 루프의 분배 단계(loop/steps/distribute.ts)로 보내, Run 으로 가는 알림이 실패한 틱까지 본다.
// 등록한 상대나 기록과 맞지 않는 메시지를 적용하지 않는지, 가져오기와 답이 기록을 어떻게 바꾸는지는 lib 함수를 바로 불러 본다.
// 그 밖의 전달과 끊김은 relay/relay-race.spec.ts 가 본다. 프로세스를 띄우지 않는다.
import assert from "node:assert/strict"
import { readFileSync, writeFileSync } from "node:fs"
import { describe, test } from "node:test"
import { bodyHash, type RelayMessage } from "../../core/relay.ts"
import type { RunResult } from "../proc.ts"
import type { StepContext, StepState } from "../../loop/steps/context.ts"
import { distributeStep } from "../../loop/steps/distribute.ts"
import { A, asMac, B, ok, rawBox, syncA, syncB, type Mac } from "../../../tests/helpers/handoff-world.ts"
import { ask, board, cards, DECISION, idOf, MIN, relay, relays, relayTick, relayWorld, subjects, workerState, type RelayWorld } from "../../../tests/helpers/relay-world.ts"
import { relaySyncTick } from "./distribute.ts"
import { readRecords, writeRecord, type Env } from "./handoff-records.ts"
import { answerTold, askRelay, closeOpenForPull, closeRelaysOfHandoff, handleRelayMessage } from "./relay.ts"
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
