// 원격 세션의 직접 답과 맥의 답이 엇갈릴 때, 같은 메시지가 두 번 올 때, 낮은 버전이 늦게 올 때 먼저 기록을 바꾼 쪽만 적용하는지 본다.
// 스펙: docs/features/orch/instance-distribution/spec.md 의 REQ20(중복과 순서), REQ21(먼저 닫은 쪽).
import assert from "node:assert/strict"
import fs, { mkdirSync, readFileSync, rmSync, writeFileSync } from "node:fs"
import { syncBuiltinESMExports } from "node:module"
import { dirname, join } from "node:path"
import { describe, test } from "node:test"
import { readRecords } from "../lib/distribution/handoff-records.ts"
import type { RunResult } from "../lib/proc.ts"
import { byEnvironment, handoff, ok, rawBox, send, syncA, syncB, world } from "../../tests/helpers/handoff-world.ts"
import { ask, board, cards, DECISION, idOf, relay, relays, relayTick, relayWorld, sent, subjects, workerState, type RelayWorld } from "../../tests/helpers/relay-world.ts"

// 질문 메시지는 나갔지만 명령이 결과를 받기 전에 끊긴 상태를 만든다
async function cutAsk(w: RelayWorld, call: () => Promise<{ status: number | null; stdout: string }>): Promise<void> {
  const key = w.a.env.ORCA!
  const orca = w.orca.get(key)!
  const before = subjects(w, "[orch 질문] ").length
  w.orca.set(key, (argv, env) => {
    const done = orca(argv, env)
    if (argv.some((arg) => arg.startsWith("[orch 질문] "))) throw new Error("끊김")
    return done
  })
  const got = await call()
  assert.notEqual(got.status, 0)
  assert.doesNotMatch(got.stdout, /RELAY-SENT/)
  w.orca.set(key, orca)
  assert.equal(subjects(w, "[orch 질문] ").length, before + 1)
}

const stepText = async (w: RelayWorld): Promise<string> => (JSON.parse((await board(w.b, "steps", "issue-7")).stdout) as Array<{ text: string }>)[1].text

