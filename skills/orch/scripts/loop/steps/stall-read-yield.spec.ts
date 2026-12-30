// 상태 조회가 진행 중일 때 이벤트 루프를 점유하면, 그 조회의 시간 초과가 출력보다 먼저 돌고 아직 읽지 못한 본문을 잃는다.
// 본문은 64KB 보다 큰 256KB 다. 테스트 러너는 자식을 띄우지 않는다(사용자 결정 2026-12-14).
// 그래서 여기서는 runAsyncWith 의 시간 초과가, 폴 단계에서야 도착하는 큰 본문을 점유 중에는 놓치고 점유하지 않으면 남기는지를 본다.
// 실제 파이프에서는 같은 점유가 256KB 중 파이프에 들어간 앞부분만 남긴다. 그 앞부분은 이 맥에서 65536바이트였다.

import assert from "node:assert/strict"
import { EventEmitter } from "node:events"
import { createReadStream, mkdtempSync, realpathSync, rmSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { PassThrough } from "node:stream"
import { test } from "node:test"
import type { TestContext } from "node:test"
import type { ChildProcess } from "node:child_process"
import { runAsyncWith } from "../../lib/proc.ts"
import type { Start } from "../../lib/proc.ts"

const BYTES = 256 * 1024
const TIMEOUT_MS = 30
const OCCUPY_MS = 80

function wait(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms))
}

function occupy(ms: number): void {
  Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, ms)
}

function readLarge(file: string, occupyLoop: boolean): Promise<{ length: number; timedOut: boolean; parsed: boolean }> {
  const start: Start = () => {
    const stdout = createReadStream(file)
    const stderr = new PassThrough()
    const stdin = new PassThrough()
    const child = new EventEmitter() as ChildProcess
    child.stdout = stdout
    child.stderr = stderr
    child.stdin = stdin
    child.pid = 424242
    child.exitCode = null
    child.signalCode = null
    child.kill = () => {
      stdout.destroy()
      stderr.destroy()
      setImmediate(() => {
        child.exitCode = null
        child.signalCode = "SIGTERM"
        child.emit("exit", null, "SIGTERM")
        child.emit("close", null, "SIGTERM")
      })
      return true
    }
    return child
  }
  const read = runAsyncWith(start, ["tool"], { timeoutMs: TIMEOUT_MS }, false)
  const overlapped = occupyLoop ? Promise.resolve(occupy(OCCUPY_MS)) : wait(OCCUPY_MS)
  return overlapped.then(async () => {
    const done = await read
    let parsed = false
    try {
      const body = JSON.parse(done.stdout) as { ok?: unknown; result?: { screen?: unknown } }
      parsed = body.ok === true && body.result?.screen === "a".repeat(BYTES)
    } catch {
      parsed = false
    }
    return { length: Buffer.byteLength(done.stdout), timedOut: done.timedOut, parsed }
  })
}

test("이벤트 루프를 점유한 채 시간 초과가 되면 64KB 보다 큰 응답을 잃고, 점유하지 않으면 그 응답은 남는다", async (t: TestContext) => {
  const dir = realpathSync(mkdtempSync(join(tmpdir(), "stall-yield-")))
  t.after(() => rmSync(dir, { recursive: true, force: true }))
  const file = join(dir, "body.json")
  const body = JSON.stringify({ ok: true, result: { screen: "a".repeat(BYTES) } })
  writeFileSync(file, body)
  assert.ok(Buffer.byteLength(body) > 64 * 1024)

  const blocked = await readLarge(file, true)
  assert.equal(blocked.timedOut, true, "점유 중에 시간 초과가 나지 않았다")
  assert.ok(blocked.length < Buffer.byteLength(body), `점유 중의 응답 ${blocked.length} 가 큰 본문 그대로다`)
  assert.equal(blocked.parsed, false, "시간 초과로 놓친 응답을 상태 조회로 읽으면 안 된다")

  const yielded = await readLarge(file, false)
  assert.equal(yielded.timedOut, true, "점유하지 않아도 시간 초과 시각은 유지된다")
  assert.equal(yielded.parsed, true, "점유하지 않으면 64KB 보다 큰 응답이 남는다")
})
