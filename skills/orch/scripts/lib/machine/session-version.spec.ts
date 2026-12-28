// 세션 버전 표시(lib/machine/session-version.ts). 임시 머신 폴더와 임시 번들을 쓴다.

import assert from "node:assert/strict"
import { existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, realpathSync, rmSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { after, beforeEach, test } from "node:test"
import { markSession, readSessionMark } from "./session-version.ts"

const top = realpathSync(mkdtempSync(join(tmpdir(), "session-version-")))
after(() => rmSync(top, { recursive: true, force: true }))

const PLUGIN = "fos-skills@fos-skills"
const NOW = new Date("2026-12-24T01:00:00Z")
let n = 0
let dir = ""
let config = ""
beforeEach(() => {
  dir = join(top, `machine-${++n}`, "session-versions")
  config = join(top, `config-${n}`)
})

function bundle(version: string): string {
  const root = join(top, `bundle-${version}`)
  mkdirSync(join(root, "skills/orch/scripts"), { recursive: true })
  mkdirSync(join(root, ".claude-plugin"), { recursive: true })
  writeFileSync(join(root, ".claude-plugin/plugin.json"), JSON.stringify({ version }))
  return root
}

function install(root: string): void {
  mkdirSync(join(config, "plugins"), { recursive: true })
  writeFileSync(join(config, "plugins/installed_plugins.json"), JSON.stringify({ version: 2, plugins: { [PLUGIN]: [{ scope: "user", installPath: root }] } }))
}

const mark = (options: Parameters<typeof markSession>[1] = {}) => markSession(process.pid, { now: NOW, env: { CLAUDE_CONFIG_DIR: config }, dir, ...options })

test("훅의 버전과 orch 가 고르는 설치본의 버전을 따로 적어, 훅만 새 버전인 세션을 알 수 있다", async () => {
  install(bundle("1.0.0"))
  assert.equal(await mark({ own: bundle("2.0.0") }), true)
  assert.deepEqual(readSessionMark(process.pid, dir), { marked_at: NOW.toISOString(), hook: "2.0.0", orch: "1.0.0", folder: "self" })
})

test("orch 가 고르는 번들도 작업 폴더의 이동을 알면 all, 훅만 알면 self 로 적는다", async () => {
  const aware = bundle("4.0.0")
  mkdirSync(join(aware, "skills/orch/scripts/lib/layout"), { recursive: true })
  writeFileSync(join(aware, "skills/orch/scripts/lib/layout/folder-move.ts"), "")
  install(aware)
  await mark({ own: aware })
  assert.equal(readSessionMark(process.pid, dir)?.folder, "all")
  install(bundle("1.0.0"))
  await mark({ own: aware, fresh: true })
  assert.equal(readSessionMark(process.pid, dir)?.folder, "self")
})

test("ORCH_SCRIPTS_DIR 를 준 세션은 그 체크아웃의 버전을 orch 버전으로 적는다", async () => {
  install(bundle("1.0.0"))
  await mark({ own: bundle("2.0.0"), env: { CLAUDE_CONFIG_DIR: config, ORCH_SCRIPTS_DIR: join(bundle("3.0.0"), "skills/orch/scripts") } })
  assert.equal(readSessionMark(process.pid, dir)?.orch, "3.0.0")
})

test("쓴 지 10분이 안 된 표시는 그대로 두고, 10분이 지나거나 세션을 새로 시작하면 지금 버전으로 다시 쓴다", async () => {
  install(bundle("2.0.0"))
  const real = new Date()
  const later = (minutes: number) => new Date(real.getTime() + minutes * 60_000)
  assert.equal(await mark({ own: bundle("2.0.0"), now: real }), true)
  assert.equal(await mark({ own: bundle("2.1.0"), now: later(9) }), false)
  assert.equal(readSessionMark(process.pid, dir)?.hook, "2.0.0")
  assert.equal(await mark({ own: bundle("2.1.0"), now: later(9), fresh: true }), true)
  assert.equal(readSessionMark(process.pid, dir)?.hook, "2.1.0")
  assert.equal(await mark({ own: bundle("2.2.0"), now: later(11) }), true)
  assert.equal(readSessionMark(process.pid, dir)?.hook, "2.2.0")
})

test("표시를 쓸 때 끝난 프로세스의 표시만 지우고 살아 있는 세션의 표시와 다른 파일은 둔다", async () => {
  const own = bundle("2.0.0")
  install(own)
  mkdirSync(dir, { recursive: true })
  // macOS 와 리눅스의 pid 한도보다 큰 값이라 그런 프로세스가 없다
  for (const name of ["99999999.json", `${process.ppid}.json`, "memo.txt"]) writeFileSync(join(dir, name), "{}")
  await mark({ own })
  assert.deepEqual(readdirSync(dir).sort(), [`${process.pid}.json`, `${process.ppid}.json`, "memo.txt"].sort())
})

test("머신 폴더에 쓸 수 없거나 깨진 표시가 있어도 오류를 내지 않는다", async () => {
  const own = bundle("2.0.0")
  install(own)
  writeFileSync(join(top, `file-${n}`), "")
  assert.equal(await mark({ own, dir: join(top, `file-${n}`, "session-versions") }), false)
  mkdirSync(dir, { recursive: true })
  writeFileSync(join(dir, `${process.pid}.json`), "{깨진")
  assert.equal(readSessionMark(process.pid, dir), null)
  assert.equal(await mark({ own, fresh: true }), true)
  assert.equal(existsSync(join(dir, `${process.pid}.json`)), true)
})

test("Claude 는 세션 시작, 입력, Bash 훅에서, Codex 는 등록한 모든 훅에서 버전 표시를 남긴다", async () => {
  const hooks = join(import.meta.dirname, "../../../hooks")
  const source = (name: string) => readFileSync(join(hooks, name), "utf8")
  for (const name of ["multi-mac-env.ts", "night-log-morning.ts", "bash-gate.ts"]) assert.match(source(name), /markClaudeSession\(/, name)
  const codex = [...source("codex-hooks.json").matchAll(/hooks\/([\w-]+\.ts)/g)].map((m) => m[1])
  assert.ok(codex.length > 0)
  for (const name of codex) assert.match(source(name), /markCodexSession\(/, name)
})