describe("질문 전달의 엇갈림", () => {
  test("원격 세션이 먼저 닫으면 맥의 늦은 답은 적용하지 않고 맥에 RELAY-LATE 를 낸다", async () => {
    const w = await relayWorld()
    const id = idOf((await ask(w)).stdout)
    ok(await syncA(w))
    const closed = await relay(w.b, "close", id, "--by", "session", "--answer", "1일로 한다")
    ok(closed)
    assert.match(closed.stdout, new RegExp(`^RELAY-CLOSED-HERE ${id}\\. 다음: `, "m"))
    // 닫힘 알림이 닿기 전에 맥에서 답했다
    ok(await relay(w.a, "answer", id, "--answer", "1시간"))
    const back = await syncB(w)
    ok(back)
    assert.doesNotMatch(back.stdout, /RELAY-DELIVERED/)
    assert.equal(relays(w.b)[0].answer, "1일로 한다", "원격 세션의 답이 남는다")
    const late = await syncA(w)
    assert.match(late.stdout, new RegExp(`^RELAY-LATE ${id}$`, "m"))
    assert.equal(relays(w.a)[0].state, "closed")
  })

  test("맥의 답을 이미 적용했으면 원격 세션의 close 는 RELAY-ALREADY-CLOSED 와 1 이다", async () => {
    const w = await relayWorld()
    const id = idOf((await ask(w)).stdout)
    ok(await syncA(w))
    ok(await relay(w.a, "answer", id, "--answer", "1시간"))
    ok(await syncB(w))
    const closed = await relay(w.b, "close", id, "--by", "worker", "--answer", "1일")
    assert.equal(closed.status, 1)
    assert.match(closed.stdout, new RegExp(`^RELAY-ALREADY-CLOSED ${id} 맥의 답을 이미 적용했다`, "m"))
    assert.equal(subjects(w, "[orch 질문 닫힘] ").length, 0)
  })

  test("원격 세션이 닫으면 맥의 카드가 닫히고 RELAY-CLOSED 로 알린다", async () => {
    const w = await relayWorld()
    const id = idOf((await ask(w)).stdout)
    ok(await syncA(w))
    ok(await relay(w.b, "close", id, "--by", "session", "--answer", "1일"))
    const told = await syncA(w)
    assert.match(told.stdout, new RegExp(`^RELAY-CLOSED ${id} 원격 세션에서 답했다$`, "m"))
    assert.equal(cards(w.a)[0].state, "cancelled")
    const refused = await relay(w.a, "answer", id, "--answer", "1시간")
    assert.equal(refused.status, 1)
    ok(await syncB(w))
    assert.ok(relays(w.b)[0].closedAckedAt, "맥이 닫힘을 받았다고 회신한다")
  })

  test("같은 질문 메시지가 두 번 오면 카드를 하나만 두고 받음만 다시 보낸다", async () => {
    const w = await relayWorld()
    ok(await ask(w))
    const box = rawBox(w)
    const question = box.messages.find((m) => m.subject.startsWith("[orch 질문] "))!
    writeFileSync(w.box, JSON.stringify({ ...box, next: box.next + 1, messages: [...box.messages, { ...question, id: `msg_${box.next}`, sequence: box.next }] }))
    ok(await syncA(w))
    assert.equal(cards(w.a).length, 1)
    assert.equal(subjects(w, "[orch 받음] ").length, 2)
  })

  test("낮은 버전의 질문이 늦게 오면 적용하지 않고 stale 로 회신한다", async () => {
    const w = await relayWorld()
    const id = idOf((await ask(w)).stdout)
    ok(await relay(w.b, "ask", "--revise", id, "--question", DECISION.replace("1일", "1주")))
    // 우편함 순서를 바꿔 r2 가 먼저, r1 이 나중에 오게 한다
    const box = rawBox(w)
    const [r1, r2] = box.messages.filter((m) => m.subject.startsWith("[orch 질문] "))
    const rest = box.messages.filter((m) => m !== r1 && m !== r2)
    writeFileSync(w.box, JSON.stringify({ ...box, messages: [...rest, { ...r2, sequence: r1.sequence }, { ...r1, sequence: r2.sequence }] }))
    ok(await syncA(w))
    assert.equal(relays(w.a)[0].rev, 2)
    const acks = subjects(w, "[orch 받음] ").map((m) => /^result: (\S+)$/m.exec(m.body)?.[1])
    assert.deepEqual(acks, ["open", "stale"])
  })

  test("같은 답이 두 번 와도 worker 에게 한 번만 전한다", async () => {
    const w = await relayWorld()
    const id = idOf((await ask(w)).stdout)
    ok(await syncA(w))
    ok(await relay(w.a, "answer", id, "--answer", "1시간"))
    const box = rawBox(w)
    const answer = box.messages.find((m) => m.subject.startsWith("[orch 답] "))!
    writeFileSync(w.box, JSON.stringify({ ...box, next: box.next + 1, messages: [...box.messages, { ...answer, id: `msg_${box.next}`, sequence: box.next }] }))
    ok(await syncB(w))
    assert.equal(sent(w).filter((row) => row.kind === "reply").length, 1)
    assert.equal(JSON.parse(readFileSync(w.box, "utf8")).messages.filter((m: { subject: string; body: string }) => m.subject.startsWith("[orch 받음] ") && /^of: answer$/m.test(m.body)).length, 2)
  })

  test("되물음 뒤 맥이 옛 버전에 답하는 사이 원격이 새 버전을 보내면, 맥이 질문을 다시 열고 원격은 열린 채 기다린다", async () => {
    const w = await relayWorld()
    const id = idOf((await ask(w)).stdout)
    ok(await syncA(w))
    ok(await relay(w.a, "answer", id, "--answer", "값이 얼마나 자주 바뀌나", "--followup"))
    ok(await syncB(w))
    ok(await relay(w.b, "ask", "--revise", id, "--question", DECISION.replace("1일", "1주")))
    // 새 버전이 닿기 전에 사용자가 맥 카드의 옛 버전에 답했다
    ok(await relay(w.a, "answer", id, "--answer", "1시간"))
    ok(await syncB(w))
    assert.equal(relays(w.b)[0].state, "open", "원격은 옛 버전의 답을 버린다")
    const reopened = await syncA(w)
    assert.match(reopened.stdout, new RegExp(`^RELAY-QUESTION ${id} mac-b `, "m"))
    assert.equal(relays(w.a)[0].state, "open")
    assert.equal(relays(w.a)[0].rev, 2)
    assert.equal(cards(w.a).filter((c) => c.state === "open").length, 1, "새 버전의 카드가 다시 열린다")
    ok(await relay(w.a, "answer", id, "--answer", "1주"))
    ok(await syncB(w))
    assert.equal(relays(w.b)[0].state, "answered")
    assert.equal(relays(w.b)[0].answer, "1주")
  })

  test("되물음의 받음을 최종 답을 보낸 뒤 늦게 읽어도 최종 답을 받은 것으로 적지 않고, 잃은 최종 답을 다시 보낸다", async () => {
    const w = await relayWorld()
    const id = idOf((await ask(w)).stdout)
    ok(await syncA(w))
    ok(await relay(w.a, "answer", id, "--answer", "값이 얼마나 자주 바뀌나", "--followup"))
    ok(await syncB(w))
    ok(await relay(w.a, "answer", id, "--answer", "1시간"))
    // 최종 답 메시지를 잃는다. 맥은 되물음의 받음(result: open)만 읽는다
    const box = rawBox(w)
    const answers = box.messages.filter((m) => m.subject.startsWith("[orch 답] "))
    writeFileSync(w.box, JSON.stringify({ ...box, messages: box.messages.filter((m) => m !== answers[answers.length - 1]) }))
    ok(await syncA(w))
    assert.equal(relays(w.a)[0].answerAckedAt, undefined)
    assert.ok((await relayTick(w.a, "run_a", 31)).log.includes(`RELAY-RESENT ${id} 답`))
    ok(await syncB(w))
    assert.equal(relays(w.b)[0].state, "answered")
    assert.equal(relays(w.b)[0].answer, "1시간")
  })

  test("승인 카드를 올리지 못해 미룬 질문보다 닫힘 알림을 먼저 처리해도, 나중에 처리하는 질문의 카드를 열지 않는다", async () => {
    const w = await relayWorld()
    const id = idOf((await ask(w)).stdout)
    ok(await relay(w.b, "close", id, "--by", "session", "--answer", "1일"))
    // 미리보기 폴더 자리에 파일을 두어 승인 카드를 올리지 못하게 한다
    const previews = join(w.a.repo, ".orch", "previews")
    mkdirSync(dirname(previews), { recursive: true })
    writeFileSync(previews, "")
    const first = await syncA(w)
    assert.match(first.stdout, new RegExp(`^RELAY-WAIT ${id} 승인 카드를 올리지 못해`, "m"))
    assert.doesNotMatch(first.stdout, /HANDOFF-SKIP/)
    assert.equal(relays(w.a)[0].state, "closed")
    rmSync(previews)
    ok(await syncA(w))
    assert.equal(cards(w.a).filter((c) => c.state === "open").length, 0, "이미 닫힌 질문의 카드를 열지 않는다")
    assert.equal(relays(w.a)[0].state, "closed")
    const acks = subjects(w, "[orch 받음] ").map((m) => /^result: (\S+)$/m.exec(m.body)?.[1])
    assert.ok(acks.includes("already-closed"))
  })

  test("질문보다 먼저 처리한 닫힘 알림의 받음도 원격이 받아들여 닫힘 알림을 다시 보내지 않는다", async () => {
    const w = await relayWorld()
    const id = idOf((await ask(w)).stdout)
    ok(await relay(w.b, "close", id, "--by", "session", "--answer", "1일"))
    // 미리보기 폴더 자리에 파일을 두어 승인 카드를 올리지 못하게 한다. 맥은 질문을 미루고 닫힘 알림을 먼저 처리한다
    const previews = join(w.a.repo, ".orch", "previews")
    mkdirSync(dirname(previews), { recursive: true })
    writeFileSync(previews, "")
    ok(await syncA(w))
    assert.equal(relays(w.a)[0].state, "closed")
    const got = await syncB(w)
    ok(got)
    assert.doesNotMatch(got.stdout, /HANDOFF-SKIP/)
    assert.ok(relays(w.b)[0].closedAckedAt, "맥이 닫힘을 받았다는 회신을 적는다")
    const ticks = [...(await relayTick(w.b, "run_b", 31)).log, ...(await relayTick(w.b, "run_b", 62)).log]
    assert.deepEqual(
      ticks.filter((line) => /^RELAY-(RESENT|UNACKED)/.test(line)),
      [],
    )
  })

  test("이미 닫힌 질문에 보낸 되물음은 늦은 답으로 한 번 알리고, 받음이 없는 것으로 보아 다시 보내지 않는다", async () => {
    const w = await relayWorld()
    const id = idOf((await ask(w)).stdout)
    ok(await syncA(w))
    ok(await relay(w.b, "close", id, "--by", "session", "--answer", "1일"))
    // 닫힘 알림이 닿기 전에 맥에서 되물었다
    ok(await relay(w.a, "answer", id, "--answer", "값이 얼마나 자주 바뀌나", "--followup"))
    ok(await syncB(w))
    const late = await syncA(w)
    assert.match(late.stdout, new RegExp(`^RELAY-LATE ${id}$`, "m"))
    assert.ok(relays(w.a)[0].answerAckedAt)
    const ticks = [...(await relayTick(w.a, "run_a", 31)).log, ...(await relayTick(w.a, "run_a", 62)).log]
    assert.deepEqual(
      ticks.filter((line) => /^RELAY-(RESENT|UNACKED|LATE)/.test(line)),
      [],
    )
  })

  test("질문을 보낸 직후 끊겨도 기록이 남아, 문장을 바꿔 다시 물은 질문이 새 번호로 맥에 닿는다", async () => {
    const w = await relayWorld()
    ok(await board(w.b, "step-add", "issue-7", "구현"))
    await cutAsk(w, () => ask(w))
    const again = await ask(w, DECISION.replace("자주 새로 읽는다", "더 자주 새로 읽는다"))
    ok(again)
    ok(await syncA(w))
    const seen = relays(w.a).map((rec) => rec.body)
    assert.ok(
      seen.some((body) => body.includes("더 자주 새로 읽는다")),
      `다시 물은 질문이 맥에 없다: ${JSON.stringify(seen)}`,
    )
    assert.deepEqual(
      relays(w.a).map((rec) => rec.id),
      relays(w.b).map((rec) => rec.id),
    )
    assert.match(await stepText(w), /\[wait: 맥에 질문을 전하고 답을 기다린다\]/)
  })

  test("질문을 보낸 직후 끊긴 뒤 같은 질문을 다시 물어도 보드 단계는 답을 기다리는 표시다", async () => {
    const w = await relayWorld()
    ok(await board(w.b, "step-add", "issue-7", "구현"))
    await cutAsk(w, () => ask(w))
    ok(await ask(w))
    assert.equal(relays(w.b).length, 1)
    assert.match(await stepText(w), /\[wait: 맥에 질문을 전하고 답을 기다린다\]/)
  })

  for (const ticked of [false, true])
    test(`질문을 기록하고 보드에 표시하는 사이 끊겨도, ${ticked ? "틱이 질문을 보낸 뒤 " : ""}다시 물으면 표시하고 답을 받으면 되돌린다`, async (t) => {
      const w = await relayWorld()
      ok(await board(w.b, "step-add", "issue-7", "구현"))
      // 질문 기록을 두 번째로 쓸 때 끊긴다
      const rename = fs.renameSync
      let writes = 0
      const cut = t.mock.method(fs, "renameSync", (from: fs.PathLike, to: fs.PathLike) => {
        if (String(to).endsWith("-q1.json") && ++writes === 2) throw new Error("끊김")
        rename(from, to)
      })
      syncBuiltinESMExports()
      try {
        assert.notEqual((await ask(w)).status, 0)
      } finally {
        cut.mock.restore()
        syncBuiltinESMExports()
      }
      assert.equal(writes, 2)
      if (ticked) await relayTick(w.b, "run_b", 1)
      const again = await ask(w)
      ok(again)
      const id = relays(w.b)[0].id
      assert.match(again.stdout, new RegExp(`^RELAY-SAME ${id}`, "m"))
      assert.match(await stepText(w), /\[wait: 맥에 질문을 전하고 답을 기다린다\]/)
      if (!ticked) await relayTick(w.b, "run_b", 1)
      ok(await syncA(w))
      ok(await relay(w.a, "answer", id, "--answer", "1시간"))
      ok(await syncB(w))
      assert.equal(relays(w.b)[0].state, "answered")
      assert.equal(await stepText(w), "2. 구현")
    })

  test("보내지 못한 둘째 질문을 다시 물어도 첫 질문의 무응답 표시를 덮지 않는다", async () => {
    const w = await relayWorld()
    ok(await board(w.b, "step-add", "issue-7", "구현"))
    ok(await ask(w))
    await relayTick(w.b, "run_b", 31)
    await relayTick(w.b, "run_b", 62)
    const second = DECISION.replace("1일", "1주")
    await cutAsk(w, () => ask(w, second))
    assert.equal(relays(w.b).filter((rec) => rec.resendDue).length, 1)
    ok(await ask(w, second))
    assert.match(await stepText(w), /\[wait: 맥이 응답하지 않아 답을 기다린다\]/)
  })

  test("무응답으로 표시한 질문을 고쳐 보내다 끊겨도 보드 단계는 답을 기다리는 표시로 돌아온다", async () => {
    const w = await relayWorld()
    ok(await board(w.b, "step-add", "issue-7", "구현"))
    const id = idOf((await ask(w)).stdout)
    await relayTick(w.b, "run_b", 31)
    await relayTick(w.b, "run_b", 62)
    assert.match(await stepText(w), /\[wait: 맥이 응답하지 않아 답을 기다린다\]/)
    await cutAsk(w, () => relay(w.b, "ask", "--revise", id, "--question", DECISION.replace("1일", "1주")))
    ok(await syncA(w))
    ok(await syncB(w))
    assert.ok(relays(w.b)[0].ackedAt)
    assert.match(await stepText(w), /\[wait: 맥에 질문을 전하고 답을 기다린다\]/)
  })

  test("인계를 아직 받지 못한 원격에 가져오기가 먼저 닿아도, 인계를 받은 뒤 되돌린다", async () => {
    const w = world()
    byEnvironment(w)
    ok(await send(w))
    const id = readRecords(w.a.repo)[0].id
    ok(await handoff(w.a, "--pull", id))
    // GitHub 에 닿지 않는 틱은 인계 요청을 미루고 질문 전달 제목만 본다
    const offline = await handoff(w.b, "--sync", "--relay-only", "--run", "run_b")
    ok(offline)
    assert.equal(readRecords(w.b.repo).length, 0)
    const online = await syncB(w)
    ok(online)
    assert.match(online.stdout, new RegExp(`^HANDOFF-PULL-RECEIVED issue-7 ${id}$`, "m"))
    assert.ok(readRecords(w.b.repo).find((r) => r.id === id)?.pullDoneAt, "받은 기능을 되돌린다")
  })
})

