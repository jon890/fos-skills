// 맥 사이 인계의 분배 확장(브랜치 없는 인계, 인계 준비 표시, 넘김 장부, 상대 여럿)을 본다. 준비 도구는 handoff-world.ts 에 있다.

import assert from "node:assert/strict"
import { readFileSync, writeFileSync } from "node:fs"
import { join } from "node:path"
import { describe, test } from "node:test"
import { cloudRow, cloudSpec, waitRow } from "../../tests/helpers/cloud-world.ts"
import { editCloudRecords, endCloud } from "../lib/cloud/records.ts"
import { editLaunchWaits, launchWaits } from "../lib/launch/launch-queue.ts"
import { readRecords } from "../lib/distribution/handoff-records.ts"
import { ISSUE } from "../../tests/helpers/claims-data.ts"
import { asMac, A, B, SUMMARY, type World, world, handoff, send, syncB, syncA, items, issue, box, ok } from "../../tests/helpers/handoff-world.ts"

describe("분배에 쓰는 인계 확장", () => {
  const ledger = (w: World, mac: "mac-a" | "mac-b" = "mac-a") => {
    try {
      return JSON.parse(readFileSync(join(w.root, `${mac}-machine`, "distribute", "ledger.json"), "utf8")).rows as Array<Record<string, unknown>>
    } catch {
      return []
    }
  }

  test("브랜치가 GitHub 에도 로컬에도 없는 기능은 브랜치 없이 넘기고 받는 쪽은 항목만 올린다", async () => {
    const w = world()
    writeFileSync(w.a.board, JSON.stringify({ items: [{ id: "feat-a", title: "두 맥 인계", status: "wait", issue: ISSUE, branch: "feat/not-yet", claim: "맡음: jon890 / 개인 맥" }] }))
    const sent = await send(w)
    ok(sent)
    const [mail] = box(w)
    assert.match(mail.body, /^branch: -$/m)
    assert.match(mail.body, /^commit: -$/m)
    assert.deepEqual([readRecords(w.a.repo)[0].branch, readRecords(w.a.repo)[0].commit], ["", ""])
    const received = await syncB(w)
    ok(received)
    assert.match(String(received.stdout), /^HANDOFF-RECEIVED issue-7 /m)
    const got = items(w.b).find((row) => row.id === "issue-7")!
    assert.equal(got.issue, ISSUE)
    assert.ok(!got.branch, "브랜치는 받는 쪽이 만든다")
    ok(await syncA(w))
    assert.equal(items(w.a).length, 0)
  })

  test("브랜치 칸이 없는 항목도 브랜치 없이 넘긴다", async () => {
    const w = world()
    writeFileSync(w.a.board, JSON.stringify({ items: [{ id: "feat-a", title: "두 맥 인계", status: "wait", issue: ISSUE }] }))
    ok(await send(w))
    assert.match(box(w)[0].body, /^branch: -$/m)
  })

  test("클라우드에서 끝나지 않은 작업이 있는 항목은 보내기와 준비 표시를 모두 거절하고, 끝나면 보낸다", async () => {
    const w = world()
    await asMac(w, w.a, () => editCloudRecords(w.a.repo, (rows) => void rows.push(cloudRow("c", w.a.repo, { state: "running", item: "feat-a" }))))
    for (const done of [await send(w), await handoff(w.a, "feat-a", "--on", B.environment, "--prepare")]) {
      assert.equal(done.status, 1)
      assert.match(String(done.stdout), /클라우드에서 끝나지 않은 작업\(c, running\).*cloud-done --id c/)
    }
    assert.equal(box(w).length, 0)
    assert.deepEqual(readRecords(w.a.repo), [])
    const byIssue = waitRow("c", w.a.repo, { cloud: { key: null, issue: ISSUE } })
    await asMac(w, w.a, () => editCloudRecords(w.a.repo, (rows) => void Object.assign(rows[0], { item: null, row: byIssue })))
    assert.match(String((await send(w)).stdout), /클라우드에서 끝나지 않은 작업\(c, running\)/, "보드에 두지 않은 작업은 이슈로 찾는다")
    const branch = String(items(w.a)[0].branch)
    assert.match(branch, /^feat\//)
    await asMac(w, w.a, () => editCloudRecords(w.a.repo, (rows) => void Object.assign(rows[0], { item: "new-item", row: waitRow("c", w.a.repo), specBranch: branch })))
    assert.match(String((await send(w)).stdout), /클라우드에서 끝나지 않은 작업\(c, running\)/, "다른 항목에 적은 작업은 브랜치로 찾는다")
    await asMac(w, w.a, () => editCloudRecords(w.a.repo, (rows) => endCloud(rows[0], "메인이 끝냈다", 1)))
    ok(await send(w))
  })

  test("넘긴 기능의 대기 항목은 옛 id, 이슈, 브랜치로만 이어져 있어도 클라우드에서 시작하지 않게 되고, 거절된 인계는 바꾸지 않는다", async () => {
    const w = world()
    const [feature] = items(w.a)
    writeFileSync(w.a.board, JSON.stringify({ items: [{ ...feature, absorbed: ["old"] }] }))
    const sameBranch = cloudSpec(w.a.repo, "branch", { lines: ["cloud: true", `branch: ${feature.branch}`] })
    const cloud = (issue: string | null) => ({ cloud: { key: null, issue } })
    const rows = [
      waitRow("own", w.a.repo, { item: "feat-a", ...cloud(null) }),
      waitRow("merged", w.a.repo, { item: "old", ...cloud(null) }),
      waitRow("issue", w.a.repo, cloud(ISSUE.replace("jon890", "Jon890"))),
      waitRow("branch", w.a.repo, { item: "new-item", spec: sameBranch, ...cloud(null) }),
      waitRow("other", w.a.repo, { item: "x", ...cloud(null) }),
    ]
    await asMac(w, w.a, () => editLaunchWaits(w.a.repo, (all) => void all.push(...rows)))
    const marked = () => asMac(w, w.a, () => launchWaits(w.a.repo).flatMap((row) => (row.cloud ? [row.id] : [])))
    assert.equal((await handoff(w.a, "feat-a", "--on", B.environment)).status, 1, "요약이 없어 거절된다")
    assert.deepEqual(await marked(), ["own", "merged", "issue", "branch", "other"])
    ok(await send(w))
    assert.deepEqual(await marked(), ["other"])
    const [own] = await asMac(w, w.a, () => launchWaits(w.a.repo))
    assert.match(own.cloudReturned ?? "", /다른 맥에 넘기기로/)
  })

  test("인계 준비 표시는 댓글과 메시지 없이 기록만 남기고, 요약을 붙인 같은 명령이 같은 번호로 이어 보낸다", async () => {
    const w = world()
    const prepared = await handoff(w.a, "feat-a", "--on", B.environment, "--prepare")
    ok(prepared)
    const id = /^HANDOFF-PREPARED feat-a (\S+) mac-b$/m.exec(String(prepared.stdout))?.[1]
    assert.ok(id, String(prepared.stdout))
    assert.equal(readRecords(w.a.repo)[0].state, "preparing")
    assert.equal(items(w.a)[0].handoff, id, "보드에 인계 번호가 보인다")
    assert.equal(box(w).length, 0)
    assert.equal(issue(w).comments.length, 1, "넘김 댓글을 달지 않는다")
    assert.deepEqual(ledger(w), [], "아직 보내지 않은 표시는 넘긴 수에 세지 않는다")
    const again = await handoff(w.a, "feat-a", "--on", B.environment, "--prepare")
    assert.match(String(again.stdout), new RegExp(`HANDOFF-PREPARED feat-a ${id} `), "다시 불러도 같은 표시다")
    const sent = await send(w)
    ok(sent)
    assert.match(String(sent.stdout), new RegExp(`^HANDOFF-SENT feat-a ${id} mac-b$`, "m"))
    assert.equal(readRecords(w.a.repo).length, 1)
    assert.equal(readRecords(w.a.repo)[0].state, "sent")
    const cancel = await handoff(w.a, "feat-a", "--prepare", "--cancel")
    assert.equal(cancel.status, 1)
    assert.match(String(cancel.stdout), /지울 인계 준비 표시가 없다.*전송한 뒤라 자동으로 풀지 않는다/)
  })

  test("인계 준비 표시를 거두면 기록과 보드 표시가 사라지고 이슈 없는 항목에도 표시를 달 수 있다", async () => {
    const w = world()
    writeFileSync(w.a.board, JSON.stringify({ items: [{ id: "feat-a", title: "두 맥 인계", status: "wait", branch: "feat/x" }] }))
    ok(await handoff(w.a, "feat-a", "--on", B.environment, "--prepare"))
    assert.equal(readRecords(w.a.repo)[0].state, "preparing")
    const cancelled = await handoff(w.a, "feat-a", "--prepare", "--cancel")
    ok(cancelled)
    assert.match(String(cancelled.stdout), /^HANDOFF-PREPARE-CANCELLED feat-a ho-\S+$/m)
    assert.equal(readRecords(w.a.repo).length, 0)
    assert.ok(!items(w.a)[0].handoff)
  })

  test("사람이 넘긴 기능도 넘김 장부에 적고, 그 기능이 되돌아오면 장부의 줄을 끝낸다", async () => {
    const w = world()
    ok(await send(w))
    const [record] = readRecords(w.a.repo)
    const [row] = ledger(w)
    assert.deepEqual([row.instance, row.item, row.issue, row.handoff, row.endedAt], [B.id, "feat-a", ISSUE, record.id, undefined])
    ok(await syncB(w))
    ok(await syncA(w))
    assert.equal(ledger(w)[0].endedAt, undefined, "회신을 받아도 이슈가 닫히거나 되돌아오기 전에는 넘겨 둔 기능이다")
    // 받는 맥이 같은 기능을 다시 넘긴다(되돌림)
    const back = await handoff(w.b, "issue-7", "--on", A.environment, "--summary", "질문이 생겨 되돌린다.")
    ok(back)
    const returned = await syncA(w)
    ok(returned)
    assert.match(String(returned.stdout), /^HANDOFF-RECEIVED issue-7 /m)
    assert.equal(readRecords(w.a.repo).find((r) => r.role === "receive")?.returned, true)
    assert.equal(ledger(w)[0].endReason, "returned")
    assert.equal(ledger(w, "mac-b")[0].instance, A.id, "받는 맥의 장부에는 자기가 넘긴 줄이 따로 있다")
  })

  test("넘긴 맥이 회신을 처리하기 전에 되돌림이 와도 보낸 인계를 닫으며 받고, 늦게 온 회신은 원본 항목을 내리지 않는다", async () => {
    const w = world()
    ok(await send(w))
    ok(await syncB(w))
    // 회신을 잠시 빼 두어 넘긴 맥의 원본 항목에 보낸 인계 표시가 남은 채로 되돌림을 받게 한다
    const raw = JSON.parse(readFileSync(w.box, "utf8")) as { messages: Array<{ subject: string }> }
    const replies = raw.messages.filter((m) => m.subject.startsWith("[orch 인계 회신]"))
    writeFileSync(w.box, JSON.stringify({ ...raw, messages: raw.messages.filter((m) => !replies.includes(m)) }))
    const sentId = readRecords(w.a.repo)[0].id
    assert.equal(items(w.a)[0].handoff, sentId)
    ok(await handoff(w.b, "issue-7", "--on", A.environment, "--summary", "질문이 생겨 되돌린다."))
    const returned = await syncA(w)
    ok(returned)
    assert.match(String(returned.stdout), /^HANDOFF-RECEIVED feat-a /m)
    assert.doesNotMatch(String(returned.stdout), /다른 인계/)
    const sent = readRecords(w.a.repo).find((r) => r.id === sentId)!
    assert.equal(sent.state, "done", "보낸 인계는 되돌아와 끝난 것으로 닫는다")
    assert.equal(readRecords(w.a.repo).find((r) => r.role === "receive")?.returned, true)
    assert.equal(ledger(w)[0].endReason, "returned")
    // 빼 둔 회신이 늦게 와도 되돌아온 항목을 내리지 않는다
    const now = JSON.parse(readFileSync(w.box, "utf8")) as { messages: unknown[] }
    writeFileSync(w.box, JSON.stringify({ ...now, messages: [...now.messages, ...replies] }))
    ok(await syncA(w))
    assert.equal(items(w.a).length, 1)
    assert.equal(items(w.a)[0].id, "feat-a")
  })

  test("넘김 댓글이 없는 되돌림 요청은 맡지 못하므로 보낸 인계를 닫지 않는다", async () => {
    const w = world()
    ok(await send(w))
    ok(await syncB(w))
    const raw = JSON.parse(readFileSync(w.box, "utf8")) as { messages: Array<{ subject: string }> }
    writeFileSync(w.box, JSON.stringify({ ...raw, messages: raw.messages.filter((m) => !m.subject.startsWith("[orch 인계 회신]")) }))
    const sentId = readRecords(w.a.repo)[0].id
    const before = issue(w).comments.length
    ok(await handoff(w.b, "issue-7", "--on", A.environment, "--summary", "질문이 생겨 되돌린다."))
    // 되돌림의 넘김 댓글을 지워 GitHub 에서 확인되지 않는 요청으로 만든다
    const state = JSON.parse(readFileSync(w.gh, "utf8"))
    const key = Object.keys(state.issues)[0]
    state.issues[key].comments = state.issues[key].comments.slice(0, before)
    writeFileSync(w.gh, JSON.stringify(state))
    const waited = await syncA(w)
    assert.match(String(waited.stdout), /^HANDOFF-WAIT /m)
    assert.equal(readRecords(w.a.repo).find((r) => r.id === sentId)?.state, "sent", "맡음을 확인하기 전에는 보낸 인계를 닫지 않는다")
    assert.equal(ledger(w)[0].endedAt, undefined, "넘김 장부의 줄도 끝내지 않는다")
    assert.equal(items(w.a)[0].handoff, sentId, "원본 항목의 인계 표시를 덮어쓰지 않는다")
    assert.equal(
      readRecords(w.a.repo).some((r) => r.role === "receive"),
      false,
      "확인되지 않은 요청의 받은 기록을 남기지 않는다",
    )
  })

  test("받는 맥은 맡은 이슈를 이슈 기록에 연결 상태로 적어 항목이 끝나면 닫을 수 있게 한다", async () => {
    const w = world()
    // 이슈 기록은 공개 저장소이거나 소유자 저장소일 때만 닫기 대상으로 삼는다
    writeFileSync(w.gh, JSON.stringify({ ...JSON.parse(readFileSync(w.gh, "utf8")), repos: { "jon890/fos-skills": { visibility: "public", owner: "jon890", default_branch: "main" } } }))
    ok(await send(w))
    ok(await syncB(w))
    const records = JSON.parse(readFileSync(join(w.b.repo, ".orch", "state", "issues.json"), "utf8")).items as Record<string, { state: string; issue: string }>
    assert.equal(records["issue-7"]?.state, "linked")
    assert.equal(records["issue-7"]?.issue, ISSUE)
  })

  test("상대를 여럿 등록한 저장소는 --on 으로 고른 상대에게 보내고, 그 상대의 회신만 그 인계를 끝낸다", async () => {
    const w = world()
    const C = { id: "env-c", environment: "mac-c", coordinator: "term_cccc" }
    writeFileSync(join(w.a.repo, ".orch", "peer-boundary.json"), JSON.stringify({ version: 1, peers: [C, { id: B.id, environment: B.environment, coordinator: B.coordinator }] }))
    const sent = await send(w)
    ok(sent)
    assert.match(String(sent.stdout), /^HANDOFF-SENT feat-a \S+ mac-b$/m)
    assert.equal(box(w)[0].to, B.environment)
    assert.equal(readRecords(w.a.repo)[0].peer.id, B.id)
    assert.match(String((await handoff(w.a, "feat-a", "--on", "mac-c", "--summary", SUMMARY)).stdout), /다른 상대\(mac-b\)로 진행 중이다/)
    ok(await syncB(w))
    const done = await syncA(w)
    ok(done)
    assert.match(String(done.stdout), /^HANDOFF-DONE feat-a /m)
  })
})

describe("인계 준비 표시를 다는 자리", () => {
  const add = (w: World, ...rows: Array<Record<string, unknown>>) =>
    writeFileSync(w.a.board, JSON.stringify({ items: [...items(w.a), ...rows.map((row) => ({ title: "일", status: "wait", ...row }))] }))
  const prepare = (w: World, id: string, ...args: string[]) => handoff(w.a, id, "--prepare", ...args)
  const records = (w: World) => readRecords(w.a.repo).map((r) => [r.item, r.state, r.issue, r.branch])

  test("다른 이슈의 인계가 진행 중이거나 이슈 없는 다른 항목의 준비 표시가 있어도 새 표시를 단다", async () => {
    const w = world()
    add(w, { id: "feat-b", issue: ISSUE.replace(/7$/, "8") }, { id: "none-1" }, { id: "none-2" })
    ok(await send(w))
    for (const id of ["feat-b", "none-1", "none-2"]) ok(await prepare(w, id, "--on", B.environment))
    assert.deepEqual(records(w).sort(), [
      ["feat-a", "sent", ISSUE, "feat/x"],
      ["feat-b", "preparing", ISSUE.replace(/7$/, "8"), ""],
      ["none-1", "preparing", "", ""],
      ["none-2", "preparing", "", ""],
    ])
  })

  test("같은 이슈의 다른 항목이 인계 중이거나 보드에 없는 항목이면 표시를 달지 않는다", async () => {
    const w = world()
    add(w, { id: "feat-c", issue: ISSUE })
    ok(await send(w))
    const [{ id }] = readRecords(w.a.repo)
    const busy = await prepare(w, "feat-c", "--on", B.environment)
    assert.match(String(busy.stdout), new RegExp(`^HANDOFF-REFUSED feat-c 에 끝나지 않은 인계 ${id} 가 있다$`, "m"))
    assert.match(String((await prepare(w, "gone", "--on", B.environment)).stdout), /^HANDOFF-REFUSED 보드에 항목이 없다: gone$/m)
    assert.equal(records(w).length, 1)
  })

  test("상대가 여럿이면 고른 상대의 표시를 달고, 다른 상대로 단 표시를 바꾸지 않는다", async () => {
    const w = world()
    const C = { id: "env-c", environment: "mac-c", coordinator: "term_cccc" }
    writeFileSync(join(w.a.repo, ".orch", "peer-boundary.json"), JSON.stringify({ version: 1, peers: [C, { id: B.id, environment: B.environment, coordinator: B.coordinator }] }))
    ok(await prepare(w, "feat-a", "--on", B.environment))
    const refused = await prepare(w, "feat-a", "--on", C.environment)
    assert.match(String(refused.stdout), /^HANDOFF-REFUSED feat-a 의 인계 준비 표시 ho-\S+ 가 다른 상대\(mac-b\)로 있다/m)
    assert.deepEqual(
      readRecords(w.a.repo).map((r) => r.peer.id),
      [B.id],
    )
  })

  test("보드에서 지워진 표시는 다시 달고, 거둘 때 항목이 가리키는 다른 인계 표시는 지우지 않는다", async () => {
    const w = world()
    ok(await prepare(w, "feat-a", "--on", B.environment))
    const [{ id }] = readRecords(w.a.repo)
    const mark = (handoffId: string | undefined) => writeFileSync(w.a.board, JSON.stringify({ items: [{ ...items(w.a)[0], handoff: handoffId }] }))
    mark(undefined)
    ok(await prepare(w, "feat-a", "--on", B.environment))
    assert.equal(items(w.a)[0].handoff, id)
    mark("ho-20261224000000-abcd")
    ok(await prepare(w, "feat-a", "--cancel"))
    assert.deepEqual([items(w.a)[0].handoff, readRecords(w.a.repo).length], ["ho-20261224000000-abcd", 0])
    const none = await prepare(w, "feat-a", "--cancel")
    assert.match(String(none.stdout), /^HANDOFF-REFUSED feat-a 에 지울 인계 준비 표시가 없다$/m)
  })
})
