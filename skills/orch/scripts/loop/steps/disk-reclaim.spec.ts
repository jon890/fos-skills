import assert from "node:assert/strict"
import { mkdtempSync, rmSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { test, type TestContext } from "node:test"
import { LockTimeout, withFileLock } from "../../../../../modules/file-lock.ts"
import { advanceDiskReclaim, readDiskNotice, reclaimRunning, RECLAIM_COOLDOWN_MS, RECLAIM_TIMEOUT_MS, writeDiskNotice } from "./disk-reclaim.ts"

const NOW = 1_800_000_000_000

function setup(t: TestContext) {
  const root = mkdtempSync(join(tmpdir(), "disk-reclaim-"))
  t.after(() => rmSync(root, { recursive: true, force: true }))
  const file = join(root, "disk-notice.json")
  const started: number[] = []
  const live = new Set<number>()
  let duringLaunch: (() => void) | undefined
  const deps = {
    launch: (_file: string, _id: string, register: (pid: number) => void) => {
      duringLaunch?.()
      const pid = 42 + started.length
      started.push(pid)
      live.add(pid)
      register(pid)
    },
    alive: (pid: number) => live.has(pid),
  }
  const tick = (now = NOW) => withFileLock(file, () => advanceDiskReclaim(file, readDiskNotice(file) ?? {}, 10, now, deps), { waitMs: 0 })
  return {
    file,
    tick,
    started,
    live,
    whileLaunching: (run: () => void) => {
      duringLaunch = run
    },
  }
}

test("두 저장소의 루프가 동시에 회수를 시작하려 해도 머신 잠금 안에서 한 번만 띄운다", (t) => {
  const { tick, started, whileLaunching } = setup(t)
  whileLaunching(() => assert.throws(() => tick(), LockTimeout))
  assert.deepEqual(tick(), { kind: "pending" })
  assert.deepEqual(tick(NOW + 1000), { kind: "pending" })
  assert.deepEqual(started, [42])
})

test("회수 프로세스가 죽으면 실패를 알릴 수 있고 회수 간격이 지나면 다시 시작한다", (t) => {
  const { file, live, tick, started } = setup(t)
  tick()
  live.delete(42)
  const finished = NOW + 1000
  const status = tick(finished)
  assert.equal(status.kind, "result")
  assert.match(status.result.detail, /프로세스가 결과를 남기기 전에 종료/)
  const notice = readDiskNotice(file)!
  writeDiskNotice(file, { ...notice, sent_at: finished })
  const recent = tick(finished + RECLAIM_COOLDOWN_MS - 1)
  assert.equal(recent.kind, "result")
  assert.match(recent.result.detail, /6시간/)
  assert.deepEqual(started, [42])
  assert.deepEqual(tick(finished + RECLAIM_COOLDOWN_MS), { kind: "pending" })
  assert.deepEqual(started, [42, 43])
})

test("배경 프로세스가 시간 상한까지 응답하지 않으면 기다리기를 끝낸다", (t) => {
  const { tick, started } = setup(t)
  tick()
  const status = tick(NOW + RECLAIM_TIMEOUT_MS)
  assert.equal(status.kind, "result")
  assert.equal(status.result.outcome, "timeout")
  assert.deepEqual(started, [42])
})

test("켜진 로컬 런타임만 넘기고 원격 엔진과 꺼진 런타임은 건드리지 않는다", () => {
  const rows = [
    { label: "Colima", local: true, state: "running", reclaim: "fstrim" },
    { label: "Docker Desktop", local: true, state: "running", reclaim: "disk-size" },
    { label: "꺼진 런타임", local: true, state: "stopped", reclaim: "fstrim" },
    { label: "지원하지 않는 런타임", local: true, state: "running", reclaim: "none" },
    { label: "원격 엔진", local: false, state: "running", reclaim: "fstrim" },
  ]
  const seen: string[] = []
  const result = reclaimRunning(rows, (row) => {
    seen.push(row.label)
    return 0
  })
  assert.deepEqual(seen, ["Colima", "Docker Desktop"])
  assert.deepEqual(result, { outcome: "done", detail: "Colima 회수 완료, Docker Desktop 디스크 파일 크기 확인" })
  assert.equal(reclaimRunning(rows.slice(2), () => assert.fail("회수하면 안 된다")).outcome, "no-runtime")
})
