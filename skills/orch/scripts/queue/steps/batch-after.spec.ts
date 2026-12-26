// 묶음 PR 을 머지한 뒤의 일과 꺼진 묶음의 이어받기(steps/batch-after.ts)를 큐 두 개로 본다.
// 큐가 죽는 것은 tests/helpers/batch-world.ts 의 killAt 이 흉내 낸다. 그 뒤의 큐는 `--batch` 를 쓰지 않은 보통 머지 큐다.

import assert from "node:assert/strict"
import { mkdirSync } from "node:fs"
import { join } from "node:path"
import { test } from "node:test"
import { batchMember, batchPull, batchRecord, putBatch } from "../../../tests/fixtures/batch-record.ts"
import { recordEvents } from "../../../tests/fixtures/verification-events.ts"
import { batchWorld, PASSED } from "../../../tests/helpers/batch-world.ts"
import { withPidTable } from "../../lib/process.ts"
import { BATCH_FINISH_ENV } from "../../lib/queue/batch-entry.ts"
import { withLaunch } from "../../lib/queue/finish-launch.ts"

type World = ReturnType<typeof batchWorld>
const states = (w: World, ...prs: number[]) => prs.map((n) => String(w.pr(n).state))
const isBatchMerge = (w: World, method: string, args: unknown[]) => method === "pulls.merge" && w.opened.includes(Number(args[0]))
const batchMerges = (w: World) => w.calls("pulls.merge").filter(([n]) => w.opened.includes(Number(n))).length

// PR 1, 2 를 묶고 when 에서 큐가 죽은 뒤, 이미 닫힌 PR 9 만 건 보통 큐를 돌린다
async function resumed(t: Parameters<typeof batchWorld>[0], when: (w: World) => Parameters<World["killAt"]>[0]) {
  const w = batchWorld(t, { prs: [1, 2, 9] })
  w.pr(9).state = "CLOSED"
  const after: number[] = []
  const queue: number[][] = []
  w.hook("after-merge", (raw) => {
    after.push(JSON.parse(raw).pr.number)
    return { code: 0 }
  })
  w.hook("after-queue", (raw) => {
    queue.push(JSON.parse(raw).merged_prs)
    return { code: 0 }
  })
  w.killAt(when(w))
  const first = await w.run("--batch", "1", "2")
  const [record] = w.records()
  const second = await w.run("9")
  return { w, first, second, record, after, queue, text: `${first.text}\n=== 둘째 큐\n${second.text}` }
}

