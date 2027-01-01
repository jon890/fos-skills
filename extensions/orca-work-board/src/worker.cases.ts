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

test("첫 문맥 조회 도중 작업 공간 변경은 목록 재시도로 알리고 권한 거절은 다시 읽지 않는다", async () => {
  for (const denied of [false, true]) {
    let focus!: (event: { context: null }) => void
    let read!: (input: unknown, caller: unknown) => Promise<unknown>
    const api = {
      events: { on: (_: string, handler: typeof focus) => (focus = handler) },
      panels: {
        handle: (name: string, handler: typeof read) => {
          if (name === "board.read") read = handler
        },
      },
      host: {
        call: async () => {
          focus({ context: null })
          if (denied) throw new Error("권한 철회")
          return null
        },
      },
    }
    main.default(api as unknown as Parameters<typeof main.default>[0])
    const caller = { panel: { surface: "panel", contributionId: "panel" }, signal: new AbortController().signal }
    const query = { part: "list", cursor: null, version: null, generation: null }
    assert.deepEqual(await read(query, caller), { ok: false, kind: denied ? "denied" : "changed" })
    assert.deepEqual(await read({ ...query, part: "board", generation: "old" }, caller), { ok: false, kind: "denied" })
  }
})
