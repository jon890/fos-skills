// 자리 보유 확인(steps/heavy-slot.ts)을 임시 머신 폴더와 가짜 orca, 가짜 git 으로 본다. 자식 프로세스를 띄우지 않는다.
import assert from "node:assert/strict"
import { mkdirSync, realpathSync, rmSync, writeFileSync } from "node:fs"
import { join } from "node:path"
import { test } from "node:test"
import { tempDir } from "../../../../../modules/testkit/temp.ts"
import { fakeOrca } from "../../../tests/helpers/loop-inproc.ts"
import { withRun, type Runner } from "../../lib/proc.ts"
import { withPidTable } from "../../lib/process.ts"
import type { StepContext, StepState } from "./context.ts"
import { checkHeavySlot } from "./heavy-slot.ts"

test("워크트리 목록을 한 틱 읽지 못해도 계속 쥐고 있는 자리를 다시 알리지 않는다", async (t) => {
  const root = realpathSync(tempDir("heavy-slot-step-", t))
  const repo = join(root, "repo")
  const slots = join(root, "machine", "heavy-slot")
  mkdirSync(repo)
  mkdirSync(slots, { recursive: true })
  const saved = { ...process.env }
  t.after(() => {
    for (const key of Object.keys(process.env)) if (!(key in saved)) delete process.env[key]
    Object.assign(process.env, saved)
  })
  Object.assign(process.env, { ORCH_DIR: join(repo, ".orch"), ORCH_MACHINE_DIR: join(root, "machine"), ORCA: "orca" })
  delete process.env.HEAVY_SLOT_DIR
  writeFileSync(join(slots, `${process.pid}.json`), JSON.stringify({ held: true, held_at: Date.now() - 45 * 60_000, command: "pnpm test:all", worktree: repo }))
  const orca = fakeOrca()
  let listed = true
  const git: Runner = (argv) =>
    argv.includes("worktree") && listed
      ? { code: 0, stdout: `worktree ${repo}\nbranch refs/heads/main\n`, stderr: "", timedOut: false }
      : { code: 128, stdout: "", stderr: "fatal: 잠깐 읽지 못함", timedOut: false }
  // 부모가 틱의 errors 를 loop.json 에 합쳐 다음 틱에 주는 것을 그대로 따른다
  let previous: Record<string, unknown> = {}
  const tick = async () => {
    const { errors } = await withRun(orca.runner(git), () => checkHeavySlot({ repo, primary: "r", previous } as unknown as StepContext, {} as StepState))
    previous = { ...previous, ...errors }
  }
  const held = () => orca.sent().filter((one) => one.kind === "HEAVY-SLOT-HELD").length
  await tick()
  assert.equal(held(), 1)
  listed = false
  await tick()
  listed = true
  await tick()
  assert.equal(held(), 1)
})

test("메모리를 오래 기다린 검사는 자기 저장소의 주 Run 에 한 번만 알리고, 주 Run 이 바뀌거나 등록이 잠깐 빠져도 다시 알리지 않는다", async (t) => {
  const root = realpathSync(tempDir("heavy-memory-step-", t))
  const repo = join(root, "repo")
  const slots = join(root, "machine", "heavy-slot")
  mkdirSync(repo)
  mkdirSync(slots, { recursive: true })
  const saved = { ...process.env }
  t.after(() => {
    for (const key of Object.keys(process.env)) if (!(key in saved)) delete process.env[key]
    Object.assign(process.env, saved)
  })
  Object.assign(process.env, { ORCH_DIR: join(repo, ".orch"), ORCH_MACHINE_DIR: join(root, "machine"), ORCA: "orca" })
  delete process.env.HEAVY_SLOT_DIR
  const alert = { command: "./gradlew test", need: "4GB 와 여유 1GB", left: "3.9GB" }
  const put = (pid: number, worktree: string, extra: Record<string, unknown> = {}) => writeFileSync(join(slots, `${pid}.json`), JSON.stringify({ pid, ticket: 7, held: false, worktree, ...extra }))
  const orca = fakeOrca()
  const git: Runner = () => ({ code: 0, stdout: `worktree ${repo}\nbranch refs/heads/main\n`, stderr: "", timedOut: false })
  let previous: Record<string, unknown> = {}
  const tick = async (primary = "r") => {
    const { errors } = await withRun(orca.runner(git), () => checkHeavySlot({ repo, primary, previous } as unknown as StepContext, {} as StepState))
    previous = { ...previous, ...errors }
  }
  const sent = () => orca.sent().filter((one) => one.kind === "HEAVY-MEMORY-WAIT")
  put(process.pid, repo)
  put(process.ppid, join(root, "other"), { mem_alert: alert })
  await tick()
  assert.equal(sent().length, 0, "표시가 없거나 다른 저장소의 검사는 알리지 않는다")
  put(process.pid, repo, { mem_alert: alert })
  await tick()
  assert.equal(sent().length, 1)
  assert.match(JSON.stringify(sent()[0]), /gradlew test.*4GB 와 여유 1GB.*3\.9GB/)
  await tick("other-run")
  rmSync(join(slots, `${process.pid}.json`))
  await tick()
  put(process.pid, repo, { mem_alert: alert })
  await tick()
  assert.equal(sent().length, 1)
})

