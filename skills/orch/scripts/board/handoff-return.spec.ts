// 맥의 가져오기 요청을 받은 원격 인스턴스가 넘겨받은 기능을 원래 맥으로 되돌릴 때 worker 를 멈추고 넘긴 맥으로 보내는 흐름을 본다. 준비 도구는 handoff-world.ts 에 있다.
// push 와 비공개 낱말 검사 쪽은 handoff-return-push.spec.ts 가 본다.

import { recordLaunch } from "../lib/launch/launched.ts"
import assert from "node:assert/strict"
import { readFileSync, writeFileSync } from "node:fs"
import { join } from "node:path"
import { describe } from "node:test"
import { setTimeout as sleep } from "node:timers/promises"
import { test } from "../../tests/helpers/repo-path-test.ts"
import { readRecords, writeRecord } from "../lib/distribution/handoff-records.ts"
import { KEY } from "../../tests/helpers/claims-data.ts"
import { inProcess } from "../../tests/helpers/in-process.ts"
import { ensureIssueForDistribution, readIssues, syncIssues } from "../lib/board/issues.ts"
import { main as editMain } from "./board-edit.ts"
import { A, B, SUMMARY, world, handoff, asMac, gitIn, syncB, syncA, items, ok, rawBox, handedOver, giveBack, pullAsked, remoteLog, ledger } from "../../tests/helpers/handoff-world.ts"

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

  for (const [name, end] of [
    ["지우면", "del"],
    ["분배하면", "distribute"],
  ] as const) {
    test(`되돌려준 뒤 같은 id 로 다시 받은 항목의 이슈 칸을 비우고 ${name} 떼어 낸 옛 이슈를 닫거나 되돌리지 않는다`, async () => {
      const w = await handedOver()
      const gh = JSON.parse(readFileSync(w.gh, "utf8"))
      gh.repos = { "jon890/fos-skills": { visibility: "public", owner: "jon890", default_branch: "main" } }
      writeFileSync(w.gh, JSON.stringify(gh))
      const tick = () => asMac(w, w.b, () => syncIssues(w.b.repo))
      const record = () => asMac(w, w.b, () => readIssues(w.b.repo).items["issue-7"])
      await tick()
      ok(await giveBack(w))
      ok(await syncA(w))
      ok(await syncB(w))
      await tick()
      assert.equal((await record()).state, "handed-off")
      await sleep(5)
      ok(await handoff(w.a, "issue-7", "--on", B.environment, "--summary", SUMMARY))
      ok(await syncB(w))
      ok(await syncA(w))
      assert.equal((await record()).state, "linked", "다시 받을 때 연결 상태로 돌린다")
      const { issue: _, ...cleared } = items(w.b).find((row) => row.id === "issue-7")!
      writeFileSync(w.b.board, JSON.stringify({ items: [{ ...cleared, ...(end === "del" ? { status: "done" } : {}) }] }))
      const before = JSON.parse(readFileSync(w.gh, "utf8")).issues
      const lines: string[] = []
      if (end === "del") {
        const del = await asMac(w, w.b, () => inProcess(() => editMain(["del", "issue-7", "--force", "--repo", w.b.repo, "--board", w.b.board])))
        assert.equal(del.code, 0, del.stderr)
        lines.push(del.stderr)
      } else {
        lines.push(...(await tick()))
        const done = await asMac(w, w.b, () => ensureIssueForDistribution(w.b.repo, "issue-7"))
        assert.equal(done.ok, false)
        assert.match(done.lines.join("\n"), /연결했던 이슈 \S+\/7 가 보드의 이슈 칸에 없다/)
        assert.equal(items(w.b)[0].issue, undefined)
      }
      for (let n = 0; n < 3; n += 1) lines.push(...(await tick()))
      assert.equal(lines.join("\n").match(/ISSUE-DETACHED issue-7: /g)?.length, 1, lines.join("\n"))
      assert.doesNotMatch(lines.join("\n"), /ISSUE-CLOSED/)
      assert.deepEqual(JSON.parse(readFileSync(w.gh, "utf8")).issues, before)
    })
  }

  test("다시 받는 도중에 이슈 칸을 비워도 받은 이슈로 연결했다가 떼어 낸 것으로 알고, 항목을 지워도 닫지 않는다", async () => {
    const w = await handedOver()
    const patch = (extra: Record<string, unknown>) => writeFileSync(w.gh, JSON.stringify({ ...JSON.parse(readFileSync(w.gh, "utf8")), ...extra }))
    patch({ repos: { "jon890/fos-skills": { visibility: "public", owner: "jon890", default_branch: "main" } } })
    const tick = () => asMac(w, w.b, () => syncIssues(w.b.repo))
    await tick()
    ok(await giveBack(w))
    ok(await syncA(w))
    ok(await syncB(w))
    await tick()
    ok(await handoff(w.a, "issue-7", "--on", B.environment, "--summary", SUMMARY))
    patch({ fail: ['-f body=<!-- orch-claim v1 {"kind":"claim"'] })
    assert.match(String((await syncB(w)).stdout), /HANDOFF-WAIT issue-7 맡음/)
    const { issue, ...cleared } = items(w.b).find((row) => row.id === "issue-7")!
    assert.ok(issue)
    writeFileSync(w.b.board, JSON.stringify({ items: [cleared] }))
    patch({ fail: [] })
    ok(await syncB(w))
    assert.match((await tick()).join("\n"), /^ISSUE-DETACHED issue-7: /)
    writeFileSync(w.b.board, JSON.stringify({ items: [] }))
    for (let n = 0; n < 3; n += 1) assert.doesNotMatch((await tick()).join("\n"), /ISSUE-CLOSED/)
    assert.notEqual(JSON.parse(readFileSync(w.gh, "utf8")).issues[KEY].state, "closed")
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

describe("되돌릴 인계를 고르고 이어 간다", () => {
  const received = (w: { b: { repo: string } }) => readRecords(w.b.repo).find((r) => r.role === "receive")!
  const boundary = (w: { b: { repo: string } }, peers: Array<Record<string, string>>) => writeFileSync(join(w.b.repo, ".orch", "peer-boundary.json"), JSON.stringify({ version: 1, peers }))
  const C = { id: "env-c", environment: "mac-c", coordinator: "term_cccc" }

  test("다른 기능을 나중에 넘겨받았어도 이 항목의 인계를 되돌린다", async () => {
    const w = await handedOver()
    const mine = received(w)
    await asMac(w, w.b, () => writeRecord(w.b.repo, { ...mine, id: "ho-20991224000000-abcd", item: "issue-8", issue: mine.issue.replace(/7$/, "8"), recordedAt: "2099-12-24T00:00:00.000Z" }))
    ok(await giveBack(w))
    assert.deepEqual(
      readRecords(w.b.repo)
        .filter((r) => r.role === "receive")
        .map((r) => [r.item, Boolean(r.pullDoneAt)])
        .sort(),
      [
        ["issue-7", true],
        ["issue-8", false],
      ],
    )
  })

  test("받은 뒤 항목의 이름이 바뀌었으면 이슈로 받은 인계를 찾는다", async () => {
    const w = await handedOver()
    await asMac(w, w.b, () => writeRecord(w.b.repo, { ...received(w), item: "옛-이름" }))
    assert.match(String((await giveBack(w)).stdout), /^HANDOFF-SENT issue-7 /m)
  })

  test("보드에 없는 항목이거나 받기를 마치지 않은 인계거나 등록에서 빠진 상대면 worker 를 멈추지 않고 이유를 알린다", async () => {
    const w = await handedOver()
    pullAsked(w)
    const refused = async (why: RegExp, item = "issue-7") => {
      const done = await handoff(w.b, item, "--return")
      assert.equal(done.status, 1)
      assert.match(String(done.stdout), why)
      assert.equal(rawBox(w).closed, undefined)
    }
    await refused(/^HANDOFF-REFUSED 보드에 항목이 없다: gone$/m, "gone")
    const done = received(w)
    await asMac(w, w.b, () => writeRecord(w.b.repo, { ...done, state: "registered" }))
    await refused(/^HANDOFF-REFUSED 받은 인계 ho-\S+ 의 회신이 아직 끝나지 않았다/m)
    await asMac(w, w.b, () => writeRecord(w.b.repo, done))
    boundary(w, [C])
    await refused(/^HANDOFF-REFUSED 받은 인계 ho-\S+ 의 상대\(env-a\)가 이 저장소에 등록한 상대가 아니다$/m)
  })

  test("push 까지 하고 보내지 못했으면 마친 것으로 적지 않고, 다시 부르면 그 뒤의 변경을 섞지 않고 같은 인계를 보낸다", async () => {
    const w = await handedOver()
    pullAsked(w)
    const stuck = await handoff({ ...w.b, env: { ...w.b.env, FAKE_ORCA_FAIL: "1" } }, "issue-7", "--return")
    assert.equal(stuck.status, 1)
    assert.equal(received(w).pullDoneAt, undefined)
    writeFileSync(join(w.wtB, "later.txt"), "그 뒤의 변경\n")
    ok(await giveBack(w))
    assert.equal(remoteLog(w), "work")
    assert.match(gitIn(w, w.wtB, "status", "--porcelain"), /later\.txt/)
    assert.ok(received(w).pullDoneAt)
  })

  test("되돌림 실패를 알리지 못했으면 알린 것으로 적지 않고 다음에 다시 알린다", async () => {
    const w = await handedOver()
    writeFileSync(join(w.wtB, "half.txt"), "secretword 설정\n")
    pullAsked(w)
    await handoff({ ...w.b, env: { ...w.b.env, FAKE_ORCA_FAIL: "1" } }, "issue-7", "--return")
    assert.equal(received(w).pullFailedReason, undefined)
    await giveBack(w)
    assert.match(rawBox(w).messages.at(-1)!.subject, /^\[orch 되돌림 실패\] /)
    assert.equal(received(w).pullFailedReason, "private-words")
  })

  test("이미 끝난 worker 는 멈추지 않고, 띄운 기록이 없는 worker 는 지금 Run 에서 찾는다", async () => {
    const w = await handedOver()
    const [item] = items(w.b)
    const row = (name: string, dispatch: string, branch?: string) => ({ role: "impl", worktree: `wt-${name}`, status: "done", dispatch, ...(branch ? { branch } : {}) })
    writeFileSync(w.b.board, JSON.stringify({ items: [{ ...item, workers: [...(item.workers as unknown[]), row("done", "ctx_2", "feat/x"), row("plain", "ctx_3")] }] }))
    const worker = (id: string, handle: string) => ({ run: "run_b", dispatchId: id, dispatchStatus: "running", agentTerminalHandle: handle })
    writeFileSync(w.box, JSON.stringify({ ...rawBox(w), workers: [worker("ctx_1", "term_worker"), worker("ctx_2", "term_done"), worker("ctx_3", "term_plain")] }))
    ok(await giveBack(w, "--run", "run_b"))
    assert.deepEqual(rawBox(w).closed, ["term_worker"])
    assert.doesNotMatch(rawBox(w).messages.at(-1)!.body, /함께 push 한 브랜치/, "브랜치가 없는 worker 는 적지 않는다")
  })

  test("가져오기 요청을 받았는데 worker 의 터미널을 닫지 못하면 --sync 는 이유를 알리고 끝까지 돌며 다음에 다시 한다", async () => {
    const w = await handedOver()
    pullAsked(w)
    const stuck = await syncB(w, { FAKE_ORCA_CLOSE_FAIL: "1" })
    ok(stuck)
    assert.match(String(stuck.stdout), /^HANDOFF-WAIT issue-7 가져오기 요청의 되돌림을 하지 못했다: issue-7 의 worker\(wt-b\)를 멈추지 못했다/m)
    // 질문 전달만 보는 틱은 GitHub 에 닿지 않으므로 되돌리지 않는다
    ok(await handoff(w.b, "--sync", "--run", "run_b", "--relay-only"))
    assert.equal(received(w).pullDoneAt, undefined)
    assert.match(String((await syncB(w)).stdout), /^HANDOFF-SENT issue-7 /m)
  })

  test("비공개 낱말 목록이 없어 되돌리지 못했으면 맥이 다시 요청할 때까지 --sync 가 되풀이하지 않는다", async () => {
    const w = await handedOver()
    pullAsked(w)
    const words = { ORCH_PRIVATE_WORDS: join(w.root, "no-words.txt") }
    assert.match(String((await syncB(w, words)).stdout), /^HANDOFF-RETURN-FAILED issue-7 /m)
    assert.doesNotMatch(String((await syncB(w, words)).stdout), /HANDOFF-RETURN-FAILED|HANDOFF-WAIT/)
  })

  test("되돌아온 인계를 받아도 이 맥이 넘긴 다른 이슈의 인계와 아직 준비 중인 인계는 닫지 않는다", async () => {
    const w = await handedOver()
    const [sent] = readRecords(w.a.repo)
    const other = { ...sent, state: "sent" as const, note: undefined, item: "feat-b", summary: SUMMARY }
    await asMac(w, w.a, () => {
      writeRecord(w.a.repo, { ...other, id: "ho-20261224000000-aaaa", issue: sent.issue.replace(/7$/, "8") })
      writeRecord(w.a.repo, { ...other, id: "ho-20261224000000-bbbb", state: "preparing" })
    })
    ok(await giveBack(w))
    assert.match(String((await syncA(w)).stdout), /^HANDOFF-RECEIVED /m)
    assert.deepEqual(
      readRecords(w.a.repo)
        .filter((r) => r.item === "feat-b")
        .map((r) => r.state)
        .sort(),
      ["preparing", "sent"],
    )
  })
})
