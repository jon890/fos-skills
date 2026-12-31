import { assert, mockHost, mountWorker, test } from "orca/testing"
import * as main from "./worker.ts"

test("등록한 패널 밖의 요청과 임의의 경로를 거부한다", async () => {
  const worker = await mountWorker(main, { host: mockHost() })
  const query = { part: "list" as const, cursor: null, version: null }
  assert.deepEqual(await worker.request("board.read", query, { panel: "other" }), { ok: false, kind: "denied" })
  const invalid = { ...query, path: "/tmp" }
  assert.deepEqual(await worker.request("board.read", invalid, { panel: "panel" }), { ok: false, kind: "unavailable" })
  const action = { verb: "sync" as const, input: { key: "k", version: "v", id: crypto.randomUUID(), path: "/tmp" } }
  assert.equal(await worker.request("board.action", action, { panel: "other" }), "denied")
  assert.equal(await worker.request("board.action", action, { panel: "panel" }), "invalid")
  await worker.deactivate()
})
