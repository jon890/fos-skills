// 사람 없는 원격 인스턴스(B)가 사용자 질문을 넘긴 맥(A)으로 보내고 답을 받아 worker 에게 전하는 흐름을 본다. 메시지는 가짜 orca 우편함으로만 오간다.
// 스펙: docs/features/orch/instance-distribution/spec.md 의 REQ12(보내기 전 검사), REQ21(맥 승인 카드와 답), REQ22(worker 전달), REQ23(보드 단계 표시).
import assert from "node:assert/strict"
import { readFileSync, writeFileSync } from "node:fs"
import { describe, test } from "node:test"
import { ok, rawBox, syncA, syncB } from "../../tests/helpers/handoff-world.ts"
import { ask, board, cards, DECISION, idOf, relay, relays, relayWorld, sent, subjects, workerState } from "../../tests/helpers/relay-world.ts"
import { bodyOf } from "../../tests/helpers/send-orca-fake.ts"

describe("원격 인스턴스의 질문을 맥에서 답한다", () => {
  test("--answer 뒤에 답 없이 다른 옵션이 오면 옵션 이름을 답으로 저장하지 않고 사용법 오류로 끝낸다", async () => {
    const w = await relayWorld()
    const id = idOf((await ask(w)).stdout)
    ok(await syncA(w))
    const refused = await relay(w.a, "answer", id, "--answer", "--followup")
    assert.equal(refused.status, 2, `${refused.stdout}${refused.stderr}`)
    assert.equal(relays(w.a)[0].answer, undefined)
  })

  test("`--` 로 시작하는 답을 --answer 로 주면 원문 그대로 저장되고 원격의 worker 에게 전해진다", async () => {
    const w = await relayWorld()
    const id = idOf((await ask(w)).stdout)
    ok(await syncA(w))
    ok(await relay(w.a, "answer", id, "--answer", "--long 으로 간다"))
    ok(await syncB(w))
    assert.equal(relays(w.b)[0].answer, "--long 으로 간다")
    assert.match(bodyOf(sent(w).at(-1)!), /--long 으로 간다/)
  })

  test("질문을 보내면 맥에 승인 카드가 뜨고, 맥의 답이 원격의 worker 에게 전해진다", async () => {
    const w = await relayWorld()
    const asked = await ask(w)
    ok(asked)
    const id = idOf(asked.stdout)
    assert.match(id, /^ho-\d{14}-[a-z0-9]+-q1$/)
    assert.match(asked.stdout, new RegExp(`^RELAY-SENT ${id} mac-a$`, "m"))
    assert.equal(subjects(w, "[orch 질문] ").length, 1)
    assert.equal(JSON.parse(readFileSync(`${w.b.env.ORCH_MACHINE_DIR}/questions-dismissed.json`, "utf8")).q_1, `relayed ${id}`, "worker 질문을 맥에 전했다고 닫는다")
    assert.deepEqual([sent(w)[0].kind, sent(w)[0].to], ["send", "dispatch:ctx_1"], "질문한 worker 에게 맥에 전했다는 안내를 질문에 답하지 않고 새 메시지로 보낸다")
    assert.match(bodyOf(sent(w)[0]), new RegExp(`orch relay close ${id} --by worker`))

    const got = await syncA(w)
    ok(got)
    assert.match(got.stdout, new RegExp(`^RELAY-QUESTION ${id} mac-b https://github.com/\\S+$`, "m"))
    const [card] = cards(w.a)
    assert.equal(card.id, `relay-${id}`)
    assert.equal(card.kind, "spec")
    assert.equal(card.state, "open")
    assert.equal(card.then, `orch relay answer ${id}`)
    assert.match(card.title, /^\[원격 mac-b\] .+ 질문$/)
    assert.match(readFileSync(card.preview!.path, "utf8"), /결정: 캐시 만료 시간/)
    assert.match(card.preview!.path, new RegExp(`previews/relay-${id}/r1\\.md$`))
    assert.equal(subjects(w, "[orch 받음] ").length, 1, "맥은 질문을 받았다고 회신한다")

    const answered = await relay(w.a, "answer", id, "--answer", "1시간으로 둔다", "--via", "card")
    ok(answered)
    assert.match(answered.stdout, new RegExp(`^RELAY-ANSWERED ${id}$`, "m"))
    assert.equal(cards(w.a)[0].state, "cancelled")
    assert.equal(cards(w.a)[0].reason, "done")

    const applied = await syncB(w)
    ok(applied)
    assert.match(applied.stdout, new RegExp(`^RELAY-DELIVERED ${id} ctx_1$`, "m"))
    const [rec] = relays(w.b)
    assert.equal(rec.state, "answered")
    assert.equal(rec.answer, "1시간으로 둔다")
    assert.ok(rec.ackedAt && rec.deliveredAt)
    const delivery = sent(w).at(-1)!
    assert.deepEqual([delivery.kind, delivery.to, delivery.run], ["reply", "q_1", "run_b"])
    assert.match(bodyOf(delivery), /1시간으로 둔다/)

    ok(await syncA(w))
    assert.ok(relays(w.a)[0].answerAckedAt, "원격이 답을 적용했다는 받음을 맥이 적는다")
  })

  test("worker 가 끝나 답을 전하지 못하면 RELAY-ANSWER 로 알리고, 직접 전한 뒤 show --delivered 로 적는다", async () => {
    const w = await relayWorld()
    const id = idOf((await ask(w)).stdout)
    ok(await syncA(w))
    ok(await relay(w.a, "answer", id, "--answer", "1일"))
    // 끝난 dispatch 의 질문에는 답을 달지만 깨울 worker 가 없다
    workerState(w, { ended: true })
    const applied = await syncB(w)
    ok(applied)
    assert.match(applied.stdout, new RegExp(`^RELAY-ANSWER ${id} issue-7 worker 에게 전하지 못했다`, "m"))
    assert.equal(relays(w.b)[0].deliveredAt, undefined)
    ok(await relay(w.b, "show", id, "--delivered"))
    assert.ok(relays(w.b)[0].deliveredAt)
  })

  test("되물음은 카드를 열어 두고 원격에 RELAY-FOLLOWUP 으로 보인다", async () => {
    const w = await relayWorld()
    const id = idOf((await ask(w)).stdout)
    ok(await syncA(w))
    ok(await relay(w.a, "answer", id, "--answer", "값이 얼마나 자주 바뀌나", "--followup"))
    assert.equal(cards(w.a)[0].state, "open", "되물음은 질문을 닫지 않는다")
    const back = await syncB(w)
    assert.match(back.stdout, new RegExp(`^RELAY-FOLLOWUP ${id} issue-7$`, "m"))
    assert.equal(relays(w.b)[0].state, "open")
    assert.equal(relays(w.b)[0].followup, "값이 얼마나 자주 바뀌나")
  })

  test("같은 결정을 다시 물으면 번호를 새로 만들지 않고, --revise 는 같은 카드를 다음 버전으로 바꾼다", async () => {
    const w = await relayWorld()
    const id = idOf((await ask(w)).stdout)
    const again = await ask(w)
    assert.match(again.stdout, new RegExp(`^RELAY-SAME ${id}\\. 다음: `, "m"))
    assert.equal(subjects(w, "[orch 질문] ").length, 1)
    ok(await syncA(w))
    const revised = await relay(w.b, "ask", "--revise", id, "--question", DECISION.replace("1일", "1주"))
    ok(revised)
    ok(await syncA(w))
    const open = cards(w.a).filter((c) => c.state === "open")
    assert.equal(open.length, 1)
    assert.match(open[0].preview!.path, /\/r2\.md$/)
    assert.equal(relays(w.a)[0].rev, 2)
  })

  test("그 항목의 첫 질문은 보드 단계를 기다림으로 바꾸고, 답을 받으면 원래 표시로 되돌린다", async () => {
    const w = await relayWorld()
    ok(await board(w.b, "step-add", "issue-7", "구현"))
    ok(await board(w.b, "step-mark", "issue-7", "2", "auto"))
    const id = idOf((await ask(w)).stdout)
    const marked = JSON.parse((await board(w.b, "steps", "issue-7")).stdout) as Array<{ text: string }>
    assert.match(marked[1].text, /\[wait: 맥에 질문을 전하고 답을 기다린다\]/)
    ok(await syncA(w))
    ok(await relay(w.a, "answer", id, "--answer", "1시간"))
    ok(await syncB(w))
    const restored = JSON.parse((await board(w.b, "steps", "issue-7")).stdout) as Array<{ text: string }>
    assert.doesNotMatch(restored[1].text, /wait:/)
    assert.match(restored[1].text, /\[auto\]/)
  })
})

