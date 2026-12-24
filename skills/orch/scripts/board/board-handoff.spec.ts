// 비공개 낱말로 실패한 되돌림을 맥이 다시 요청했을 때 원격 인스턴스가 한 번 더 해 보는지 본다.
// 맨 아래 테스트는 브랜치 없는 인계가 저장소의 기본 브랜치에서 설계 표를 읽는지 본다.
// 스펙: docs/features/orch/instance-distribution/spec.md 의 REQ24, DECISION42. 요청 없이 동기화만 할 때는 handoff-pull.spec.ts 가 본다.
import assert from "node:assert/strict"
import { mkdirSync, writeFileSync } from "node:fs"
import { join } from "node:path"
import { test } from "node:test"
import { readRecords } from "../lib/distribution/handoff-records.ts"
import * as rowsWorld from "../../tests/helpers/distribute-tick-world.ts"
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

// 받는 쪽의 origin/<기본 브랜치> 가 설계가 들어오기 전 커밋일 때 브랜치 없는 인계를 받고, 받은 항목의 PR 줄 번호를 낸다.
// head 는 받는 쪽의 origin/HEAD 가 가리키는 브랜치다. null 이면 origin/HEAD 가 없다
async function receivedRows(base: string, head: string | null, prepare: (w: rowsWorld.World) => void = () => {}) {
  const w = rowsWorld.world()
  const { a, b } = w
  const folder = "docs/features/retarget-pr"
  const old = rowsWorld.gitA(w, a.repo, "rev-parse", "HEAD")
  mkdirSync(join(a.repo, folder), { recursive: true })
  writeFileSync(join(a.repo, folder, "spec.md"), "# 기능\n\n확인: 2026-12-10\n\n## 요구사항과 인수 조건\n\n| ID | 내용 |\n| --- | --- |\n| REQ1 | 한다 |\n")
  writeFileSync(join(a.repo, folder, "design.md"), "# 설계\n\n## PR 나눔\n\n| 번호 | 이름 | 맡는 요구사항 | 앞 PR |\n| --- | --- | --- | --- |\n| 1 | 앞 | REQ1 | - |\n| 2 | 뒤 | REQ1 | - |\n")
  rowsWorld.gitA(w, a.repo, "add", folder)
  rowsWorld.gitA(w, a.repo, "commit", "-q", "-m", "feature")
  rowsWorld.gitA(w, a.repo, "push", "-q", "origin", `HEAD:refs/heads/${base}`)
  rowsWorld.setItems(
    a,
    rowsWorld.items(a).map((item) => ({ ...item, feature: folder })),
  )
  writeFileSync(
    join(a.repo, "w1.md"),
    [
      "---",
      "version: 1",
      "kind: work",
      "branch: fix/small",
      "common: spec-common.md",
      "worker: {agent: claude, model: claude-opus-5-5, effort: medium, row: impl-explore, reason: 테스트}",
      "board: {id: feat-a, pr_row: 2}",
      `loop: {spec: ${folder}/spec.md, stages: "implementation 2/2"}`,
      "permissions: []",
      "---",
      "기능 구현 본문이다.",
      "",
    ].join("\n"),
  )
  rowsWorld.enqueue(a, "w1", "feat-a", 0, { stage: "implementation 2/2" })
  await rowsWorld.tick(a, 10)
  rowsWorld.gitA(w, b.repo, "fetch", "-q", "origin")
  rowsWorld.gitA(w, b.repo, "update-ref", `refs/remotes/origin/${base}`, old)
  if (head) rowsWorld.gitA(w, b.repo, "symbolic-ref", "refs/remotes/origin/HEAD", `refs/remotes/origin/${head}`)
  prepare(w)
  await rowsWorld.syncB(w)
  return (rowsWorld.items(b)[0]["pr-rows"] as { number: number }[] | undefined)?.map((row) => row.number)
}

test("기본 브랜치가 develop 이면 브랜치 없는 인계는 지금 develop 의 설계 표로 줄을 만든다", async () => {
  assert.deepEqual(await receivedRows("develop", "develop"), [1, 2])
})

test("기본 브랜치를 알 수 없으면 브랜치 없는 인계는 지금 main 의 설계 표로 줄을 만든다", async () => {
  assert.deepEqual(await receivedRows("main", null), [1, 2])
})

test("origin/HEAD 가 원격에서 지워진 브랜치를 가리키면 브랜치 없는 인계는 지금 main 의 설계 표로 줄을 만든다", async () => {
  // 원격의 기본 브랜치가 master 에서 main 으로 바뀌었다. 앞은 prune 해 origin/master 가 없고, 뒤는 옛 origin/master 가 남아 있다
  assert.deepEqual(await receivedRows("main", "master"), [1, 2])
  const kept = await receivedRows("main", "master", (w) => {
    rowsWorld.gitA(w, w.b.repo, "update-ref", "refs/remotes/origin/master", rowsWorld.gitA(w, w.b.repo, "rev-parse", "refs/remotes/origin/main"))
  })
  assert.deepEqual(kept, [1, 2])
})
