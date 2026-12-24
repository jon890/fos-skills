// after-queue 를 내기 전에 주 checkout 의 기준 브랜치를 맞추는 판단을 메모리 git 으로 본다. 프로세스를 띄우지 않는다
import assert from "node:assert/strict"
import { mkdtempSync, realpathSync, rmSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { test } from "node:test"
import { RunDeadline } from "../../lib/proc.ts"
import type { GitRun } from "../../lib/queue/follow-base.ts"
import { MemoryGit } from "../../../../../modules/testkit/git-memory.ts"
import { inProcess } from "../../../tests/helpers/in-process.ts"
import { sendOrca } from "../../../tests/helpers/send-orca-fake.ts"
import { syncBaseForHook, tellHeld } from "./finish.ts"
import type { StepContext, StepState } from "./model.ts"

const OLD = "1".repeat(40)
const MERGED = "2".repeat(40)

const MAIN = "+refs/heads/main:refs/remotes/origin/main"

// 머지 큐가 PR 을 머지한 뒤의 주 checkout. 로컬 main 은 OLD, origin/main 은 fetch 뒤에 MERGED 가 된다.
// 원격에 태그 main 이 있는 것으로 본다. 실제 git 처럼 이름만 적은 fetch 는 태그를 받고 0 으로 끝나 origin/main 이 그대로다
function checkout(o: { branch?: string; fetchErr?: string; localOnly?: boolean; mergeErr?: string } = {}): { git: GitRun; calls: string[]; head: () => string } {
  const calls: string[] = []
  let head = o.localOnly ? "3".repeat(40) : OLD
  let remote = OLD
  const git: GitRun = (args) => {
    calls.push(args.join(" "))
    switch (args[0]) {
      case "branch":
        return { code: 0, out: `${o.branch ?? "main"}\n`, err: "" }
      case "fetch":
        if (o.fetchErr) return { code: 128, out: "", err: o.fetchErr }
        if (args.at(-1) === MAIN) remote = MERGED
        return { code: 0, out: "", err: "" }
      case "rev-parse":
        return { code: 0, out: `${args.includes("HEAD") ? head : remote}\n`, err: "" }
      case "merge-base":
        return { code: args[2] === OLD && args[3] === MERGED ? 0 : 1, out: "", err: "" }
      case "merge":
        if (o.mergeErr) return { code: 1, out: "", err: o.mergeErr }
        head = remote
        return { code: 0, out: "", err: "" }
    }
    throw new Error(`예상하지 못한 git 호출: ${args.join(" ")}`)
  }
  return { git, calls, head: () => head }
}

test("원격에 태그 main 이 있어도 머지 뒤 주 checkout 의 main 을 먼저 fast-forward 해 after-queue 가 머지한 스크립트로 돈다", () => {
  const c = checkout()
  const got = syncBaseForHook(c.git, "main")
  assert.equal(got.run, true)
  assert.match(got.line ?? "", /기준 브랜치 fast-forward main 11111111\.\.22222222/)
  assert.equal(c.head(), MERGED)
  assert.deepEqual(c.calls.slice(0, 2), ["branch --show-current", `fetch -q origin ${MAIN}`])
})

test("작업 중인 변경이 받을 파일과 겹쳐 fast-forward 가 거절되면 옛 스크립트로 돌지 않게 after-queue 를 부르지 않는다", () => {
  const got = syncBaseForHook(checkout({ mergeErr: "error: Your local changes would be overwritten by merge" }).git, "main")
  assert.equal(got.run, false)
  assert.match(got.line ?? "", /돌리지 않는다: main 브랜치를 fast-forward 하지 못했다.*would be overwritten.*직접 다시 돌린다/)
})

test("로컬 main 에 origin 에 없는 커밋이 있어 갈라졌으면 after-queue 를 부르지 않는다", () => {
  const got = syncBaseForHook(checkout({ localOnly: true }).git, "main")
  assert.equal(got.run, false)
  assert.match(got.line ?? "", /origin\/main 에 없는 커밋이 있어 fast-forward 할 수 없다/)
})

test("origin 을 받아 오지 못하면 머지한 커밋인지 확인할 수 없어 after-queue 를 부르지 않는다", () => {
  const got = syncBaseForHook(checkout({ fetchErr: "fatal: unable to access" }).git, "main")
  assert.equal(got.run, false)
  assert.match(got.line ?? "", /받아 오지 못했다\(fatal: unable to access\)/)
})

test("origin 을 받다가 ref 잠금이 부딪히면 다시 받고, 끝까지 풀리지 않으면 after-queue 를 부르지 않는다", () => {
  const lost = `error: cannot lock ref 'refs/remotes/origin/main': is at ${MERGED} but expected ${OLD}`
  const sync = (failures: number) => {
    const c = checkout()
    let fetches = 0
    const got = syncBaseForHook((args) => (args[0] === "fetch" && ++fetches <= failures ? { code: 1, out: "", err: lost } : c.git(args)), "main")
    return { ...got, fetches, head: c.head() }
  }
  const again = sync(2)
  assert.deepEqual([again.run, again.fetches, again.head], [true, 3, MERGED])
  const stuck = sync(Infinity)
  assert.equal(stuck.run, false)
  assert.equal(stuck.fetches, 4)
  assert.match(stuck.line ?? "", /받아 오지 못했다\(error: cannot lock ref/)
})

test("주 checkout 이 다른 브랜치면 fetch 도 하지 않고 지금처럼 after-queue 를 돌린다", () => {
  const c = checkout({ branch: "feature/x" })
  const got = syncBaseForHook(c.git, "main")
  assert.equal(got.run, true)
  assert.match(got.line ?? "", /feature\/x 에 있어 기준 브랜치\(main\)를 맞추지 않고/)
  assert.deepEqual(c.calls, ["branch --show-current"])
})

// 보류 이유를 worker 에게 보낸 뒤 코디네이터가 받을 이유에 붙는 글. outcome 은 Orca 의 보내기 결과다
async function heldNote(t: { after(fn: () => void): void }, outcome: "sent" | "refused" | "stalled"): Promise<{ note: string; stdout: string }> {
  const tmp = realpathSync(mkdtempSync(join(tmpdir(), "finish-held-")))
  t.after(() => rmSync(tmp, { recursive: true, force: true }))
  const repo = join(tmp, "repo")
  const path = join(tmp, "feat")
  const memory = new MemoryGit()
  const env = { GIT_AUTHOR_NAME: "t", GIT_AUTHOR_EMAIL: "t@e", GIT_COMMITTER_NAME: "t", GIT_COMMITTER_EMAIL: "t@e" }
  for (const args of [
    ["init", "-q", "-b", "main", repo],
    ["-C", repo, "commit", "-q", "--allow-empty", "-m", "init"],
    ["-C", repo, "worktree", "add", "-q", "-b", "feat", path],
  ]) {
    const done = memory.run(args, { cwd: tmp, env })
    assert.equal(done.code, 0, done.stderr)
  }
  const fake = sendOrca(tmp, null, { dispatches: { ctx_w: { status: "running", run: "run_x", worktree: path, sendFail: outcome === "refused" } } })
  const workers = [{ dispatchId: "ctx_w", dispatchStatus: "running", resource: { worktreeId: `repo::${path}` } }]
  const state = { o: { sweepArgs: ["--run", "run_x"] }, pr: { branch: "feat" }, repoDir: repo } as unknown as StepState
  let note = ""
  const done = await inProcess(
    async () => {
      note = await tellHeld({} as StepContext, state, "7", "미해결 리뷰 스레드 2 개")
      return 0
    },
    {
      runner: (argv, opts, refuse) => {
        if (argv[0] === "git") return memory.run(argv.slice(1), { cwd: opts.cwd, env: opts.env })
        if (argv[0] !== fake.orca) return refuse(argv, opts)
        if (outcome === "stalled" && argv[2] === "send") throw new RunDeadline()
        return fake.answer(argv.slice(1)) ?? { code: 0, stdout: `${JSON.stringify({ ok: true, result: { workers, page: {} } })}\n`, stderr: "", timedOut: false }
      },
      env: { ORCA: fake.orca, ORCH_MACHINE_DIR: join(tmp, "machine"), ORCA_TERMINAL_HANDLE: undefined },
    },
  )
  assert.equal(done.code, 0, done.stderr)
  assert.deepEqual(done.spawned, [])
  return { note, stdout: done.stdout }
}

test("보류 이유가 worker 에게 갔는지 모르면 화면을 확인한 뒤 필요할 때만 전하라고 붙인다", async (t) => {
  const unknown = await heldNote(t, "stalled")
  assert.equal(unknown.note, ". ctx_w 에 갔는지 모른다(시간 초과). worker 화면을 확인한 뒤 필요할 때만 전한다")
  assert.match(unknown.stdout, /7 보류 이유가 ctx_w 에 갔는지 모른다/)
  assert.equal((await heldNote(t, "sent")).note, "")
  assert.match((await heldNote(t, "refused")).note, /보내지 못했다\(.*이 이유를 worker 에게 대신 전한다$/)
})
