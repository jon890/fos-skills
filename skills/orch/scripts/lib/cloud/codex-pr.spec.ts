import assert from "node:assert/strict"
import { afterEach, beforeEach } from "node:test"
import { test } from "../../../tests/helpers/lock-test.ts"
import { cloudRow, cloudWorld, cloudSpec, type CloudWorld } from "../../../tests/helpers/cloud-world.ts"
import { cloudRecords, editCloudRecords, updateCloudRecord } from "./records.ts"
import { cloudMark } from "./prompt.ts"
import { reconcileCodex } from "./codex-pr.ts"
import { linkCloudPrs } from "../../loop/steps/cloud-prs.ts"
import { setMemoryReserve } from "../../../tests/fixtures/github-memory-model.ts"
import { throwOnGhReserve } from "../github/gh-call.ts"
import { withGhCaller } from "../github/gh-caller.ts"

let world: CloudWorld
const head = "b".repeat(40)
const start = "a".repeat(40)
let remote: string | null | undefined
let ancestor: boolean
let different: boolean
let requests: number
let prs: unknown[]
const row = () => cloudRecords(world.repo)[0]
const tick = () => world.run(() => linkCloudPrs(world.repo, [row()], []))

const pr = () => ({
  number: 7,
  url: "https://github.com/octo/app/pull/7",
  headRefName: "feat/a",
  headRefOid: head,
  baseRefName: row().base,
  isCrossRepository: false,
  body: cloudMark("a"),
  state: "OPEN",
})

beforeEach(() => {
  world = cloudWorld()
  world.config({})
  const { repo } = world
  remote = head
  ancestor = true
  different = true
  requests = 0
  prs = []
  world.github.pulls.list = () => ({ ok: true, value: prs })
  world.github.pulls.create = (_ref, input) => {
    requests++
    assert.equal(input.head, "feat/a")
    assert.equal(input.base, row().base)
    assert.ok(input.body.includes(cloudMark("a")))
    return { ok: false }
  }
  world.extra = (argv) => {
    const reply = (stdout = "", code = 0) => ({ stdout, code, stderr: "", timedOut: false })
    if (argv.includes("ls-remote")) return remote === undefined ? reply("", 128) : remote ? reply(remote + "\trefs/heads/feat/a") : reply("", 2)
    if (argv.includes("fetch")) return reply()
    if (argv.includes("merge-base")) return reply("", ancestor && argv.includes("--is-ancestor") && argv.at(-2) === start && argv.at(-1) === remote ? 0 : 1)
    if (argv.includes("diff")) return reply("", different ? 1 : 0)
    return null
  }
  const spec = cloudSpec(repo, "a")
  world.run(() =>
    editCloudRecords(repo, (rows) =>
      rows.push(
        cloudRow("a", repo, {
          spec,
          launchedAt: Date.now(),
          state: "running",
          base: "main",
          provider: "codex",
          codex: { slug: "octo/app", start, sessionAt: 1, turnAt: 2, finishedAt: 3, result: "done", head },
        }),
      ),
    ),
  )
})
afterEach(() => world.close())

for (const base of ["main", "release/one"])
  test(base + " 기준에서 응답 유실 뒤 재시작하면 삭제한 브랜치 없이 머지된 PR을 복구한다", async () => {
    cloudSpec(world.repo, "a", { lines: ["cloud: true", "pr_base: " + base] })
    updateCloudRecord(world.repo, "a", (r) => (r.base = base))
    await tick()
    await tick()
    assert.equal(requests, 1)
    remote = null
    prs = [{ ...pr(), state: "MERGED" }]
    await tick()
    assert.equal(row().pr, 7)
    assert.equal(row().codex.merged, true)
    assert.equal(row().state, "ended")
    assert.equal(row().codex.handoff, undefined)
    assert.equal(requests, 1)
  })

test("정체 확인 때 원격 조회가 실패하면 다음 조회에서 새 커밋을 확인한다", async () => {
  updateCloudRecord(world.repo, "a", (r) => {
    r.codex = { slug: "octo/app", start }
    r.branchHead = { sha: start, at: Date.now() - 1800000 }
  })
  remote = undefined
  await tick()
  assert.equal(row().codex.handoff, undefined)
  remote = head
  await tick()
  assert.equal(row().branchHead?.sha, head)
})

test("완료 전 push는 시작이나 PR의 근거가 아니며 정체 뒤의 완료는 인계만 한다", async () => {
  updateCloudRecord(world.repo, "a", (r) => {
    r.codex = { slug: "octo/app", start }
    r.branchHead = { sha: head, at: Date.now() - 1800000 }
  })
  await tick()
  assert.ok(row().codex.handoff)
  updateCloudRecord(world.repo, "a", (r) => Object.assign(r.codex, { turnAt: 1, finishedAt: 2, result: "done", head }))
  await tick()
  assert.equal(requests, 0)
})

