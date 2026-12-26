// 상대 인스턴스를 등록한 저장소에서 클라우드 작업의 PR 을 누구의 것으로 보는지 확인한다. 틱에서의 동작은 orch-loop-cloud-peer.spec.ts 가 본다.
import assert from "node:assert/strict"
import { readFileSync, writeFileSync } from "node:fs"
import { join } from "node:path"
import { afterEach, beforeEach } from "node:test"
import { REPO_CONFIG } from "../../tests/fixtures/multi-mac.ts"
import { ISSUE } from "../../tests/helpers/claims-data.ts"
import { cloudRow, cloudWorld, waitRow, type CloudWorld } from "../../tests/helpers/cloud-world.ts"
import { asMac, B, giveBack, handedOver, handoff as handoffCli, items, ok, send, SUMMARY, syncA, syncB, world as handoffWorld, type Mac, type World } from "../../tests/helpers/handoff-world.ts"
import { test } from "../../tests/helpers/lock-test.ts"
import { cloudFile, editCloudRecords, failCloud, foundPr, type CloudRecord } from "../lib/cloud/records.ts"
import { readRecords, writeRecord, type HandoffRecord } from "../lib/distribution/handoff-records.ts"
import { saveText } from "../lib/fs.ts"
import { ownedPrs, peerPrFilter } from "./pr-ownership.ts"

let world: CloudWorld
beforeEach(() => {
  world = cloudWorld()
  writeFileSync(join(world.repo, ".orch", "peer-boundary.json"), JSON.stringify(REPO_CONFIG))
})
afterEach(() => world.close())

const add = (edit: Partial<CloudRecord>) => world.run(() => editCloudRecords(world.repo, (rows) => void rows.push(cloudRow("a", world.repo, edit))))
const owns = (number: number, branch: string) => world.run(() => !peerPrFilter(world.repo)(number, branch))

const handoff = (edit: Partial<HandoffRecord>) =>
  world.run(() =>
    writeRecord(world.repo, {
      version: 1,
      id: "ho-20261208000000-out",
      role: "send",
      state: "done",
      issue: "https://github.com/octo/app/issues/10",
      item: "item",
      peer: REPO_CONFIG.peers[0],
      branch: "feat/a",
      commit: "a".repeat(40),
      summary: "",
      messages: [],
      updatedAt: "",
      ...edit,
    }),
  )

test("PR 번호가 없는 클라우드 작업은 브랜치 이름이 같아도 맡지 않고, 번호가 적히면 맡는다", () => {
  for (const state of ["starting", "running", "overdue"] as const) {
    world.run(() => editCloudRecords(world.repo, (rows) => void rows.splice(0)))
    add({ state })
    assert.equal(owns(7, "feat/a"), false, state)
  }
  world.run(() => editCloudRecords(world.repo, (rows) => foundPr(rows[0], { number: 7, branch: "feat/a" }, 1, "mark")))
  assert.equal(owns(7, "feat/a"), true)
})

test("PR 번호가 있으면 브랜치 이름이 달라도 맡고, 메인이 끝낸 뒤에도 그 PR 은 맡는다", () => {
  add({ state: "pr-open", pr: 7, prBy: "mark", branch: "claude/x" })
  assert.equal(owns(7, "claude/renamed"), true)
  world.run(() => editCloudRecords(world.repo, (rows) => void Object.assign(rows[0], { state: "ended", endedAt: 1 })))
  assert.equal(owns(7, "claude/x"), true)
})

test("작업 표시나 세션 주소로 찾은 PR 만 맡고, 브랜치 이름으로 찾았거나 근거를 모르는 PR 은 맡지 않는다", () => {
  for (const [prBy, mine] of [
    ["mark", true],
    ["address", true],
    ["branch", false],
    [undefined, false],
  ] as const) {
    world.run(() => editCloudRecords(world.repo, (rows) => void rows.splice(0)))
    add({ state: "pr-open", pr: 7, prBy })
    assert.equal(owns(7, "feat/a"), mine, prBy)
  }
})

test("PR 을 찾은 작업과 끝난 작업의 브랜치 이름을 다른 PR 이 쓰면 맡지 않는다", () => {
  add({ state: "pr-open", pr: 7, prBy: "mark" })
  assert.equal(owns(9, "feat/a"), false)
  world.run(() => editCloudRecords(world.repo, (rows) => void Object.assign(rows[0], { state: "ended", endedAt: 1 })))
  assert.equal(owns(9, "feat/a"), false)
  // PR 없이 끝났거나, 세션을 만들지 못해 대기 목록으로 되돌리는 중이다
  world.run(() => editCloudRecords(world.repo, (rows) => void Object.assign(rows[0], { pr: null })))
  assert.equal(owns(9, "feat/a"), false)
  world.run(() => editCloudRecords(world.repo, (rows) => failCloud(rows[0], "실패", 2)))
  assert.equal(owns(9, "feat/a"), false)
})

test("한 틱에서 같은 이름의 브랜치를 쓰는 두 PR 을 따로 판정한다", () => {
  add({ state: "pr-open", pr: 7, prBy: "mark" })
  const prs = [9, 7].map((number) => ({ number, branch: "feat/a" }))
  const { owned } = world.run(() => ownedPrs(prs, peerPrFilter(world.repo)))
  assert.deepEqual(
    owned.map((pr) => pr.number),
    [7],
  )
})

