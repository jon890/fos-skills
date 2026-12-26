// 상주 루프의 질문 전달 틱(lib/distribution/distribute.ts 의 relaySyncTick)이 받음 없는 질문과 답을 다시 보내고, 그 뒤 한 번 알리며,
// 주소 변경과 GitHub 에 닿지 않는 틱에도 질문 전달을 이어 가는지 본다. 시계는 틱의 지금 시각 인자로 바꾼다.
// 스펙: docs/features/orch/instance-distribution/spec.md 의 REQ20(다시 보내기), REQ23(무응답 표시), REQ24(루프에서 도는 자리).
import assert from "node:assert/strict"
import { readFileSync, writeFileSync } from "node:fs"
import { join } from "node:path"
import { describe, test } from "node:test"
import { bodyHash } from "../../core/relay.ts"
import { putRecord, request } from "../../../tests/fixtures/verification-events.ts"
import { editLedger, endByHandoff } from "./handoff-ledger.ts"
import { readRecords, writeRecord, type Env, type HandoffRecord } from "./handoff-records.ts"
import { writeRelay, type RelayRecord } from "./relay-records.ts"
import { markResend, renotice } from "./relay.ts"
import { asMac, B, byEnvironment, gitIn, handedOver, handoff, items, notifyAddress, ok, send, syncA, syncB, world, type World } from "../../../tests/helpers/handoff-world.ts"
import { ask, board, cards, DECISION, idOf, relay, relays, relayTick, relayWorld, subjects, workerState } from "../../../tests/helpers/relay-world.ts"

// 주 Run 에 알린 줄(notices)과 loop.log 에만 남는 줄(RELAY-RESENT 같은)을 함께 본다. 알림 줄은 log 에도 있다
const kinds = (tick: { log: string[] }) => tick.log
const told = (tick: { notices: Array<{ kind: string; text: string }> }) => tick.notices.map((n) => `${n.kind} ${n.text}`)

