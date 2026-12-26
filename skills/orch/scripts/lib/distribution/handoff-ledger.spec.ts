// 넘김 장부(lib/distribution/handoff-ledger.ts)의 잠금 회수 판정을 본다. 프로세스를 띄우지 않고 ps 는 가짜가 답한다.
import assert from "node:assert/strict"
import { existsSync, mkdirSync, mkdtempSync, rmSync, utimesSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { test } from "node:test"
import type { TestContext } from "node:test"
import { withRun } from "../proc.ts"
import { dropReservation, editLedger, endByHandoff, ledgerDir, readLedger, recordSend } from "./handoff-ledger.ts"
import type { LedgerRow } from "./handoff-ledger.schema.ts"

// 비어 있는 머신 폴더를 쓴다. 돌려주는 값은 장부 잠금의 경로다
function machine(t: TestContext): string {
  const before = process.env.ORCH_MACHINE_DIR
  const dir = mkdtempSync(join(tmpdir(), "handoff-ledger-"))
  process.env.ORCH_MACHINE_DIR = dir
  t.after(() => {
    if (before === undefined) delete process.env.ORCH_MACHINE_DIR
    else process.env.ORCH_MACHINE_DIR = before
    rmSync(dir, { recursive: true, force: true })
  })
  mkdirSync(ledgerDir(), { recursive: true })
  return join(ledgerDir(), "lock")
}

// ps 를 부를 때마다 그 pid 를 넘긴다. 명령줄은 부모만 orch-loop.ts 다
const withPs = <T>(asked: (pid: number) => void, action: () => T): T =>
  withRun((argv) => {
    const pid = Number(argv[argv.indexOf("-p") + 1])
    asked(pid)
    return { code: 0, stdout: `Mon Dec 14 00:00:00 2026 node ${pid === process.ppid ? "orch-loop.ts" : "self.ts"}\n`, stderr: "", timedOut: false }
  }, action)

// 다른 프로세스(부모)가 쥔 오래된 잠금을 심고 장부를 고친다. 쥔 쪽을 두 번째로 확인할 때 그쪽이 잠금을 놓는다.
// 돌려주는 값은 쥔 쪽을 확인한 횟수다. 산 잠금이면 기다렸다 다시 확인해 2, 죽은 잠금이면 바로 회수해 1 이다
function checks(t: TestContext, saved: string): number {
  const lock = machine(t)
  writeFileSync(lock, JSON.stringify({ pid: process.ppid, identity: saved, token: "other" }))
  utimesSync(lock, new Date(0), new Date(0))
  let asked = 0
  withPs(
    (pid) => {
      if (pid === process.ppid && ++asked === 2) rmSync(lock)
    },
    () => editLedger(() => {}),
  )
  assert.equal(existsSync(lock), false)
  return asked
}

test("다른 시간대의 셸이 적은 잠금도 쥔 프로세스가 살아 있으면 회수하지 않고 기다린다", (t) => {
  assert.equal(checks(t, "Mon Dec 14 09:00:00 2026 node orch-loop.ts"), 2)
})

test("쥔 pid 를 다른 프로세스가 받았으면 잠금을 바로 회수한다", (t) => {
  assert.equal(checks(t, "Mon Dec 14 09:00:00 2026 node other.ts"), 1)
})

test("방금 만든 잠금은 쥔 프로세스가 죽은 것으로 보여도 회수하지 않고 풀릴 때까지 기다린다", (t) => {
  const lock = machine(t)
  writeFileSync(lock, JSON.stringify({ pid: process.ppid, identity: "Mon Dec 14 09:00:00 2026 node other.ts", token: "other" }))
  const asked: number[] = []
  const seen: boolean[] = []
  withPs(
    (pid) => {
      asked.push(pid)
      seen.push(existsSync(lock))
      if (asked.length === 2) rmSync(lock)
    },
    () => editLedger(() => {}),
  )
  // 잡으려 할 때마다 이 프로세스의 정보만 읽는다
  assert.deepEqual(
    [asked, seen],
    [
      [process.pid, process.pid],
      [true, true],
    ],
  )
})

test("오래된 잠금의 내용이 깨졌거나 쥔 프로세스를 알 수 없으면 회수한다", (t) => {
  const lock = machine(t)
  const own = "Mon Dec 14 00:00:00 2026 node self.ts"
  for (const text of ["", "{", "null", "{}", JSON.stringify({ pid: 0, identity: own }), JSON.stringify({ identity: own }), JSON.stringify({ pid: process.ppid })]) {
    writeFileSync(lock, text)
    utimesSync(lock, new Date(0), new Date(0))
    let asked = 0
    withPs(
      () => {
        // 회수하지 않고 기다리는 구현이면 여기서 놓아 끝낸다
        if (++asked === 2) rmSync(lock, { force: true })
      },
      () => editLedger(() => {}),
    )
    assert.equal(asked, 1, `한 번에 회수한다: ${text}`)
  }
})

test("다른 프로세스가 30초 넘게 쥐고 있으면 장부를 고치지 않고 던진다", (t) => {
  const lock = machine(t)
  writeFileSync(lock, JSON.stringify({ pid: process.ppid, identity: "Mon Dec 14 00:00:00 2026 node orch-loop.ts", token: "other" }))
  utimesSync(lock, new Date(0), new Date(0))
  const start = Date.now()
  let asked = 0
  let edited = false
  t.mock.method(Date, "now", () => (asked < 2 ? start : start + 31_000))
  assert.throws(
    () =>
      withPs(
        (pid) => {
          // 기한이 없는 구현이면 여기서 놓아 끝낸다
          if (pid === process.ppid && ++asked === 4) rmSync(lock)
        },
        () => editLedger(() => void (edited = true)),
      ),
    /30초 안에 잡지 못했다/,
  )
  assert.deepEqual([edited, existsSync(lock)], [false, true], "남의 잠금은 그대로 둔다")
})

test("고치는 사이 잠금을 잃으면 그 결과를 버리고 다른 실행이 쓴 장부에서 다시 고친다", (t) => {
  const lock = machine(t)
  const row = { instance: "env-b", repo: "/repo", item: "feat-a", recordedAt: "2026-12-14T00:00:00.000Z" }
  let runs = 0
  withPs(
    () => {},
    () => {
      editLedger((ledger) => {
        if (++runs === 1) {
          rmSync(lock)
          editLedger((other) => void other.rows.push({ ...row, repo: "/other" }))
        }
        ledger.rows.push(row)
      })
      assert.deepEqual([runs, readLedger().rows.map((r) => r.repo)], [2, ["/other", "/repo"]])
    },
  )
})

test("장부 번호는 처음 쓸 때 한 번 정하고, 바꾼 것이 없으면 쓰지 않는다", (t) => {
  machine(t)
  withPs(
    () => {},
    () => {
      editLedger(() => {})
      assert.equal(existsSync(join(ledgerDir(), "ledger.json")), false)
      const ids = [1, 2].map((n) => {
        editLedger((ledger) => void ledger.rows.push({ instance: "env-b", repo: "/repo", item: `feat-${n}`, recordedAt: "2026-12-14T00:00:00.000Z" }))
        return readLedger().id
      })
      assert.ok(ids[0])
      assert.equal(ids[1], ids[0], "번호가 바뀌면 저장소마다 장부를 잃은 것으로 보고 끝난 기능을 다시 넣는다")
    },
  )
})

test("끝난 줄은 늦게 끝난 50개만 남기고 끝나지 않은 줄은 모두 남긴다", (t) => {
  machine(t)
  const row = { instance: "env-b", repo: "/repo", recordedAt: "2026-12-14T00:00:00.000Z" }
  const ended = Array.from({ length: 52 }, (_, n) => ({ ...row, item: `ended-${n}`, endedAt: `2026-12-15T00:00:${n + 1 > 9 ? n + 1 : `0${n + 1}`}.000Z`, endReason: "returned" as const }))
  const open = [1, 2].map((n) => ({ ...row, item: `open-${n}` }))
  withPs(
    () => {},
    () => {
      editLedger((ledger) => void (ledger.rows = [...open, ...ended.toReversed()]))
      assert.deepEqual(readLedger().rows, [...open, ...ended.slice(2).toReversed()])
    },
  )
})

test("실패한 예약을 지울 때 같은 저장소의 같은 항목이고 넘기지도 끝나지도 않은 줄만 지운다", (t) => {
  machine(t)
  const recordedAt = "2026-12-14T00:00:00.000Z"
  const row = { instance: "env-b", repo: "/repo", item: "feat-a", recordedAt }
  const others = [
    { ...row, repo: "/other" },
    { ...row, item: "feat-b" },
    { ...row, handoff: "ho-1" },
    { ...row, endedAt: recordedAt, endReason: "returned" as const },
  ]
  withPs(
    () => {},
    () => {
      editLedger((ledger) => void (ledger.rows = [...others, row]))
      // 지울 줄이 없는 두 번째에는 아무것도 지우지 않는다
      for (let i = 0; i < 2; i++) {
        dropReservation("/repo", "feat-a")
        assert.deepEqual(readLedger().rows, others)
      }
    },
  )
})

test("보낸 인계는 같은 번호의 줄이나 같은 항목의 예약을 채우고, 이미 끝난 인계는 다시 적지 않는다", (t) => {
  machine(t)
  const recordedAt = "2026-12-14T00:00:00.000Z"
  const ended = { instance: "env-b", repo: "/repo", item: "feat-a", handoff: "ho-1", recordedAt, endedAt: recordedAt, endReason: "returned" as const }
  const sent = { instance: "env-c", repo: "/repo", item: "feat-a", issue: "issue-7", recordedAt }
  const rows = (before: LedgerRow[], handoff: string) => {
    editLedger((ledger) => void (ledger.rows = before))
    recordSend({ ...sent, handoff })
    return readLedger().rows
  }
  withPs(
    () => {},
    () => {
      assert.deepEqual(rows([ended], "ho-1"), [ended])
      assert.deepEqual(rows([ended], "ho-2"), [ended, { ...sent, handoff: "ho-2" }])
      const reserved = { instance: "env-b", repo: "/repo", item: "feat-a", recordedAt }
      assert.deepEqual(rows([ended, reserved], "ho-2"), [ended, { ...sent, handoff: "ho-2" }], "예약을 채운다")
      const renamed = { ...reserved, item: "옛 이름", handoff: "ho-2" }
      assert.deepEqual(rows([renamed], "ho-2"), [{ ...sent, item: "옛 이름", handoff: "ho-2" }], "보드에서 항목 이름이 바뀌어도 한 인계는 한 줄이다")
    },
  )
})

test("인계 번호로 끝낼 때 그 번호의 끝나지 않은 줄만 끝낸다", (t) => {
  machine(t)
  const recordedAt = "2026-12-14T00:00:00.000Z"
  const row = { instance: "env-b", repo: "/repo", item: "feat-a", recordedAt }
  const ended = { ...row, handoff: "ho-1", endedAt: recordedAt, endReason: "returned" as const }
  const next = { ...row, handoff: "ho-2" }
  const last = { ...row, item: "feat-b", handoff: "ho-3" }
  const at = new Date("2026-12-15T00:00:00.000Z")
  withPs(
    () => {},
    () => {
      editLedger((ledger) => void (ledger.rows = [ended, next, last]))
      endByHandoff("ho-1", "issue-closed", at)
      assert.deepEqual(readLedger().rows, [ended, next, last], "끝난 줄의 시각과 이유를 바꾸지 않는다")
      endByHandoff("ho-3", "issue-closed", at)
      assert.deepEqual(readLedger().rows, [ended, next, { ...last, endedAt: at.toISOString(), endReason: "issue-closed" }])
    },
  )
})