test("다른 인스턴스에 넘긴 작업의 PR 은 클라우드 기록이 있어도 맡지 않고, 되돌아오면 다시 맡는다", () => {
  add({ state: "ended", endedAt: 1, pr: 7, prBy: "mark", branch: "claude/x" })
  assert.equal(owns(7, "claude/x"), true)
  handoff({ branch: "claude/x" })
  assert.equal(owns(7, "claude/x"), false)
  // 지시서의 브랜치로 넘긴 기록이다
  handoff({ branch: "feat/a" })
  assert.equal(owns(7, "claude/x"), false)
  handoff({ id: "ho-20261209000000-in", role: "receive", state: "replied", recordedAt: "2100-01-01T00:00:00.000Z" })
  assert.equal(owns(7, "claude/x"), true)
})

// 항목 feat-a(브랜치 feat/x, PR 5)의 기능에 딸렸지만 보드에는 없는 클라우드 PR 7. 기능과 이어진 근거만 다르다
const linked = (repo: string): Array<[string, Partial<CloudRecord>]> => [
  ["항목", { item: "feat-a" }],
  ["흡수한 옛 id", { item: "old" }],
  ["이슈", { item: null, row: waitRow("c", repo, { cloud: { key: null, issue: ISSUE.replace("jon890", "Jon890") } }) }],
]

const addCloud = (w: World, link: Partial<CloudRecord>) =>
  asMac(w, w.a, () => {
    writeFileSync(join(w.a.repo, ".orch", "config.json"), "{}")
    editCloudRecords(
      w.a.repo,
      (rows) => void rows.splice(0, rows.length, cloudRow("c", w.a.repo, { state: "ended", endedAt: 1, specBranch: "feat/second", branch: "claude/x", pr: 7, prBy: "mark", ...link })),
    )
  })

const macOwns = (w: World, mac: Mac) => asMac(w, mac, () => !peerPrFilter(mac.repo)(7, "claude/x"))

test("기능을 넘기면 보드에 없던 클라우드 PR 도 항목, 흡수한 옛 id, 이슈로 알아보고 맡지 않는다", async () => {
  for (const at of [0, 1, 2]) {
    const w = handoffWorld()
    const [name, link] = linked(w.a.repo)[at]
    writeFileSync(w.a.board, JSON.stringify({ items: items(w.a).map((item) => ({ ...item, pr: 5, absorbed: ["old"] })) }))
    const pull = { headRefName: "claude/x", state: "OPEN", closedAt: null, isCrossRepository: false }
    writeFileSync(w.gh, JSON.stringify({ ...JSON.parse(readFileSync(w.gh, "utf8")), pulls: { "7": pull } }))
    await addCloud(w, link)
    assert.equal(await macOwns(w, w.a), true, name)
    const sent = await send(w)
    ok(sent)
    assert.match(String(sent.stdout), /^HANDOFF-UNOWNED \S+ PR 7 은 /m, `${name}: 아무도 자동으로 맡지 않는 PR 로 알린다`)
    assert.equal(await macOwns(w, w.a), false, `${name}: 회신 전`)
    ok(await syncB(w))
    ok(await syncA(w))
    assert.deepEqual([readRecords(w.a.repo)[0].state, items(w.a).length], ["done", 0])
    assert.equal(await macOwns(w, w.a), false, `${name}: 회신 뒤`)
  }
})

test("넘긴 기록에 클라우드 PR 의 브랜치가 없어도 항목과 이슈로 알아보고, 기능이 되돌아오면 다시 맡는다", async () => {
  const w = await handedOver()
  const [item, , issue] = linked(w.a.repo)
  for (const [name, link] of [item, issue]) {
    await addCloud(w, link)
    assert.equal(await macOwns(w, w.a), false, name)
  }
  ok(await giveBack(w))
  ok(await syncA(w))
  for (const [name, link] of [item, issue]) {
    await addCloud(w, link)
    assert.equal(await macOwns(w, w.a), true, name)
  }
})

test("흡수한 옛 항목의 클라우드 PR 은 되돌아온 기능을 다시 넘겨도 맡지 않는다", async () => {
  const other = waitRow("c", "", { cloud: { key: null, issue: ISSUE.replace(/7$/, "8") } })
  for (const [name, link] of [
    ["이슈 없음", {}],
    ["다른 이슈", { row: other }],
  ] as const) {
    const w = await handedOver({
      prepare: async (w) => {
        writeFileSync(w.a.board, JSON.stringify({ items: items(w.a).map((item) => ({ ...item, absorbed: ["old"] })) }))
        await addCloud(w, { item: "old", ...link })
      },
    })
    assert.equal(await macOwns(w, w.a), false, `${name}: 넘긴 뒤`)
    ok(await giveBack(w))
    ok(await syncA(w))
    assert.equal(await macOwns(w, w.a), true, `${name}: 되돌아온 뒤`)
    const again = () => handoffCli(w.a, "issue-7", "--on", B.environment, "--summary", SUMMARY)
    ok(await again())
    assert.equal(await macOwns(w, w.a), false, `${name}: 다시 넘긴 뒤`)
    // 회신 전에 같은 인계를 다시 보낸다
    ok(await again())
    ok(await syncB(w))
    ok(await syncA(w))
    assert.equal(await macOwns(w, w.a), false, `${name}: 회신 뒤`)
  }
})

test("클라우드 작업 기록을 읽지 못하면 상대의 것으로 보지 않고 담당 범위를 읽지 못한 실패로 낸다", () => {
  world.run(() => saveText(cloudFile(world.repo), "{"))
  const prs = [7, 8].map((number) => ({ number, branch: `feat/${number}` }))
  const got = world.run(() => ownedPrs(prs, peerPrFilter(world.repo)))
  assert.deepEqual([got.owned, got.unread], [[], prs])
  assert.equal(got.errors.length, 1, "PR 마다 다른 이유로 내지 않는다")
  assert.match(got.errors[0], /^담당 범위를 읽지 못했다: 클라우드 작업 기록을 읽지 못했다/)
})