describe("질문 전달의 다시 보내기", () => {
  test("받음 없이 30분이면 질문을 다시 보내고, 다시 30분이면 보드 단계를 무응답으로 바꿔 한 번 알린다", async () => {
    const w = await relayWorld()
    ok(await board(w.b, "step-add", "issue-7", "구현"))
    const id = idOf((await ask(w)).stdout)
    assert.deepEqual(
      kinds(await relayTick(w.b, "run_b", 29)).filter((k) => k.startsWith("RELAY-")),
      [],
    )
    assert.ok(kinds(await relayTick(w.b, "run_b", 31)).includes(`RELAY-RESENT ${id} 질문`))
    assert.equal(subjects(w, "[orch 질문] ").length, 2)
    const unreachable = kinds(await relayTick(w.b, "run_b", 62))
    assert.ok(
      unreachable.some((k) => k.startsWith(`RELAY-UNREACHABLE ${id} issue-7 `)),
      unreachable.join("\n"),
    )
    assert.match((JSON.parse((await board(w.b, "steps", "issue-7")).stdout) as Array<{ text: string }>)[1].text, /\[wait: 맥이 응답하지 않아 답을 기다린다\]/)
    assert.deepEqual(
      kinds(await relayTick(w.b, "run_b", 120)).filter((k) => k.startsWith("RELAY-UNREACHABLE")),
      [],
      "한 번만 알린다",
    )
    // 늦게라도 맥이 받으면 기다림 표시를 질문 대기로 되돌린다
    ok(await syncA(w))
    ok(await syncB(w))
    assert.match((JSON.parse((await board(w.b, "steps", "issue-7")).stdout) as Array<{ text: string }>)[1].text, /\[wait: 맥에 질문을 전하고 답을 기다린다\]/)
    assert.equal(relays(w.b)[0].unreachableAt, undefined)
  })

  test("무응답으로 표시한 질문을 원격 세션이 닫은 뒤 맥의 받음이 늦게 와도 되돌린 보드 단계를 다시 기다림으로 바꾸지 않는다", async () => {
    const w = await relayWorld()
    ok(await board(w.b, "step-add", "issue-7", "구현"))
    const id = idOf((await ask(w)).stdout)
    await relayTick(w.b, "run_b", 31)
    await relayTick(w.b, "run_b", 62)
    ok(await relay(w.b, "close", id, "--answer", "1일"))
    ok(await syncA(w))
    ok(await syncB(w))
    assert.ok(relays(w.b)[0].ackedAt)
    assert.doesNotMatch((JSON.parse((await board(w.b, "steps", "issue-7")).stdout) as Array<{ text: string }>)[1].text, /wait:/)
  })

  test("무응답으로 표시한 질문을 고쳐 보내 맥이 받으면 보드 단계를 답을 기다리는 표시로 되돌린다", async () => {
    const w = await relayWorld()
    ok(await board(w.b, "step-add", "issue-7", "구현"))
    const id = idOf((await ask(w)).stdout)
    await relayTick(w.b, "run_b", 31)
    await relayTick(w.b, "run_b", 62)
    const step = async () => (JSON.parse((await board(w.b, "steps", "issue-7")).stdout) as Array<{ text: string }>)[1].text
    assert.match(await step(), /\[wait: 맥이 응답하지 않아 답을 기다린다\]/)
    ok(await relay(w.b, "ask", "--revise", id, "--question", DECISION.replace("1일", "1주")))
    ok(await syncA(w))
    ok(await syncB(w))
    assert.ok(relays(w.b)[0].ackedAt)
    assert.match(await step(), /\[wait: 맥에 질문을 전하고 답을 기다린다\]/)
  })

  test("맥이 보낸 답에 받음이 없으면 30분 뒤 다시 보내고, 그 뒤 RELAY-UNACKED 로 한 번 알린다", async () => {
    const w = await relayWorld()
    const id = idOf((await ask(w)).stdout)
    ok(await syncA(w))
    ok(await relay(w.a, "answer", id, "--answer", "1시간"))
    assert.ok(kinds(await relayTick(w.a, "run_a", 31)).includes(`RELAY-RESENT ${id} 답`))
    assert.equal(subjects(w, "[orch 답] ").length, 2)
    assert.ok(kinds(await relayTick(w.a, "run_a", 62)).includes(`RELAY-UNACKED ${id} 답`))
    assert.ok(!kinds(await relayTick(w.a, "run_a", 120)).includes(`RELAY-UNACKED ${id} 답`), "한 번만 알린다")
  })

  test("원격 세션이 닫은 질문의 닫힘 알림에 받음이 없으면 30분 뒤 다시 보내고 그 뒤 한 번 알린다", async () => {
    const w = await relayWorld()
    const id = idOf((await ask(w)).stdout)
    ok(await relay(w.b, "close", id, "--answer", "1일"))
    assert.ok(kinds(await relayTick(w.b, "run_b", 31)).includes(`RELAY-RESENT ${id} 닫힘 알림`))
    assert.equal(subjects(w, "[orch 질문 닫힘] ").length, 2)
    assert.ok(told(await relayTick(w.b, "run_b", 62)).includes(`RELAY-UNACKED ${id} 닫힘 알림`))
    assert.ok(!told(await relayTick(w.b, "run_b", 120)).includes(`RELAY-UNACKED ${id} 닫힘 알림`), "한 번만 알린다")
  })

  test("질문 둘이 엇갈린 순서로 닫혀도 마지막 질문이 닫힐 때 보드 단계를 원래 표시로 되돌린다", async () => {
    const w = await relayWorld()
    ok(await board(w.b, "step-add", "issue-7", "구현"))
    const first = idOf((await ask(w)).stdout)
    const second = idOf((await ask(w, DECISION.replace("캐시 만료 시간", "캐시 크기"))).stdout)
    ok(await relay(w.b, "close", first, "--answer", "1일"))
    assert.match((JSON.parse((await board(w.b, "steps", "issue-7")).stdout) as Array<{ text: string }>)[1].text, /\[wait: 맥에 질문을 전하고 답을 기다린다\]/, "열린 질문이 남아 기다린다")
    ok(await relay(w.b, "close", second, "--answer", "작게"))
    assert.doesNotMatch((JSON.parse((await board(w.b, "steps", "issue-7")).stdout) as Array<{ text: string }>)[1].text, /wait:/)
  })

  test("나중 질문이 먼저 닫혀도 원래 표시는 남은 질문에 그대로 있고, 다 닫히면 한 번만 되돌린다", async () => {
    const w = await relayWorld()
    ok(await board(w.b, "step-add", "issue-7", "구현"))
    ok(await board(w.b, "step-mark", "issue-7", "2", "wait", "배포 창이 열린다"))
    const step = async () => (JSON.parse((await board(w.b, "steps", "issue-7")).stdout) as Array<{ text: string }>)[1].text
    const [first, second, third] = [
      idOf((await ask(w)).stdout),
      idOf((await ask(w, DECISION.replace("캐시 만료 시간", "캐시 크기"))).stdout),
      idOf((await ask(w, DECISION.replace("캐시 만료 시간", "캐시 위치"))).stdout),
    ]
    ok(await relay(w.b, "close", second, "--answer", "작게"))
    ok(await relay(w.b, "close", first, "--answer", "1일"))
    assert.match(await step(), /\[wait: 맥에 질문을 전하고 답을 기다린다\]/, "열린 질문이 남아 기다린다")
    ok(await relay(w.b, "close", third, "--answer", "메모리"))
    assert.match(await step(), /\[wait: 배포 창이 열린다\]/)
    assert.deepEqual(
      relays(w.b).filter((r) => r.stepMark),
      [],
      "표시가 남은 기록이 있으면 다음 틱이 그 뒤에 바뀐 단계를 옛 표시로 덮는다",
    )
  })

  for (const [name, change] of [
    ["맥의 답을 기록한", { state: "answered", answeredBy: "mac", answer: "1시간", answerHash: bodyHash("1시간") }],
    ["원격 세션의 답으로 질문을 닫은", { state: "closed", answeredBy: "session", closedBy: "session", answer: "1시간" }],
  ] as const) {
    test(`${name} 직후 끊겨 보드 단계가 답을 기다리는 표시로 남으면 다음 틱이 원래 표시로 되돌린다`, async () => {
      const w = await relayWorld()
      ok(await board(w.b, "step-add", "issue-7", "구현"))
      const step = async () => (JSON.parse((await board(w.b, "steps", "issue-7")).stdout) as Array<{ text: string }>)[1].text
      const id = idOf((await ask(w)).stdout)
      ok(await syncA(w))
      if (change.state === "answered") ok(await relay(w.a, "answer", id, "--answer", "1시간"))
      // 기록만 바꾸고 보드를 고치기 전에 끊긴 실행이 남기는 상태다. 맥의 답 메시지는 아직 읽은 것으로 적히지 않았다
      await asMac(w, w.b, () => writeRelay(w.b.repo, { ...relays(w.b)[0], ...change }))
      assert.match(await step(), /\[wait: 맥에 질문을 전하고 답을 기다린다\]/)
      await relayTick(w.b, "run_b", 1)
      assert.doesNotMatch(await step(), /wait:/)
      assert.equal(relays(w.b)[0].stepMark, undefined)
    })
  }

  test("보내지 못한 질문은 다음 틱에 바로 다시 보낸다", async () => {
    const w = await relayWorld()
    const failed = await relay(
      { ...w.b, env: { ...w.b.env, FAKE_ORCA_FAIL: "1" } },
      "ask",
      "issue-7",
      "--kind",
      "confirm",
      "--question",
      "스펙을 확인해 달라: https://github.com/jon890/fos-skills/blob/feat/x/docs/spec.md",
    )
    ok(failed)
    const id = /^RELAY-WAIT (\S+) 질문을 보내지 못했다/m.exec(failed.stdout)?.[1]
    assert.ok(id, failed.stdout)
    assert.equal(relays(w.b)[0].resendDue, true)
    assert.ok(kinds(await relayTick(w.b, "run_b", 1)).includes(`RELAY-RESENT ${id} 질문`))
    assert.equal(subjects(w, "[orch 질문] ").length, 1)
    assert.equal(relays(w.b)[0].resendDue, undefined)
  })

  test("보내지 못한 답과 닫힘 알림도 다음 틱에 바로 한 번 다시 보내고, 그 뒤에는 처음부터 30분을 센다", async () => {
    const fail = { FAKE_ORCA_FAIL: "1" }
    const w = await relayWorld()
    const id = idOf((await ask(w)).stdout)
    ok(await syncA(w))
    for (const [mac, run, args, prefix, what] of [
      [w.a, "run_a", ["answer", id, "--answer", "1시간"], "[orch 답] ", "답"],
      [w.b, "run_b", ["close", id, "--answer", "1일"], "[orch 질문 닫힘] ", "닫힘 알림"],
    ] as const) {
      const failed = await relay({ ...mac, env: { ...mac.env, ...fail } }, ...args)
      ok(failed)
      assert.match(failed.stdout, new RegExp(`^RELAY-WAIT ${id} .* 보내지 못했다`, "m"))
      assert.equal(relays(mac)[0].resendDue, true)
      const resent = async (minutes: number) => kinds(await relayTick(mac, run, minutes)).filter((k) => k === `RELAY-RESENT ${id} ${what}`).length
      assert.deepEqual([await resent(20), await resent(21), await resent(49), await resent(51)], [1, 0, 0, 1], what)
      assert.equal(subjects(w, prefix).length, 2, what)
    }
  })

  test("한 번 다시 보낸 뒤 상대의 주소가 바뀌면 새 주소로 보낸 때부터 다시 30분을 세고 다시 보낸다", async () => {
    const w = await relayWorld()
    const id = idOf((await ask(w)).stdout)
    ok(await syncA(w))
    ok(await relay(w.a, "answer", id, "--answer", "1시간"))
    ok(await relay(w.b, "close", id, "--answer", "1일"))
    for (const [mac, run, what] of [
      [w.a, "run_a", "답"],
      [w.b, "run_b", "닫힘 알림"],
    ] as const) {
      const lines = async (minutes: number, env?: NodeJS.ProcessEnv) => kinds(await relayTick(mac, run, minutes, { env })).flatMap((k) => /^RELAY-(?:RESENT .*|UNACKED .*|WAIT \S+)/.exec(k)?.[0] ?? [])
      // 받은편지함은 읽지 않게 비워 둔다
      const box = readFileSync(w.box, "utf8")
      writeFileSync(w.box, JSON.stringify({ next: 100, messages: [] }))
      assert.deepEqual(await lines(31, { FAKE_ORCA_FAIL: "1" }), [`RELAY-WAIT ${id}`], "보내지 못하면 보냈다고 하지 않는다")
      await asMac(w, mac, () => markResend({ repo: mac.repo } as Env, relays(mac)[0].peer))
      assert.deepEqual(
        [await lines(50), await lines(79), await lines(81), await lines(112)],
        [[`RELAY-RESENT ${id} ${what}`], [], [`RELAY-RESENT ${id} ${what}`], [`RELAY-UNACKED ${id} ${what}`]],
        what,
      )
      writeFileSync(w.box, box)
    }
  })

  test("맥의 가져오기 요청에 답이 없으면 30분 뒤 한 번만 다시 보내고, 그 뒤 한 번만 알린다", async () => {
    const w = await relayWorld()
    byEnvironment(w)
    const [{ id, item }] = readRecords(w.a.repo)
    ok(await handoff(w.a, "--pull", id))
    const pulls = async (minutes: number, env?: NodeJS.ProcessEnv) =>
      told(await relayTick(w.a, "run_a", minutes, { env }))
        .filter((k) => k.includes(` ${id}`))
        .map((k) => k.split(" 가져오기")[0])
    assert.deepEqual(await pulls(29), [])
    assert.deepEqual(await pulls(31, { FAKE_ORCA_FAIL: "1" }), [`RELAY-WAIT ${id}`], "보내지 못하면 보냈다고 하지 않는다")
    assert.deepEqual([await pulls(32), await pulls(60)], [[], []])
    assert.deepEqual(await pulls(62), [`HANDOFF-PULL-UNANSWERED ${item} ${id}`])
    assert.deepEqual(await pulls(120), [])
    // 요청을 받아 돌려준 쪽은 같은 시각이 지나도 요청을 되보내지 않는다
    ok(await syncB(w))
    const asked = subjects(w, "[orch 가져오기] ").length
    assert.ok(readRecords(w.b.repo).find((r) => r.id === id)?.pullRequestedAt)
    await relayTick(w.b, "run_b", 31)
    assert.equal(subjects(w, "[orch 가져오기] ").length, asked)
  })

  test("바로 다시 보내기도 실패하면 틱마다 되풀이하지 않고 30분 다시 보내기와 무응답 알림 규칙으로 넘어간다", async () => {
    const w = await relayWorld()
    const fail = { FAKE_ORCA_FAIL: "1" }
    const failed = await relay({ ...w.b, env: { ...w.b.env, ...fail } }, "ask", "issue-7", "--question", DECISION)
    const id = /^RELAY-WAIT (\S+) /m.exec(failed.stdout)![1]
    assert.equal(told(await relayTick(w.b, "run_b", 1, { env: fail })).filter((k) => k.startsWith(`RELAY-WAIT ${id} `)).length, 1)
    assert.equal(relays(w.b)[0].resendDue, undefined)
    assert.deepEqual(
      told(await relayTick(w.b, "run_b", 2, { env: fail })).filter((k) => k.startsWith("RELAY-")),
      [],
      "다음 틱은 조용하다",
    )
    assert.equal(told(await relayTick(w.b, "run_b", 32, { env: fail })).filter((k) => k.startsWith(`RELAY-WAIT ${id} `)).length, 1, "30분 뒤 한 번 다시 보낸다")
    assert.ok(told(await relayTick(w.b, "run_b", 63, { env: fail })).some((k) => k.startsWith(`RELAY-UNREACHABLE ${id} `)))
  })

  test("맥의 주소가 바뀌면 받음을 받지 못한 질문을 새 주소로 바로 다시 보낸다", async () => {
    const w = await relayWorld()
    byEnvironment(w)
    const id = idOf((await ask(w)).stdout)
    ok(await notifyAddress(w.a, "term_a_new", { FAKE_ORCA_SELF: "term_a_new" }))
    ok(await syncB(w))
    assert.equal(relays(w.b)[0].resendDue, true)
    assert.ok(kinds(await relayTick(w.b, "run_b", 1)).includes(`RELAY-RESENT ${id} 질문`))
    assert.equal(subjects(w, "[orch 질문] ").at(-1)!.target, "term_a_new")
  })
})

