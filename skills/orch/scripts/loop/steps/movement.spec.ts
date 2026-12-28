// 움직임 확인의 재촉이 갔는지 모르는 때(orch worker send 의 종료 코드 4 와 5 의 일부)를 본다. 나머지 움직임 확인은 loop/orch-loop-stall.spec.ts 가 본다.
// 틱은 이 프로세스에서 돌고(tests/helpers/loop-tick.ts) git, orca, GitHub 는 메모리 가짜가 답한다.

import assert from "node:assert/strict"
import { mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, utimesSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { dirname, join } from "node:path"
import { test } from "node:test"
import type { TestContext } from "node:test"
import { MemoryGit } from "../../../../../modules/testkit/git-memory.ts"
import { writeMemorySpec } from "../../../tests/fixtures/github-spec.ts"
import { lastJson, memoryLoopRepo, tickCall } from "../../../tests/helpers/loop-tick.ts"
import { noticeHead } from "../../../tests/helpers/notice-head.ts"
import { screenLines, screenTail } from "../../core/screen.ts"
import { tailHash } from "../../lib/advance/movement.ts"
import type { RunResult } from "../../lib/proc.ts"

const MINUTE = 60_000
const SCREEN = "⏺ 검사를 다시 돌린다.\n✳ Lollygagging… (3m 0s · esc to interrupt)\n❯ "

// 45분 동안 멈춘 worker d1 이 있는 저장소. 재촉은 code 와 stdout 으로 끝난다
function setup(t: TestContext, code: number, stdout = "") {
  const tmp = realpathSync(mkdtempSync(join(tmpdir(), "loop-movement-")))
  t.after(() => rmSync(tmp, { recursive: true, force: true }))
  const repo = join(tmp, "repo")
  const git = new MemoryGit()
  memoryLoopRepo(git, repo)
  const write = (file: string, text: string) => {
    mkdirSync(dirname(file), { recursive: true })
    writeFileSync(file, text)
  }
  const state = (...parts: string[]) => join(repo, ".orch", "state", ...parts)
  writeMemorySpec(join(tmp, "github-memory.json"), { state: { user: "me" }, lists: [{ query: {}, rows: [] }] })
  write(state("loop-runs", "A.json"), JSON.stringify({ run: "A", specs_dir: null, registered_at: "2026-01-01T00:00:00Z" }))
  const worktree = join(tmp, "wt-a")
  write(join(worktree, "a.txt"), "x")
  const old = (Date.now() - 45 * MINUTE) / 1000
  utimesSync(join(worktree, "a.txt"), old, old)
  const hash = tailHash(screenTail(screenLines({ terminal: { tail: SCREEN.split("\n") } })))
  write(state("movement.json"), JSON.stringify({ screens: { d1: { hash, changedAt: Date.now() - 40 * MINUTE } } }))
  const env: NodeJS.ProcessEnv = {
    ...process.env,
    ORCA: join(tmp, "orca"),
    GITHUB_MEMORY: join(tmp, "github-memory.json"),
    GITHUB_MEMORY_CALLS: join(tmp, "github-calls.jsonl"),
    CLEANUP_SWEEP: join(tmp, "sweep.ts"),
    BOARD_SYNC: join(tmp, "board-sync.ts"),
    ORCH_MACHINE_DIR: join(tmp, "machine"),
  }
  delete env.ORCH_DIR
  delete env.NODE_OPTIONS
  const nudges: string[] = []
  const idle: string[] = []
  const reply = (result: unknown): RunResult => ({ code: 0, stdout: `${JSON.stringify({ ok: true, result })}\n`, stderr: "", timedOut: false })
  const orca = (args: string[]): RunResult => {
    if (args[1] === "send" && args.includes("--payload")) {
      const { kind } = JSON.parse(args[args.indexOf("--payload") + 1]) as { kind: string }
      if (kind === "WORKER-IDLE") idle.push(noticeHead(args[args.indexOf("--body") + 1]).replace(/ \d+분 /, " N분 "))
    }
    if (args[1] === "send") return reply({ message: { id: "notice" } })
    if (args[1] === "worker-list")
      return reply({ workers: [{ taskId: "t1", dispatchId: "d1", dispatchStatus: "running", agentTerminalHandle: "tA", resource: { worktreeId: `r::${worktree}` } }], page: {} })
    if (args[1] === "worker-show") return reply({ dispatch: { id: "d1", status: "running", runId: "A" }, worker: { agentTerminalHandle: "tA" } })
    if (args[1] === "check" || args[1] === "inbox") return reply({ messages: [] })
    if (args[0] === "terminal" && args[1] === "read") return reply({ terminal: { tail: SCREEN.split("\n") } })
    return reply({})
  }
  const workerSend = (args: string[]): RunResult => {
    nudges.push(args[args.indexOf("--dispatch") + 1])
    return { code, stdout, stderr: "", timedOut: false }
  }
  const tick = async () => {
    const done = await tickCall(git, ["--repo", repo, "--tick", "--tick-number", "1"], { env, cwd: tmp, orca, workerSend })
    assert.equal(done.code, 0, done.stdout + done.stderr)
    const { errors, stalls } = lastJson(done)
    write(state("loop.json"), JSON.stringify({ pid: 999999, errors, stalls }))
    return done.stdout
  }
  const record = () => (JSON.parse(readFileSync(state("movement.json"), "utf8")) as { workers: Record<string, { nudged: boolean }> }).workers.d1
  return { tick, nudges, idle, record, repo, state, write }
}

for (const [name, code, stdout] of [
  ["4", 4, ""],
  ["영수증에 메시지 id 가 없는 5", 5, "FAIL 새 메시지 id 를 받지 못해 끝난 d1 에 갔는지 모른다. worker 화면을 확인한 뒤 필요할 때만 다시 보낸다\n"],
  ["응답을 읽지 못한 5", 5, "FAIL orca orchestration send 실패: error: socket hang up\n"],
] as const)
  test(`재촉이 갔는지 모르면(${name}) 다시 재촉하지 않고, 그대로 멈춰 있으면 WORKER-IDLE 을 알린다`, async (t) => {
    const { tick, nudges, idle, record } = setup(t, code, stdout)
    await tick()
    assert.equal(record().nudged, true)
    await tick()
    await tick()
    assert.deepEqual(nudges, ["d1"])
    assert.deepEqual(idle, ["d1 idle N분 wt-a tA"])
  })

test("재촉이 Codex 주간 상한으로 거절되면 오류로 되풀이하지 않고, 그대로 멈춰 있으면 WORKER-IDLE 을 알린다", async (t) => {
  const { tick, nudges, idle, record } = setup(t, 6, "FAIL d1 는 Codex worker 이고 Codex 주간 사용량 88% 가 설정 상한 70% 에 이르렀다\n")
  assert.match(await tick(), /WORKER-NUDGE-SKIP d1/)
  assert.equal(record().nudged, true)
  await tick()
  await tick()
  assert.deepEqual(nudges, ["d1"])
  assert.deepEqual(idle, ["d1 idle N분 wt-a tA"])
})

test("재촉을 보내지 못하면(거절된 5) 기록을 되돌려 다음 틱에 다시 재촉한다", async (t) => {
  const { tick, nudges, idle } = setup(t, 5, "FAIL orca orchestration send 실패: runtime_unavailable: offline\n")
  await tick()
  await tick()
  assert.deepEqual(nudges, ["d1", "d1"])
  assert.deepEqual(idle, [])
})

test("클라우드 기록을 읽지 못하면 멈춤 알림을 보류하고 조회가 되면 이어 간다", async (t) => {
  const { tick, repo, state, write } = setup(t, 0)
  const path = state("movement.json")
  const previous = JSON.parse(readFileSync(path, "utf8"))
  write(path, JSON.stringify({ ...previous, stages: { local: { step: "1. 구현", since: Date.now() - 45 * MINUTE, fired: false } } }))
  const items = ["local", "cloud-or-new"].map((id) => ({ id, status: "doing", worktree: id, details: [{ text: "1. 구현", done: false }] }))
  write(join(repo, ".orch", "board.json"), JSON.stringify({ items }))
  write(state("cloud-sessions.json"), "[{")
  for (let i = 0; i < 2; i++) {
    assert.doesNotMatch(await tick(), /STAGE-STALLED/)
    const stages = JSON.parse(readFileSync(path, "utf8")).stages
    assert.deepEqual(Object.keys(stages), ["local"])
    assert.equal(stages.local.fired, false)
  }
  write(state("cloud-sessions.json"), "[]")
  const recovered = await tick()
  assert.match(recovered, /STAGE-STALLED local /)
  assert.doesNotMatch(recovered, /STAGE-STALLED cloud-or-new /)
})
