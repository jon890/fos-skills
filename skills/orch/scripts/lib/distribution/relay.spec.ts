// 원격 인스턴스가 맥의 답을 worker 에게 보냈지만 갔는지 모를 때 다시 보내지 않는지 본다. 답이 늦게 worker 의 메일함에 보이면 전한 것으로 적는다.
// 그 밖의 전달과 끊김은 relay/relay-race.spec.ts 가 본다. 프로세스를 띄우지 않는다.
import assert from "node:assert/strict"
import { test } from "node:test"
import type { RunResult } from "../proc.ts"
import { ok, syncA, syncB } from "../../../tests/helpers/handoff-world.ts"
import { ask, idOf, relay, relays, relayTick, relayWorld, workerState, type RelayWorld } from "../../../tests/helpers/relay-world.ts"

const answer = (result: unknown): RunResult => ({ code: 0, stdout: JSON.stringify({ ok: true, result }) + "\n", stderr: "", timedOut: false })
const failed = (code: string, message: string): RunResult => ({ code: 1, stdout: JSON.stringify({ ok: false, error: { code, message } }) + "\n", stderr: "", timedOut: false })
const LOST: [string, () => RunResult][] = [
  ["시간을 넘겼으면", () => ({ code: 124, stdout: "", stderr: "", timedOut: true })],
  ["이미 반영됐을 수 있다는 답을 받았으면", () => failed("runtime_unavailable", "the request may already have taken effect")],
]
const told = (tick: { notices: Array<{ kind: string; text: string }> }, id: string) => tick.notices.filter((n) => /^RELAY-(ANSWER|DELIVERED)$/.test(n.kind) && n.text.startsWith(`${id} `))
const kinds = (tick: Parameters<typeof told>[0], id: string) => told(tick, id).map((n) => n.kind)

// 맥이 답을 보냈고 원격은 아직 받지 않았다. reply 는 worker 에게 답을 다는 Orca 명령의 결과이고, null 이면 원래 가짜가 답한다
async function answered() {
  const w: RelayWorld = await relayWorld()
  const id = idOf((await ask(w)).stdout)
  ok(await syncA(w))
  ok(await relay(w.a, "answer", id, "--answer", "1시간"))
  const orca = w.orca.get(w.b.env.ORCA!)!
  const state = { reply: null as (() => RunResult) | null, bodies: [] as string[], arrived: false }
  w.orca.set(w.b.env.ORCA!, (argv, env) => {
    if (argv[1] === "reply") {
      state.bodies.push(argv[argv.indexOf("--body") + 1])
      if (state.reply) return state.reply()
    }
    if (state.arrived && argv[1] === "inbox" && argv[argv.indexOf("--terminal") + 1] === "dispatch:ctx_1") return answer({ messages: [{ id: "msg_late", body: state.bodies[0] }] })
    return orca(argv, env)
  })
  return { w, id, state }
}

for (const [name, lost] of LOST) {
  test(`답을 보내다 ${name} 메일함에 아직 없어도 다시 보내지 않고, 늦게 보이면 전한 것으로 적는다`, async () => {
    const { w, id, state } = await answered()
    state.reply = lost
    const first = told(await relayTick(w.b, "run_b", 1), id)
    assert.deepEqual(
      first.map((n) => n.kind),
      ["RELAY-ANSWER"],
    )
    state.reply = null
    assert.deepEqual(kinds(await relayTick(w.b, "run_b", 2), id), [])
    await syncB(w)
    assert.equal(state.bodies.length, 1, "다시 보내지 않는다")
    state.arrived = true
    assert.deepEqual(kinds(await relayTick(w.b, "run_b", 3), id), ["RELAY-DELIVERED"])
    assert.ok(relays(w.b)[0].deliveredAt)
    assert.equal(state.bodies.length, 1)
    assert.match(first[0].text, /갔는지 모른다.*받지 않았을 때만/)
  })

  test(`답을 보내다 ${name} 그 뒤 worker 가 끝났을 때 다시 보내지 않고 한 번 더 알린다`, async () => {
    const { w, id, state } = await answered()
    state.reply = lost
    await relayTick(w.b, "run_b", 1)
    state.reply = null
    workerState(w, { ended: true })
    const ended = told(await relayTick(w.b, "run_b", 2), id)
    assert.deepEqual(
      ended.map((n) => n.kind),
      ["RELAY-ANSWER"],
    )
    assert.deepEqual(kinds(await relayTick(w.b, "run_b", 3), id), [])
    assert.equal(state.bodies.length, 1, "다시 보내지 않는다")
    assert.match(ended[0].text, /답이 반영됐는지 먼저 보고/)
  })
}

test("갔는지 모르는 답은 주 Run 이 바뀌어 다시 알릴 때도 화면을 먼저 확인하라고 한다", async () => {
  const { w, id, state } = await answered()
  state.reply = LOST[0][1]
  await relayTick(w.b, "run_b", 1)
  const again = told(await relayTick(w.b, "run_b2", 2), id)
  assert.deepEqual(
    again.map((n) => n.kind),
    ["RELAY-ANSWER"],
  )
  assert.match(again[0].text, /갔는지 모른다.*받지 않았을 때만/)
  assert.equal(state.bodies.length, 1)
})

test("거절돼 알린 답을 다시 보내다 갔는지 모르게 되면 확인하라고 새로 알리고 멈춘다", async () => {
  const { w, id, state } = await answered()
  state.reply = () => failed("send_failed", "거절")
  assert.match(told(await relayTick(w.b, "run_b", 1), id)[0].text, /다음 틱부터 알림 없이 다시 전한다/)
  state.reply = LOST[0][1]
  assert.match(told(await relayTick(w.b, "run_b", 2), id)[0].text, /갔는지 모른다/)
  const count = state.bodies.length
  state.reply = null
  assert.deepEqual(kinds(await relayTick(w.b, "run_b", 3), id), [])
  assert.equal(state.bodies.length, count)
})