describe("주소가 바뀐 상대에게 다시 보낼 것", () => {
  test("받음을 받지 못한 질문, 닫힘 알림, 답만 다시 보낼 차례로 적고, 끝난 것과 다른 상대의 것은 두지 않는다", async () => {
    const w = await relayWorld()
    ok(await ask(w))
    const [asked] = relays(w.b)
    const at = "2026-12-01T00:00:00.000Z"
    const bare: RelayRecord = { ...asked, worker: undefined, stepMark: undefined, sentAt: undefined }
    const cases: Array<[string, boolean, Partial<RelayRecord>]> = [
      ["받음이 없는 열린 질문", true, { sentAt: at }],
      ["받음이 온 열린 질문", false, { sentAt: at, ackedAt: at }],
      ["다른 상대의 열린 질문", false, { sentAt: at, peer: "env-c" }],
      ["받음이 없는 닫힘 알림", true, { state: "closed", closedSentAt: at }],
      ["받음이 온 닫힘 알림", false, { state: "closed", closedSentAt: at, closedAckedAt: at }],
      ["닫힘 알림을 보낸 적이 없는 닫힌 질문", false, { state: "closed" }],
      ["맥의 답을 적용한 질문", false, { state: "answered", answeredBy: "mac", closedSentAt: at }],
      ["받음이 없는 답", true, { role: "relay", state: "answered", answerSentAt: at }],
      ["받음이 없는 되물음", true, { role: "relay", answerSentAt: at }],
      ["받음이 온 답", false, { role: "relay", state: "answered", answerSentAt: at, answerAckedAt: at }],
      ["답하지 않은 받은 질문", false, { role: "relay" }],
      ["원격이 닫은 받은 질문", false, { role: "relay", state: "closed", closedSentAt: at }],
    ]
    const id = (n: number) => `${asked.handoff}-q${n + 1}`
    await asMac(w, w.b, () => {
      for (const [n, [, , change]] of cases.entries()) writeRelay(w.b.repo, { ...bare, ...change, id: id(n) })
      markResend({ repo: w.b.repo } as Env, asked.peer)
    })
    const after = new Map(relays(w.b).map((r) => [r.id, r.resendDue === true]))
    for (const [n, [name, due]] of cases.entries()) assert.equal(after.get(id(n)), due, name)
  })
})

