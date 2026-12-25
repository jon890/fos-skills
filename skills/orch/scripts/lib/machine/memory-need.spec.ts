// memory-need.ts 가 이미 끝난 검사의 몫을 세지 않는지 본다. 프로세스를 띄우지 않고 실제 메모리를 재지 않는다.
// 생존 확인은 가짜 프로세스 표(withPidTable), ps 는 가짜 실행기(withRun), /proc 과 cgroup 은 고정본 폴더(ORCH_MEMORY_ROOT)로 대신한다.

import assert from "node:assert/strict"
import { mkdirSync, mkdtempSync, rmSync, utimesSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { afterEach, beforeEach, describe, test } from "node:test"
import { memoryRoot } from "../../../tests/helpers/memory-root.ts"
import { withRun } from "../proc.ts"
import { withPidTable } from "../process.ts"
import { earlierShares, judgeNeed, type Share } from "./memory-need.ts"

const SELF = 900_004_100
const EARLIER = 900_004_101
const OTHER = 900_004_102
const WROTE = new Date("2026-12-01T00:00:00Z")
const BEFORE = "Mon Nov 30 23:59:50 2026"
const AFTER = "Tue Dec  1 03:00:00 2026"
const SLOT = "node /x/bin/orch.ts slot heavy -- make"

describe("앞서 자리를 잡은 검사의 몫", () => {
  let tmp: string
  let queue: string
  let saved: Record<string, string | undefined>
  // 한도 10GB 에 5GB 가 남았다. 4GB 검사는 앞 검사의 몫이 없을 때만 시작한다
  beforeEach(() => {
    tmp = mkdtempSync(join(tmpdir(), "memory-need-"))
    queue = join(tmp, "queue")
    mkdirSync(queue)
    saved = { ORCH_MEMORY_PLATFORM: process.env.ORCH_MEMORY_PLATFORM, ORCH_MEMORY_ROOT: process.env.ORCH_MEMORY_ROOT }
    Object.assign(process.env, { ORCH_MEMORY_PLATFORM: "linux", ORCH_MEMORY_ROOT: memoryRoot(join(tmp, "root"), { limitGb: 10, leftGb: 5 }).dir })
    put(SELF, 200)
  })
  afterEach(() => {
    for (const [key, value] of Object.entries(saved)) {
      if (value === undefined) delete process.env[key]
      else process.env[key] = value
    }
    rmSync(tmp, { recursive: true, force: true })
  })
  const put = (pid: number, heldAt: number) => {
    const file = join(queue, `${pid}.json`)
    writeFileSync(file, JSON.stringify({ pid, held: true, held_at: heldAt, need_gb: 4 }))
    utimesSync(file, WROTE, WROTE)
  }
  const state = (pid: number, letter: string) => {
    const dir = join(tmp, "root", "proc", String(pid))
    mkdirSync(dir, { recursive: true })
    writeFileSync(join(dir, "stat"), `${pid} (node) ${letter} 1 ${pid} ${pid} 0\n`)
  }
  // 모든 pid 가 신호 0 에 살아 있다고 답하고, ps 는 lines 를 낸다
  const read = (lines: string[]): { shares: Share[]; ok: boolean | undefined; asked: string[][] } => {
    const asked: string[][] = []
    const shares = withPidTable({ signal: () => {} }, () =>
      withRun(
        (argv) => {
          asked.push(argv)
          return { code: 0, stdout: lines.map((line) => `${line}\n`).join(""), stderr: "", timedOut: false }
        },
        () => earlierShares(queue, SELF),
      ),
    )
    return { shares, ok: judgeNeed(4, shares)?.ok, asked }
  }

  test("죽었지만 부모가 거두지 않은 좀비의 몫은 세지 않고, 자는 프로세스의 몫은 센다", () => {
    put(EARLIER, 100)
    state(EARLIER, "S")
    const asleep = read([`${EARLIER} ${BEFORE} ${SLOT}`])
    assert.deepEqual([asleep.shares, asleep.ok], [[{ pid: EARLIER, needGb: 4 }], false])
    state(EARLIER, "Z")
    const zombie = read([`${EARLIER} ${BEFORE} ${SLOT}`])
    assert.deepEqual([zombie.shares, zombie.ok], [[], true])
  })

  test("앞 검사가 죽고 다른 프로그램이 그 pid 를 다시 쓰면 몫을 세지 않고, 산 검사의 몫은 ps 한 번으로 가려 그대로 센다", () => {
    put(EARLIER, 100)
    const reused = read([`${EARLIER} ${AFTER} vim notes.md`])
    assert.deepEqual([reused.shares, reused.ok], [[], true])
    put(OTHER, 101)
    const both = read([`${EARLIER} ${AFTER} vim notes.md`, `${OTHER} ${BEFORE} ${SLOT}`])
    assert.deepEqual([both.shares, both.ok, both.asked.length], [[{ pid: OTHER, needGb: 4 }], false, 1])
  })

  test("메모리 한도가 없는 컴퓨터는 몫을 쓰지 않으므로 ps 를 부르지 않는다", () => {
    process.env.ORCH_MEMORY_PLATFORM = "darwin"
    put(EARLIER, 100)
    const mac = read([`${EARLIER} ${BEFORE} ${SLOT}`])
    assert.deepEqual([mac.shares, mac.ok, mac.asked], [[], undefined, []])
  })
})
