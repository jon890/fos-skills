import assert from "node:assert/strict"
import { test } from "../../../tests/helpers/command-test.ts"
import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs"
import { join } from "node:path"
import { tempDir } from "../../../../../modules/testkit/temp.ts"
import { fakeCommandRules } from "../../../tests/fixtures/fake-bin.ts"
import { registerRun } from "./loop.ts"
import { splitNext } from "../help/next.ts"
import { notifyRun, setNoticeOwner } from "./run-notice.ts"
import { migrateLegacyNotices } from "../../cleanup/legacy-notices.ts"

const ok = JSON.stringify({ ok: true, result: { message: { id: "m" } } })
test("STEP-READY 는 제목과 본문을 나누고 같은 Run 의 다른 저장소 알림은 억제하지 않는다", (t) => {
  const saved = { ...process.env }
  t.after(() => {
    for (const key of Object.keys(process.env)) if (!(key in saved)) delete process.env[key]
    Object.assign(process.env, saved)
    setNoticeOwner(null)
  })
  const dir = tempDir("step-ready-notice-", t)
  process.env.ORCH_MACHINE_DIR = join(dir, "machine")
  const bin = fakeCommandRules(dir, "orca", [{ stdout: ok }])
  process.env.ORCA = bin.path
  const body = "a auto 2. [auto] 다음",
    subject = "STEP-READY a auto 2. [auto] 다음"
  setNoticeOwner("/repo/a")
  assert.equal(notifyRun("R", "STEP-READY", body, null, { subject, repo: "/repo/a" }).ok, true)
  setNoticeOwner("/repo/b")
  assert.equal(notifyRun("R", "STEP-READY", body, null, { subject, repo: "/repo/b" }).ok, true)
  assert.equal(bin.calls().length, 2)
  const args = bin.calls()[1].argv,
    flag = (name: string) => args[args.indexOf(name) + 1]
  assert.equal(flag("--subject"), subject)
  assert.equal(splitNext(flag("--body")).head, body)
  assert.match(String(splitNext(flag("--body")).action), /orch board auto-check a/)
  assert.deepEqual(JSON.parse(flag("--payload")), { source: "orch-loop", kind: "STEP-READY", pr: null, repo: "/repo/b" })
})
test("Run 메시지와 환경을 유지하고 consumer_fenced 만 발신자 없이 재시도한다", (t) => {
  const saved = { ...process.env }
  t.after(() => {
    for (const key of Object.keys(process.env)) if (!(key in saved)) delete process.env[key]
    Object.assign(process.env, saved)
  })
  const dir = tempDir("run-notice-", t)
  const bin = fakeCommandRules(dir, "orca", [{ args: ["--from"], stdout: JSON.stringify({ ok: false, error: { code: "consumer_fenced" } }), code: 1 }, { stdout: ok }], {
    recordEnv: ["ORCA_TERMINAL_HANDLE"],
  })
  process.env.ORCA = bin.path
  process.env.ORCA_TERMINAL_HANDLE = "term_caller"
  assert.deepEqual(notifyRun("R", "CI-FAILED", "test failed", 3), { ok: true, id: "m" })
  const sends = () => bin.calls().filter((call) => call.argv[0] === "orchestration" && call.argv[1] === "send")
  assert.equal(sends().length, 2)
  const [first, retry] = sends()
  assert.ok(first.argv.includes("run:R"))
  assert.ok(first.argv.includes("--from"))
  assert.ok(!retry.argv.includes("--from"))
  assert.equal(retry.env.ORCA_TERMINAL_HANDLE, "term_caller")
  assert.deepEqual(JSON.parse(first.argv[first.argv.indexOf("--payload") + 1]), { source: "orch-loop", kind: "CI-FAILED", pr: 3 })
  bin.setRules([{ code: 1, stderr: "offline" }])
  assert.equal(notifyRun("B", "ERROR", "offline").ok, false)
  assert.equal(sends().length, 3)
})

test("옛 알림은 DIGEST 에 쌓은 뒤 cursor 와 함께 휴지통으로 옮기고 바로 보내지 않는다", (t) => {
  const dir = tempDir("legacy-notice-", t)
  const saved = { ...process.env }
  t.after(() => {
    for (const key of Object.keys(process.env)) if (!(key in saved)) delete process.env[key]
    Object.assign(process.env, saved)
  })
  process.env.ORCH_DIR = join(dir, "orch")
  process.env.GIT_CEILING_DIRECTORIES = dir
  const state = join(dir, "orch", "state")
  const events = join(state, "loop-events")
  mkdirSync(events, { recursive: true })
  mkdirSync(join(state, "wait"))
  const file = join(events, "R.jsonl")
  const cursor = join(events, "R.cursor")
  writeFileSync(file, [1, 2].map((seq) => JSON.stringify({ seq, kind: "OLD", text: `row ${seq}` })).join("\n"))
  writeFileSync(cursor, "1")
  const bin = fakeCommandRules(dir, "orca", [{ code: 1, stderr: "offline" }])
  process.env.ORCA = bin.path
  registerRun(dir, "R", null)
  const trash = join(dir, "trash")
  migrateLegacyNotices(dir, trash, true, () => {})
  assert.equal(existsSync(file), false)
  assert.equal(existsSync(cursor), false)
  assert.equal(existsSync(join(state, "wait")), false)
  assert.equal(bin.calls().filter((call) => call.argv.includes("send")).length, 0)
  const queued = JSON.parse(readFileSync(join(state, "notice-digest", "R.json"), "utf8")).items
  assert.deepEqual(
    queued.map((item: any) => [item.kind, item.text]),
    [["LEGACY-NOTICE", "OLD row 2"]],
  )
})

test("실제 Run 을 알 수 없는 옛 파일과 Run 없는 단일 파일은 보내거나 버리지 않는다", (t) => {
  const dir = tempDir("legacy-unknown-", t),
    saved = { ...process.env }
  t.after(() => {
    for (const k of Object.keys(process.env)) if (!(k in saved)) delete process.env[k]
    Object.assign(process.env, saved)
  })
  process.env.ORCH_DIR = join(dir, "orch")
  process.env.GIT_CEILING_DIRECTORIES = dir
  const state = join(dir, "orch", "state")
  mkdirSync(join(state, "loop-events"), { recursive: true })
  const file = join(state, "loop-events", "run_special_name.jsonl"),
    single = join(state, "loop-events.jsonl")
  const row = JSON.stringify({ seq: 1, kind: "OLD", text: "unread" })
  writeFileSync(file, row)
  writeFileSync(single, row)
  const bin = fakeCommandRules(dir, "orca", [{ stdout: ok }])
  process.env.ORCA = bin.path
  migrateLegacyNotices(dir, join(dir, "trash"), true, () => {})
  assert.equal(existsSync(file), true)
  assert.equal(existsSync(single), true)
  assert.equal(bin.calls().length, 0)
})
