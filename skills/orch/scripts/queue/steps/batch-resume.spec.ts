// `--batch-resume` 의 자리(steps/batch-resume.ts). 아직 이어 가지 않고 남은 PR 과 할 일을 알리며 거절한다.
import assert from "node:assert/strict"
import { test } from "node:test"
import { batchMember, batchPull, batchRecord, putBatch } from "../../../tests/fixtures/batch-record.ts"
import { batchWorld } from "../../../tests/helpers/batch-world.ts"

test("이어 가지 않고 거절하며 남은 PR 을 알리고 기록과 PR 을 건드리지 않는다", async (t) => {
  const w = batchWorld(t, { prs: [1, 2, 3] })
  const removed = { reason: "수정 요청", at: "2026-12-01T00:00:00.000Z", notifiedAt: null, cause: "other" as const, after: [] }
  const members = [1, 2, 3].map((n) => batchMember(n, String(w.pr(n).headRefOid), n === 2 ? { removed } : {}))
  putBatch(w.orch, batchRecord(members, { repository: "github.com/owner/repo", phase: "checking", pending: [[3]], current: batchPull([1, 2]) }))
  const before = w.records()
  const r = await w.run("--batch-resume", "b1")
  assert.equal(r.code, 2, r.text)
  assert.match(r.stderr, /^꺼진 묶음을 이어 가는 일은 아직 하지 않는다: b1\. 남은 PR 은 #1, #3 다\. 다음: `orch queue merge <PR>\.\.\.` 로 하나씩 머지한다/m)
  assert.deepEqual(w.records(), before)
  assert.deepEqual(w.github.calls, [])
})

test("기록이 없거나 깨졌으면 그 이유로 거절한다", async (t) => {
  const w = batchWorld(t, { prs: [1] })
  const missing = await w.run("--batch-resume", "b2")
  assert.equal(missing.code, 2)
  assert.match(missing.stderr, /묶음 기록이 없다: b2/)
  putBatch(w.orch, "{")
  const broken = await w.run("--batch-resume", "broken")
  assert.equal(broken.code, 2)
  assert.match(broken.stderr, /broken/)
})
