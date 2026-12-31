// 꺼진 묶음을 `--batch-resume` 으로 이어 가는 것(steps/batch-resume.ts)을 큐 두 개로 본다(묶음 머지 스펙 REQ2, REQ7).
// 큐가 죽는 것은 tests/helpers/batch-world.ts 의 killAt 이 흉내 낸다. 머지를 요청한 뒤 꺼진 묶음을 보통 큐가 이어받는 것은 batch-after.spec.ts 가 본다.

import assert from "node:assert/strict"
import { mkdirSync } from "node:fs"
import { join } from "node:path"
import { test } from "node:test"
import { batchMember, batchPull, batchRecord, putBatch } from "../../../tests/fixtures/batch-record.ts"
import { batchWorld, PASSED } from "../../../tests/helpers/batch-world.ts"
import type { Batch } from "../../core/batches.schema.ts"
import { BATCH_FINISH_ENV } from "../../lib/queue/batch-entry.ts"
import { leaveBatches } from "../../lib/queue/batch-guard.ts"
import { withLaunch } from "../../lib/queue/finish-launch.ts"

type World = ReturnType<typeof batchWorld>
type Kill = Parameters<World["killAt"]>[0]
const states = (w: World, ...prs: number[]) => prs.map((n) => String(w.pr(n).state))
const isMerge = (w: World, method: string, args: unknown[]) => method === "pulls.merge" && w.opened.includes(Number(args[0]))
const phase = (w: World) => w.records()[0]?.phase
const REPO_URL = "https://github.com/owner/repo/pull/"

// 부른 핸들러마다 PR 번호를 모은다
function collect(w: World, event: string): number[] {
  const seen: number[] = []
  w.hook(event, (raw) => {
    seen.push(JSON.parse(raw).pr.number)
    return { code: 0 }
  })
  return seen
}

// prs 를 묶고 when 에서 큐가 죽은 뒤 change 가 꺼진 사이의 일을 하고, 남은 기록의 묶음을 이어 간다
async function resumed(t: Parameters<typeof batchWorld>[0], prs: number[], when: (w: World) => Kill, change: (w: World, record: Batch) => void = () => {}) {
  const w = batchWorld(t, { prs })
  const before = collect(w, "before-merge")
  const after = collect(w, "after-merge")
  w.killAt(when(w))
  const first = await w.run("--batch", ...prs.map(String))
  assert.match(first.stderr, /큐가 죽었다/, first.text)
  const [record] = w.records()
  const opened = [...w.opened]
  // GitHub 는 PR 이 없는 커밋의 실행 목록을 빈 목록으로 답한다
  if (record.current) w.github.state.headRuns[record.current.head] ??= { total_count: 0, workflow_runs: [] }
  change(w, record)
  const second = await w.run("--batch-resume", record.id)
  return { w, record, opened, before, after, second, text: `${first.text}\n=== 이어 간 큐\n${second.text}` }
}

// 임시 브랜치, 열린 묶음 PR, 기록이 남지 않았는가
function assertClean(w: World, text: string): void {
  assert.deepEqual(w.batchBranches(), [], text)
  assert.deepEqual(
    w.opened.filter((n) => w.pr(n).state === "OPEN"),
    [],
    text,
  )
  assert.deepEqual(w.records(), [], text)
}

// 연 묶음 PR 의 체크를 읽다 죽는다. 고를 때 읽는 구성 PR 의 체크는 아니다
const waiting =
  (w: World): Kill =>
  (method, args) =>
    method === "checks.rollup" && args[0] === String(w.opened[0])

// 꺼진 자리. kept 는 앞 큐가 연 묶음 PR 을 이어 쓰는가다. 이어 쓰면 CI 를 새로 돌리지 않는다
const PLACES: { name: string; phase: string; kept: boolean; when: (w: World) => Kill }[] = [
  { name: "맡김을 받고 묶음을 만들기 전에", phase: "waiting", kept: false, when: (w) => (method) => method === "git" && phase(w) === "waiting" },
  {
    name: "검사 중으로 적고 임시 브랜치를 push 하기 전에",
    phase: "checking",
    kept: false,
    when: (w) => (method, args, when) => method === "git" && args.includes("push") && when === "before" && phase(w) === "checking",
  },
  { name: "임시 브랜치만 push 하고 묶음 PR 을 열기 전에", phase: "checking", kept: false, when: () => (method, _args, when) => method === "pulls.create" && when === "before" },
  { name: "묶음 PR 을 열고 번호를 적기 전에", phase: "checking", kept: true, when: () => (method, _args, when) => method === "pulls.create" && when === "after" },
  { name: "묶음 PR 의 CI 를 기다리는 중에", phase: "checking", kept: true, when: waiting },
  {
    name: "before-merge 를 모두 마치고 머지를 요청하기 전에",
    phase: "checking",
    kept: true,
    when: (w) => () => phase(w) === "checking" && w.records()[0].members.every((one) => one.beforeMerge !== null),
  },
]
test("머지 요청을 기록하고 응답 전에 꺼지면 다시 요청하거나 임시 PR을 닫지 않는다", async (t) => {
  const { w, record, after, second, text } = await resumed(t, [1, 2], (w) => (method, args, when) => isMerge(w, method, args) && when === "before")
  assert.equal(record.phase, "merging")
  assert.equal(phase(w), "merging")
  assert.match(second.stdout, /머지 접수 확인 중/)
  assert.deepEqual(states(w, 1, 2, w.opened[0]), ["OPEN", "OPEN", "OPEN"], text)
  assert.equal(w.opened.length, 1)
  assert.deepEqual(after, [])
})

