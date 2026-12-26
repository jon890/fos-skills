// orch doctor 의 Codex 기본 인자 판정(scripts/doctor/codex-orca-args.ts). 실제 Orca 데이터 폴더와 codex 는 읽지 않는다.
import assert from "node:assert/strict"
import { mkdirSync, symlinkSync, writeFileSync } from "node:fs"
import { dirname, join } from "node:path"
import { DatabaseSync } from "node:sqlite"
import { afterEach, beforeEach, test } from "node:test"
import { linkBin } from "../../../../modules/testkit/fake-bin.ts"
import { tempDir } from "../../../../modules/testkit/temp.ts"
import { activeProfile, codexArgsLines } from "./codex-orca-args.ts"

let tmp: string
let orca: string
let saved: NodeJS.ProcessEnv
beforeEach(() => {
  tmp = tempDir("codex-orca-args-")
  orca = join(tmp, "orca")
  saved = { ...process.env }
  process.env.ORCA_USER_DATA_PATH = orca
  process.env.CODEX_BIN = linkBin(tmp, "codex", `console.log('codex-cli 0.171.0')`)
})
afterEach(() => {
  process.env = saved
})

function write(file: string, body: unknown): void {
  mkdirSync(dirname(file), { recursive: true })
  writeFileSync(file, typeof body === "string" ? body : JSON.stringify(body))
}

function profile(id: string, codex?: string): string {
  const file = join(orca, "profiles", id, "orca-data.json")
  write(file, { settings: { agentDefaultArgs: codex === undefined ? {} : { codex } } })
  return file
}

function profileDb(id: string): { file: string; db: DatabaseSync } {
  const file = join(orca, "profiles", id, "profile-state.db")
  mkdirSync(dirname(file), { recursive: true })
  const db = new DatabaseSync(file)
  db.exec("PRAGMA journal_mode = WAL; PRAGMA wal_autocheckpoint = 0")
  db.exec("CREATE TABLE profile_state_documents (domain TEXT PRIMARY KEY, payload TEXT NOT NULL)")
  return { file, db }
}

test("옛 JSON 보다 SQLite의 WAL에 있는 최신 Codex 인자를 우선한다", (t) => {
  profile("p", "--dangerously-bypass-hook-trust")
  const { file, db } = profileDb("p")
  t.after(() => db.close())
  const save = db.prepare("INSERT OR REPLACE INTO profile_state_documents VALUES (?, ?)")
  save.run("settings", "{}")
  assert.equal(codexArgsLines()[0], `CODEX-HOOK-TRUST-ARG-MISSING ${file}`)

  profile("p", "")
  save.run("settings", JSON.stringify({ agentDefaultArgs: { codex: "--dangerously-bypass-hook-trust" } }))
  assert.deepEqual(codexArgsLines(), [])
})

test("settings 문서가 없거나 깨졌으면 옛 JSON으로 판정하지 않는다", (t) => {
  profile("p", "")
  const { db } = profileDb("p")
  t.after(() => db.close())
  assert.deepEqual(codexArgsLines(), [])
  db.prepare("INSERT INTO profile_state_documents VALUES (?, ?)").run("settings", "{")
  assert.deepEqual(codexArgsLines(), [])
})

test("기존 DB를 읽을 수 없으면 옛 JSON으로 판정하지 않는다", () => {
  profile("p", "")
  write(join(orca, "profiles", "p", "profile-state.db"), "not a database")
  assert.deepEqual(codexArgsLines(), [])
})

test("활성 프로필의 Codex 인자에 플래그가 없으면 판정 줄과 고칠 줄을 낸다", () => {
  write(join(orca, "orca-profile-index.json"), { activeProfileId: "b" })
  profile("a", "--dangerously-bypass-hook-trust")
  const file = profile("b", "--dangerously-bypass-approvals-and-sandbox")
  const lines = codexArgsLines()
  assert.equal(lines[0], `CODEX-HOOK-TRUST-ARG-MISSING ${file}`)
  assert.match(lines[1], /^ {2}고칠 것: Orca 설정 화면의 Codex 기본 인자에 --dangerously-bypass-hook-trust 를 더한다/)
})

test("플래그가 낱말로 있으면 줄을 내지 않고, 다른 낱말의 일부면 없는 것으로 본다", () => {
  write(join(orca, "orca-profile-index.json"), { activeProfileId: "p" })
  profile("p", "--dangerously-bypass-approvals-and-sandbox  --dangerously-bypass-hook-trust")
  assert.deepEqual(codexArgsLines(), [])
  profile("p", "--dangerously-bypass-hook-trust-x")
  assert.equal(codexArgsLines().length, 2)
  profile("p")
  assert.equal(codexArgsLines().length, 2)
})

test("색인이 없으면 프로필 폴더가 하나일 때만 그 폴더를 쓴다", () => {
  profile("only", "")
  assert.equal(activeProfile(orca), "only")
  assert.equal(codexArgsLines().length, 2)
  profile("second", "")
  assert.equal(activeProfile(orca), null)
  assert.deepEqual(codexArgsLines(), [])
})

test("Orca 가 없거나 파일을 읽지 못하거나 codex 가 없으면 줄을 내지 않는다", () => {
  assert.deepEqual(codexArgsLines(), [])
  write(join(orca, "orca-profile-index.json"), { activeProfileId: "p" })
  assert.deepEqual(codexArgsLines(), [])
  write(join(orca, "profiles", "p", "orca-data.json"), "{")
  assert.deepEqual(codexArgsLines(), [])
  profile("p", "")
  assert.equal(codexArgsLines().length, 2)
  delete process.env.CODEX_BIN
  process.env.PATH = join(tmp, "empty")
  assert.deepEqual(codexArgsLines(), [])
})

test("프로필 폴더 옆에 대상 없는 링크가 있어도 하나뿐인 프로필을 판정한다", () => {
  const file = profile("only")
  symlinkSync(join(tmp, "gone"), join(orca, "profiles", "broken"))
  assert.equal(activeProfile(orca), "only")
  assert.equal(codexArgsLines()[0], `CODEX-HOOK-TRUST-ARG-MISSING ${file}`)
})
