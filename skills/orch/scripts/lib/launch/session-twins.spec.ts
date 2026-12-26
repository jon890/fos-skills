// 끝낸 후속 dispatch 의 지시를 남은 worker 에게 전하는 forwardSpec 을 상주 루프의 같은 세션 확인(loop/steps/resume-twins.ts)과 함께 본다.
// 임시 저장소와 가짜 orca 를 쓴다. 실제 터미널과 프로세스에는 닿지 않는다.
import assert from "node:assert/strict"
import { mkdirSync, realpathSync } from "node:fs"
import { basename, join } from "node:path"
import { test } from "node:test"
import type { TestContext } from "node:test"
import { tempDir } from "../../../../../modules/testkit/temp.ts"
import { inProcess } from "../../../tests/helpers/in-process.ts"
import { linkedWorktree, repoGit } from "../../../tests/helpers/repo-git.ts"
import { initialState } from "../../loop/steps/context.ts"
import type { StepContext } from "../../loop/steps/context.ts"
import { settleResumeTwins } from "../../loop/steps/resume-twins.ts"
import type { RunOptions, RunResult, Runner } from "../proc.ts"
import type { Undelivered } from "./launched-workers.schema.ts"
import { readLaunch, recordLaunch } from "./launched.ts"

const ok = (result: unknown): RunResult => ({ code: 0, stdout: JSON.stringify({ ok: true, result }), stderr: "", timedOut: false })
const failed = (code: string, message: string): RunResult => ({ code: 1, stdout: JSON.stringify({ ok: false, error: { code, message } }), stderr: "", timedOut: false })
// 마지막 값이 참이면 worker 목록에는 살아 있지만 보내는 순간 끝나 있고 터미널만 일하는 worker 다
const LOST: [string, () => RunResult, boolean?][] = [
  ["시간을 넘겼으면", () => ({ code: 124, stdout: "", stderr: "", timedOut: true })],
  ["받아들여졌지만 메시지 id 가 없으면", () => ok({})],
  ["그사이 끝난 worker 의 터미널에 보낸 답에 메시지 id 와 dispatch 가 없으면", () => ok({}), true],
  ["연결이 끊긴 일반 오류로 끝났으면", () => ({ code: 1, stdout: "", stderr: "error: socket hang up", timedOut: false })],
  ["잘린 JSON 을 받았으면", () => ({ code: 0, stdout: '{"ok":true,"result":{"mess', stderr: "", timedOut: false })],
  ["이미 반영됐을 수 있다는 답을 받았으면", () => failed("runtime_unavailable", "the request may already have taken effect")],
]
const ENTRY: Undelivered = { dispatch: "ctx_twin", task: "task_twin", terminal: "term_twin", spec: "/specs/next.md" }

