// 맥의 가져오기 요청을 받은 원격 인스턴스가 넘겨받은 기능을 원래 맥으로 되돌릴 때 worker 를 멈추고 넘긴 맥으로 보내는 흐름을 본다. 준비 도구는 handoff-world.ts 에 있다.
// push 와 비공개 낱말 검사 쪽은 handoff-return-push.spec.ts 가 본다.

import { recordLaunch } from "../lib/launch/launched.ts"
import assert from "node:assert/strict"
import { writeFileSync } from "node:fs"
import { join } from "node:path"
import { describe } from "node:test"
import { test } from "../../tests/helpers/repo-path-test.ts"
import { readRecords } from "../lib/distribution/handoff-records.ts"
import { A, world, handoff, syncB, syncA, items, ok, rawBox, handedOver, giveBack, pullAsked, remoteLog, ledger } from "../../tests/helpers/handoff-world.ts"

describe("넘겨받은 기능을 원래 맥으로 되돌린다", () => {
  test("worker 를 멈추고 하던 변경을 진행 중 커밋으로 push 한 뒤 넘긴 맥으로 보내고, 넘긴 맥은 되돌아온 기능으로 적는다", async () => {
    const w = await handedOver()
    writeFileSync(join(w.wtB, "half.txt"), "하던 일\n")
    const back = await giveBack(w)
    ok(back)
    const out = String(back.stdout)
    assert.match(out, /^HANDOFF-STOPPED issue-7 wt-b$/m)
    assert.match(out, /^HANDOFF-WIP issue-7 [0-9a-f]+$/m)
    assert.match(out, /^HANDOFF-SENT issue-7 ho-\S+ mac-a$/m)
    assert.deepEqual(rawBox(w).closed, ["term_worker"], "worker 터미널을 닫는다")
    const row = (items(w.b)[0].workers as Array<{ status: string }>)[0]
    assert.equal(row.status, "done", "보드 worker 줄을 끝난 상태로 바꾼다")
    assert.equal(remoteLog(w), "wip: issue-7 원래 맥으로 되돌림", "진행 중 커밋이 GitHub 브랜치에 있다")
    const request = rawBox(w).messages.at(-1)!
    assert.equal(request.to, A.environment)
    assert.match(request.body, /---\n사용자 요청으로 맥으로 가져온다\.$/)
    assert.ok(readRecords(w.b.repo).find((r) => r.role === "receive")?.pullDoneAt, "되돌림 송신을 마쳤다고 받은 기록에 적는다")

    const received = await syncA(w)
    ok(received)
    assert.match(String(received.stdout), /^HANDOFF-RECEIVED issue-7 /m)
    assert.equal(readRecords(w.a.repo).find((r) => r.role === "receive")?.returned, true, "넘긴 맥의 받은 기록에 되돌아왔다고 적는다")
    assert.equal(ledger(w.a)[0].endReason, "returned", "넘김 장부의 줄을 끝내 상한에서 뺀다")
    assert.match(String((await syncB(w)).stdout), /^HANDOFF-DONE issue-7 /m)
  })

  test("같은 이슈의 끝난 항목이 남아 있어도 되돌아온 일을 그 항목에 붙이지 않고 새 항목으로 올린다", async () => {
    const w = await handedOver()
    const part = { id: "part-1", title: "첫 PR", status: "done", issue: items(w.b)[0].issue, "merged-pr": "12" }
    writeFileSync(w.a.board, JSON.stringify({ items: [part] }))
    ok(await giveBack(w))
    const received = await syncA(w)
    ok(received)
    assert.match(String(received.stdout), /^HANDOFF-RECEIVED issue-7 /m)
    const [first, back] = items(w.a)
    assert.deepEqual(first, part)
    assert.deepEqual([back.id, back.status], ["issue-7", "wait"])
  })

  test("맥의 가져오기 요청이 없으면 되돌리지 않고, 질문 요지 인자는 더 받지 않는다", async () => {
    const w = await handedOver()
    const refused = await handoff(w.b, "issue-7", "--return")
    assert.equal(refused.status, 1)
    assert.match(String(refused.stdout), /^HANDOFF-REFUSED 받은 인계 ho-\S+ 에 맥의 가져오기 요청이 없다/m)
    assert.equal(rawBox(w).closed, undefined, "worker 를 멈추지 않는다")
    assert.equal((await handoff(w.b, "issue-7", "--return", "--question", "정할 것")).status, 2)
  })

  test("worker 를 띄운 Run 이 지금 Run 과 달라도 띄우기 기록의 Run 에서 찾아 터미널을 닫는다", async () => {
    const w = await handedOver()
    recordLaunch(w.b.repo, { dispatch: "ctx_1", terminal: null, worktree: w.wtB, run: "run_old" })
    writeFileSync(w.box, JSON.stringify({ ...rawBox(w), workers: [{ run: "run_old", dispatchId: "ctx_1", dispatchStatus: "running", agentTerminalHandle: "term_worker" }] }))
    const back = await giveBack(w, "--run", "run_new")
    ok(back)
    assert.deepEqual(rawBox(w).closed, ["term_worker"], "다른 Run 의 worker 터미널도 닫는다")
    assert.match(String(back.stdout), /^HANDOFF-SENT issue-7 /m)
  })

  test("살아 있는 dispatch 에 닫을 터미널이 아직 없으면 멈춘 것으로 보지 않고 되돌림을 멈춘다", async () => {
    const w = await handedOver()
    writeFileSync(w.box, JSON.stringify({ ...rawBox(w), workers: [{ dispatchId: "ctx_1", dispatchStatus: "dispatched", agentTerminalHandle: null }] }))
    const back = await giveBack(w)
    assert.equal(back.status, 1)
    assert.match(String(back.stdout), /^HANDOFF-REFUSED .*worker\(wt-b\)를 멈추지 못했다: dispatch ctx_1 가 살아 있는데\(dispatched\) 닫을 터미널이 없다/m)
    assert.doesNotMatch(String(back.stdout), /HANDOFF-STOPPED|HANDOFF-SENT/)
    assert.equal((items(w.b)[0].workers as Array<{ status: string }>)[0].status, "working", "보드 worker 줄은 그대로다")
    assert.equal(readRecords(w.b.repo).find((r) => r.role === "send")?.state, "preparing", "준비 표시는 남는다")
  })

  test("넘겨받은 기능이 아니면 되돌리지 않는다", async () => {
    const w = world()
    const refused = await handoff(w.a, "feat-a", "--return")
    assert.equal(refused.status, 1)
    assert.match(String(refused.stdout), /^HANDOFF-REFUSED feat-a 는 넘겨받은 기능이 아니다/m)
  })

  test("일하는 worker 의 터미널을 닫지 못하면 보드를 고치지 않고 멈추고, 다시 부르면 이어 간다", async () => {
    const w = await handedOver()
    pullAsked(w)
    const stuck = await handoff({ ...w.b, env: { ...w.b.env, FAKE_ORCA_CLOSE_FAIL: "1" } }, "issue-7", "--return")
    assert.equal(stuck.status, 1)
    assert.match(String(stuck.stdout), /^HANDOFF-REFUSED issue-7 의 worker\(wt-b\)를 멈추지 못했다: /m)
    assert.equal((items(w.b)[0].workers as Array<{ status: string }>)[0].status, "working", "일하는 worker 를 끝났다고 적지 않는다")
    assert.equal(
      rawBox(w).messages.some((m) => m.to === A.environment && m.subject.startsWith("[orch 인계]")),
      false,
      "되돌림 요청을 보내지 않는다",
    )
    const again = await giveBack(w)
    ok(again)
    assert.match(String(again.stdout), /^HANDOFF-SENT issue-7 /m)
  })

  test("worker 목록에 그 dispatch 가 없으면 보드 줄만 끝내고 이어 간다", async () => {
    const w = await handedOver()
    writeFileSync(w.box, JSON.stringify({ ...rawBox(w), workers: [] }))
    const back = await giveBack(w)
    ok(back)
    assert.match(String(back.stdout), /^HANDOFF-STOPPED issue-7 wt-b$/m)
    assert.equal(rawBox(w).closed, undefined)
  })
})