for (const place of PLACES) {
  test(`${place.name} 꺼진 묶음을 이어 가면 ${place.kept ? "CI 를 새로 돌리지 않고" : "묶음 PR 을 하나만 열어"} 머지하고 before-merge 를 PR 마다 한 번만 낸다`, async (t) => {
    const { w, record, opened, before, after, second, text } = await resumed(t, [1, 2], place.when)
    assert.equal(record.phase, place.phase)
    assert.deepEqual(states(w, 1, 2), ["MERGED", "MERGED"], text)
    assert.equal(second.code, 0, text)
    assert.equal(opened.length, place.kept ? 1 : 0)
    assert.equal(w.opened.length, 1, text)
    assert.equal(w.calls("pulls.updateBranch").length, 0)
    assert.equal(w.pr(w.opened[0]).state, "MERGED", text)
    assert.deepEqual(before, [1, 2], text)
    assert.deepEqual(after, [1, 2], text)
    assert.match(second.stdout, new RegExp(`^BATCH-RESUME ${record.id} 1 2$`, "m"))
    assertClean(w, text)
  })
}

test("꺼진 사이 새 커밋을 받은 구성 PR 은 첫 묶음 PR 을 만들기 전에 빼서 그 PR 에 넣지 않는다", async (t) => {
  const w = batchWorld(t, { prs: [1, 2, 3] })
  w.killAt((method) => method === "git" && w.records()[0]?.phase === "waiting")
  const first = await w.run("--batch", "1", "2", "3")
  assert.match(first.stderr, /큐가 죽었다/, first.text)
  assert.equal(w.opened.length, 0, first.text)
  w.push(2, { "modules/m2/b.ts": "더\n" })
  const second = await w.run("--batch-resume", w.records()[0].id)
  assert.equal(second.code, 1, second.text)
  const files = w.git("ls-tree", "-r", "--name-only", String(w.pr(w.opened[0]).headRefOid)).split("\n")
  assert.equal(files.includes("modules/m2/a.ts"), false, second.text)
  assert.equal(files.includes("modules/m1/a.ts"), true, second.text)
  assert.equal(files.includes("modules/m3/a.ts"), true, second.text)
  assert.equal(String(w.pr(2).state), "OPEN", second.text)
  assert.deepEqual(states(w, 1, 3), ["MERGED", "MERGED"], second.text)
})

test("앞 묶음을 머지한 직후 꺼지면 뒤처리를 마친 뒤 남은 PR 을 새 기준 브랜치에서 묶어 검사한다", async (t) => {
  const { w, record, before, after, second, text } = await resumed(t, [1, 2, 3, 4, 5, 6], (w) => (method, args, when) => isMerge(w, method, args) && when === "after")
  assert.deepEqual(record.pending, [[5, 6]])
  assert.deepEqual(states(w, 1, 2, 3, 4, 5, 6), Array(6).fill("MERGED"), text)
  assert.equal(w.opened.length, 2, text)
  assert.deepEqual(before, [1, 2, 3, 4, 5, 6])
  assert.deepEqual(after, [1, 2, 3, 4, 5, 6])
  assert.match(second.stdout, new RegExp(`^BATCH-RESUME ${record.id} 5 6$`, "m"))
  assert.doesNotMatch(second.stdout, /검사하지 않았다/, "이어서 검사할 PR 을 버린 것처럼 알렸다")
  assertClean(w, text)
})

