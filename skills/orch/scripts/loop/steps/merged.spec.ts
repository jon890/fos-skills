// merged.ts 의 머지 알림 가운데, 목록에서 빠진 PR 을 GitHub 가 OPEN 으로 답한 경우를 본다. 나머지 알림은 orch-loop-ci.spec.ts 가 본다.
// 틱은 이 프로세스에서 돌고(tests/helpers/loop-tick.ts) git, orca, GitHub 는 메모리 가짜가 답한다. 프로세스를 띄우지 않는다.

import assert from "node:assert/strict"
import { mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { test } from "node:test"
import type { TestContext } from "node:test"
import { MemoryGit } from "../../../../../modules/testkit/git-memory.ts"
import { memoryCalls, writeMemorySpec } from "../../../tests/fixtures/github-spec.ts"
import { memoryLoopRepo, must, tickCall } from "../../../tests/helpers/loop-tick.ts"
import { withLocker } from "../../lib/flock.ts"
import type { RunResult } from "../../lib/proc.ts"

const MINUTE = 60_000
const START = Date.parse("2026-12-25T00:00:00Z")

// 브랜치 feat-1 에 살아 있는 worker 가 있는 저장소. tick 은 START 에서 minute 분 지난 때의 틱을 한 번 돈다.
// listed 면 PR #1 이 열린 목록에 있고, state 는 그 PR 을 따로 조회했을 때의 상태다
function setup(t: TestContext) {
  const tmp = realpathSync(mkdtempSync(join(tmpdir(), "loop-merged-")))
  t.after(() => rmSync(tmp, { recursive: true, force: true }))
  const repo = join(tmp, "repo")
  const git = new MemoryGit()
  memoryLoopRepo(git, repo)
  mkdirSync(join(repo, ".orch"), { recursive: true })
  const path = join(tmp, "wt-1")
  must(git, ["worktree", "add", "-q", "-b", "feat-1", path], repo)
  const env: NodeJS.ProcessEnv = {
    ...process.env,
    ORCA: join(tmp, "orca"),
    GITHUB_MEMORY: join(tmp, "github-memory.json"),
    GITHUB_MEMORY_CALLS: join(tmp, "github-calls.jsonl"),
    CLEANUP_SWEEP: join(tmp, "sweep.ts"),
    ORCH_MACHINE_DIR: join(tmp, "machine"),
  }
  delete env.ORCH_DIR
  const sent: string[] = []
  // 켜면 worker 에게 보내는 호출이 시간 초과로 끝난다. 메시지는 갔을 수 있어 sent 에 남는다
  const net = { timeout: false }
  const reply = (result: unknown): RunResult => ({ code: 0, stdout: `${JSON.stringify({ ok: true, result })}\n`, stderr: "", timedOut: false })
  const row = { resource: { worktreeId: `wt::${path}` }, dispatchId: "d1", dispatchStatus: "running", taskId: "t1" }
  const orca = (args: string[]): RunResult => {
    const opt = (name: string) => (args.includes(name) ? args[args.indexOf(name) + 1] : "")
    if (args[1] === "send" && opt("--to") === "dispatch:d1") sent.push(opt("--body"))
    if (args[1] === "send" && opt("--to") === "dispatch:d1" && net.timeout) return { code: 124, stdout: "", stderr: "", timedOut: true }
    if (args[1] === "send") return reply({ message: { id: "m" } })
    if (args[1] === "worker-list") return reply({ workers: [row], page: {} })
    if (args[1] === "worker-show") return reply({ dispatch: { id: "d1", status: "running", runId: "r" }, worker: { worktreeId: row.resource.worktreeId, agentTerminalHandle: "" } })
    if (args[1] === "check" || args[1] === "inbox") return reply({ messages: [] })
    if (args[0] === "repo") return reply({ repos: [] })
    return reply({})
  }
  const tick = async (minute: number, listed: boolean, state = "OPEN") => {
    const facts = { state, headRefName: "feat-1", mergeCommit: state === "MERGED" ? { oid: "c0ffee" } : null }
    const open = {
      number: 1,
      author: { login: "me" },
      url: "https://github.com/o/r/pull/1",
      title: "PR 1",
      headRefName: "feat-1",
      headRefOid: "a".repeat(40),
      isDraft: false,
      baseRefName: "main",
      statusCheckRollup: [],
    }
    writeMemorySpec(env.GITHUB_MEMORY!, {
      state: { user: "me", requiredChecks: { main: ["test"] }, prs: { 1: facts } },
      lists: [
        { query: { base: "main" }, rows: [] },
        { query: {}, rows: (listed ? [open] : []) as never },
      ],
    })
    const r = await withLocker(
      async (_file, action) => action(),
      () => tickCall(git, ["--repo", repo, "--run", "r", "--foreground", "--once"], { env, cwd: tmp, orca, now: START + minute * MINUTE }),
    )
    assert.equal(r.code, 0, r.stdout + r.stderr)
  }
  // 머지 알림이 PR 상태를 조회한 횟수
  const views = () => memoryCalls(env.GITHUB_MEMORY_CALLS!).filter((call) => call.method === "pulls.viewJson" && call.args[1] === "state,headRefName,mergeCommit").length
  const record = () => (JSON.parse(readFileSync(join(repo, ".orch", "state", "merged-notified.json"), "utf8")) as Record<string, string>)["1"]
  return { tick, sent, views, record, net }
}

test("목록에서 빠진 PR 을 묵은 OPEN 으로 읽은 틱이 이어져도, MERGED 로 읽힌 틱에 한 번 알린다", async (t) => {
  const { tick, sent, views } = setup(t)
  await tick(0, true)
  await tick(5, false)
  await tick(10, false)
  assert.deepEqual(sent, [])
  await tick(15, false, "MERGED")
  await tick(20, false, "MERGED")
  assert.equal(sent.length, 1)
  assert.match(sent[0], /^PR #1 이 MERGED 됐다\(머지 커밋 c0ffee\)/)
  assert.equal(views(), 3, "알린 뒤에는 다시 조회하지 않는다")
})

test("계속 OPEN 이면 처음 본 때부터 한 시간까지만 조회한다", async (t) => {
  const { tick, sent, views, record } = setup(t)
  await tick(0, true)
  await tick(5, false)
  const first = record()
  assert.match(first, /^WAITING OPEN /)
  await tick(64, false)
  assert.equal(record(), first, "기다리는 동안 처음 본 시각을 고치지 않는다")
  await tick(65, false)
  assert.match(record(), /^OPEN /)
  await tick(70, false)
  await tick(75, false)
  assert.equal(views(), 3)
  assert.deepEqual(sent, [])
})

test("목록에 다시 나온 PR 은 OPEN 기록을 지워, 뒤에 다시 빠지면 처음부터 기다린다", async (t) => {
  const { tick, sent, record } = setup(t)
  await tick(0, true)
  await tick(5, false)
  await tick(10, true)
  assert.equal(record(), undefined)
  await tick(120, false)
  assert.match(record(), /^WAITING OPEN /)
  await tick(125, false, "MERGED")
  assert.equal(sent.length, 1)
})

test("OPEN 을 기다리던 PR 의 첫 전송이 실패로 끝나도 같은 알림을 되풀이하지 않는다", async (t) => {
  const { tick, sent, record, net } = setup(t)
  await tick(0, true)
  await tick(5, false)
  net.timeout = true
  await tick(10, false, "MERGED")
  const first = sent.length
  assert.ok(first > 0)
  assert.match(record(), /^MERGED d1 종료 코드 (?:5|124) /)
  await tick(15, false, "MERGED")
  assert.equal(sent.length, first)
})