describe("루프에서 도는 자리", () => {
  test("GitHub 에 닿지 않는 틱에도 질문 전달 메시지는 처리하고 인계 메시지는 미룬다", async () => {
    const w = await relayWorld()
    const id = idOf((await ask(w)).stdout)
    const tick = await relayTick(w.a, "run_a", 1, { offline: true })
    assert.ok(
      told(tick).some((k) => k.startsWith(`RELAY-QUESTION ${id} mac-b `)),
      kinds(tick).join("\n"),
    )
    assert.ok(tick.log.includes("HANDOFF-SYNC 1"))
  })

  test("분배를 켜지 않은 저장소도 질문 기록이 있으면 돌고, 주 Run 이 바뀌면 답하지 않은 질문을 다시 알린다", async () => {
    const w = await relayWorld()
    const id = idOf((await ask(w)).stdout)
    const first = told(await relayTick(w.a, "run_a", 1))
    assert.equal(first.filter((k) => k.startsWith(`RELAY-QUESTION ${id} `)).length, 1, "받으며 한 번만 알린다")
    assert.deepEqual(
      told(await relayTick(w.a, "run_a", 2)).filter((k) => k.startsWith("RELAY-QUESTION")),
      [],
      "같은 Run 에는 다시 알리지 않는다",
    )
    const moved = told(await relayTick(w.a, "run_a2", 3))
    assert.equal(moved.filter((k) => k.startsWith(`RELAY-QUESTION ${id} `)).length, 1)
    assert.equal(relays(w.a)[0].run, "run_a2", "카드를 지금 주 Run 으로 옮긴다")
  })

  test("주 Run 이 바뀌면 답을 기다리는 질문만 카드를 옮겨 다시 알린다", async () => {
    const w = await relayWorld()
    const id = idOf((await ask(w)).stdout)
    ok(await syncA(w))
    const env = { repo: w.a.repo, peers: [B] } as unknown as Env
    const again = (run: string, told?: Set<string>) => asMac(w, w.a, () => renotice(env, run, told))
    const line = `RELAY-QUESTION ${id} ${B.environment} ${relays(w.a)[0].issue}`
    const open = () => cards(w.a).filter((card) => card.state === "open")
    const before = open()
    assert.deepEqual(await again("run_a", new Set([id])), [], "이번 틱에 알린 질문이다")
    assert.deepEqual(await again("run_a"), [line])
    assert.deepEqual(open(), before, "같은 Run 의 카드는 그대로 둔다")
    assert.deepEqual(await again("run_a2"), [line])
    assert.deepEqual(
      open().map((card) => [card.run, card.title]),
      [["run_a2", before[0].title]],
    )
    // 이 맥이 답했거나 원격이 닫은 질문은 기다리는 답이 없다
    const [rec] = relays(w.a)
    for (const change of [
      { state: "answered", answeredBy: "mac", answer: "1시간" },
      { state: "closed", closedBy: "session" },
    ] as const) {
      await asMac(w, w.a, () => writeRelay(w.a.repo, { ...rec, ...change }))
      assert.deepEqual(await again("run_a3"), [], change.state)
    }
    await asMac(w, w.a, () => writeRelay(w.a.repo, rec))
    // 되물은 질문은 원격의 새 버전을 기다린다
    ok(await relay(w.a, "answer", id, "--answer", "얼마나 자주 바뀌나", "--followup"))
    assert.deepEqual(await again("run_a3"), [])
  })

  test("갔는지 모르는 답은 worker 에게 전하는 쪽이 Run 마다 알리므로 여기서 다시 알리지 않는다", async () => {
    const w = await relayWorld()
    const id = idOf((await ask(w)).stdout)
    const again = (noticedRun: string) =>
      asMac(w, w.b, () => {
        writeRelay(w.b.repo, { ...relays(w.b)[0], state: "answered", answeredBy: "mac", answer: "1시간", noticedRun })
        return renotice({ repo: w.b.repo, peers: [] } as unknown as Env, "run_b2")
      })
    assert.deepEqual([await again("run_b"), await again("run_b retrying")], [[`RELAY-ANSWER ${id} issue-7`], [`RELAY-ANSWER ${id} issue-7`]])
    await asMac(w, w.b, () => writeRelay(w.b.repo, { ...relays(w.b)[0], state: "closed" }))
    assert.deepEqual(await asMac(w, w.b, () => renotice({ repo: w.b.repo, peers: [] } as unknown as Env, "run_b2")), [], "답을 전하기 전에 닫힌 질문이다")
    assert.deepEqual([await again("run_b unsure"), await again("run_b unsure told"), await again("run_b unsure ended")], [[], [], []])
  })

  test("worker 에게 전하지 못한 답은 주 Run 이 바뀌면 RELAY-ANSWER 로 다시 알린다", async () => {
    const w = await relayWorld()
    const id = idOf((await ask(w)).stdout)
    ok(await syncA(w))
    ok(await relay(w.a, "answer", id, "--answer", "1시간"))
    // worker 가 끝났고 질문에도 답을 달 수 없다
    workerState(w, { ended: true, answerable: false })
    const first = await relayTick(w.b, "run_b", 1)
    assert.equal(told(first).filter((k) => k.startsWith(`RELAY-ANSWER ${id} `)).length, 1)
    assert.deepEqual(
      told(await relayTick(w.b, "run_b", 2)).filter((k) => k.startsWith("RELAY-ANSWER")),
      [],
    )
    assert.equal(told(await relayTick(w.b, "run_b2", 3)).filter((k) => k.startsWith(`RELAY-ANSWER ${id} issue-7`)).length, 1)
  })

  test("되물음, 닫힘, 늦은 답, 바뀐 주소는 기록에만 남기지 않고 코디네이터에게 알린다", async () => {
    const w = await relayWorld()
    byEnvironment(w)
    const said = async (mac: typeof w.a, run: string) => told(await relayTick(mac, run, 1)).map((k) => k.split(" ")[0])
    const id = idOf((await ask(w)).stdout)
    ok(await syncA(w))
    ok(await relay(w.a, "answer", id, "--answer", "얼마나 자주 바뀌나", "--followup"))
    assert.deepEqual(await said(w.b, "run_b"), ["RELAY-FOLLOWUP"])
    ok(await relay(w.b, "close", id, "--answer", "1일"))
    assert.deepEqual(await said(w.a, "run_a"), ["RELAY-CLOSED"])
    const crossed = idOf((await ask(w, DECISION.replace("캐시 만료 시간", "캐시 크기"))).stdout)
    ok(await syncA(w))
    ok(await relay(w.b, "close", crossed, "--answer", "작게"))
    ok(await relay(w.a, "answer", crossed, "--answer", "크게"))
    ok(await syncB(w))
    assert.deepEqual(await said(w.a, "run_a"), ["RELAY-CLOSED", "RELAY-LATE"])
    ok(await notifyAddress(w.a, "term_a_new", { FAKE_ORCA_SELF: "term_a_new" }))
    assert.deepEqual(await said(w.b, "run_b"), ["HANDOFF-ADDRESS"])
  })

  test("틱이 받은 인계나 가져오기 요청에서 사람이 할 일이 생기면 코디네이터에게 알린다", async () => {
    const said = async (w: World, mac: typeof w.a, minutes = 1) => told(await relayTick(mac, mac === w.a ? "run_a" : "run_b", minutes)).map((k) => k.split(" ")[0])
    const pull = async (w: World) => {
      byEnvironment(w)
      ok(await handoff(w.a, "--pull", readRecords(w.a.repo)[0].id))
    }
    const unsaved = world()
    writeFileSync(join(unsaved.b.repo, ".orch", "config.json"), JSON.stringify({ distribute: { enabled: true } }))
    writeFileSync(unsaved.b.env.ORCH_MACHINE_CONFIG!, JSON.stringify({ distribute: { instances: [{ id: "env-a" }] } }))
    putRecord(join(unsaved.a.repo, ".orch"), "feat/x", [request(1)])
    ok(await send(unsaved))
    writeFileSync(putRecord(join(unsaved.b.repo, ".orch"), "feat/x", []), "{")
    assert.deepEqual(await said(unsaved, unsaved.b), ["HANDOFF-VERIFICATION-WAIT"])

    const failed = await handedOver()
    gitIn(failed, failed.worktree, "commit", "-q", "--allow-empty", "-m", "other")
    gitIn(failed, failed.worktree, "push", "-q", "origin", "feat/x")
    writeFileSync(join(failed.wtB, "half.txt"), "하던 일\n")
    await pull(failed)
    assert.ok((await said(failed, failed.b)).includes("HANDOFF-RETURN-FAILED"))

    const unowned = await handedOver()
    writeFileSync(unowned.b.board, JSON.stringify({ items: items(unowned.b).map((item) => ({ ...item, workers: [{ role: "impl", worktree: "wt-c", branch: "feat/x-3", status: "done" }] })) }))
    const pulls = { "13": { headRefName: "feat/x-3", state: "OPEN", closedAt: null, isCrossRepository: false } }
    writeFileSync(unowned.gh, JSON.stringify({ ...JSON.parse(readFileSync(unowned.gh, "utf8")), pulls }))
    await pull(unowned)
    assert.ok((await said(unowned, unowned.b)).includes("HANDOFF-UNOWNED"))

    const silent = await handedOver()
    await pull(silent)
    assert.deepEqual(await said(silent, silent.a, 31), ["HANDOFF-PULL-RESENT"])
  })

  test("GitHub 에 닿지 않는 틱은 회신 없음 알림을 다음 틱으로 미룬다", async () => {
    const w = world()
    putRecord(join(w.a.repo, ".orch"), "feat/x", [request(1)])
    ok(await send(w))
    const noReply = async (offline: boolean) => told(await relayTick(w.a, "run_a", 31, { offline })).filter((k) => k.startsWith("HANDOFF-NO-REPLY")).length
    assert.deepEqual([await noReply(true), await noReply(false)], [0, 1])
  })

  test("분배를 켜지 않은 저장소는 끝나지 않은 질문이나 인계나 넘긴 줄이 있을 때만 받은편지함을 읽는다", async () => {
    const w = await relayWorld()
    ok(await ask(w))
    const [asked] = relays(w.b)
    const [taken] = readRecords(w.b.repo)
    const at = new Date().toISOString()
    const question: RelayRecord = { ...asked, worker: undefined, stepMark: undefined, sentAt: at, ackedAt: at, state: "closed", closedSentAt: at, closedAckedAt: at }
    const received: HandoffRecord = { ...taken, pullDoneAt: at }
    const sent: HandoffRecord = { ...taken, id: "ho-20260101000000-sent", role: "send", state: "done", recordedAt: at, sentAt: at }
    const reads = async (change: { question?: Partial<RelayRecord>; received?: Partial<HandoffRecord>; sent?: Partial<HandoffRecord> } = {}) => {
      await asMac(w, w.b, () => {
        writeRelay(w.b.repo, { ...question, ...change.question })
        writeRecord(w.b.repo, { ...received, ...change.received })
        writeRecord(w.b.repo, { ...sent, ...change.sent })
      })
      return (await relayTick(w.b, "run_b", 1)).log.some((line) => line.startsWith("HANDOFF-SYNC"))
    }
    assert.equal(await reads(), true, "보낸 인계의 넘김 장부를 아직 만들지 않았다")
    assert.equal(await reads(), true, "넘김 장부에 끝나지 않은 줄이 있다")
    await asMac(w, w.b, () => endByHandoff(sent.id, "issue-closed", new Date()))
    assert.equal(await reads(), false, "모두 끝났다")
    await asMac(w, w.b, () => editLedger((ledger) => void ledger.rows.push({ instance: "env-c", repo: "/other", item: "feat-z", handoff: "ho-z", recordedAt: at })))
    const open: Array<[string, boolean, Parameters<typeof reads>[0]]> = [
      ["다른 저장소가 넘긴 줄", false, {}],
      ["열린 질문", true, { question: { state: "open" } }],
      ["다시 보낼 질문", true, { question: { resendDue: true } }],
      ["받음이 없는 답", true, { question: { role: "relay", answerSentAt: at } }],
      ["받음이 온 답", false, { question: { role: "relay", answerSentAt: at, answerAckedAt: at } }],
      ["보낸 적이 없는 답과 닫힘 알림", false, { question: { closedSentAt: undefined, closedAckedAt: undefined } }],
      ["받음이 없는 닫힘 알림", true, { question: { closedAckedAt: undefined } }],
      ["돌려주지 않은 받은 인계", true, { received: { pullDoneAt: undefined } }],
      ["회신이 없는 보낸 인계", true, { sent: { state: "sent" } }],
      ["답이 없는 가져오기 요청", true, { sent: { pullRequestedAt: at } }],
      ["끝난 가져오기 요청", false, { sent: { pullRequestedAt: at, pullSettledAt: at } }],
    ]
    for (const [name, want, change] of open) assert.equal(await reads(change), want, name)
  })

  test("질문 기록도 인계도 없는 저장소는 받은편지함을 읽지 않는다", async () => {
    const w = await relayWorld()
    const tick = await relayTick({ ...w.a, repo: w.root }, "run_a", 1)
    assert.deepEqual(tick, { notices: [], log: [] })
  })
})