// 가짜 orca 앞에 한 명령만 달리 답하는 함수를 끼운다. null 을 돌려주면 원래 가짜가 답한다. 되돌리는 함수를 돌려준다
function intercept(w: RelayWorld, answer: (argv: string[], pass: () => RunResult | null) => RunResult | null): () => void {
  const key = w.b.env.ORCA!
  const orca = w.orca.get(key)!
  w.orca.set(key, (argv, env) => answer(argv, () => orca(argv, env)) ?? orca(argv, env))
  return () => void w.orca.set(key, orca)
}

const reply = (result: unknown): RunResult => ({ code: 0, stdout: JSON.stringify({ ok: true, result }) + "\n", stderr: "", timedOut: false })
const refused: RunResult = { code: 1, stdout: JSON.stringify({ ok: false, error: { code: "unreachable", message: "닿지 못했다" } }) + "\n", stderr: "", timedOut: false }
const isInbox = (argv: string[], terminal: string) => argv[0] === "orchestration" && argv[1] === "inbox" && argv[argv.indexOf("--terminal") + 1] === terminal

const told = (tick: { notices: Array<{ kind: string; text: string }> }, id: string) =>
  tick.notices.filter((n) => /^RELAY-(ANSWER|DELIVERED)$/.test(n.kind) && n.text.startsWith(`${id} `)).map((n) => n.kind)

