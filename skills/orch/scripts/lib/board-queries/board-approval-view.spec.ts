import assert from "node:assert/strict"
import { test } from "node:test"
import { boardApprovalReader } from "./board-approval-view.ts"

test("보드 승인 조회는 표시할 열린 대기만 버전 순으로 내고 매번 파일을 새로 읽는다", async () => {
  const entry = { id: "a", title: "제목", state: "open", version: 2, preview: { path: "/tmp/a.html", sha256: "hash" }, run: "run", press: null }
  let exists = true
  let source = JSON.stringify({ seq: 9, entries: [{ ...entry, id: "b", version: 7 }, null, { id: "broken" }, { ...entry, state: "approved", version: 5 }, { ...entry, version: "2" }, entry] })
  let pathLookups = 0
  let reads = 0
  const read = await boardApprovalReader(
    "/repo",
    "/plugin",
    async () => {
      pathLookups++
      return "/state/approvals.json\n"
    },
    {
      exists: async () => exists,
      read: async () => {
        reads++
        return source
      },
    },
  )
  const { open } = await read()
  assert.deepEqual(
    open?.map((e) => e.id),
    ["a", "b"],
  )
  assert.deepEqual(open?.[0]?.preview, { path: "/tmp/a.html" })
  assert.ok(open && !("state" in open[0]) && !("run" in open[0]) && !("press" in open[0]))
  source = "  \n"
  assert.deepEqual(await read(), { open: [] })
  source = '{"seq":1}'
  assert.deepEqual(await read(), { error: "승인 파일 꼴이 틀려요" })
  source = "{깨짐"
  assert.ok((await read()).error)
  exists = false
  assert.equal(pathLookups, 1)
  assert.deepEqual(await read(), { open: [] })
  assert.equal(reads, 4)
})

test("보드 창이 기억한 승인 파일이 새 자리로 옮겨지면 경로를 다시 물어 승인 대기를 그대로 보인다", async () => {
  const entry = { id: "a", title: "제목", state: "open", version: 2, preview: null, run: "run", press: null }
  let home = "/repo/.orch/state/approvals.json"
  let lookups = 0
  const read = await boardApprovalReader("/repo", "/plugin", async () => (lookups++, home), {
    exists: async (file) => file === home,
    read: async () => JSON.stringify({ seq: 2, entries: [entry] }),
  })
  assert.equal((await read()).open?.length, 1)
  assert.equal(lookups, 1)
  home = "/repo/.orch/store/board/approvals.json"
  assert.equal((await read()).open?.length, 1)
  assert.equal((await read()).open?.length, 1)
  assert.equal(lookups, 2)
})

test("보던 승인 파일이 없어졌는데 경로를 다시 묻지 못하면 승인이 없다고 하지 않고 이유를 내며, 다시 답하면 지운다", async () => {
  let exists = true
  let failed = false
  const ask = async () => {
    if (failed) throw new Error("상태 폴더를 읽지 못했다")
    return "/repo/.orch/state/approvals.json"
  }
  const read = await boardApprovalReader("/repo", "/plugin", ask, { exists: async () => exists, read: async () => '{"entries":[]}' })
  assert.deepEqual(await read(), { open: [] })
  exists = false
  failed = true
  for (let i = 0; i < 3; i++) assert.deepEqual(await read(), { error: "상태 폴더를 읽지 못했다" })
  failed = false
  let last
  for (let i = 0; i < 12; i++) last = await read()
  assert.deepEqual(last, { open: [] })
})

test("승인 파일이 처음부터 없는 저장소에서는 읽을 때마다 경로를 묻지 않고 가끔만 다시 묻는다", async () => {
  let lookups = 0
  const read = await boardApprovalReader("/repo", "/plugin", async () => (lookups++, "/repo/.orch/state/approvals.json"), { exists: async () => false, read: async () => "" })
  for (let i = 0; i < 24; i++) assert.deepEqual(await read(), { open: [] })
  assert.equal(lookups, 3)
})
