// 비공개 낱말로 실패한 되돌림을 맥이 다시 요청했을 때 원격 인스턴스가 한 번 더 해 보는지 본다.
// 스펙: docs/features/orch/instance-distribution/spec.md 의 REQ24, DECISION42. 요청 없이 동기화만 할 때는 handoff-pull.spec.ts 가 본다.
import assert from "node:assert/strict"
import { writeFileSync } from "node:fs"
import { join } from "node:path"
import { test } from "node:test"
import { readRecords } from "../lib/distribution/handoff-records.ts"
import { byEnvironment, handoff, ok, syncA, syncB } from "../../tests/helpers/handoff-world.ts"
import { relayWorld, subjects } from "../../tests/helpers/relay-world.ts"

const FAILED = "[orch 되돌림 실패] "

test("걸린 글을 고친 뒤 맥이 다시 요청하면 되돌린다", async () => {
  const w = await relayWorld()
  byEnvironment(w)
  const id = readRecords(w.a.repo).find((r) => r.role === "send")!.id
  writeFileSync(join(w.wtB, "half.txt"), "secretword 설정\n")
  ok(await handoff(w.a, "--pull", id))
  assert.match((await syncB(w)).stdout, /^HANDOFF-RETURN-FAILED issue-7 /m)
  ok(await syncA(w))
  writeFileSync(join(w.wtB, "half.txt"), "고친 설정\n")
  ok(await handoff(w.a, "--pull", id))
  assert.match((await syncB(w)).stdout, /^HANDOFF-SENT issue-7 ho-\S+ mac-a$/m)
  assert.ok(readRecords(w.b.repo).find((r) => r.id === id)?.pullDoneAt)
})

test("고치지 않고 다시 요청하면 요청마다 한 번만 해 보고 실패를 맥에 다시 알린다", async () => {
  const w = await relayWorld()
  byEnvironment(w)
  const sent = () => readRecords(w.a.repo).find((r) => r.role === "send")!
  writeFileSync(join(w.wtB, "half.txt"), "secretword 설정\n")
  ok(await handoff(w.a, "--pull", sent().id))
  await syncB(w)
  ok(await syncA(w))
  ok(await handoff(w.a, "--pull", sent().id))
  assert.equal(sent().pullSettledAt, undefined)
  assert.match((await syncB(w)).stdout, /^HANDOFF-RETURN-FAILED issue-7 /m)
  assert.equal(subjects(w, FAILED).length, 2)
  // 요청이 없는 동기화는 다시 해 보지 않는다
  assert.doesNotMatch((await syncB(w)).stdout, /HANDOFF-RETURN-FAILED|HANDOFF-WAIT/)
  assert.equal(subjects(w, FAILED).length, 2)
  // 맥은 실패를 답으로 받아 무응답으로 보지 않는다
  assert.match((await syncA(w)).stdout, /^HANDOFF-RETURN-FAILED feat-a /m)
  assert.ok(sent().pullSettledAt)
})