test("머지를 요청하기 직전에 꺼지면 다음 큐가 머지되지 않은 것을 확인하고 PR 을 열어 둔다", async (t) => {
  const { w, record, after, queue, text } = await resumed(t, (w) => (method, args, when) => isBatchMerge(w, method, args) && when === "before")
  assert.equal(record.phase, "merging", "머지를 부르기 전에 적지 않았다")
  assert.deepEqual(states(w, 1, 2), ["OPEN", "OPEN"], text)
  assert.deepEqual([after, queue], [[], []], text)
  assert.notEqual(w.remote("feat/1"), "")
  assert.match(text, /묶음 PR #10 은 머지되지 않았다/)
  // 검사 중으로 되돌린다. 이어 가는 것은 --batch-resume 의 몫이다
  const [next] = w.records()
  assert.deepEqual([next.phase, next.owner], ["checking", null])
  const steps = recordEvents(w.orch, "feat/1").flatMap((event) => (event.type === "merge" ? [event.step] : []))
  assert.deepEqual(steps, ["attempt", "failed"])
})

test("머지를 요청한 직후에 꺼지면 다음 큐가 다시 머지하지 않고 PR 마다 뒤처리를 한 번 한다", async (t) => {
  const { w, record, after, queue, text } = await resumed(t, (w) => (method, args, when) => isBatchMerge(w, method, args) && when === "after")
  assert.equal(record.phase, "merging")
  assert.equal(batchMerges(w), 1, text)
  assert.deepEqual(states(w, 1, 2), ["MERGED", "MERGED"], text)
  assert.deepEqual(after, [1, 2], text)
  assert.deepEqual(queue, [[1, 2]], text)
  assert.deepEqual([w.remote("feat/1"), w.remote("feat/2")], ["", ""])
  assert.deepEqual([w.batchBranches(), w.records()], [[], []], text)
})

// 뒤처리의 자리마다 꺼진다. 어디서 꺼져도 같은 일을 두 번 하지 않는다
const places: [name: string, when: (method: string, args: unknown[], when: "before" | "after") => boolean, done: number[]][] = [
  ["PR 1 의 원격 브랜치를 지운 직후", (method, args, when) => method === "git" && when === "after" && args.includes("push") && args.join(" ").includes("feat/1"), [1, 2]],
  ["PR 1 의 after-merge 를 부르기 직전", (method, _args, when) => method === "after-merge.ts" && when === "before", [2]],
  ["PR 1 의 after-merge 가 끝난 직후", (method, _args, when) => method === "after-merge.ts" && when === "after", [1, 2]],
  ["PR 2 의 after-merge 를 부르기 직전", (method, args, when) => method === "after-merge.ts" && when === "before" && (args[0] as { pr: { number: number } }).pr.number === 2, [1]],
  ["임시 브랜치를 지운 직후", (method, _args, when) => method === "repos.deleteBatchBranch" && when === "after", [1, 2]],
]
for (const [name, when, done] of places) {
  test(`뒤처리 도중 ${name}에 꺼져도 다음 큐가 남은 일만 한다`, async (t) => {
    const { w, after, queue, second, text } = await resumed(t, () => when)
    assert.equal(batchMerges(w), 1, text)
    assert.deepEqual(after, done, text)
    assert.deepEqual(queue, [[1, 2]], text)
    assert.deepEqual([w.remote("feat/1"), w.remote("feat/2")], ["", ""], text)
    assert.deepEqual([w.batchBranches(), w.records()], [[], []], text)
    // after-merge 가 돌다 꺼졌으면 돌았는지 몰라 다시 돌리지 않고 한 번 알린다
    const told = second.stdout.match(/after-merge 가 도는 중에 앞 큐가 꺼졌다/g)?.length ?? 0
    assert.equal(told, name.includes("after-merge") ? 1 : 0, text)
    const third = await w.run("9")
    assert.deepEqual(after, done, third.text)
    assert.equal(queue.length, 1, third.text)
  })
}

test("주인 프로세스가 살아 있는 묶음은 다른 큐가 단계와 주인을 바꾸지 않는다", async (t) => {
  const w = batchWorld(t, { prs: [9, 90] })
  w.pr(9).state = "CLOSED"
  const owner = 424242001
  putBatch(
    w.orch,
    batchRecord([batchMember(8, "a".repeat(40))], {
      id: "live-owner",
      repository: "github.com/owner/repo",
      phase: "merging",
      pending: [],
      current: batchPull([8], { pr: 90 }),
      owner: { pid: owner, identity: "fake-owner" },
    }),
  )
  const before = JSON.stringify(w.records()[0])
  await withPidTable(
    {
      signal(pid, sig) {
        if (pid === owner) return
        process.kill(pid, sig)
      },
    },
    () => w.run("9"),
  )
  assert.equal(JSON.stringify(w.records()[0]), before)
})

test("다른 큐가 처리하고 있는 묶음은 건드리지 않고, 기록이 없으면 GitHub 에 더 묻지 않는다", async (t) => {
  const w = batchWorld(t, { prs: [9] })
  w.pr(9).state = "CLOSED"
  await w.run("9")
  const plain = w.github.calls.length
  assert.equal(w.github.calls.filter((call) => String(call.args[0]) !== "9" && call.method.startsWith("pulls.")).length, 0)
  await w.run("9")
  assert.equal(w.github.calls.length, plain * 2)
})

test("10분이 지나도 열려 있는 구성 PR 은 BATCH-OPEN 으로 한 번 알리고 브랜치를 남긴다. 다음 큐는 머지됨이 된 뒤 정리한다", async (t) => {
  const w = batchWorld(t, { prs: [1, 2, 9] })
  w.pr(9).state = "CLOSED"
  w.stayOpen.add(2)
  const after: number[] = []
  w.hook("after-merge", (raw) => {
    after.push(JSON.parse(raw).pr.number)
    return { code: 0 }
  })
  const notices = () => w.orca.map((args) => args.join(" ")).filter((line) => line.includes("BATCH-OPEN"))
  const r = await w.run("--batch", "--sweep-arg", "--run=run_x", "1", "2")
  assert.deepEqual(states(w, 1, 2), ["MERGED", "OPEN"], r.text)
  assert.match(r.stdout, /^BATCH-OPEN 2 /m)
  assert.notEqual(w.remote("feat/2"), "", "머지됨이 되지 않은 PR 의 브랜치를 지웠다")
  assert.deepEqual(after, [1])
  assert.deepEqual(w.batchBranches(), [])
  assert.equal(notices().length, 1, JSON.stringify(w.orca))
  assert.match(notices()[0], /run_x.*#2 은 묶음 PR #10 으로 main 에 들어갔는데.*다음: 기준 브랜치에 그 PR 의 커밋이 있는지/s)
  assert.equal(w.records()[0].members[1].openNotifiedAt !== null, true)

  const still = await w.run("9")
  assert.equal(notices().length, 1, "같은 PR 을 다시 알렸다")
  assert.doesNotMatch(still.stdout, /BATCH-OPEN/)
  w.pr(2).state = "MERGED"
  w.pr(2).mergeCommit = { oid: "d".repeat(40) }
  const last = await w.run("9")
  assert.deepEqual(after, [1, 2], last.text)
  assert.equal(w.remote("feat/2"), "", last.text)
  assert.deepEqual(w.records(), [], last.text)
})

test("묶음을 이어받은 큐는 꺼진 마무리를 같은 인자로 다시 띄운다", async (t) => {
  const w = batchWorld(t, { prs: [1, 2, 9] })
  w.pr(9).state = "CLOSED"
  const queue = join(w.orch, "queue")
  mkdirSync(queue, { recursive: true })
  const args = (n: number) => [String(n), "--repo", w.repo, "--pid-file", join(queue, `finish-${n}.pid`), "--run", "run_x"]
  w.env = { [BATCH_FINISH_ENV]: JSON.stringify({ 1: args(1), 2: args(2) }) }
  w.killAt((method, given, when) => isBatchMerge(w, method, given) && when === "after")
  await w.run("--batch", "1", "2")
  assert.deepEqual(
    w.records()[0].members.map((one) => one.finishArgs),
    [args(1), args(2)],
  )
  const launched: string[][] = []
  const launch = async (command: string[]) => {
    launched.push(command.slice(command.indexOf("1") >= 0 ? command.indexOf("1") : command.indexOf("2")))
    return "가짜 실행"
  }
  const r = await withLaunch({ launch: launch as never }, () => w.run("9"))
  assert.deepEqual(launched, [args(1), args(2)], r.text)
})

test("묶음을 다시 만들면 뒤에서 기다리는 PR 까지 마무리의 머지 대기를 늘린다", async (t) => {
  const w = batchWorld(t, { prs: [1, 2, 3] })
  const queue = join(w.orch, "queue")
  mkdirSync(queue, { recursive: true })
  const args = (n: number) => [String(n), "--repo", w.repo, "--pid-file", join(queue, `finish-${n}.pid`)]
  w.env = { [BATCH_FINISH_ENV]: JSON.stringify({ 1: args(1), 2: args(2), 3: args(3) }) }
  w.checks = (_pr, index) => {
    if (index === 0) w.pr(2).state = "CLOSED"
    return PASSED
  }
  const launched: string[] = []
  const launch = async (command: string[]) => {
    launched.push(command.find((one) => /^[123]$/.test(one)) ?? "")
    return "가짜 실행"
  }
  // 띄운 마무리가 없으므로 끝난 것으로 보고 다시 띄운다
  const r = await withLaunch({ launch: launch as never }, () => w.run("--batch", "1", "2", "3"))
  assert.deepEqual(launched, ["1", "3"], r.text)
  assert.deepEqual(states(w, 1, 3), ["MERGED", "MERGED"], r.text)
})
