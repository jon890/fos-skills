// 원격 인스턴스가 맥의 답을 worker 에게 보냈지만 갔는지 모를 때 다시 보내지 않는지 본다. 답이 늦게 worker 의 메일함에 보이면 전한 것으로 적는다.
// 알림은 루프의 분배 단계(loop/steps/distribute.ts)로 보내, Run 으로 가는 알림이 실패한 틱까지 본다.
// 그 밖의 전달과 끊김은 relay/relay-race.spec.ts 가 본다. 프로세스를 띄우지 않는다.
import assert from "node:assert/strict"
import { test } from "node:test"
import type { RunResult } from "../proc.ts"
import type { StepContext, StepState } from "../../loop/steps/context.ts"
import { distributeStep } from "../../loop/steps/distribute.ts"
import { asMac, ok, syncA, syncB } from "../../../tests/helpers/handoff-world.ts"
import { ask, idOf, MIN, relay, relays, relayWorld, workerState, type RelayWorld } from "../../../tests/helpers/relay-world.ts"
import { relaySyncTick } from "./distribute.ts"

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
  const { w, state, tick } = await answered()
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
  const { w, state, tick } = await answered()
  state.reply = () => failed("send_failed", "거절")
  assert.match((await tick("run_b", 1))[0].text, /다음 틱부터 알림 없이 다시 전한다/)
  state.reply = LOST[0][1]
  assert.match((await tick("run_b", 2))[0].text, /갔는지 모른다/)
  const count = state.bodies.length
  state.reply = null
  assert.deepEqual(kinds(await tick("run_b", 3)), [])
  assert.equal(state.bodies.length, count)
})
