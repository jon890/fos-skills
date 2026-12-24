// 상대 인스턴스를 등록한 저장소에서 클라우드 작업의 PR 을 누구의 것으로 보는지 확인한다. 틱에서의 동작은 orch-loop-cloud-peer.spec.ts 가 본다.
import assert from "node:assert/strict"
import { writeFileSync } from "node:fs"
import { join } from "node:path"
import { afterEach, beforeEach } from "node:test"
import { REPO_CONFIG } from "../../tests/fixtures/multi-mac.ts"
import { cloudRow, cloudWorld, type CloudWorld } from "../../tests/helpers/cloud-world.ts"
import { test } from "../../tests/helpers/lock-test.ts"
import { cloudFile, editCloudRecords, failCloud, type CloudRecord } from "../lib/cloud/records.ts"
import { writeRecord, type HandoffRecord } from "../lib/distribution/handoff-records.ts"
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

test("PR 을 아직 찾지 못한 클라우드 작업의 브랜치를 맡는다", () => {
  for (const state of ["starting", "running", "overdue"] as const) {
    world.run(() => editCloudRecords(world.repo, (rows) => void rows.splice(0)))
    add({ state })
    assert.equal(owns(7, "feat/a"), true, state)
    assert.equal(owns(7, "feat/b"), false, state)
  }
})

test("PR 번호가 있으면 브랜치 이름이 달라도 맡고, 메인이 끝낸 뒤에도 그 PR 은 맡는다", () => {
  add({ state: "pr-open", pr: 7, branch: "claude/x" })
  assert.equal(owns(7, "claude/renamed"), true)
  world.run(() => editCloudRecords(world.repo, (rows) => void Object.assign(rows[0], { state: "ended", endedAt: 1 })))
  assert.equal(owns(7, "claude/x"), true)
})

test("PR 을 찾은 작업과 끝난 작업의 브랜치 이름을 다른 PR 이 쓰면 맡지 않는다", () => {
  add({ state: "pr-open", pr: 7 })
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
  add({ state: "pr-open", pr: 7 })
  const prs = [9, 7].map((number) => ({ number, branch: "feat/a" }))
  const { owned } = world.run(() => ownedPrs(prs, peerPrFilter(world.repo)))
  assert.deepEqual(
    owned.map((pr) => pr.number),
    [7],
  )
})

test("다른 인스턴스에 넘긴 작업의 PR 은 클라우드 기록이 있어도 맡지 않고, 되돌아오면 다시 맡는다", () => {
  add({ state: "ended", endedAt: 1, pr: 7, branch: "claude/x" })
  assert.equal(owns(7, "claude/x"), true)
  handoff({ branch: "claude/x" })
  assert.equal(owns(7, "claude/x"), false)
  // 지시서의 브랜치로 넘긴 기록이다
  handoff({ branch: "feat/a" })
  assert.equal(owns(7, "claude/x"), false)
  handoff({ id: "ho-20261209000000-in", role: "receive", state: "replied", recordedAt: "2100-01-01T00:00:00.000Z" })
  assert.equal(owns(7, "claude/x"), true)
})

test("클라우드 작업 기록을 읽지 못하면 상대의 것으로 보지 않고 담당 범위를 읽지 못한 실패로 낸다", () => {
  world.run(() => saveText(cloudFile(world.repo), "{"))
  const prs = [7, 8].map((number) => ({ number, branch: `feat/${number}` }))
  const got = world.run(() => ownedPrs(prs, peerPrFilter(world.repo)))
  assert.deepEqual([got.owned, got.unread], [[], prs])
  assert.equal(got.errors.length, 1, "PR 마다 다른 이유로 내지 않는다")
  assert.match(got.errors[0], /^담당 범위를 읽지 못했다: 클라우드 작업 기록을 읽지 못했다/)
})
