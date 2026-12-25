import assert from "node:assert/strict"
import { mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, statSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { dirname, join } from "node:path"
import { afterEach, beforeEach, test } from "node:test"
import { accountList, CLOUD_ACCOUNT } from "../../../tests/fixtures/cloud-accounts.ts"
import { limitMemoryFile, memoryNote, recallLimits, rememberLimits } from "./limit-memory.ts"

const now = 1_800_000_000_000
const saved = process.env.ORCH_MACHINE_DIR
let root: string
beforeEach(() => {
  root = mkdtempSync(join(tmpdir(), "limit-memory-"))
  process.env.ORCH_MACHINE_DIR = join(root, "machine")
})
afterEach(() => {
  if (saved === undefined) delete process.env.ORCH_MACHINE_DIR
  else process.env.ORCH_MACHINE_DIR = saved
  rmSync(root, { recursive: true, force: true })
})

const limits = (values: Partial<Parameters<typeof accountList>[1]> = {}) => accountList("/home", { now, ...values }).rateLimits
const file = () => JSON.parse(readFileSync(limitMemoryFile(), "utf8"))

test("계정 id, 읽은 시각, 창의 사용률과 초기화 시각만 적고 응답의 메일이나 토큰은 적지 않는다", () => {
  const given = limits({ weekly: 40, fable: 7 })
  const [entry] = given.inactiveClaudeAccounts
  Object.assign(entry, { email: "someone@example.com" })
  Object.assign(entry.rateLimits, { accessToken: "secret" })
  Object.assign(entry.rateLimits.weekly, { resetDescription: "someone@example.com" })
  rememberLimits(CLOUD_ACCOUNT, given, now)
  const window = (usedPercent: number) => ({ usedPercent, resetsAt: now + 3_600_000 })
  assert.deepEqual(file(), { accountId: CLOUD_ACCOUNT, readAt: now, windows: { weekly: window(40), session: window(5), fableWeekly: window(7) } })
  assert.deepEqual(readdirSync(dirname(limitMemoryFile())), ["limits.json"], "임시 파일을 남기지 않는다")
  assert.equal(statSync(limitMemoryFile()).mode & 0o777, 0o600)
})

test("더 새로운 값과 다른 계정의 값만 바꿔 쓰고, 늦게 온 옛 값은 버린다", () => {
  const write = (id: string, used: number, updatedAt: number) => {
    const given = limits({ weekly: used, updatedAt })
    given.inactiveClaudeAccounts[0].accountId = id
    rememberLimits(id, given, now)
    return [file().accountId, file().windows.weekly.usedPercent]
  }
  assert.deepEqual(write("a", 10, now - 60_000), ["a", 10])
  assert.deepEqual(write("a", 5, now - 120_000), ["a", 10])
  assert.deepEqual(write("a", 20, now), ["a", 20])
  assert.deepEqual(write("b", 30, now - 120_000), ["b", 30])
})

test("파일이 없거나 깨졌으면 기억한 값이 없는 것으로 보고, 다음에 읽은 값으로 다시 쓴다", () => {
  assert.equal(recallLimits(), null)
  mkdirSync(dirname(limitMemoryFile()), { recursive: true })
  for (const broken of ["{", "[]", JSON.stringify({ accountId: CLOUD_ACCOUNT, readAt: "어제", windows: {} })]) {
    writeFileSync(limitMemoryFile(), broken)
    assert.equal(recallLimits(), null, broken)
  }
  rememberLimits(CLOUD_ACCOUNT, limits(), now)
  assert.equal(recallLimits()?.readAt, now)
})

test("맨 위의 모르는 칸은 버리고, 창 묶음은 모르는 창과 빠진 값까지 읽은 그대로 돌려준다", () => {
  mkdirSync(dirname(limitMemoryFile()), { recursive: true })
  const windows = { weekly: { usedPercent: 40 }, someday: { usedPercent: "많음", extra: 1 } }
  writeFileSync(limitMemoryFile(), JSON.stringify({ accountId: CLOUD_ACCOUNT, readAt: now, windows, someday: 1 }))
  assert.deepEqual(recallLimits(), { readAt: now, rateLimits: { inactiveClaudeAccounts: [{ accountId: CLOUD_ACCOUNT, rateLimits: { ...windows, status: "ok", updatedAt: now } }] } })
  for (const broken of [{ readAt: now, windows }, { accountId: CLOUD_ACCOUNT, windows }, { accountId: CLOUD_ACCOUNT, readAt: now, windows: [] }, null]) {
    writeFileSync(limitMemoryFile(), JSON.stringify(broken))
    assert.equal(recallLimits(), null, JSON.stringify(broken))
  }
})

test("읽은 시각은 한국 시간으로 알린다", () => {
  assert.match(memoryNote(Date.UTC(2026, 11, 24, 10, 51)), /2026-12-24 19:51\(KST\)에 읽은 값/)
})
