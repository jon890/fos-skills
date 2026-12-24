// 넘김 장부(lib/distribution/handoff-ledger.ts)의 잠금 회수 판정을 본다. 프로세스를 띄우지 않고 ps 는 가짜가 답한다.
import assert from "node:assert/strict"
import { existsSync, mkdirSync, mkdtempSync, rmSync, utimesSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { test } from "node:test"
import type { TestContext } from "node:test"
import { withRun } from "../proc.ts"
import { editLedger, ledgerDir } from "./handoff-ledger.ts"

// 다른 프로세스(부모)가 쥔 오래된 잠금을 심고 장부를 고친다. 쥔 쪽을 두 번째로 확인할 때 그쪽이 잠금을 놓는다.
// 돌려주는 값은 쥔 쪽을 확인한 횟수다. 산 잠금이면 기다렸다 다시 확인해 2, 죽은 잠금이면 바로 회수해 1 이다
function checks(t: TestContext, saved: string): number {
  const before = process.env.ORCH_MACHINE_DIR
  const dir = mkdtempSync(join(tmpdir(), "handoff-ledger-"))
  process.env.ORCH_MACHINE_DIR = dir
  t.after(() => {
    if (before === undefined) delete process.env.ORCH_MACHINE_DIR
    else process.env.ORCH_MACHINE_DIR = before
    rmSync(dir, { recursive: true, force: true })
  })
  mkdirSync(ledgerDir(), { recursive: true })
  const lock = join(ledgerDir(), "lock")
  writeFileSync(lock, JSON.stringify({ pid: process.ppid, identity: saved, token: "other" }))
  utimesSync(lock, new Date(0), new Date(0))
  let asked = 0
  withRun(
    (argv) => {
      const holder = Number(argv[argv.indexOf("-p") + 1]) === process.ppid
      if (holder && ++asked === 2) rmSync(lock)
      return { code: 0, stdout: `Mon Dec 14 00:00:00 2026 node ${holder ? "orch-loop.ts" : "self.ts"}\n`, stderr: "", timedOut: false }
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
