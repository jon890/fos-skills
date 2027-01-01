import { assert, mockHost, mountWorker, test } from "orca/testing"
import * as main from "./worker.ts"

test("등록한 패널 밖의 요청과 임의의 경로를 거부한다", async () => {
  const worker = await mountWorker(main, { host: mockHost({ results: { "workspace.readContext": null } }) })
  const query = { part: "list" as const, cursor: null, version: null }
  assert.deepEqual(await worker.request("board.read", query, { panel: "other" }), { ok: false, kind: "denied" })
  const invalid = { ...query, path: "/tmp" }
  assert.deepEqual(await worker.request("board.read", invalid, { panel: "panel" }), { ok: false, kind: "unavailable" })
  const action = { verb: "sync" as const, input: { key: "k", version: "v", id: crypto.randomUUID(), path: "/tmp" } }
  assert.equal(await worker.request("board.action", action, { panel: "other" }), "denied")
  assert.equal(await worker.request("board.action", action, { panel: "panel" }), "denied")
  await worker.deactivate()
})

test("등록된 창이라도 현재 작업 공간에서 받은 선택 세대 없이는 확인값을 주지 않는다", async () => {
  const worker = await mountWorker(main, { host: mockHost({ results: { "workspace.readContext": null } }) })
  const decision = { repo: { key: "k", version: "v" }, id: "item", version: 1, action: "approve" as const, note: null, click: "c", first: null }
  assert.equal(await worker.request("board.prepare", decision, { panel: "other" }), false)
  assert.equal(await worker.request("board.prepare", decision, { panel: "panel" }), false)
  assert.equal(await worker.request("board.prepare", { ...decision, generation: "old" }, { panel: "panel" }), false)
  assert.equal((await worker.request("board.press", { click: "c", token: "임의" }, { panel: "panel" })).ok, false)
  await worker.deactivate()
})