describe("보내기 전 검사", () => {
  test("넘겨받은 기능이 아니면 거절한다", async () => {
    const w = await relayWorld()
    const file = JSON.parse(readFileSync(w.b.board, "utf8"))
    writeFileSync(w.b.board, JSON.stringify({ ...file, items: [...file.items, { id: "local-1", title: "이 인스턴스의 일", status: "wait" }] }))
    const refused = await relay(w.b, "ask", "local-1", "--kind", "decision", "--question", DECISION)
    assert.equal(refused.status, 1)
    assert.match(refused.stdout, /^RELAY-REFUSED local-1 넘겨받은 기능이 아니다/m)
  })

  test("결정 블록 형식, 시안 줄, 이 머신의 경로를 거절하고 아무것도 보내지 않는다", async () => {
    const w = await relayWorld()
    for (const body of ["결정: 하나\n- a\n권장: a", `${DECISION}\n종류: 화면\n시안: /home/me/a.html`, `${DECISION}\n참고: /Users/me/notes.md`]) {
      const refused = await ask(w, body)
      assert.equal(refused.status, 1, body)
      assert.match(refused.stdout, /^RELAY-REFUSED issue-7 /m)
    }
    const five = Array.from({ length: 5 }, (_, i) => DECISION.replace("캐시 만료 시간", `결정 ${i + 1}`)).join("\n")
    assert.match((await ask(w, five)).stdout, /^RELAY-REFUSED issue-7 결정 블록이 5개다/m)
    const noLink = await relay(w.b, "ask", "issue-7", "--kind", "confirm", "--question", "스펙을 확인해 달라")
    assert.equal(noLink.status, 1)
    assert.match(noLink.stdout, /https:\/\/github\.com\/ 주소가 없다/)
    assert.equal(subjects(w, "[orch 질문] ").length, 0)
    assert.equal(relays(w.b).length, 0)
  })

  test("비공개 낱말에 걸리면 보내지 않고, --fallback 은 고정 문장 알림만 보낸다", async () => {
    const w = await relayWorld()
    const hit = await ask(w, `${DECISION}\n배경 더: secretword 계정`)
    assert.equal(hit.status, 1)
    assert.match(hit.stdout, /^RELAY-PRIVATE issue-7 /m)
    assert.doesNotMatch(hit.stdout, /secretword/)
    const fallback = await relay(w.b, "ask", "issue-7", "--fallback")
    ok(fallback)
    const [message] = subjects(w, "[orch 질문] ")
    assert.match(message.body, /^kind: notice$/m)
    assert.match(message.body, /---\n질문은 원격 인스턴스 세션에서 본다\.$/)
    ok(await syncA(w))
    const id = relays(w.a)[0].id
    assert.equal(cards(w.a)[0].then, "원격 인스턴스 세션에서 답한다")
    const refused = await relay(w.a, "answer", id, "--answer", "1시간")
    assert.equal(refused.status, 1)
    assert.match(refused.stdout, /알림 종류는 원격 인스턴스 세션에서 답한다/)
  })

  test("맥의 답이 비어 있는 결정 번호가 있으면 MISSING 을 내고, 비공개 낱말에 두 번 걸리면 원격 세션에서 답하라고 한다", async () => {
    const w = await relayWorld()
    const two = `${DECISION}\n${DECISION.replace("캐시 만료 시간", "캐시 크기")}`
    const id = idOf((await ask(w, two)).stdout)
    ok(await syncA(w))
    const missing = await relay(w.a, "answer", id, "--answer", "D1=1시간")
    assert.equal(missing.status, 1)
    assert.match(missing.stdout, /^MISSING D2\. 다음: 빠진 결정의 답/m)
    assert.match((await relay(w.a, "answer", id, "--answer", "D1=secretword\nD2=작게")).stdout, new RegExp(`^RELAY-PRIVATE ${id} `, "m"))
    assert.match((await relay(w.a, "answer", id, "--answer", "D1=secretword\nD2=작게")).stdout, new RegExp(`^RELAY-ANSWER-BLOCKED ${id} 원격 인스턴스 세션에서 답한다$`, "m"))
    assert.equal(cards(w.a)[0].state, "open", "걸린 답은 카드를 닫지 않는다")
    assert.equal(subjects(w, "[orch 답] ").length, 0)
  })
})

