// 묶음이 통과하지 못했을 때(steps/batch-failure.ts)를 큐 하나로 본다. 아무 PR 도 머지하지 않고 묶음 PR 과 임시 브랜치를 치우며, PR 을 원래 상태로 남긴다.

import assert from "node:assert/strict"
import { test } from "node:test"
import { batchWorld, FAILED, PASSED } from "../../../tests/helpers/batch-world.ts"

type World = ReturnType<typeof batchWorld>
const states = (w: World, ...prs: number[]) => prs.map((n) => String(w.pr(n).state))
const heads = (w: World, ...prs: number[]) => prs.map((n) => [w.pr(n).headRefOid, w.pr(n).isDraft, w.remote(`feat/${n}`)])

// 아무 PR 도 머지되지 않았고 묶음의 흔적이 없는가
function assertUntouched(w: World, before: unknown, main: string, text: string, ...prs: number[]): void {
  assert.deepEqual(
    states(w, ...prs),
    prs.map(() => "OPEN"),
    text,
  )
  assert.deepEqual(heads(w, ...prs), before, text)
  assert.equal(w.remote("main"), main, "기준 브랜치가 바뀌었다")
  assert.deepEqual(w.batchBranches(), [], text)
  assert.deepEqual(
    w.opened.map((n) => w.pr(n).state),
    w.opened.map(() => "CLOSED"),
    text,
  )
}

test("묶음 PR 의 CI 가 실패하면 아무 PR 도 머지하지 않고 묶음 PR 과 임시 브랜치를 치운 뒤 이유를 알린다", async (t) => {
  const w = batchWorld(t, { prs: [1, 2, 3, 4, 5, 6], facts: { 1: { isDraft: true } } })
  const before = heads(w, 1, 2, 3, 4, 5, 6)
  const main = w.remote("main")
  w.checks = () => FAILED
  const after: string[] = []
  w.hook("after-merge", (raw) => {
    after.push(raw)
    return { code: 0 }
  })
  const r = await w.run("--batch", "1", "2", "3", "4", "5", "6")
  assert.equal(r.code, 1, r.text)
  assertUntouched(w, before, main, r.text, 1, 2, 3, 4, 5, 6)
  assert.equal(w.opened.length, 1, "실패한 뒤 묶음을 다시 만들었다")
  assert.deepEqual(w.calls("pulls.merge"), [])
  assert.deepEqual(after, [])
  for (const n of [1, 2, 3, 4])
    assert.match(r.stdout, new RegExp(`^STOP ${n} 묶음 \\S+ 에서 뺐다: #1, #2, #3, #4 를 함께 검사한 묶음이 통과하지 못했다\\. .*Tests.*다음: \`orch queue merge ${n}\``, "m"))
  for (const n of [5, 6]) assert.match(r.stdout, new RegExp(`^STOP ${n} 묶음 \\S+ 에서 뺐다: 앞 묶음이 끝나지 못해 검사하지 않았다`, "m"))
  assert.match(r.stdout, /^QUEUE-HELD 1 2 3 4 5 6$/m)
  // 이유를 알린 때를 적고, 상주 루프가 같은 HEAD 를 건드리지 않게 기록을 남긴다
  const [record] = w.records()
  assert.deepEqual(
    record.members.map((one) => [one.pr, one.removed?.cause, one.removed?.notifiedAt !== null]),
    [
      [1, "ci", true],
      [2, "ci", true],
      [3, "ci", true],
      [4, "ci", true],
      [5, "other", true],
      [6, "other", true],
    ],
  )
  assert.deepEqual([record.phase, record.owner, record.pending, record.current], ["waiting", null, [], null])

  // 빠진 PR 이 모두 닫히거나 HEAD 가 바뀌면 다음 큐가 기록을 지운다
  w.checks = () => PASSED
  w.push(1, { "modules/m1/b.ts": "고침\n" })
  for (const n of [3, 4, 5, 6]) w.pr(n).state = "CLOSED"
  await w.run("6")
  assert.equal(w.records().length, 1, "PR 2 가 같은 HEAD 로 열려 있는데 기록을 지웠다")
  w.pr(2).state = "CLOSED"
  await w.run("6")
  assert.deepEqual(w.records(), [])
})

test("합친 사본의 검사가 실패해도 CI 실패처럼 묶음을 치운다", async (t) => {
  const w = batchWorld(t, { prs: [1, 2] })
  const before = heads(w, 1, 2)
  w.hook("verify-merged", () => ({ code: 1 }))
  const r = await w.run("--batch", "--verify-merged-when", "always", "1", "2")
  assert.equal(r.code, 1, r.text)
  assertUntouched(w, before, w.git("rev-parse", "main"), r.text, 1, 2)
  assert.deepEqual(
    w.records()[0].members.map((one) => one.removed?.cause),
    ["ci", "ci"],
  )
})

test("묶음 PR 을 열지 못하면 올린 임시 브랜치를 지우고 CI 때문이 아니라고 적는다", async (t) => {
  const w = batchWorld(t, { prs: [1, 2] })
  const before = heads(w, 1, 2)
  w.github.failNext("pulls.create", { kind: "exit", code: 1, stderr: "HTTP 422: Validation Failed" })
  const r = await w.run("--batch", "1", "2")
  assert.equal(r.code, 1, r.text)
  assertUntouched(w, before, w.git("rev-parse", "main"), r.text, 1, 2)
  assert.match(r.stdout, /^STOP 1 묶음 \S+ 에서 뺐다: 묶음 PR 을 열지 못했다.*422/m)
  assert.equal(w.records()[0].members[0].removed?.cause, "other")
})

test("GitHub 가 머지를 거절하면 구성 PR 의 검증 기록에 실패를 적고 묶음을 치운다", async (t) => {
  const w = batchWorld(t, { prs: [1, 2] })
  const before = heads(w, 1, 2)
  w.github.failNext("pulls.merge", { kind: "exit", code: 1, stderr: "GraphQL: Pull Request is not mergeable (mergePullRequest)" })
  const r = await w.run("--batch", "1", "2")
  assert.equal(r.code, 1, r.text)
  assertUntouched(w, before, w.git("rev-parse", "main"), r.text, 1, 2)
  assert.match(r.stdout, /^STOP 1 묶음 \S+ 에서 뺐다: 묶음 PR #3 머지 실패/m)
})

test("치우지 못한 일은 남기고 다음 머지 큐가 마저 한다", async (t) => {
  const w = batchWorld(t, { prs: [1, 2] })
  w.checks = () => FAILED
  w.github.failNext("pulls.close", { kind: "exit", code: 1, stderr: "HTTP 502" })
  const r = await w.run("--batch", "1", "2")
  assert.match(r.stdout, /^경고: 묶음 PR #3 의 PR 을 닫지 못했다\. 다음 머지 큐가 다시 한다: HTTP 502/m)
  assert.equal(w.pr(3).state, "OPEN")
  assert.equal(w.batchBranches().length, 1, "닫지 못한 PR 의 브랜치를 먼저 지웠다")
  w.pr(1).state = "CLOSED"
  const again = await w.run("1")
  assert.equal(w.pr(3).state, "CLOSED", again.text)
  assert.deepEqual(w.batchBranches(), [], again.text)
})
