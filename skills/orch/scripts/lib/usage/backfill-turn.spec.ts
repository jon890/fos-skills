// 이 컴퓨터의 여러 저장소가 지난 클라우드 PR 을 차례로 채우는지 본다
import assert from "node:assert/strict"
import { mkdtempSync, rmSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { afterEach, beforeEach, test } from "node:test"
import { BACKFILL_GAP_MS as GAP, takeBackfillTurn } from "./backfill-turn.ts"

const T = Date.parse("2026-12-28T00:00:00Z")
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
  assert.equal(takeBackfillTurn("/a", T), true)
  assert.equal(takeBackfillTurn("/b", T), false)
  assert.equal(takeBackfillTurn("/a", T + GAP - 1), false)
})

test("혼자 채우는 저장소는 5분마다 채운다", () => {
  for (let i = 0; i < 4; i++) assert.equal(takeBackfillTurn("/a", T + i * GAP), true)
})

test("루프의 주기가 겹쳐도 한 저장소가 차례를 독차지하지 않고 번갈아 채운다", () => {
  const filled: string[] = []
  for (let i = 0; i < 9; i++) {
    for (const [at, repo] of ["/a", "/b", "/c"].entries()) if (takeBackfillTurn(repo, T + i * GAP + at * 1000)) filled.push(repo)
  }
  for (const repo of ["/a", "/b", "/c"]) assert.ok(filled.filter((name) => name === repo).length >= 2, `${filled}`)
})

test("기다린다고 적은 저장소의 루프가 꺼지면 30분 뒤에는 양보하지 않는다", () => {
  assert.equal(takeBackfillTurn("/a", T), true)
  assert.equal(takeBackfillTurn("/b", T + 1), false)
  assert.equal(takeBackfillTurn("/a", T + GAP), false)
  assert.equal(takeBackfillTurn("/a", T + 30 * 60_000 + 1), true)
})

test("기록이 깨졌으면 처음부터 다시 적는다", () => {
  writeFileSync(join(dir, "routing-backfill.json"), "{")
  assert.equal(takeBackfillTurn("/a", T), true)
  assert.equal(takeBackfillTurn("/b", T + 1), false)
})

test("기록할 수 없으면 채우지 않는다", () => {
  process.env.ORCH_MACHINE_DIR = join(dir, "file", "machine")
  writeFileSync(join(dir, "file"), "")
  assert.equal(takeBackfillTurn("/a", T), false)
})