describe("받은 질문 전달 메시지를 건너뛴다", () => {
  test("등록하지 않은 장치에서 왔거나, 이 맥이 그 상대로 보내지 않은 인계의 질문이면 HANDOFF-SKIP 으로 건너뛴다", async () => {
    const w = await relayWorld()
    ok(await ask(w))
    const box = rawBox(w)
    const [question] = box.messages.filter((m) => m.subject.startsWith("[orch 질문] "))
    const forged = (n: number, change: Record<string, string>) => ({ ...question, id: `msg_${box.next + n}`, sequence: box.next + n, ...change })
    const otherHandoff = question.body.replace(/^handoff: (\S+)$/m, "handoff: ho-20260101000000-zz").replace(/^id: \S+$/m, "id: ho-20260101000000-zz-q1")
    writeFileSync(
      w.box,
      JSON.stringify({
        ...box,
        next: box.next + 2,
        messages: [...box.messages.filter((m) => m !== question), forged(0, { from_handle: "term_x on DEVICE-X" }), forged(1, { subject: "[orch 질문] ho-20260101000000-zz-q1", body: otherHandoff })],
      }),
    )
    const got = await syncA(w)
    ok(got)
    assert.match(got.stdout, /^HANDOFF-SKIP msg_\d+ 보낸 쪽\(term_x on DEVICE-X\)이 이 저장소에 등록한 상대 코디네이터가 아니다$/m)
    assert.match(got.stdout, /^HANDOFF-SKIP msg_\d+ (이 맥이 그 상대로 보낸 인계 ho-20260101000000-zz 의 기록이 없다|질문 전달 메시지의 꼴이 틀렸다)$/m)
    assert.equal(cards(w.a).length, 0)
    assert.equal(relays(w.a).length, 0)
  })
})