test("같은 브랜치의 다른 작업이나 다른 저장소, 바뀐 head와 base는 연결하지 않는다", async () => {
  for (const change of [{ body: "다른 작업" }, { isCrossRepository: true }, { headRefOid: start }, { baseRefName: "other" }]) {
    updateCloudRecord(world.repo, "a", (r) => delete r.codex.handoff)
    prs = [{ ...pr(), ...change }]
    await tick()
    assert.ok(row().codex.handoff)
    assert.equal(row().pr, null)
  }
  assert.equal(requests, 0)
})

for (const [name, prepare] of [
  ["원격 커밋이 완료 답과 다르면", () => (remote = "c".repeat(40))],
  ["시작 커밋에서 이어지지 않으면", () => (ancestor = false)],
  ["시작 커밋과 파일 차이가 없으면", () => (different = false)],
] as const)
  test(name + " PR을 열지 않고 인계한다", async () => {
    prepare()
    await tick()
    assert.equal(requests, 0)
    assert.match(row().codex.handoff, /원격 커밋/)
  })

test("생성 직전 커밋이 바뀌거나 조회가 실패하면 PR을 열지 않는다", () => {
  let reads = 0
  const deps = { remoteHead: () => (++reads === 1 ? head : start), find: () => null, changed: () => true, permitted: () => true, create: () => requests++ }
  world.run(() => {
    reconcileCodex(world.repo, "a", Date.now(), deps)
    assert.equal(reads, 0)
    reconcileCodex(world.repo, "a", Date.now(), { ...deps, find: () => "absent" })
  })
  assert.ok(row().codex.handoff)
  assert.equal(requests, 0)
})

test("생성 직후 실제 head가 바뀌면 알리고 자동 연결을 막는다", async () => {
  world.github.pulls.create = () => {
    requests++
    prs = [{ ...pr(), headRefOid: start }]
    return { ok: true, value: "" }
  }
  await tick()
  await tick()
  assert.equal(requests, 1)
  assert.equal(row().pr, null)
  assert.ok(row().codex.handoff)
})

test("지시서에서 기준 브랜치를 지워 기본 브랜치와 달라지면 PR을 열지 않는다", async () => {
  updateCloudRecord(world.repo, "a", (r) => (r.base = "release"))
  await tick()
  assert.match(row().codex.handoff, /지시서/)
  assert.equal(requests, 0)
})

test("완료 후 PR 생성 허락을 거두거나 원격 브랜치가 없으면 인계한다", async () => {
  cloudSpec(world.repo, "a", { lines: ["permissions: [ push ]"] })
  await tick()
  assert.match(row().codex.handoff, /허락/)
  updateCloudRecord(world.repo, "a", (r) => delete r.codex.handoff)
  cloudSpec(world.repo, "a")
  remote = null
  await tick()
  assert.equal(row().codex.remote, "없음")
  assert.equal(requests, 0)
})

test("기한이 지나도 PR 생성 응답을 확인하지 못하면 재요청 없이 인계한다", async () => {
  await tick()
  world.run(() => reconcileCodex(world.repo, "a", Date.now() + 3600001))
  assert.match(row().codex.handoff, /생성 결과/)
  assert.equal(requests, 1)
})

test("다른 서비스의 몫 때문에 PR 조회를 쉬면 기한이 지났어도 사람에게 넘기지 않고, 풀린 뒤 PR 을 찾는다", async () => {
  const until = Date.now() + 60_000
  const list = world.github.pulls.list
  world.github.pulls.list = () => {
    throwOnGhReserve({ resource: "core", remaining: 900, limit: 5000, reserve: 1000, reset: until / 1000, until }, "github.com")
    return { ok: false, failure: { kind: "exit", code: 1, stdout: "", stderr: "GH-RESERVED", command: "gh pr list" } }
  }
  updateCloudRecord(world.repo, "a", (r) => (r.launchedAt = 1))
  await tick()
  assert.equal(row().state, "running")
  assert.equal(row().codex.handoff, undefined)
  assert.equal(requests, 0)
  world.github.pulls.list = list
  prs = [pr()]
  await tick()
  assert.equal(row().pr, 7)
})

test("다른 서비스의 몫 때문에 기준 브랜치 조회를 쉬면 PR 을 만들거나 만들었다고 적지 않고, 풀린 뒤 만든다", async (t) => {
  t.after(() => setMemoryReserve(null))
  let asked = 0
  for (const from of [1, 2]) {
    asked = 0
    setMemoryReserve({ until: Date.now() + 60_000, only: (method) => method === "repos.info" && ++asked >= from })
    await withGhCaller("loop findCloudPrs", tick)
    assert.equal(asked, from)
    assert.equal(row().codex.handoff, undefined)
    assert.equal(row().codex.intentAt, undefined)
    assert.equal(requests, 0)
  }
  setMemoryReserve(null)
  await withGhCaller("loop findCloudPrs", tick)
  assert.equal(requests, 1)
})
