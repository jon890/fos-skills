// 맥이 원격 인스턴스에 넘긴 기능을 가져오는 흐름(board handoff --pull)을 본다. 원격의 --sync 가 요청을 받아 열린 질문을 닫고 되돌리며,
// 맥은 되돌아온 기능을 받고 질문 카드를 닫는다. 메시지는 가짜 orca 우편함으로만 오간다.
// 스펙: docs/features/orch/instance-distribution/spec.md 의 REQ13(가져오기).
import assert from "node:assert/strict"
import { readFileSync, writeFileSync } from "node:fs"
import { join } from "node:path"
import { describe, test } from "node:test"
import { readRecords } from "../lib/distribution/handoff-records.ts"
import { byEnvironment, gitIn, handoff, ok, rawBox, syncA, syncB } from "../../tests/helpers/handoff-world.ts"
import { ask, cards, idOf, relays, relayTick, relayWorld, subjects } from "../../tests/helpers/relay-world.ts"

const sentId = (w: { a: { repo: string } }) => readRecords(w.a.repo).find((r) => r.role === "send")!.id

describe("맥으로 가져오기", () => {
  test("가져오기를 요청하면 원격이 열린 질문을 닫고 기능을 되돌리며, 맥은 받은 뒤 질문 카드를 닫는다", async () => {
    const w = await relayWorld()
    byEnvironment(w)
    const id = idOf((await ask(w)).stdout)
    ok(await syncA(w))
    assert.equal(cards(w.a)[0].state, "open")
    const ho = sentId(w)
    const pulled = await handoff(w.a, "--pull", ho)
    ok(pulled)
    assert.match(pulled.stdout, new RegExp(`^HANDOFF-PULL feat-a ${ho} mac-b$`, "m"))
    assert.equal(subjects(w, "[orch 가져오기] ").length, 1)
    assert.ok(readRecords(w.a.repo).find((r) => r.id === ho)?.pullRequestedAt)
    assert.equal((await syncA(w)).stdout, "HANDOFF-SYNC 0\n", "보낸 인계의 가져오기를 이 맥이 되돌리려 하지 않는다")

    const back = await syncB(w)
    ok(back)
    assert.match(back.stdout, new RegExp(`^HANDOFF-PULL-RECEIVED issue-7 ${ho}$`, "m"))
    assert.match(back.stdout, /^HANDOFF-STOPPED issue-7 wt-b$/m)
    assert.match(back.stdout, /^HANDOFF-SENT issue-7 ho-\S+ mac-a$/m)
    assert.equal(relays(w.b)[0].state, "closed")
    assert.equal(relays(w.b)[0].closedBy, "pull")
    assert.match(
      rawBox(w)
        .messages.filter((m) => m.subject.startsWith("[orch 인계]"))
        .at(-1)!.body,
      /---\n사용자 요청으로 맥으로 가져온다\.$/,
    )
    assert.ok(readRecords(w.b.repo).find((r) => r.id === ho)?.pullDoneAt)

    const received = await syncA(w)
    ok(received)
    assert.match(received.stdout, /^HANDOFF-RECEIVED issue-7 /m)
    assert.match(received.stdout, new RegExp(`^RELAY-CLOSED ${id} 맥으로 가져왔다$`, "m"))
    assert.equal(cards(w.a)[0].state, "cancelled")
    assert.ok(readRecords(w.a.repo).find((r) => r.id === ho)?.pullSettledAt, "되돌아온 인계를 받아 가져오기 요청을 끝낸다")
    assert.deepEqual(
      (await relayTick(w.a, "run_a", 90)).notices.filter((n) => n.kind.startsWith("HANDOFF-PULL")),
      [],
      "끝난 요청은 다시 보내지 않는다",
    )
  })

  test("환경으로 알아보는 상대가 아니거나, 이 맥이 보낸 인계가 아니면 요청하지 않는다", async () => {
    const w = await relayWorld()
    const ho = sentId(w)
    const terminal = await handoff(w.a, "--pull", ho)
    assert.equal(terminal.status, 1)
    assert.match(terminal.stdout, /^HANDOFF-REFUSED mac-b 는 환경으로 알아보는 상대/m)
    byEnvironment(w)
    const unknown = await handoff(w.a, "--pull", "ho-20260101000000-zz")
    assert.equal(unknown.status, 1)
    assert.match(unknown.stdout, /^HANDOFF-REFUSED ho-20260101000000-zz 는 이 맥이 보낸 인계가 아니다/m)
    assert.equal(subjects(w, "[orch 가져오기] ").length, 0)
  })

  test("넘김 장부의 그 줄이 끝났으면(이슈가 닫혔거나 되돌아왔으면) 요청하지 않는다", async () => {
    const w = await relayWorld()
    byEnvironment(w)
    const ho = sentId(w)
    const file = join(w.a.env.ORCH_MACHINE_DIR!, "distribute", "ledger.json")
    const ledger = JSON.parse(readFileSync(file, "utf8"))
    writeFileSync(file, JSON.stringify({ ...ledger, rows: ledger.rows.map((row: Record<string, unknown>) => ({ ...row, endedAt: new Date().toISOString(), endReason: "issue-closed" })) }))
    const refused = await handoff(w.a, "--pull", ho)
    assert.equal(refused.status, 1)
    assert.match(refused.stdout, new RegExp(`^HANDOFF-REFUSED 넘김 장부에서 인계 ${ho} 의 줄이 이미 끝났다`, "m"))
  })

  test("되돌림의 push 가 실패하면 다음 동기화가 스스로 다시 해 보고, 같은 실패는 맥에 다시 알리지 않는다", async () => {
    const w = await relayWorld()
    byEnvironment(w)
    gitIn(w, w.worktree, "commit", "-q", "--allow-empty", "-m", "other")
    gitIn(w, w.worktree, "push", "-q", "origin", "feat/x")
    writeFileSync(join(w.wtB, "half.txt"), "하던 일\n")
    ok(await handoff(w.a, "--pull", sentId(w)))
    assert.match((await syncB(w)).stdout, /^HANDOFF-RETURN-FAILED issue-7 ho-\S+ /m)
    assert.equal(subjects(w, "[orch 되돌림 실패] ").length, 1)
    const retried = (await syncB(w)).stdout
    assert.match(retried, /^HANDOFF-WAIT issue-7 되돌림을 다시 해 봤지만 같은 이유로 실패했다: /m, "다음 동기화가 되돌림을 다시 해 보고, 알림 줄 대신 기록 줄로 낸다")
    assert.doesNotMatch(retried, /HANDOFF-RETURN-FAILED/)
    assert.equal(subjects(w, "[orch 되돌림 실패] ").length, 1, "같은 이유는 한 번만 알린다")
  })

  test("원격이 답하지 않으면 30분 뒤 요청을 다시 보내고 그 뒤 한 번 알린다", async () => {
    const w = await relayWorld()
    byEnvironment(w)
    const ho = sentId(w)
    ok(await handoff(w.a, "--pull", ho))
    const kinds = async (minutes: number) => (await relayTick(w.a, "run_a", minutes)).notices.map((n) => `${n.kind} ${n.text}`)
    assert.ok((await kinds(31)).includes(`HANDOFF-PULL-RESENT feat-a ${ho}`))
    assert.equal(subjects(w, "[orch 가져오기] ").length, 2)
    assert.ok((await kinds(62)).some((k) => k.startsWith(`HANDOFF-PULL-UNANSWERED feat-a ${ho} `)))
  })

  test("되돌림이 비공개 낱말에 걸리면 맥에 한 번 알리고 다음 동기화에서 다시 하지 않는다", async () => {
    const w = await relayWorld()
    byEnvironment(w)
    writeFileSync(join(w.wtB, "half.txt"), "secretword 설정\n")
    ok(await handoff(w.a, "--pull", sentId(w)))
    const failed = await syncB(w)
    assert.match(failed.stdout, /^HANDOFF-RETURN-FAILED issue-7 ho-\S+ 진행 중 변경이 비공개 낱말 검사에 걸려/m)
    const count = subjects(w, "[orch 되돌림 실패] ").length
    assert.equal(count, 1)
    assert.doesNotMatch((await syncB(w)).stdout, /HANDOFF-RETURN-FAILED/)
    assert.equal(subjects(w, "[orch 되돌림 실패] ").length, 1)
    const told = await syncA(w)
    assert.match(told.stdout, /^HANDOFF-RETURN-FAILED feat-a /m)
    assert.ok(readRecords(w.a.repo).find((r) => r.role === "send")?.pullSettledAt)
  })
})