test("한 틱에 ps 를 한 번만 띄워 끝난 검사를 가리고, 이미 알린 메모리 대기만 남으면 띄우지 않는다", async (t) => {
  const root = realpathSync(tempDir("heavy-alive-step-", t))
  const repo = join(root, "repo")
  const slots = join(root, "machine", "heavy-slot")
  mkdirSync(repo)
  mkdirSync(slots, { recursive: true })
  const saved = { ...process.env }
  t.after(() => {
    for (const key of Object.keys(process.env)) if (!(key in saved)) delete process.env[key]
    Object.assign(process.env, saved)
  })
  Object.assign(process.env, { ORCH_DIR: join(repo, ".orch"), ORCH_MACHINE_DIR: join(root, "machine"), ORCA: "orca", ORCH_MEMORY_ROOT: root })
  delete process.env.HEAVY_SLOT_DIR
  const [liveHeld, deadHeld, liveWait, deadWait] = [900_004_301, 900_004_302, 900_004_303, 900_004_304]
  const put = (pid: number, extra: Record<string, unknown>) => writeFileSync(join(slots, `${pid}.json`), JSON.stringify({ pid, ticket: 7, held: false, worktree: repo, ...extra }))
  const held = { held: true, held_at: Date.now() - 45 * 60_000, command: "make" }
  const wait = { mem_alert: { command: "make", need: "4GB", left: "3GB" } }
  put(liveHeld, held)
  put(deadHeld, held)
  put(liveWait, wait)
  put(deadWait, wait)
  const before = "Mon Nov 30 23:59:50 2020"
  const after = "Tue Dec  1 01:00:00 2099"
  const lines = [
    `${liveHeld} ${before} node /x/bin/orch.ts slot heavy -- make`,
    `${deadHeld} ${after} vim a`,
    `${liveWait} ${before} node /x/bin/orch.ts slot heavy -- make`,
    `${deadWait} ${after} vim b`,
  ]
  let ps = 0
  const orca = fakeOrca()
  const other: Runner = (argv) => {
    if (argv.includes("-ww")) ps++
    return { code: 0, stdout: argv.includes("-ww") ? `${lines.join("\n")}\n` : `worktree ${repo}\n`, stderr: "", timedOut: false }
  }
  let previous: Record<string, unknown> = {}
  const tick = async () => {
    ps = 0
    const { errors } = await withPidTable({ signal: () => {} }, () => withRun(orca.runner(other), () => checkHeavySlot({ repo, primary: "r", previous } as unknown as StepContext, {} as StepState)))
    previous = { ...previous, ...errors }
    return ps
  }
  const told = () => orca.sent().map((one) => [one.kind, [...JSON.stringify(one).matchAll(/pid (\d+)/g)].map((m) => Number(m[1]))])
  assert.equal(await tick(), 1)
  assert.deepEqual(told(), [
    ["HEAVY-MEMORY-WAIT", [liveWait]],
    ["HEAVY-SLOT-HELD", [liveHeld]],
  ])
  for (const pid of [liveHeld, deadHeld, deadWait]) rmSync(join(slots, `${pid}.json`))
  assert.equal(await tick(), 0)
  assert.equal(told().length, 2)
})
