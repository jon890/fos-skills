// lib/pr/tell-worker.ts 를 메모리 git 저장소의 워크트리와 가짜 orca 로 본다. worker 에게 보내는 일은 진짜 sendToWorker 가 하고, 그 Orca 호출은 send-orca-fake 가 받는다. Orca 에는 닿지 않는다.
// 프로세스를 띄우지 않는다. git 은 modules/testkit/git-memory.ts 의 MemoryGit, Orca 는 send-orca-fake 의 answer 와 worker 목록 표가 이 프로세스에서 답한다.

import assert from "node:assert/strict"
import { mkdtempSync, realpathSync, rmSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { afterEach, beforeEach, test } from "node:test"
import { tellBranchWorker } from "./tell-worker.ts"
import { registerRun } from "../coordinator/loop.ts"
import { RunDeadline } from "../proc.ts"
import type { RunOptions, RunResult, Runner } from "../proc.ts"
import { MemoryGit } from "../../../../../modules/testkit/git-memory.ts"
import { inProcess } from "../../../tests/helpers/in-process.ts"
import { bodyOf, sendOrca } from "../../../tests/helpers/send-orca-fake.ts"
import type { SendOrca } from "../../../tests/helpers/send-orca-fake.ts"
import { CODEX_LIMIT_REQUEST } from "../../../tests/fixtures/worker-screens.ts"

let tmp = ""
let repo = ""
let fake: SendOrca
let memory: MemoryGit
// worker-list 가 낼 행
let rows: unknown[] = []
// worker 터미널의 화면
let screen = ""
// 이 orchestration 명령이 시간을 넘긴다. whole 이면 보내기 전체의 제한 시간이, 아니면 그 명령의 제한 시간이 끊는다
let stalled: { action: string; whole: boolean } | null = null
const env = { GIT_AUTHOR_NAME: "t", GIT_AUTHOR_EMAIL: "t@e", GIT_COMMITTER_NAME: "t", GIT_COMMITTER_EMAIL: "t@e" }

function git(cwd: string, ...args: string[]): void {
  const done = memory.run(args, { cwd, env })
  assert.equal(done.code, 0, done.stderr)
}

function workers(list: { id: string; status: string; path: string }[]): void {
  rows = list.map((r) => ({ dispatchId: r.id, dispatchStatus: r.status, resource: { worktreeId: `repo::${r.path}` } }))
}

// git 은 메모리 저장소, orca 는 덧씌우기가 받는 명령이 아니면 worker 목록으로 답한다
function runner(argv: string[], opts: RunOptions, refuse: Runner): RunResult {
  if (argv[0] === "git") return memory.run(argv.slice(1), { cwd: opts.cwd, env: opts.env })
  if (argv[0] !== fake.orca) return refuse(argv, opts)
  if (stalled && argv[1] === "orchestration" && argv[2] === stalled.action) {
    if (stalled.whole) throw new RunDeadline()
    return { code: 124, stdout: "", stderr: "", timedOut: true }
  }
  if (argv[1] === "terminal" && argv[2] === "read") return { code: 0, stdout: `${JSON.stringify({ ok: true, result: { terminal: { tail: screen.split("\n") } } })}\n`, stderr: "", timedOut: false }
  return fake.answer(argv.slice(1)) ?? { code: 0, stdout: `${JSON.stringify({ ok: true, result: { workers: rows, page: {} } })}\n`, stderr: "", timedOut: false }
}

// guarded 면 저장소에 Run 을 등록하고 터미널을 준다. 가짜 orca 는 run-current 에 Run 을 답하지 않아 메인 가드가 거절한다
async function tell(branch: string, run: string, body: string, guarded = false) {
  let got: Awaited<ReturnType<typeof tellBranchWorker>> | undefined
  const result = await inProcess(
    async () => {
      if (guarded) registerRun(repo, "run_main", null)
      got = await tellBranchWorker(repo, branch, run, body)
      return 0
    },
    // guarded 가 아니면 메인 가드가 이 터미널의 Run 을 찾지 않게 한다
    { runner, env: { ORCA: fake.orca, ORCH_MACHINE_DIR: join(tmp, "machine"), ORCA_TERMINAL_HANDLE: guarded ? "term_other" : undefined } },
  )
  assert.equal(result.code, 0, result.stderr)
  assert.deepEqual(result.spawned, [], "자식 프로세스를 띄우지 않는다")
  return got
}

beforeEach(() => {
  tmp = realpathSync(mkdtempSync(join(tmpdir(), "lib-tell-worker-")))
  repo = join(tmp, "repo")
  screen = ""
  stalled = null
  memory = new MemoryGit()
  git(tmp, "init", "-q", "-b", "main", repo)
  git(repo, "commit", "-q", "--allow-empty", "-m", "init")
  git(repo, "worktree", "add", "-q", "-b", "feat", join(tmp, "feat"))
  fake = sendOrca(tmp, null, { dispatches: { d1: { status: "running", run: "run_x", worktree: join(tmp, "feat") } } })
})

afterEach(() => rmSync(tmp, { recursive: true, force: true }))

test("브랜치 워크트리의 살아 있는 dispatch 에 --no-reply 와 Run 으로 보낸다", async () => {
  workers([
    { id: "d0", status: "completed", path: join(tmp, "feat") },
    { id: "d1", status: "running", path: join(tmp, "feat") },
  ])
  assert.deepEqual(await tell("feat", "run_x", "본문"), { sent: "d1" })
  const sent = fake.sent()
  assert.deepEqual(
    sent.map((s) => [s.kind, s.to, bodyOf(s), s.run]),
    [["send", "dispatch:d1", "본문", "run_x"]],
  )
})

test("워크트리나 살아 있는 dispatch 가 없거나 보내지 못하면 이유를 낸다", async () => {
  workers([{ id: "d0", status: "completed", path: join(tmp, "feat") }])
  assert.deepEqual(await tell("nope", "run_x", "b"), { skipped: "워크트리 없음" })
  assert.deepEqual(await tell("feat", "run_x", "b"), { skipped: "살아 있는 dispatch 없음" })
  workers([{ id: "d1", status: "running", path: join(tmp, "feat") }])
  fake.set({ dispatches: { d1: { status: "running", run: "run_x", worktree: join(tmp, "feat"), sendFail: true } } })
  assert.deepEqual(await tell("feat", "run_x", "b"), { skipped: "d1 에 보내지 못했다(send-to-worker 종료 코드 5)", undelivered: true })
})

test("한도 화면이나 선택 창에 있는 worker 에는 보내지 않고 보내지 못했다는 이유를 낸다", async () => {
  workers([{ id: "d1", status: "running", path: join(tmp, "feat") }])
  fake.set({ dispatches: { d1: { status: "running", run: "run_x", worktree: join(tmp, "feat"), handle: "term_w" } } })
  screen = CODEX_LIMIT_REQUEST
  assert.deepEqual(await tell("feat", "run_x", "b"), { skipped: "d1 에 보내지 못했다(send-to-worker 종료 코드 6)", undelivered: true })
  assert.deepEqual(fake.sent(), [])
})

test("메인 가드가 보내기 전에 거절하면(종료 코드 1) 보낸 것으로 보지 않고 보내지 못했다는 이유를 낸다", async () => {
  workers([{ id: "d1", status: "running", path: join(tmp, "feat") }])
  assert.deepEqual(await tell("feat", "run_x", "b", true), { skipped: "d1 에 보내지 못했다(send-to-worker 종료 코드 1)", undelivered: true })
  assert.deepEqual(fake.sent(), [])
})

for (const [label, whole, why] of [
  ["보내기 전체가", true, "시간 초과"],
  ["글을 넣는 Orca 명령 하나가", false, "종료 코드 4"],
] as const) {
  test(`${label} 제한 시간을 넘기면 갔는지 모른다고 내고 보내지 못한 것으로 내지 않는다`, async () => {
    workers([{ id: "d1", status: "running", path: join(tmp, "feat") }])
    stalled = { action: "send", whole }
    assert.deepEqual(await tell("feat", "run_x", "b"), { skipped: `d1 에 갔는지 모른다(${why})`, unknown: true })
  })
}

test("Orca 가 받았지만 메시지 id 가 없으면(종료 코드 5) 갔는지 모른다고 내고 보내지 못한 것으로 내지 않는다", async () => {
  workers([{ id: "d1", status: "running", path: join(tmp, "feat") }])
  fake.set({ dispatches: { d1: { status: "running", run: "run_x", worktree: join(tmp, "feat"), receipt: {} } } })
  assert.deepEqual(await tell("feat", "run_x", "b"), { skipped: "d1 에 갔는지 모른다(영수증 확인 실패, 종료 코드 5)", unknown: true })
  assert.equal(fake.sent().length, 1)
})

test("보내기 전체의 제한 시간이 글을 넣기 전에 끝나면 보내지 못했다는 이유를 낸다", async () => {
  workers([{ id: "d1", status: "running", path: join(tmp, "feat") }])
  stalled = { action: "worker-show", whole: true }
  assert.deepEqual(await tell("feat", "run_x", "b"), { skipped: "d1 에 보내지 못했다(send-to-worker 종료 코드 124)", undelivered: true })
  assert.deepEqual(fake.sent(), [])
})

test("글을 넣기 앞의 조회가 시간을 넘기면 보내지 못했다는 이유를 낸다", async () => {
  workers([{ id: "d1", status: "running", path: join(tmp, "feat") }])
  stalled = { action: "worker-show", whole: false }
  assert.deepEqual(await tell("feat", "run_x", "b"), { skipped: "d1 에 보내지 못했다(send-to-worker 종료 코드 5)", undelivered: true })
  assert.deepEqual(fake.sent(), [])
})
