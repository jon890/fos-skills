// refresh.ts 가 worker 에게 보낸 합치기의 결과를 어떻게 적는지 본다. 판정과 자리, update-branch 는 loop/orch-loop-refresh.spec.ts 가 본다.
// 단계 함수를 직접 부른다. git 은 메모리 저장소, Orca 는 send-orca-fake 가 답하고 보내기는 진짜 sendToWorker 다. 프로세스를 띄우지 않는다.

import assert from "node:assert/strict"
import { existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { basename, join } from "node:path"
import { test } from "node:test"
import type { TestContext } from "node:test"
import { MemoryGit } from "../../../../../modules/testkit/git-memory.ts"
import { inProcess } from "../../../tests/helpers/in-process.ts"
import { memoryLoopRepo, must } from "../../../tests/helpers/loop-tick.ts"
import { sendOrca } from "../../../tests/helpers/send-orca-fake.ts"
import { registerRun } from "../../lib/coordinator/loop.ts"
import { RunDeadline } from "../../lib/proc.ts"
import type { RunOptions, RunResult, Runner } from "../../lib/proc.ts"
import { context } from "./context.ts"
import type { StepContext, StepState } from "./context.ts"
import { refreshPrs } from "./refresh.ts"

const FILE = "contracts/version.txt"

// PR #7 의 worker d1 이 살아 있고, 그 PR 과 base 가 worker 판단 파일을 모두 바꾼 저장소
function setup(t: TestContext) {
  const tmp = realpathSync(mkdtempSync(join(tmpdir(), "loop-refresh-step-")))
  t.after(() => rmSync(tmp, { recursive: true, force: true }))
  const repo = join(tmp, "repo")
  const git = new MemoryGit()
  memoryLoopRepo(git, repo, { [FILE]: "1\n2\n3\n" })
  const path = join(tmp, "wt")
  const commit = (cwd: string, text: string) => {
    writeFileSync(join(cwd, FILE), text)
    must(git, ["add", "-A"], cwd)
    must(git, ["commit", "-q", "-m", "change"], cwd)
    return must(git, ["rev-parse", "HEAD"], cwd).trim()
  }
  must(git, ["worktree", "add", "-q", "-b", "feat", path, "origin/main"], repo)
  const head = commit(path, "1a\n2\n3\n")
  const baseSha = commit(repo, "1\n2\n3c\n")
  mkdirSync(join(repo, ".orch"), { recursive: true })
  writeFileSync(
    join(repo, ".orch", "config.json"),
    JSON.stringify({ pipeline: { refresh_slots: 3, refresh_worker_paths: ["^contracts/version"] }, queue: { required: ["test"], require_up_to_date: true, up_to_date_when: "overlap" } }),
  )
  const worker = { status: "running", run: "r", worktree: path }
  const fake = sendOrca(tmp, null, { dispatches: { d1: worker } })
  // 보내기의 응답 result 를 바꾼다. 없으면 메시지 id 를 낸다
  const receipt = (value?: unknown) => fake.set({ dispatches: { d1: { ...worker, receipt: value } } })
  // Orca 가 보내기를 오류 코드로 거절한다
  const reject = () => fake.set({ dispatches: { d1: { ...worker, sendFail: true } } })
  const row = { dispatchId: "d1", dispatchStatus: "running", resource: { worktreeId: `repo::${path}` } }
  const reply = (result: unknown): RunResult => ({ code: 0, stdout: `${JSON.stringify({ ok: true, result })}\n`, stderr: "", timedOut: false })
  // timeout 이면 Orca 가 메시지를 받은 뒤 보내기의 시간 한도가 지난다. hang 이면 응답하지 않아 그 명령 하나의 한도(60초)에 걸린다
  const net = { timeout: false, hang: false }
  const runner = (argv: string[], opts: RunOptions, refuse: Runner): RunResult => {
    if (basename(argv[0]) === "git") return git.run(argv.slice(1), { cwd: opts.cwd })
    if (argv[0] === "ps") return { code: 0, stdout: "", stderr: "", timedOut: false }
    if (argv[0] !== fake.orca) return refuse(argv, opts)
    if (argv[2] === "worker-list") return reply({ workers: [row], page: {} })
    const done = fake.answer(argv.slice(1))
    if (net.timeout && argv[2] === "send") throw new RunDeadline()
    if (net.hang && argv[2] === "send") return { code: 124, stdout: "", stderr: "", timedOut: true }
    return done ?? reply({})
  }
  const pr = { number: 7, title: "PR 7", body: "", branch: "feat", head, author: "me", draft: false, base: "main", url: "https://github.com/o/r/pull/7", host: "github.com", slug: "o/r", rollup: [] }
  const listed = { number: 7, title: "PR 7", headRefName: "feat", headRefOid: head, isCrossRepository: false, isDraft: false, author: { login: "me" }, url: pr.url }
  const tick = async (guarded = false) => {
    const result = await inProcess(
      async () => {
        if (guarded) registerRun(repo, "run_main", null)
        const runs = [{ run: "r", specsDir: null }]
        const ctx = { ...context(repo, "r", undefined), primary: null, previous: {}, runs, lookup: { runs, rows: new Map() } } as unknown as StepContext
        const state = { prs: { ok: true, mine: [pr] }, ci: { 7: { head, state: "passed" } }, conflictBase: "main", found: { ok: true, baseSha, found: [], clean: [listed] } } as unknown as StepState
        await refreshPrs(ctx, state)
        return 0
      },
      { runner, env: { ORCA: fake.orca, PS: "ps", ORCH_DIR: undefined, ORCH_MACHINE_DIR: join(tmp, "machine"), ORCA_TERMINAL_HANDLE: guarded ? "term_other" : undefined } },
    )
    assert.equal(result.code, 0, result.stderr)
    return result.stdout
  }
  const record = (): { value?: string } | undefined => {
    const file = join(repo, ".orch", "state", "refresh.json")
    return existsSync(file) ? (JSON.parse(readFileSync(file, "utf8")) as Record<string, { value?: string }>)["7"] : undefined
  }
  const open = () => rmSync(join(repo, ".orch", "state", "loop-runs"), { recursive: true })
  return { tick, fake, net, record, open, receipt, reject }
}

test("메인 가드가 보내기 전에 거절하면(종료 코드 1) 보냈다고 적지 않고 다음 틱이 다시 보낸다", async (t) => {
  const { tick, fake, record, open } = setup(t)
  const first = await tick(true)
  assert.match(first, /WATCH-ERROR refresh: #7 를 d1 에 보내지 못했다\(send-to-worker 종료 코드 1\)/)
  assert.doesNotMatch(first, /REFRESH-WORKER/)
  assert.deepEqual([fake.sent().length, record()], [0, undefined])
  open()
  assert.match(await tick(), /REFRESH-WORKER #7 d1 에 합치기를 보냈다: /)
  assert.equal(fake.sent().length, 1)
  assert.equal(record()?.value, "d1")
})

test("보내다가 시간이 초과되면 보냈다고 적지 않고 갔는지 모른다고 알리며, 같은 base 에는 다시 보내지 않는다", async (t) => {
  const { tick, fake, net, record } = setup(t)
  net.timeout = true
  const first = await tick()
  assert.match(first, /REFRESH-WORKER #7 d1 에 합치기가 갔는지 모른다\(시간 초과\)/)
  assert.match(first, /WATCH-ERROR refresh: #7 의 합치기가 d1 에 갔는지 모른다\(시간 초과\)/)
  assert.doesNotMatch(first, /보냈다/)
  assert.equal(record()?.value, "d1")
  net.timeout = false
  await tick()
  assert.equal(fake.sent().length, 1)
})

test("Orca 가 받았지만 메시지 id 가 없으면(종료 코드 5) 갔는지 모른다고 알리며, 같은 base 에는 다시 보내지 않는다", async (t) => {
  const { tick, fake, record, receipt } = setup(t)
  receipt({})
  const first = await tick()
  assert.match(first, /REFRESH-WORKER #7 d1 에 합치기가 갔는지 모른다\(영수증 확인 실패, 종료 코드 5\)/)
  assert.match(first, /WATCH-ERROR refresh: #7 의 합치기가 d1 에 갔는지 모른다\(영수증 확인 실패, 종료 코드 5\)/)
  assert.doesNotMatch(first, /보내지 못했다/)
  assert.equal(record()?.value, "d1")
  receipt()
  await tick()
  assert.equal(fake.sent().length, 1)
})

test("Orca 의 보내기 명령이 60초를 넘기면 갔는지 모른다고 알리며, 같은 base 에는 다시 보내지 않는다", async (t) => {
  const { tick, fake, net, record } = setup(t)
  net.hang = true
  const first = await tick()
  assert.match(first, /REFRESH-WORKER #7 d1 에 합치기가 갔는지 모른다\(보내기 응답을 읽지 못함, 종료 코드 5\)/)
  assert.match(first, /WATCH-ERROR refresh: #7 의 합치기가 d1 에 갔는지 모른다/)
  assert.equal(record()?.value, "d1")
  net.hang = false
  await tick()
  assert.equal(fake.sent().length, 1)
})

test("Orca 가 보내기를 거절하면(종료 코드 5) 보냈다고 적지 않고 다음 틱이 다시 보낸다", async (t) => {
  const { tick, fake, record, receipt, reject } = setup(t)
  reject()
  assert.match(await tick(), /WATCH-ERROR refresh: #7 를 d1 에 보내지 못했다\(send-to-worker 종료 코드 5\)/)
  assert.deepEqual([fake.sent().length, record()], [0, undefined])
  receipt()
  await tick()
  assert.equal(fake.sent().length, 1)
  assert.equal(record()?.value, "d1")
})