const MOVED: { name: string; reason: RegExp; change: (w: World) => void }[] = [
  { name: "새 커밋이 올라온", reason: /맡긴 뒤 HEAD 가 바뀌었다/, change: (w) => w.push(2, { "modules/m2/b.ts": "2\n" }) },
  { name: "닫힌", reason: /열린 PR 이 아니다/, change: (w) => (w.pr(2).state = "CLOSED") },
  { name: "수정 요청을 받은", reason: /수정 요청을 받았다/, change: (w) => leaveBatches(w.repo, { url: `${REPO_URL}2`, number: 2 }, "수정 요청을 받았다") },
]
for (const { name, reason, change } of MOVED) {
  test(`꺼진 사이 ${name} 구성 PR 만 빼고 앞 CI 결과 없이 다시 묶는다`, async (t) => {
    const { w, opened, before, second, text } = await resumed(t, [1, 2, 3], waiting, change)
    assert.equal(states(w, 2)[0] === "MERGED", false, text)
    assert.deepEqual(states(w, 1, 3), ["MERGED", "MERGED"], text)
    assert.equal(w.pr(opened[0]).state, "CLOSED", "앞 묶음 PR 을 남겼다")
    assert.equal(w.opened.length, 2, text)
    assert.deepEqual(before, [1, 3])
    const told = second.stdout.split("\n").filter((line) => line.startsWith("STOP 2 "))
    assert.equal(told.length, 1, text)
    assert.match(told[0], reason)
    assert.equal(second.code, 1)
  })
}

const LOST: { name: string; change: (w: World) => void }[] = [
  { name: "묶음 PR 이 닫혔으면", change: (w) => (w.pr(w.opened[0]).state = "CLOSED") },
  { name: "묶음 PR 에 모르는 커밋이 올라왔으면", change: (w) => (w.pr(w.opened[0]).headRefOid = "a".repeat(40)) },
]
for (const { name, change } of LOST) {
  test(`꺼진 사이 ${name} 그 CI 를 쓰지 않고 같은 PR 을 다시 묶는다`, async (t) => {
    const { w, opened, second, text } = await resumed(t, [1, 2], waiting, change)
    assert.deepEqual(states(w, 1, 2, opened[0]), ["MERGED", "MERGED", "CLOSED"], text)
    assert.equal(w.opened.length, 2, text)
    assert.equal(second.code, 0, text)
    assertClean(w, text)
  })
}

test("꺼진 사이 사람이 묶음 PR 을 머지했으면 다시 검사하지 않고 뒤처리를 한다", async (t) => {
  const { w, after, text } = await resumed(t, [1, 2], waiting, (w) => w.github.pulls.merge(String(w.opened[0]), { method: "merge" } as never))
  assert.deepEqual(states(w, 1, 2), ["MERGED", "MERGED"], text)
  assert.equal(w.opened.length, 1, text)
  assert.deepEqual(after, [1, 2], text)
  assertClean(w, text)
})

test("앞 큐가 알리지 못한 빠진 이유는 한 번 알리고, 이미 알린 이유는 다시 알리지 않는다", async (t) => {
  const { w, second, text } = await resumed(t, [1, 2, 3, 4], waiting, (w, record) => {
    const removed = (reason: string, notifiedAt: string | null) => ({ reason, at: record.createdAt, notifiedAt, cause: "other" as const, after: [] })
    const members = record.members.map((one) => ({ ...one, removed: one.pr === 3 ? removed("이미 알린 이유", record.createdAt) : one.pr === 4 ? removed("알리지 못한 이유", null) : null }))
    putBatch(w.orch, { ...record, members })
  })
  assert.deepEqual(states(w, 1, 2, 3, 4), ["MERGED", "MERGED", "OPEN", "OPEN"], text)
  assert.doesNotMatch(second.stdout, /이미 알린 이유/)
  assert.equal(second.stdout.match(/^STOP 4 .*알리지 못한 이유/gm)?.length, 1, text)
  assert.equal(w.records()[0].members[3].removed?.notifiedAt !== null, true)
})

test("돌지 않는 마무리만 기록에 적힌 인자로 다시 띄운다", async (t) => {
  const w = batchWorld(t, { prs: [1, 2, 3] })
  const queue = join(w.orch, "queue")
  mkdirSync(queue, { recursive: true })
  const args = (n: number) => [String(n), "--repo", w.repo, "--pid-file", join(queue, `finish-${n}.pid`), "--run", "run_x"]
  // PR 3 은 마무리 없이 맡겼다
  w.env = { [BATCH_FINISH_ENV]: JSON.stringify({ 1: args(1), 2: args(2) }) }
  w.killAt(waiting(w))
  await w.run("--batch", "1", "2", "3")
  w.env = {}
  const [record] = w.records()
  const launched: string[] = []
  const launch = async (command: string[]) => {
    launched.push(command.join(" "))
    return "가짜 실행"
  }
  const r = await withLaunch({ launch: launch as never }, () => w.run("--batch-resume", record.id))
  assert.deepEqual(states(w, 1, 2, 3), ["MERGED", "MERGED", "MERGED"], r.text)
  // 머지를 확인할 때 한 번 더 본다. 어느 때든 기록의 인자 그대로다
  for (const n of [1, 2]) assert.ok(launched[n - 1].endsWith(args(n).join(" ")), launched.join("\n"))
  assert.equal(
    launched.some((line) => line.includes("finish-3.pid")),
    false,
  )
})

