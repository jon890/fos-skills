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

// 열린 터미널이 없는 Orca 로 답하며 잠금을 다룬다. onList 는 터미널 목록을 묻는 순간에 부른다
async function withOrca<T>(work: () => T, onList: () => void = () => {}): Promise<T> {
  let got: T
  const done = await inProcess(
    () => {
      got = work()
      return 0
    },
    { env: { ORCA: "orca" }, runner: () => (onList(), { code: 0, stdout: JSON.stringify({ ok: true, result: { terminals: [] } }), stderr: "", timedOut: false }) },
  )
  assert.equal(done.code, 0, done.stderr)
  return got!
}

// node:fs 의 함수 하나를 바꾼다. 이름으로 가져온 쪽에도 적용한다
function intercept(t: TestContext, name: "writeFileSync" | "readFileSync", before: (...args: unknown[]) => void, after: () => void = () => {}): void {
  const original = fs[name] as (...args: unknown[]) => unknown
  t.mock.method(fs, name, (...args: unknown[]) => {
    before(...args)
    try {
      return original(...args)
    } finally {
      after()
    }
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

// 앞 실행이 남긴 오래된 잠금. other 는 그 잠금이 없어지고 다른 실행이 새로 잡은 상태로 바꾼다
function stale(t: TestContext, content: string): { dir: string; lock: string; other: () => void } {
  const dir = folder(t)
  const lock = join(dir, "lock")
  mkdirSync(dir, { recursive: true })
  writeFileSync(lock, content)
  const old = new Date(Date.now() - 60_000)
  utimesSync(lock, old, old)
  const other = () => {
    rmSync(lock, { force: true })
    writeFileSync(lock, JSON.stringify({ pid: 1, startedAt: "new", terminal: null }))
    writeFileSync(join(dir, "request.json"), "{}")
  }
  return { dir, lock, other }
}

function refusedByOther(dir: string, refused: LockRefusal | null): void {
  assert.match(refused?.reason ?? "잠금을 잡았다", /다른 실행이 먼저 잠금을 잡았다/)
  assert.equal(JSON.parse(readFileSync(join(dir, "lock"), "utf8")).startedAt, "new")
  assert.deepEqual(readdirSync(dir).sort(), ["lock", "request.json"])
}

test("낡은 잠금을 판정하는 사이 다른 실행이 새로 잡았으면 새 잠금과 요청 파일을 지우지 않고 물러난다", async (t) => {
  const { dir, other } = stale(t, "")
  refusedByOther(dir, await withOrca(() => takeResumeLock(dir), other))
})

test("잠금의 시각을 보고 내용을 읽는 사이 앞 실행이 놓고 다른 실행이 잡았으면 새 잠금을 지우지 않는다", async (t) => {
  const { dir, lock, other } = stale(t, JSON.stringify({ pid: process.pid, startedAt: "old", terminal: null }))
  let reads = 0
  let reading = false
  intercept(
    t,
    "readFileSync",
    (file) => {
      reading = file === lock && ++reads === 1
      if (reading) rmSync(lock)
    },
    () => {
      if (reading) other()
      reading = false
    },
  )
  refusedByOther(dir, await withOrca(() => takeResumeLock(dir)))
})

test("앞 실행의 pid 를 다른 프로세스가 다시 받았으면 옛 꼴과 새 꼴 잠금을 모두 회수하고, 앞 실행이 그대로면 거부한다", async (t) => {
  // 살아 있는 이 프로세스의 pid 로 본다. 이 프로세스보다 한참 전에 시작한 주인은 pid 를 물려준 앞 프로세스다
  const before = performance.timeOrigin - 3_600_000
  const at = (ms: number) => new Date(ms).toISOString()
  const reused = [
    { pid: process.pid, startedAt: at(before), terminal: null },
    { pid: process.pid, origin: before - 1_000, startedAt: at(before), terminal: null },
  ]
  for (const lock of reused) {
    const { dir } = stale(t, JSON.stringify(lock))
    assert.equal(await withOrca(() => takeResumeLock(dir)), null, JSON.stringify(lock))
    assert.equal(JSON.parse(readFileSync(join(dir, "lock"), "utf8")).origin, Math.round(performance.timeOrigin))
  }
  const { dir } = stale(t, JSON.stringify({ pid: process.pid, origin: Math.round(performance.timeOrigin), startedAt: at(before), terminal: null }))
  assert.match((await withOrca(() => takeResumeLock(dir)))!.reason, /앞 실행이 진행 중/)
})
