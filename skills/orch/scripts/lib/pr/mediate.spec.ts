import assert from "node:assert/strict"
import { mkdtempSync, rmSync, writeFileSync, readFileSync, unlinkSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { test, type TestContext } from "node:test"
import { MemoryGitHub } from "../../../tests/fixtures/github-memory-model.ts"
import { withGitHub } from "../github/port.ts"
import type { Executor, Evidence, Reply } from "../launch/isolated.ts"
import { freezeWrites, receiveWrites, confirmWrites } from "../distribution/write-handoff.ts"
import { firstOwner, journalFile, type Owner } from "./write-record.ts"
import { mediate, reconcile, requestWrite } from "./mediate.ts"
import type { Action, Attempt } from "./write-record.schema.ts"

const base = { host: "git.example", slug: "org/app" }
const head = { ...base, ref: "refs/heads/work" }
const oid = "a".repeat(40)
const url = "https://git.example/org/app/pull/7"
const complete: Reply = { outcome: "completed" }
const created: Reply = { ...complete, created: { url, oid } }
const page = (nodes: unknown[]) => ({ nodes, totalCount: nodes.length, pageInfo: { hasNextPage: false } })

function setup(t: TestContext) {
  const cwd = mkdtempSync(join(tmpdir(), "orch-write-"))
  t.after(() => rmSync(cwd, { recursive: true, force: true }))
  const store = { instance: "one", place: { root: join(cwd, "one") }, head }
  const dest = { instance: "two", place: { root: join(cwd, "two") }, head }
  const state = { current: firstOwner(store), open: false, multiple: false, protectOnRead: 0, closeOnRead: 0, finalState: "CLOSED", protected: false, oid, reads: 0 }
  const owner: Owner = { ...store, owner: state.current, current: () => state.current }
  const memory = new MemoryGitHub({
    protection: (_, q) => {
      state.reads++
      if (state.reads === state.protectOnRead) state.protected = true
      if (q.kind === "source") return { full_name: base.slug, node_id: "root", fork: false, private: false, visibility: "public", forks_count: 0 }
      const row = {
        number: 7,
        state: state.reads === state.closeOnRead ? state.finalState : "OPEN",
        url,
        headRefName: "work",
        headRepository: { nameWithOwner: base.slug },
        headRefOid: state.oid,
        labels: page(state.protected ? [{ name: "orch:review-only" }] : []),
      }
      const second = { ...row, number: 8, url: url.replace("/7", "/8") }
      const rows = state.multiple ? [row, second] : state.open ? [row] : []
      return { data: { repository: { id: "root", nameWithOwner: base.slug, ...(q.kind === "branch" ? { pullRequests: page(rows) } : state.open ? { p7: row, p8: second } : {}) } } }
    },
  })
  const sent: Attempt[] = []
  const proof: Evidence = {
    cwd,
    assignment: "dispatch",
    remote: "https://git.example/org/app.git",
    ref: head.ref,
    oid,
    hints: [{ base }],
    readOnlyTree: true,
    noWriteCredentials: true,
    brokerOnly: true,
    permitted: true,
  }
  const executor: Executor = {
    inspect: () => proof,
    execute: (row) => {
      sent.push(row)
      return complete
    },
    observe: () => ({ outcome: "unknown" }),
  }
  const run = (action: Action, id: string = action, who = owner) => withGitHub(memory, () => mediate(who, executor, { action, id }))
  const observe = (who = owner) => withGitHub(memory, () => reconcile(who, executor, cwd))
  return { cwd, dest, owner, state, sent, proof, executor, run, observe }
}

test("격리를 입증하지 못한 로컬·원격·클라우드 배정과 재개는 기존 작업을 남긴다", (t) => {
  const { cwd, owner, sent, executor, run } = setup(t)
  const work = join(cwd, "change")
  writeFileSync(work, "수정 중")
  for (const backend of ["local", "remote", "cloud"] as const) for (const action of ["dispatch", "start", "resume"]) assert.equal(requestWrite(owner, backend, { action, id: "a" }).status, "held")
  for (const action of ["shell", "label", "push"]) assert.equal(mediate(owner, executor, { action, id: "a", command: "x" }).status, "held")
  for (const action of ["shell", "label"]) assert.equal(mediate(owner, executor, { action, id: "a" }).status, "held")
  executor.inspect = () => null
  assert.equal(run("commit").status, "held")
  assert.equal(readFileSync(work, "utf8"), "수정 중")
  assert.deepEqual(sent, [])
})

test("PR 생성 응답을 배정에 연결하고 같은 세션에서 보호를 다시 읽어 후속 쓰기를 막는다", (t) => {
  const { state, sent, executor, run, proof } = setup(t)
  executor.execute = (row) => {
    sent.push(row)
    state.open = true
    state.protected = true
    return created
  }
  assert.equal(run("create").attempt?.url, url)
  const reads = state.reads
  for (const action of ["merge-base", "push", "resume", "edit-body", "stage", "commit", "patch"] as const) assert.equal(run(action).protection?.status, "켜짐")
  assert.ok(state.reads > reads)
  assert.equal(sent.length, 1)
  state.protected = false
  proof.hints = [{ base, number: 8 }]
  assert.equal(run("push").status, "held")
  proof.hints = [{ base }]
  executor.execute = (row) => {
    sent.push(row)
    return complete
  }
  assert.equal(run("push").attempt?.url, url)
  assert.equal(sent[1].attempt, 2)
})

test("기준 브랜치를 반영한 뒤 보호하면 변경을 남기고 푸시만 멈춘다", (t) => {
  const { state, cwd, executor, run, sent } = setup(t)
  state.open = true
  executor.execute = (row) => {
    sent.push(row)
    writeFileSync(join(cwd, "work"), "합친 내용")
    return complete
  }
  assert.equal(run("merge-base").status, "recorded")
  state.protected = true
  assert.equal(run("push").status, "held")
  assert.equal(readFileSync(join(cwd, "work"), "utf8"), "합친 내용")
  assert.equal(sent.length, 1)
})

test("실제 대상이 다르거나 발송 직전 권한이 사라지면 시도 번호를 소비하지 않는다", (t) => {
  const { executor, run, proof, sent, state } = setup(t)
  executor.inspect = () => ({ ...proof, ref: "refs/heads/other" })
  assert.equal(run("start").status, "held")
  let count = 0
  executor.inspect = () => (++count === 1 ? proof : null)
  assert.equal(run("start").status, "held")
  executor.inspect = () => proof
  state.open = true
  proof.hints = [{ base, number: 7 }]
  state.oid = "b".repeat(40)
  assert.equal(run("edit-body").status, "held")
  assert.equal(run("start").attempt?.attempt, 1)
  assert.equal(sent.length, 1)
})

test("같은 브랜치 동시 요청과 중단 뒤 재시작은 결과를 확인할 때까지 발송하지 않는다", (t) => {
  const { owner, executor, run, observe, sent, state } = setup(t)
  let concurrent
  executor.execute = (row) => {
    sent.push(row)
    concurrent = run("push", "other", { ...owner, head: { ...head, slug: "ORG/App" } })
    throw new Error("응답 유실")
  }
  assert.equal(run("create").attempt?.outcome, "unknown")
  assert.equal(concurrent.status, "held")
  assert.equal(run("resume", "restart", { ...owner }).previous?.action, "create")
  state.open = true
  state.protected = true
  executor.observe = () => created
  assert.equal(observe().attempt?.url, url)
  assert.equal(run("push").protection?.status, "켜짐")
  assert.equal(sent.length, 1)
})

test("생성 주소나 head가 맞지 않으면 연결을 보류하고 접수와 완료를 따로 확인한다", (t) => {
  const { state, executor, run, observe } = setup(t)
  executor.execute = () => {
    state.open = true
    return { ...complete, created: { oid, url: url + "0" } }
  }
  assert.equal(run("create").attempt?.outcome, "unknown")
  executor.observe = () => ({ outcome: "accepted" })
  assert.equal(observe().attempt?.outcome, "accepted")
  state.oid = "b".repeat(40)
  executor.observe = () => created
  assert.equal(observe().attempt?.outcome, "accepted")
  assert.equal(run("push").status, "held")
  state.oid = oid
  assert.equal(observe().attempt?.outcome, "completed")
})

test("접수 후 실패한 요청의 이력을 보존하고 새 요청만 허용한다", (t) => {
  const { executor, run, observe } = setup(t)
  executor.execute = () => ({ outcome: "accepted" })
  assert.equal(run("dispatch").attempt?.outcome, "accepted")
  executor.observe = () => ({ outcome: "failed" })
  assert.equal(observe().attempt?.outcome, "failed")
  assert.equal(run("dispatch").previous?.outcome, "failed")
  assert.equal(run("dispatch", "new").attempt?.attempt, 2)
})

test("인계 중 양쪽을 다시 시작해도 저장 확인 전에는 멈추고 미결 푸시를 중복 실행하지 않는다", (t) => {
  const { state, owner, dest, executor, run, sent, observe } = setup(t)
  executor.execute = (row) => {
    sent.push(row)
    return { outcome: "unknown" }
  }
  run("push")
  const frozen = freezeWrites(owner, dest.instance)
  assert.throws(() => freezeWrites(owner, "other"))
  assert.throws(() => receiveWrites({ ...dest, instance: "other" }, frozen, owner.current))
  const receipt = receiveWrites(dest, frozen, owner.current)
  const next = { ...dest, owner: JSON.parse(receipt).owner, current: owner.current }
  assert.equal(run("resume", "a", { ...owner }).status, "held")
  assert.equal(run("resume", "b", { ...next }).status, "held")
  const change = (before: string, after: string) => {
    assert.equal(before, state.current)
    state.current = after
    return true
  }
  assert.equal(confirmWrites(owner, "", change), false)
  assert.equal(receiveWrites(dest, freezeWrites({ ...owner }, dest.instance), owner.current), receipt)
  assert.equal(confirmWrites(owner, receipt, change), true)
  assert.equal(run("resume", "b", next).previous?.action, "push")
  assert.equal(run("resume").status, "held")
  executor.observe = () => complete
  assert.equal(observe(next).attempt?.outcome, "completed")
  assert.equal(run("push", "push", next).status, "held")
  const back = freezeWrites(next, owner.instance)
  assert.throws(() => receiveWrites(dest, frozen, owner.current))
  const returned = receiveWrites(owner, back, owner.current)
  assert.equal(confirmWrites(next, returned, change), true)
  assert.equal(run("push", "push", { ...owner, owner: state.current }).previous?.outcome, "completed")
  assert.equal(sent.length, 1)
})

test("기록이 깨졌거나 이전 담당의 최종 기록이 사라지면 인계도 재배정도 중단한다", (t) => {
  const { owner, dest, run, sent } = setup(t)
  const receipt = receiveWrites(dest, freezeWrites(owner, dest.instance), owner.current)
  const file = String(journalFile(owner))
  writeFileSync(file, "{")
  assert.equal(run("push").status, "held")
  assert.throws(() => freezeWrites(owner, dest.instance))
  unlinkSync(file)
  assert.equal(
    confirmWrites(owner, receipt, () => true),
    false,
  )
  assert.equal(run("resume").status, "held")
  assert.deepEqual(sent, [])
})

test("번호가 없으면 단일 PR을 찾아 본문 편집과 배정에 연결하고 다른 번호로 바뀌면 보류한다", (t) => {
  const { state, run, proof, sent } = setup(t)
  state.open = true
  proof.hints = [{ base, linked: true }]
  assert.equal(run("edit-body").status, "held")
  proof.hints = [{ base }]
  state.multiple = true
  assert.equal(run("edit-body").status, "held")
  state.multiple = false
  state.oid = "b".repeat(40)
  assert.equal(run("edit-body").status, "held")
  state.oid = oid
  state.protectOnRead = state.reads + 4
  assert.equal(run("edit-body").protection?.status, "켜짐")
  state.protected = false
  assert.equal(run("edit-body").attempt?.url, url)
  proof.hints = [{ base, number: 8 }]
  assert.equal(run("push").status, "held")
  assert.equal(sent.length, 1)
})

test("번호 없는 배정도 브랜치에서 찾은 단일 PR 주소를 발송 전에 남긴다", (t) => {
  const { state, run } = setup(t)
  state.open = true
  assert.equal(run("dispatch").attempt?.url, url)
  state.open = false
  assert.equal(run("start").status, "held")
})

test("반환 인계는 기존 작업이 같은 상태에서만 PR 생성 결과와 주소를 확정한다", (t) => {
  const { owner, dest, state, run, observe, executor } = setup(t)
  run("patch")
  executor.execute = () => ({ outcome: "accepted" })
  run("create")
  const receipt = receiveWrites(dest, freezeWrites(owner, dest.instance), owner.current)
  const next = { ...dest, owner: JSON.parse(receipt).owner, current: owner.current }
  const change = (_: string, id: string) => {
    state.current = id
    return true
  }
  assert.ok(confirmWrites(owner, receipt, change))
  executor.observe = () => created
  state.open = true
  assert.equal(observe(next).attempt?.url, url)
  const back = freezeWrites(next, owner.instance)
  for (const patch of [{ assignment: "another" }, { action: "push" }, { oid: "b".repeat(40) }, { base: "https://git.example/org/other" }, { attempt: 3 }, { outcome: "failed" }, { url }]) {
    const copy = JSON.parse(back)
    Object.assign(copy.history[0], patch)
    assert.throws(() => receiveWrites(owner, JSON.stringify(copy), owner.current), JSON.stringify(patch))
  }
  const stale = JSON.parse(back)
  Object.assign(stale.history[1], { outcome: "unknown", url: null })
  assert.throws(() => receiveWrites(owner, JSON.stringify(stale), owner.current))
  const returned = receiveWrites(owner, back, owner.current)
  assert.ok(confirmWrites(next, returned, change))
  assert.equal(run("push", "after", { ...owner, owner: state.current }).attempt?.url, url)
})

test("번호를 추론한 PR이 편집 직전에 닫히거나 머지되면 연결과 발송을 보류한다", (t) => {
  const { state, run, sent, proof } = setup(t)
  state.open = true
  for (const status of ["CLOSED", "MERGED"]) {
    state.finalState = status
    state.closeOnRead = state.reads + 4
    assert.equal(run("edit-body").status, "held")
  }
  assert.deepEqual(sent, [])
  proof.hints = [{ base, number: 7 }]
  state.closeOnRead = state.reads + 1
  assert.equal(run("edit-body").attempt?.url, url)
})