// 맥이 답을 보냈고 원격은 아직 받지 않았다
async function answered(): Promise<{ w: RelayWorld; id: string }> {
  const w = await relayWorld()
  const id = idOf((await ask(w)).stdout)
  ok(await syncA(w))
  ok(await relay(w.a, "answer", id, "--answer", "1시간"))
  return { w, id }
}

// 원격이 답을 기록하고 받음을 보낸 직후 프로세스가 끊겼다. 그 뒤의 Orca 호출은 모두 끊긴다
async function cutAfterRecord(w: RelayWorld): Promise<void> {
  let cut = false
  const restore = intercept(w, (argv) => {
    if (cut) throw new Error("끊김")
    cut = argv.some((arg) => arg.startsWith("[orch 받음] "))
    return null
  })
  await syncB(w)
  restore()
  assert.equal(relays(w.b)[0].state, "answered")
  assert.equal(relays(w.b)[0].deliveredAt, undefined)
  assert.equal(sent(w).filter((row) => row.kind === "reply").length, 0)
}

// worker 에게 답을 보낸 직후 끊겼다. 메시지는 닿았지만 deliveredAt 은 없다
async function cutAfterReply(w: RelayWorld): Promise<void> {
  const restore = intercept(w, (argv, pass) => {
    if (argv[1] !== "reply") return null
    pass()
    throw new Error("끊김")
  })
  await syncB(w)
  restore()
  assert.equal(sent(w).filter((row) => row.kind === "reply").length, 1)
  assert.equal(relays(w.b)[0].deliveredAt, undefined)
}

