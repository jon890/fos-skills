// heavy-hold.ts 가 이미 끝난 검사를 산 검사로 알리지 않는지 본다. 프로세스를 띄우지 않는다.
// 생존 확인은 가짜 프로세스 표(withPidTable), ps 는 가짜 실행기(withRun), /proc 은 고정본 폴더(ORCH_MEMORY_ROOT)로 대신한다.
// 상한, 차례, 워크트리 거르기는 slot/heavy-slot.spec.ts 가 본다.

import assert from "node:assert/strict"
import { mkdirSync, utimesSync, writeFileSync } from "node:fs"
import { join } from "node:path"
import { beforeEach, describe, test, type TestContext } from "node:test"
import { tempDir } from "../../../../../modules/testkit/temp.ts"
import { withRun } from "../proc.ts"
import { withPidTable } from "../process.ts"
import { memoryAlerts, overHeld } from "./heavy-hold.ts"

const DEAD = 900_004_201
const LIVE = 900_004_202
const WROTE = new Date("2026-12-01T00:00:00Z")
const NOW = WROTE.getTime() + 3 * 3_600_000
const BEFORE = "Mon Nov 30 23:59:50 2026"
const AFTER = "Tue Dec  1 01:00:00 2026"
const SLOT = "node /x/bin/orch.ts slot heavy -- make"
const REPO = new Set(["/repo"])

describe("끝난 검사는 알리지 않는다", () => {
  let queue: string
  let proc: string
  beforeEach((t) => {
    const root = tempDir("heavy-hold-", t as TestContext)
    queue = join(root, "queue")
    proc = join(root, "proc")
    mkdirSync(queue)
    const saved = process.env.ORCH_MEMORY_ROOT
    process.env.ORCH_MEMORY_ROOT = root
    ;(t as TestContext).after(() => {
      if (saved === undefined) delete process.env.ORCH_MEMORY_ROOT
      else process.env.ORCH_MEMORY_ROOT = saved
    })
  })

  // 오래 자리를 쥐었고 메모리 대기 표시도 있는 등록이라 두 알림의 후보다
  const put = (pid: number, extra: Record<string, unknown> = {}) => {
    const file = join(queue, `${pid}.json`)
    const alert = { command: "make", need: "4GB", left: "3GB" }
    writeFileSync(file, JSON.stringify({ pid, ticket: pid, held: true, held_at: WROTE.getTime(), command: "make", worktree: "/repo", mem_alert: alert, ...extra }))
    utimesSync(file, WROTE, WROTE)
  }
  const state = (pid: number, letter: string) => {
    mkdirSync(join(proc, String(pid)), { recursive: true })
    writeFileSync(join(proc, String(pid), "stat"), `${pid} (node) ${letter} 1 ${pid} ${pid} 0\n`)
  }
  // 모든 pid 가 신호 0 에 살아 있다고 답하고, ps 는 lines 를 낸다
  const read = (find: () => { pid: number }[], lines: string[]): { pids: number[]; ps: number } => {
    let ps = 0
    const found = withPidTable({ signal: () => {} }, () =>
      withRun(() => {
        ps++
        return { code: 0, stdout: lines.map((line) => `${line}\n`).join(""), stderr: "", timedOut: false }
      }, find),
    )
    return { pids: found.map(({ pid }) => pid), ps }
  }

  for (const [name, find] of [
    ["overHeld", () => overHeld(queue, 1800, NOW, undefined, REPO)],
    ["memoryAlerts", () => memoryAlerts(queue, undefined, REPO)],
  ] as const) {
    test(`${name}: 부모가 거두지 않은 좀비는 빼고, 자는 검사는 낸다`, () => {
      put(DEAD)
      put(LIVE)
      state(DEAD, "Z")
      state(LIVE, "S")
      assert.deepEqual(read(find, [`${DEAD} ${BEFORE} ${SLOT}`, `${LIVE} ${BEFORE} ${SLOT}`]).pids, [LIVE])
    })

    test(`${name}: 다른 프로그램이 다시 받은 pid 는 빼고, 산 검사는 ps 한 번으로 가려 낸다`, () => {
      put(DEAD)
      put(LIVE)
      assert.deepEqual(read(find, [`${DEAD} ${AFTER} vim notes.md`, `${LIVE} ${BEFORE} ${SLOT}`]), { pids: [LIVE], ps: 1 })
    })

    test(`${name}: 알릴 후보가 없으면 ps 를 띄우지 않는다`, () => {
      put(LIVE, { held_at: NOW, mem_alert: undefined })
      put(DEAD, { worktree: "/other" })
      assert.deepEqual(read(find, []), { pids: [], ps: 0 })
    })
  }
})