// ctx_twin 을 끝낸 뒤 그 지시를 남은 worker 에게 아직 전하지 못한 상태다
function world(t: TestContext, entry: Undelivered = ENTRY) {
  const root = realpathSync(tempDir("session-twins-", t))
  const repo = join(root, "repo")
  mkdirSync(join(repo, ".git"), { recursive: true })
  const worktree = join(repo, "worktrees", "old")
  linkedWorktree(repo, worktree)
  const env = { ORCA: "orca", ORCH_DIR: undefined, ORCH_MACHINE_DIR: join(root, "machine"), HOME: root, ORCH_OUTPUT: undefined, ORCA_TERMINAL_HANDLE: undefined }
  const w = {
    toWorker: [] as string[],
    notices: [] as string[],
    answer: (() => ok({ message: { id: "msg_1" } })) as () => RunResult,
    noticeFails: false,
    ended: false,
    output: "",
    rows: [{ dispatchId: "ctx_kept", taskId: "task_kept", dispatchStatus: "dispatched", workerState: "working", agentTerminalHandle: "term_kept" }],
    async inside(work: () => unknown): Promise<void> {
      const done = await inProcess(
        async () => {
          await work()
          return 0
        },
        { env, cwd: repo, runner },
      )
      assert.equal(done.code, 0, done.stderr)
      w.output += done.stdout + done.stderr
    },
    tick: () =>
      w.inside(async () => {
        const runs = [{ run: "run_a", specsDir: null }]
        const ctx = { repo, runs, primary: "run_a", previous: {}, lookup: { runs, rows: new Map([["run_a", { ok: true, rows: w.rows }]]) } } as unknown as StepContext
        await settleResumeTwins(ctx, initialState())
      }),
    async left(): Promise<Undelivered[] | undefined> {
      let got: Undelivered[] | undefined
      await w.inside(() => void (got = readLaunch(repo, "ctx_kept")?.undelivered))
      return got
    },
    record: () => w.inside(() => recordLaunch(repo, { dispatch: "ctx_kept", task: "task_kept", terminal: "term_kept", worktree, run: "run_a", spec: "/specs/old.md", undelivered: [entry] })),
  }
  function runner(argv: string[], opts: RunOptions, refuse: Runner): RunResult {
    if (basename(argv[0]) !== "orca") return repoGit(refuse)(argv, opts)
    const args = argv.slice(1)
    const val = (name: string) => (args.includes(name) ? args[args.indexOf(name) + 1] : "")
    const name = args[0] === "orchestration" ? args[1] : `${args[0]} ${args[1]}`
    if (name === "send") {
      if (val("--to").startsWith("dispatch:")) {
        w.toWorker.push(`${val("--to")} ${val("--body")}`)
        return w.answer()
      }
      if (w.noticeFails) return failed("broken", "알림 실패")
      w.notices.push(val("--body"))
      return ok({ message: { id: "notice" } })
    }
    if (name === "worker-show") {
      const row = w.rows.find((one) => one.dispatchId === val("--dispatch"))
      return ok({
        dispatch: { id: val("--dispatch"), status: w.ended ? "completed" : (row?.dispatchStatus ?? "failed"), runId: "run_a", taskId: row?.taskId },
        worker: { agentTerminalHandle: row?.agentTerminalHandle, worktreeId: `ws::${worktree}`, state: row?.workerState ?? "stopped" },
      })
    }
    if (name === "dispatch-show") return ok({ dispatch: null })
    if (name === "terminal list") return ok({ terminals: w.ended ? [{ handle: "term_kept" }] : [] })
    if (name === "terminal read") return ok({ terminal: { tail: ["✻ Working… (12s · esc to interrupt)"] } })
    if (name === "run-current") return ok({ run: null })
    if (name === "check" || name === "inbox") return ok({ messages: [] })
    if (name === "worker-list") return ok({ workers: w.rows, page: {} })
    return refuse(argv, opts)
  }
  return w
}

for (const [name, answer, ended = false] of LOST)
  test(`지시 전달이 ${name} 알림이 실패해도 다시 보내지 않고 알림만 다시 보낸다`, async (t) => {
    const w = world(t)
    await w.record()
    w.answer = answer
    w.ended = ended
    w.noticeFails = true
    await w.tick()
    assert.equal(w.toWorker.length, 1, w.output)
    assert.equal((await w.left())?.length, 1)
    // 보낼 수 있게 돼도 앞 지시가 이미 갔을 수 있다
    w.answer = () => ok({ message: { id: "msg_2" } })
    await w.tick()
    assert.equal(w.toWorker.length, 1, `다시 보내지 않는다: ${w.toWorker.length}번 보냈다`)
    w.noticeFails = false
    await w.tick()
    await w.tick()
    assert.equal(w.toWorker.length, 1)
    assert.equal(w.notices.length, 1, w.output)
    assert.match(w.notices[0], /갔는지 모른다.*\/specs\/next\.md.*화면을 확인하고 받지 않았을 때만/)
    assert.doesNotMatch(w.notices[0], /전하지 못했다/)
    assert.equal(await w.left(), undefined)
  })

test("갔는지 모르는 사이 worker 가 바뀌어도 이어받은 worker 에게 다시 보내지 않는다", async (t) => {
  const w = world(t)
  await w.record()
  w.answer = LOST[0][1]
  w.noticeFails = true
  await w.tick()
  w.rows[0].dispatchStatus = "failed"
  w.rows.push({ dispatchId: "ctx_new", taskId: "task_kept", dispatchStatus: "dispatched", workerState: "working", agentTerminalHandle: "term_new" })
  w.noticeFails = false
  await w.tick()
  assert.equal(w.toWorker.length, 1, w.output)
  assert.match(w.notices[0], /갔는지 모른다/)
})

test("거절된 지시는 알림이 실패하면 다음 틱에 다시 보낸다", async (t) => {
  // 끝났는지 오래 몰라 알렸던 항목이다. 이 표시를 갔는지 모르는 지시로 읽지 않는다
  const w = world(t, { ...ENTRY, since: "2026-11-10T00:00:00Z", notified: true })
  await w.record()
  w.answer = () => failed("send_failed", "거절")
  w.noticeFails = true
  await w.tick()
  w.answer = () => ok({ message: { id: "msg_2" } })
  w.noticeFails = false
  await w.tick()
  assert.equal(w.toWorker.length, 2, w.output)
  assert.deepEqual(w.notices, [])
  assert.equal(await w.left(), undefined)
})
