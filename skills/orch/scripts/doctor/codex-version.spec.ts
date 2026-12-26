// orch doctor 의 낡은 Codex CLI 판정(scripts/doctor/codex-version.ts). 실제 codex 와 네트워크는 부르지 않는다.
import assert from "node:assert/strict"
import { mkdirSync, realpathSync, symlinkSync, writeFileSync } from "node:fs"
import { join } from "node:path"
import { pathToFileURL } from "node:url"
import { afterEach, beforeEach } from "node:test"
import { fakeNodeCommand, test } from "../../tests/helpers/command-test.ts"
import { linkBin } from "../../../../modules/testkit/fake-bin.ts"
import { tempDir } from "../../../../modules/testkit/temp.ts"
import { codexOutdatedLines, compareVersion, findCodex, updateCommand, versionOf } from "./codex-version.ts"

let tmp: string
let saved: NodeJS.ProcessEnv
beforeEach(() => {
  tmp = tempDir("codex-version-")
  saved = { ...process.env }
  process.env.ORCH_MACHINE_DIR = join(tmp, "machine")
  // 이 머신의 Codex 계정 폴더 설정이 갱신 명령을 바꾸지 않게 지운다
  delete process.env.CODEX_HOME
})
afterEach(() => {
  process.env = saved
})

function installed(version: string): void {
  writeFileSync(join(tmp, "codex"), "", { mode: 0o755 })
  process.env.CODEX_BIN = fakeNodeCommand(join(tmp, "codex"), `console.log('codex-cli ${version}')`)
}

function latest(body: string): void {
  const file = join(tmp, "latest.json")
  writeFileSync(file, body)
  process.env.ORCH_CODEX_LATEST_URL = pathToFileURL(file).href
}

test("설치 버전이 최신 릴리스보다 낮으면 CODEX-OUTDATED 와 갱신 명령을 낸다", async () => {
  installed("0.155.1")
  latest(JSON.stringify({ tag_name: "rust-v0.166.0" }))
  assert.deepEqual(await codexOutdatedLines(), ["CODEX-OUTDATED 0.155.1 0.166.0", "  codex update"])
})

test("최신이거나 더 높으면 아무 줄도 내지 않는다", async () => {
  installed("0.166.0")
  latest(JSON.stringify({ tag_name: "rust-v0.166.0" }))
  assert.deepEqual(await codexOutdatedLines(), [])
})

test("codex 명령이 없으면 확인하지 않는다", async () => {
  delete process.env.CODEX_BIN
  process.env.PATH = join(tmp, "empty")
  latest("this file must not matter")
  assert.equal(findCodex(), null)
  assert.deepEqual(await codexOutdatedLines(), [])
})

test("최신 버전이나 설치 버전을 읽지 못하면 줄을 내지 않는다", async () => {
  installed("0.155.1")
  latest("{")
  assert.deepEqual(await codexOutdatedLines(), [])
  latest(JSON.stringify({ tag_name: "nightly" }))
  assert.deepEqual(await codexOutdatedLines(), [])
  process.env.ORCH_CODEX_LATEST_URL = pathToFileURL(join(tmp, "missing.json")).href
  assert.deepEqual(await codexOutdatedLines(), [])
  writeFileSync(join(tmp, "codex2"), "", { mode: 0o755 })
  process.env.CODEX_BIN = fakeNodeCommand(join(tmp, "codex2"), `console.log('unknown'); process.exit(0)`)
  latest(JSON.stringify({ tag_name: "rust-v0.166.0" }))
  assert.deepEqual(await codexOutdatedLines(), [])
})

test("PATH 에서 처음 찾은 codex 를 쓰고 버전은 x.y.z 로 비교한다", () => {
  delete process.env.CODEX_BIN
  const bin = linkBin(join(tmp, "bin"), "codex", `console.log('codex-cli 1.0.0')`)
  process.env.PATH = [join(tmp, "none"), join(tmp, "bin")].join(":")
  assert.equal(findCodex(), bin)
  assert.equal(versionOf("codex-cli 0.166.0"), "0.166.0")
  assert.ok(compareVersion("0.155.1", "0.166.0") < 0)
  assert.ok(compareVersion("0.166.10", "0.166.9") > 0)
})

test("CODEX_HOME 의 packages 가 다른 폴더를 가리키는 링크면 실제 설치 폴더를 CODEX_HOME 으로 준 갱신 명령을 낸다", async () => {
  // Orca 계정 폴더처럼 packages 만 실제 설치 폴더로 링크한 CODEX_HOME 이다
  const real = join(tmp, "real home")
  mkdirSync(join(real, "packages"), { recursive: true })
  const account = join(tmp, "account")
  mkdirSync(account)
  symlinkSync(join(real, "packages"), join(account, "packages"))
  process.env.CODEX_HOME = account
  installed("0.155.1")
  latest(JSON.stringify({ tag_name: "rust-v0.166.0" }))
  assert.deepEqual(await codexOutdatedLines(), ["CODEX-OUTDATED 0.155.1 0.166.0", `  CODEX_HOME='${realpathSync(real)}' codex update`])
})

test("CODEX_HOME 의 packages 가 링크가 아니거나 없으면 보통 갱신 명령을 낸다", () => {
  const home = join(tmp, "home")
  assert.equal(updateCommand({ CODEX_HOME: home }), "codex update")
  mkdirSync(join(home, "packages"), { recursive: true })
  assert.equal(updateCommand({ CODEX_HOME: home }), "codex update")
  assert.equal(updateCommand({}), "codex update")
})

test("PATH 앞쪽에 codex 라는 폴더가 있어도 뒤의 실행 파일을 찾는다", () => {
  delete process.env.CODEX_BIN
  mkdirSync(join(tmp, "a", "codex"), { recursive: true })
  mkdirSync(join(tmp, "b"))
  writeFileSync(join(tmp, "b", "codex"), "", { mode: 0o755 })
  assert.equal(findCodex({ PATH: `${join(tmp, "a")}:${join(tmp, "b")}` }), join(tmp, "b", "codex"))
  assert.equal(findCodex({ CODEX_BIN: join(tmp, "a", "codex") }), null)
})