// 보낸 답이 worker 의 메일함에 보인다. 가짜 orca 의 메일함은 늘 비어 있다
const mailbox = (w: RelayWorld) =>
  intercept(w, (argv) =>
    isInbox(argv, "dispatch:ctx_1") ? reply({ messages: sent(w).map((row, at) => ({ id: `msg_r${at}`, thread_id: row.to, to_handle: "dispatch:ctx_1", body: row.body })) }) : null,
  )

describe("원격이 기록한 답을 worker 에게 전하기", () => {
  test("답을 기록한 직후 끊겨도 다음 틱이 worker 에게 한 번 전한다", async () => {
    const { w, id } = await answered()
    await cutAfterRecord(w)
    assert.deepEqual(told(await relayTick(w.b, "run_b", 1), id), ["RELAY-DELIVERED"])
    assert.ok(relays(w.b)[0].deliveredAt)
    assert.deepEqual(told(await relayTick(w.b, "run_b", 2), id), [])
    const replies = sent(w).filter((row) => row.kind === "reply")
    assert.equal(replies.length, 1)
    assert.match(replies[0].body, /1시간/)
  })

  test("worker 에게 보낸 직후 끊겼으면 메일함에 있는 답을 보고 다시 보내지 않는다", async () => {
    const { w, id } = await answered()
    await cutAfterReply(w)
    mailbox(w)
    assert.deepEqual(told(await relayTick(w.b, "run_b", 1), id), ["RELAY-DELIVERED"])
    assert.ok(relays(w.b)[0].deliveredAt)
    assert.equal(sent(w).filter((row) => row.kind === "reply").length, 1)
  })

  test("worker 에게 잠시 보내지 못하면 한 번만 알리고, 보낼 수 있게 된 틱에 전한다", async () => {
    const { w, id } = await answered()
    const restore = intercept(w, (argv) => (argv[1] === "reply" ? refused : null))
    assert.deepEqual(told(await relayTick(w.b, "run_b", 1), id), ["RELAY-ANSWER"])
    assert.deepEqual(told(await relayTick(w.b, "run_b", 2), id), [])
    restore()
    assert.deepEqual(told(await relayTick(w.b, "run_b", 3), id), ["RELAY-DELIVERED"])
    assert.equal(sent(w).filter((row) => row.kind === "reply").length, 1)
  })

  test("받을 worker 가 끝났으면 틱마다 다시 보내거나 알리지 않는다", async () => {
    const { w, id } = await answered()
    await cutAfterRecord(w)
    workerState(w, { ended: true })
    assert.deepEqual(told(await relayTick(w.b, "run_b", 1), id), ["RELAY-ANSWER"])
    const count = sent(w).length
    assert.deepEqual(told(await relayTick(w.b, "run_b", 2), id), [])
    assert.deepEqual(told(await relayTick(w.b, "run_b", 3), id), [])
    assert.equal(sent(w).length, count)
  })

  test("잠시 보내지 못해 알린 뒤 worker 가 끝나면, 코디네이터가 맡도록 한 번 더 알린다", async () => {
    const { w, id } = await answered()
    const restore = intercept(w, (argv) => (argv[1] === "reply" ? refused : null))
    assert.deepEqual(told(await relayTick(w.b, "run_b", 1), id), ["RELAY-ANSWER"])
    restore()
    workerState(w, { ended: true })
    const ended = await relayTick(w.b, "run_b", 2)
    assert.deepEqual(told(ended, id), ["RELAY-ANSWER"])
    assert.match(ended.notices.find((n) => n.kind === "RELAY-ANSWER")!.text, /다시 띄운 worker 에게 전하고/)
    assert.deepEqual(told(await relayTick(w.b, "run_b", 3), id), [])
  })

  test("worker 의 상태를 읽지 못해 알린 뒤 worker 가 끝났으면 한 번 더 알린다", async () => {
    const { w, id } = await answered()
    const restore = intercept(w, (argv) => (argv[1] === "worker-show" ? refused : null))
    assert.deepEqual(told(await relayTick(w.b, "run_b", 1), id), ["RELAY-ANSWER"])
    restore()
    workerState(w, { ended: true })
    assert.deepEqual(told(await relayTick(w.b, "run_b", 2), id), ["RELAY-ANSWER"])
    assert.deepEqual(told(await relayTick(w.b, "run_b", 3), id), [])
  })

  test("worker 의 dispatch 가 없어졌으면 끝난 것으로 보아 코디네이터에게 맡긴다", async () => {
    const { w, id } = await answered()
    intercept(w, (argv) =>
      argv[1] === "worker-show" ? { code: 1, stdout: JSON.stringify({ ok: false, error: { code: "dispatch_not_found", message: "없다" } }) + "\n", stderr: "", timedOut: false } : null,
    )
    const gone = await relayTick(w.b, "run_b", 1)
    assert.match(gone.notices.find((n) => n.kind === "RELAY-ANSWER")!.text, /다시 띄운 worker 에게 전하고/)
    assert.deepEqual(told(await relayTick(w.b, "run_b", 2), id), [])
  })

  test("worker 에게 보낸 직후 끊긴 사이 worker 가 끝났으면 다시 보내지 않고, 반영됐는지 확인하라고 한 번 알린다", async () => {
    const { w, id } = await answered()
    await cutAfterReply(w)
    workerState(w, { ended: true })
    mailbox(w)
    const ended = await relayTick(w.b, "run_b", 1)
    assert.deepEqual(told(ended, id), ["RELAY-ANSWER"])
    assert.match(ended.notices.find((n) => n.kind === "RELAY-ANSWER")!.text, /메일함에 이미 있/)
    assert.deepEqual(told(await relayTick(w.b, "run_b", 2), id), [])
    assert.equal(sent(w).filter((row) => row.kind === "reply").length, 1)
    assert.equal(relays(w.b)[0].deliveredAt, undefined)
  })

  for (const [what, blocked] of [
    ["메일함", (argv: string[]) => isInbox(argv, "dispatch:ctx_1")],
    ["worker 의 상태", (argv: string[]) => argv[1] === "worker-show"],
  ] as const)
    test(`${what}을 읽지 못하면 보내지 않고 한 번 알린 뒤, 읽을 수 있게 된 틱에 전한다`, async () => {
      const { w, id } = await answered()
      const restore = intercept(w, (argv) => (blocked(argv) ? refused : null))
      assert.deepEqual(told(await relayTick(w.b, "run_b", 1), id), ["RELAY-ANSWER"])
      assert.deepEqual(told(await relayTick(w.b, "run_b", 2), id), [])
      assert.equal(sent(w).filter((row) => row.kind === "reply").length, 0)
      restore()
      assert.deepEqual(told(await relayTick(w.b, "run_b", 3), id), ["RELAY-DELIVERED"])
    })

  test("worker 의 Run 이 지금 주 Run 과 달라도 전한 답을 틱마다 되풀이해 보내지 않는다", async () => {
    const { w, id } = await answered()
    assert.deepEqual(told(await relayTick(w.b, "run_b2", 1), id), ["RELAY-DELIVERED"])
    assert.deepEqual(told(await relayTick(w.b, "run_b2", 2), id), [])
    assert.equal(sent(w).filter((row) => row.kind === "reply").length, 1)
  })

  test("루프의 틱과 --sync 명령이 겹쳐도 한 번만 전한다", async () => {
    const { w } = await answered()
    await cutAfterRecord(w)
    await Promise.all([syncB(w), syncB(w)])
    assert.equal(sent(w).filter((row) => row.kind === "reply").length, 1)
  })
})
