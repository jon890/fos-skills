import assert from "node:assert/strict"
import { mkdirSync, mkdtempSync, readdirSync, rmSync, utimesSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { fakeCommandRules, test } from "../../../tests/helpers/command-test.ts"
import { CLAIM_MS, SNAPSHOT_MS, checkLiveWorkerTerminal } from "./board-worker-terminal.ts"

const envelope = (result: unknown) => JSON.stringify({ ok: true, result })
const rows = (handles: string[], next: string | null = null) =>
  envelope({ workers: handles.map((agentTerminalHandle) => ({ agentTerminalHandle, dispatchId: agentTerminalHandle })), scope: { source: "flag" }, page: { nextCursor: next } })
const RULES = [
  { args: ["run-list"], stdout: envelope({ runs: [{ id: "a" }, { id: "b" }], nextCursor: null }) },
  { args: ["--run", "b", "--cursor", "next"], stdout: rows(["term_w"]) },
  { args: ["--run", "b"], stdout: rows(["term_x"], "next") },
  { stdout: rows([]) },
]

async function scene(action: (fake: ReturnType<typeof fakeCommandRules>, dir: string) => Promise<void>) {
  const root = mkdtempSync(join(tmpdir(), "board-worker-terminal-"))
  const old = { ORCA: process.env.ORCA, ORCH_MACHINE_DIR: process.env.ORCH_MACHINE_DIR }
  const fake = fakeCommandRules(root, "orca", RULES)
  process.env.ORCA = fake.path
  process.env.ORCH_MACHINE_DIR = join(root, "machine")
  try {
    await action(fake, join(root, "machine", "worker-terminals"))
  } finally {
    for (const [key, value] of Object.entries(old)) {
      if (value === undefined) delete process.env[key]
      else process.env[key] = value
    }
    rmSync(root, { recursive: true, force: true })
  }
}

test("한 세션이 만든 worker 터미널 목록을 5분 동안 다른 터미널도 orca 를 부르지 않고 쓴다", () =>
  scene(async (fake) => {
    const now = Date.now()
    assert.deepEqual(await checkLiveWorkerTerminal("term_c", now), { worker: false, timeout: false })
    const first = fake.calls().length
    assert.ok(first > 0)
    // 다음 페이지에만 있는 worker 도 목록에 있다
    assert.deepEqual(await checkLiveWorkerTerminal("term_w", now + SNAPSHOT_MS - 1), { worker: true, timeout: false })
    assert.equal(fake.calls().length, first)
    await checkLiveWorkerTerminal("term_c", now + SNAPSHOT_MS)
    assert.equal(fake.calls().length, first * 2)
  }))

test("다른 세션이 목록을 만드는 중이면 직전 목록으로 답하고, 만들던 세션이 죽었으면 이어서 만든다", () =>
  scene(async (fake, dir) => {
    const now = Date.now()
    await checkLiveWorkerTerminal("term_c", now)
    const calls = fake.calls().length
    const claim = join(dir, readdirSync(dir)[0].replace(".json", ".claim"))
    const later = now + SNAPSHOT_MS
    writeFileSync(claim, "1")
    utimesSync(claim, later / 1000, later / 1000)
    assert.deepEqual(await checkLiveWorkerTerminal("term_w", later), { worker: true, timeout: false })
    assert.equal(fake.calls().length, calls)
    await checkLiveWorkerTerminal("term_w", later + CLAIM_MS + 1000)
    assert.ok(fake.calls().length > calls)
    assert.deepEqual(
      readdirSync(dir).filter((name) => !name.endsWith(".json")),
      [],
    )
  }))

test("목록을 만들지 못하면 모름으로 답하고 다음 세션이 다시 만들 수 있다", () =>
  scene(async (fake, dir) => {
    fake.setRules([{ code: 1, stderr: "fail" }])
    assert.deepEqual(await checkLiveWorkerTerminal("term_w"), { worker: null, timeout: false })
    assert.deepEqual(readdirSync(dir), [])
    fake.setRules(RULES)
    assert.equal((await checkLiveWorkerTerminal("term_w")).worker, true)
  }))

test("머신 폴더에 쓰지 못하면 이 터미널만 직접 조회한다", () =>
  scene(async (_fake, dir) => {
    mkdirSync(join(dir, ".."), { recursive: true })
    writeFileSync(dir, "")
    assert.equal((await checkLiveWorkerTerminal("term_w")).worker, true)
  }))
