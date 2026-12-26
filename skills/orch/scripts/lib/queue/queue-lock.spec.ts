// lib/queue/queue-lock.ts 의 큐 잠금. 프로세스를 띄우지 않는다.
// 잠금을 쥔 큐가 살아 있는지는 판단 함수(queueLockLive)에 잠금 내용, 파일 나이, PID 의 시작 시각과 명령줄을 주고 본다.
// 잡기와 풀기의 흐름은 ps 를 가짜로 둔다(lib/proc.ts 의 withRun). 이 프로세스의 PID 만 ps 가 답한다.
import assert from "node:assert/strict"
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { test } from "node:test"
import type { TestContext } from "node:test"
import { withRun } from "../proc.ts"
import type { RunResult } from "../proc.ts"
import { acquireQueueLock, ownsQueueLock, queueLockLive, releaseQueueLock } from "./queue-lock.ts"

// ps 가 내는 이 프로세스의 시작 시각과 명령줄. 큐가 아닌 테스트 명령줄이다
const SELF = "Mon Dec 15 10:00:00 2026 node --test queue-lock.spec.ts"
const QUEUE = "Mon Dec 15 09:00:00 2026 node merge_queue.ts --repo /r 9"

function fakePs(argv: string[]): RunResult {
  const pid = Number(argv[argv.indexOf("-p") + 1])
  if (pid === process.pid) return { code: 0, stdout: `${SELF}\n`, stderr: "", timedOut: false }
  return { code: 1, stdout: "", stderr: "", timedOut: false }
}

const withPs = <T>(action: () => T): T => withRun(fakePs, action)

function lockFile(t: TestContext): string {
  const dir = mkdtempSync(join(tmpdir(), "queue-lock-"))
  t.after(() => rmSync(dir, { recursive: true, force: true }))
  return join(dir, "queue.lock")
}

// PID 별 시작 시각과 명령줄. 표에 없는 PID 는 죽은 프로세스다
const identities = (table: Record<number, string>) => (pid: number) => table[pid] ?? null

const noAge = () => {
  throw new Error("내용이 있는 잠금은 파일 나이를 보지 않는다")
}

test("살아 있는 같은 프로세스의 잠금은 거절하고 소유자만 푼다", (t) => {
  const file = lockFile(t)
  withPs(() => {
    const token = acquireQueueLock(file)!
    assert.ok(token)
    assert.equal(acquireQueueLock(file), null)
    releaseQueueLock(file, "다른 소유자")
    assert.ok(ownsQueueLock(file, token))
    releaseQueueLock(file, token)
    assert.equal(existsSync(file), false)
  })
})

test("기록한 시작 시각과 명령줄이 지금 그 PID 와 같으면 살아 있는 잠금이다", () => {
  const seen = JSON.stringify({ pid: 41, identity: QUEUE })
  assert.equal(queueLockLive(seen, noAge, identities({ 41: QUEUE })), true)
})

test("죽은 프로세스의 잠금은 살아 있지 않아 회수 대상이다", () => {
  const seen = JSON.stringify({ pid: 41, identity: QUEUE })
  assert.equal(queueLockLive(seen, noAge, identities({})), false)
})

test("PID 가 살아 있어도 시작 시각이나 명령줄이 다르면 회수 대상이다", () => {
  const seen = JSON.stringify({ pid: 41, identity: "과거 프로세스의 시작 시각과 명령줄" })
  assert.equal(queueLockLive(seen, noAge, identities({ 41: QUEUE })), false)
})

test("PID 만 든 옛 잠금은 그 PID 가 머지 큐 명령일 때만 살아 있다", () => {
  assert.equal(queueLockLive("41", noAge, identities({ 41: QUEUE })), true)
  assert.equal(queueLockLive("41", noAge, identities({ 41: SELF })), false)
  assert.equal(queueLockLive("41", noAge, identities({})), false)
})

test("내용이 빈 잠금은 만든 지 1초 안이면 쓰는 중으로 보고, 지났거나 읽지 못하면 회수 대상이다", () => {
  const none = identities({})
  assert.equal(
    queueLockLive("", () => 200, none),
    true,
  )
  assert.equal(
    queueLockLive("  \n", () => 999, none),
    true,
  )
  assert.equal(
    queueLockLive("", () => 1000, none),
    false,
  )
  assert.equal(
    queueLockLive("", () => null, none),
    false,
  )
})

test("다른 시간대의 셸이 적은 옛 잠금도 같은 큐가 살아 있으면 산 것이다", () => {
  const now = "Mon Dec 14 00:00:00 2026 node merge_queue.ts 1"
  const seen = JSON.stringify({ pid: 41, identity: now.replace("00:00:00", "09:00:00") })
  assert.equal(
    queueLockLive(seen, noAge, () => now),
    true,
  )
})

test("JSON 이 아니거나 pid 와 identity 칸이 어긋난 잠금은 회수 대상이다", () => {
  const live = identities({ 41: QUEUE })
  assert.equal(queueLockLive("{깨진", noAge, live), false)
  assert.equal(queueLockLive(JSON.stringify({ pid: 0, identity: QUEUE }), noAge, live), false)
  assert.equal(queueLockLive(JSON.stringify({ pid: 41 }), noAge, live), false)
})

test("회수 대상인 잠금은 다음 큐가 빼앗아 자기 PID 로 쓴다", (t) => {
  const file = lockFile(t)
  writeFileSync(file, JSON.stringify({ pid: process.pid, identity: "과거 프로세스의 시작 시각과 명령줄" }))
  withPs(() => {
    const token = acquireQueueLock(file)!
    assert.ok(token)
    assert.ok(ownsQueueLock(file, token))
    assert.equal(JSON.parse(readFileSync(file, "utf8")).pid, process.pid)
    releaseQueueLock(file, token)
  })
})

test("PID 만 든 옛 잠금도 다른 명령이 쓰는 PID 면 회수한다", (t) => {
  const file = lockFile(t)
  writeFileSync(file, String(process.pid))
  withPs(() => {
    const token = acquireQueueLock(file)!
    assert.ok(token)
    releaseQueueLock(file, token)
  })
})
