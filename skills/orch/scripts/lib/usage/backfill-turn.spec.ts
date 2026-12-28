// 이 컴퓨터의 여러 저장소가 지난 클라우드 PR 을 차례로 채우는지 본다
import assert from "node:assert/strict"
import { mkdtempSync, rmSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { afterEach, beforeEach, test } from "node:test"
import { BACKFILL_GAP_MS as GAP, takeBackfillTurn, WANTED_MS } from "./backfill-turn.ts"

const T = Date.parse("2026-12-28T00:00:00Z")
const take = (repo: string, at: number) => takeBackfillTurn(repo, () => at)
let dir: string
let machine: string | undefined
beforeEach(() => {
  machine = process.env.ORCH_MACHINE_DIR
  dir = mkdtempSync(join(tmpdir(), "backfill-turn-"))
  process.env.ORCH_MACHINE_DIR = dir
})
afterEach(() => {
  if (machine === undefined) delete process.env.ORCH_MACHINE_DIR
  else process.env.ORCH_MACHINE_DIR = machine
  rmSync(dir, { recursive: true, force: true })
})

test("한 저장소가 채우면 같은 저장소도 다른 저장소도 5분 동안 채우지 않는다", () => {
  assert.equal(take("/a", T), true)
  assert.equal(take("/b", T), false)
  assert.equal(take("/a", T + GAP - 1), false)
})

test("혼자 채우는 저장소는 5분마다 채운다", () => {
  for (let i = 0; i < 4; i++) assert.equal(take("/a", T + i * GAP), true)
})

test("루프의 주기가 겹쳐도 한 저장소가 차례를 독차지하지 않고 번갈아 채운다", () => {
  const filled: string[] = []
  for (let i = 0; i < 9; i++) {
    for (const [at, repo] of ["/a", "/b", "/c"].entries()) if (take(repo, T + i * GAP + at * 1000)) filled.push(repo)
  }
  for (const repo of ["/a", "/b", "/c"]) assert.ok(filled.filter((name) => name === repo).length >= 2, `${filled}`)
})

test("기다린다고 적은 저장소의 루프가 꺼지면 3시간 뒤에는 양보하지 않는다", () => {
  assert.equal(take("/a", T), true)
  assert.equal(take("/b", T + 1), false)
  assert.equal(take("/a", T + GAP), false)
  assert.equal(take("/a", T + WANTED_MS + 1), true)
})

test("기록이 깨졌으면 처음부터 다시 적는다", () => {
  writeFileSync(join(dir, "routing-backfill.json"), "{")
  assert.equal(take("/a", T), true)
  assert.equal(take("/b", T + 1), false)
})

test("기록할 수 없으면 채우지 않는다", () => {
  process.env.ORCH_MACHINE_DIR = join(dir, "file", "machine")
  writeFileSync(join(dir, "file"), "")
  assert.equal(take("/a", T), false)
})

test("정리를 한 시간마다 도는 저장소와, 같은 훑기에서 뒤에 도는 저장소도 차례를 얻는다", () => {
  const filled = { "/main": 0, "/covered": 0 }
  for (let i = 0; i < 24; i++) for (const repo of ["/main", "/covered"] as const) if (take(repo, T + i * 3600_000)) filled[repo]++
  assert.deepEqual(filled, { "/main": 12, "/covered": 12 })
})

test("먼저 훑기 시작한 저장소가 늦게 도착해도, 그사이 다른 저장소가 잡은 차례를 본다", () => {
  let now = T
  const clock = () => now
  now = T + 1000
  assert.equal(takeBackfillTurn("/b", clock), true)
  now = T + 2000
  assert.equal(takeBackfillTurn("/a", clock), false)
})