test("이어 가다 다시 꺼져도 기록에서 이어 가고, 이어 간 큐를 주인으로 적는다", async (t) => {
  const w = batchWorld(t, { prs: [1, 2] })
  const before = collect(w, "before-merge")
  w.killAt(waiting(w))
  await w.run("--batch", "1", "2")
  const [record] = w.records()
  // 없는 pid 다. 1 은 root 가 아니면 살아 있지만 확인하지 못한 프로세스로 읽혀 거절된다
  putBatch(w.orch, { ...record, owner: { pid: 99999999, identity: "끝난 프로세스" }, resumeNotifiedAt: record.createdAt })
  w.killAt(() => phase(w) === "checking" && w.records()[0].members.every((one) => one.beforeMerge !== null))
  const second = await w.run("--batch-resume", record.id, "--sweep-arg", "--run=run_new")
  const [taken] = w.records()
  assert.equal(taken.owner?.pid, process.pid, second.text)
  assert.equal(taken.resumeNotifiedAt, null, "주인이 바뀌면 다시 꺼졌을 때 알릴 수 있어야 한다")
  assert.equal(taken.run, "run_new")
  const third = await w.run("--batch-resume", record.id)
  assert.deepEqual(states(w, 1, 2), ["MERGED", "MERGED"], third.text)
  assert.equal(w.opened.length, 1)
  assert.deepEqual(before, [1, 2])
  assertClean(w, third.text)
})

test("처리하는 큐가 살아 있거나, 이미 끝났거나, 기록이 없거나 깨진 묶음은 이유와 함께 거절하고 아무것도 건드리지 않는다", async (t) => {
  const w = batchWorld(t, { prs: [1, 2] })
  const members = [1, 2].map((n) => batchMember(n, String(w.pr(n).headRefOid)))
  // 가짜 ps(tests/helpers/fake-ps.ts)가 산 프로세스에 주는 값이다
  const alive = { pid: process.ppid, identity: `Mon Dec 14 00:00:00 2026 node test-process-${process.ppid}` }
  const over = { repository: "github.com/owner/repo", phase: "checking" as const, pending: [], current: batchPull([1, 2]) }
  putBatch(w.orch, batchRecord(members, { ...over, id: "live", owner: alive }))
  putBatch(w.orch, batchRecord(members, { ...over, id: "done", phase: "waiting", current: null }))
  const before = w.records()
  const CASES: [string, RegExp][] = [
    ["live", new RegExp(`^묶음 live 은 다른 머지 큐\\(pid ${process.ppid}\\)가 처리하고 있다\\. 다음: 그 큐가 끝나기를 기다린다`, "m")],
    ["done", /^이미 끝난 묶음이다: done\. 다음: /m],
    ["none", /^묶음 기록이 없다: none\. 다음: /m],
  ]
  for (const [id, message] of CASES) {
    const r = await w.run("--batch-resume", id)
    assert.equal(r.code, 2, r.text)
    assert.match(r.stderr, message)
  }
  assert.deepEqual(w.records(), before)
  putBatch(w.orch, "{")
  const broken = await w.run("--batch-resume", "broken")
  assert.equal(broken.code, 2, broken.text)
  assert.match(broken.stderr, /묶음 기록이 깨졌다/)
  assert.deepEqual(w.github.calls, [])
})

test("머지됐는지 읽지 못한 묶음은 남은 PR 을 검사하지 않고 기록을 남긴다", async (t) => {
  const w = batchWorld(t, { prs: [1, 2, 3, 4, 5, 6] })
  w.checks = () => PASSED
  w.killAt((method, args, when) => isMerge(w, method, args) && when === "after")
  await w.run("--batch", "1", "2", "3", "4", "5", "6")
  const [record] = w.records()
  const batchPr = w.pr(w.opened[0])
  const { mergeCommit } = batchPr
  batchPr.mergeCommit = null
  const r = await w.run("--batch-resume", record.id)
  assert.equal(r.code, 1, r.text)
  assert.equal(w.opened.length, 1, "기준 브랜치에 무엇이 들어갔는지 모른 채 다음 묶음을 만들었다")
  for (const n of [5, 6]) assert.match(r.text, new RegExp(`앞 묶음의 뒤처리를 마치지 못해 검사하지 않았다\\(묶음 ${record.id}\\)`), String(n))
  batchPr.mergeCommit = mergeCommit
  const last = await w.run("--batch-resume", record.id)
  assert.deepEqual(states(w, 1, 2, 3, 4, 5, 6), Array(6).fill("MERGED"), last.text)
  assertClean(w, last.text)
})
