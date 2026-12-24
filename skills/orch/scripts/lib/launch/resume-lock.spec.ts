// 이어 띄우기 잠금(resume-lock.ts)을 임시 폴더로 본다. 프로세스를 띄우지 않고, 두 실행이 겹치는 순간은 파일을 쓰는 함수에 끼어들어 만든다.
import assert from "node:assert/strict"
import fs, { existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, utimesSync, writeFileSync } from "node:fs"
import { syncBuiltinESMExports } from "node:module"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { test } from "node:test"
import type { TestContext } from "node:test"
import { inProcess } from "../../../tests/helpers/in-process.ts"
import { dropResumeLock, setLockTerminal, takeResumeLock } from "./resume-lock.ts"
import type { LockRefusal } from "./resume-lock.ts"

function folder(t: TestContext): string {
  const root = mkdtempSync(join(tmpdir(), "resume-lock-"))
  t.after(() => rmSync(root, { recursive: true, force: true }))
  return join(root, "ctx_old")
}

// 열린 터미널이 없는 Orca 로 답하며 잠금을 다룬다
async function withOrca<T>(work: () => T): Promise<T> {
  let got: T
  const done = await inProcess(
    () => {
      got = work()
      return 0
    },
    { env: { ORCA: "orca" }, runner: () => ({ code: 0, stdout: JSON.stringify({ ok: true, result: { terminals: [] } }), stderr: "", timedOut: false }) },
  )
  assert.equal(done.code, 0, done.stderr)
  return got!
}

// node:fs 의 함수 하나를 바꾼다. 이름으로 가져온 쪽에도 적용한다
function intercept(t: TestContext, name: "writeFileSync", before: () => void): void {
  const original = fs[name]
  t.mock.method(fs, name, (...args: Parameters<typeof original>) => {
    before()
    return original(...args)
  })
  syncBuiltinESMExports()
  t.after(() => {
    t.mock.restoreAll()
    syncBuiltinESMExports()
  })
}

test("한 실행이 잠금을 만들고 내용을 쓰기 전에 다른 실행이 끼어들어도 하나만 잡는다", async (t) => {
  const dir = folder(t)
  const got: (LockRefusal | null)[] = []
  let entered = false
  intercept(t, "writeFileSync", () => {
    if (entered) return
    entered = true
    got.push(takeResumeLock(dir))
  })
  await withOrca(() => got.push(takeResumeLock(dir)))
  assert.equal(got.length, 2)
  assert.equal(got.filter((refused) => refused === null).length, 1, JSON.stringify(got))
})

test("옛 버전이 방금 만들어 내용이 빈 잠금은 쓰는 중으로 보고 거부하고, 오래된 것은 회수한다", async (t) => {
  const dir = folder(t)
  mkdirSync(dir, { recursive: true })
  const lock = join(dir, "lock")
  writeFileSync(lock, "")
  assert.match((await withOrca(() => takeResumeLock(dir)))!.reason, /방금 잠금을 만들고 있다/)
  const old = new Date(Date.now() - 60_000)
  utimesSync(lock, old, old)
  assert.equal(await withOrca(() => takeResumeLock(dir)), null)
})

test("잠금에 터미널을 적는 도중에 읽어도 빈 잠금이 보이지 않는다", async (t) => {
  const dir = folder(t)
  await withOrca(() => takeResumeLock(dir))
  intercept(t, "writeFileSync", () => assert.equal(JSON.parse(readFileSync(join(dir, "lock"), "utf8")).pid, process.pid))
  setLockTerminal(dir, "term_new")
  assert.equal(JSON.parse(readFileSync(join(dir, "lock"), "utf8")).terminal, "term_new")
})

test("잠금을 놓으면 임시 파일을 남기지 않고, 다른 실행의 잠금은 지우지 않는다", async (t) => {
  const dir = folder(t)
  await withOrca(() => takeResumeLock(dir))
  assert.deepEqual(readdirSync(dir), ["lock"])
  writeFileSync(join(dir, "request.json"), "{}")
  dropResumeLock(dir)
  assert.deepEqual(readdirSync(dir), ["request.json"])
  await withOrca(() => takeResumeLock(dir))
  dropResumeLock(dir, true)
  assert.equal(existsSync(dir), false)
  mkdirSync(dir, { recursive: true })
  writeFileSync(join(dir, "lock"), JSON.stringify({ pid: 1, terminal: null }))
  dropResumeLock(dir, true)
  assert.deepEqual(readdirSync(dir), ["lock"])
})
