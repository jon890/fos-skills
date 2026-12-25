import assert from "node:assert/strict"
import { mkdtempSync, rmSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { afterEach, beforeEach, describe } from "node:test"
import { fakeCommandRules } from "../../../tests/fixtures/fake-bin.ts"
import { test } from "../../../tests/helpers/command-test.ts"
import { runCoordinators } from "./main-coordinator.ts"

let dir: string
let saved: NodeJS.ProcessEnv
beforeEach(() => {
  saved = { ...process.env }
  dir = mkdtempSync(join(tmpdir(), "main-coordinator-"))
  for (const key of ["ORCA_PANE_KEY", "ORCA_AGENT_PANE", "ORCH_LOOP_BOUND", "CLAUDE_ENV_FILE"]) delete process.env[key]
  process.env.ORCA_TERMINAL_HANDLE = "old"
})
afterEach(() => {
  for (const key of Object.keys(process.env)) if (!(key in saved)) delete process.env[key]
  Object.assign(process.env, saved)
  rmSync(dir, { recursive: true, force: true })
})

const envelope = (result: unknown) => JSON.stringify({ ok: true, result })

describe("Run 마다 코디네이터 터미널 읽기", () => {
  test("터미널을 지정해도 지금 Orca 가 받는 옵션만 써서 모든 쪽을 읽고, 그 터미널 명의로 부른다", () => {
    const fake = fakeCommandRules(
      dir,
      "orca",
      [
        { args: ["run-list", "--cursor", "next"], stdout: envelope({ runs: [{ id: "run_b", coordinator_handle: "term_b" }] }) },
        { args: ["run-list"], stdout: envelope({ runs: [{ id: "run_a", coordinator_handle: "term_a" }], nextCursor: "next" }) },
      ],
      { recordEnv: ["ORCA_TERMINAL_HANDLE"] },
    )
    process.env.ORCA = fake.path
    assert.deepEqual(
      runCoordinators(undefined, "term_a"),
      new Map([
        ["run_a", "term_a"],
        ["run_b", "term_b"],
      ]),
    )
    assert.deepEqual(
      fake.calls().map((call) => call.env.ORCA_TERMINAL_HANDLE),
      ["term_a", "term_a"],
    )
    assert.equal(process.env.ORCA_TERMINAL_HANDLE, "old")
  })

  for (const code of ["no_active_sender_terminal", "consumer_fenced"]) {
    test(`터미널을 지정한 조회가 ${code} 로 거절되면 Run 을 옮기거나 다시 보내거나 핸들을 바꾸지 않는다`, () => {
      const fake = fakeCommandRules(dir, "orca", [
        { args: ["run-list"], code: 1, stdout: JSON.stringify({ ok: false, error: { code, message: code } }) },
        { args: ["terminal", "list"], stdout: envelope({ terminals: [{ handle: "live", connected: true, worktreePath: process.cwd() }] }) },
      ])
      process.env.ORCA = fake.path
      const got = runCoordinators(undefined, "old")
      assert.ok(typeof got === "string" && got.includes(code), String(got))
      const verbs = fake.calls().map((call) => call.argv[1])
      assert.equal(verbs.filter((verb) => verb === "run-list").length, 1)
      assert.ok(!verbs.includes("run-use"), verbs.join(", "))
      assert.equal(process.env.ORCA_TERMINAL_HANDLE, "old")
    })
  }
})
