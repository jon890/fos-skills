// 머지 뒤 일(기준 브랜치 맞추기, after-queue, 정리, 보류 알림)을 메모리 git 과 메모리 GitHub 로 본다. 프로세스를 띄우지 않는다
import assert from "node:assert/strict"
import { mkdtempSync, realpathSync, rmSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { describe, test } from "node:test"
import type { TestContext } from "node:test"
import { RunDeadline } from "../../lib/proc.ts"
import type { GitRun } from "../../lib/queue/follow-base.ts"
import { MemoryGit } from "../../../../../modules/testkit/git-memory.ts"
import { inProcess } from "../../../tests/helpers/in-process.ts"
import { both, ok, pr, stepsWorld } from "../../../tests/helpers/queue-steps.ts"
import { callIn } from "../../../tests/helpers/queue-world.ts"
import { sendOrca } from "../../../tests/helpers/send-orca-fake.ts"
import { notifyConflict, sweep, syncBaseForHook, tellHeld } from "./finish.ts"
import type { StepContext, StepState } from "./model.ts"
import { fakeWaits } from "../../../tests/helpers/fake-waits.ts"

const OLD = "1".repeat(40)
const MERGED = "2".repeat(40)

const MAIN = "+refs/heads/main:refs/remotes/origin/main"

// 머지 큐가 PR 을 머지한 뒤의 주 checkout. 로컬 main 은 OLD, origin/main 은 fetch 뒤에 MERGED 가 된다.
// 원격에 태그 main 이 있는 것으로 본다. 실제 git 처럼 이름만 적은 fetch 는 태그를 받고 0 으로 끝나 origin/main 이 그대로다
function checkout(o: { branch?: string; fetchErr?: string; localOnly?: boolean; ahead?: boolean; unread?: boolean; moved?: boolean; mergeErr?: string } = {}): {
  git: GitRun
  calls: string[]
  head: () => string
} {
  const calls: string[] = []
  let head = o.localOnly ? "3".repeat(40) : OLD
  let remote = OLD
  const git: GitRun = (args) => {
    calls.push(args.join(" "))
    switch (args[0]) {
      case "branch":
        return { code: 0, out: `${o.moved && calls.length > 1 ? "feature/x" : (o.branch ?? "main")}\n`, err: "" }
      case "fetch":
        if (o.fetchErr) return { code: 128, out: "", err: o.fetchErr }
        if (args.at(-1) === MAIN) remote = MERGED
        return { code: 0, out: "", err: "" }
      case "rev-parse":
        if (o.unread) return { code: 128, out: "", err: "" }
        return { code: 0, out: `${args.includes("HEAD") ? head : remote}\n`, err: "" }
      case "merge-base":
        return { code: (args[2] === OLD && args[3] === MERGED) || (o.ahead && args[2] === MERGED) ? 0 : 1, out: "", err: "" }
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

test("origin 을 받다가 ref 잠금이 부딪히면 다시 받고, 끝까지 풀리지 않으면 after-queue 를 부르지 않는다", (t) => {
  const waits = fakeWaits(t)
  const lost = `error: cannot lock ref 'refs/remotes/origin/main': is at ${MERGED} but expected ${OLD}`
  const sync = (failures: number) => {
    const c = checkout()
    let fetches = 0
    const got = syncBaseForHook((args) => (args[0] === "fetch" && ++fetches <= failures ? { code: 1, out: "", err: lost } : c.git(args)), "main")
    return { ...got, fetches, head: c.head() }
  }
  const again = sync(2)
  assert.deepEqual([again.run, again.fetches, again.head], [true, 3, MERGED])
  assert.deepEqual(waits.splice(0), [100, 200])
  const stuck = sync(Infinity)
  assert.equal(stuck.run, false)
  assert.equal(stuck.fetches, 4)
  assert.deepEqual(waits, [100, 200, 300])
  assert.match(stuck.line ?? "", /받아 오지 못했다\(error: cannot lock ref/)
})

test("주 checkout 이 다른 브랜치면 fetch 도 하지 않고 지금처럼 after-queue 를 돌린다", () => {
  const c = checkout({ branch: "feature/x" })
  const got = syncBaseForHook(c.git, "main")
  assert.equal(got.run, true)
  assert.match(got.line ?? "", /feature\/x 에 있어 기준 브랜치\(main\)를 맞추지 않고/)
  assert.deepEqual(c.calls, ["branch --show-current"])
})

for (const [what, given, line] of [
  ["로컬 main 이 앞서기만 하면", { localOnly: true, ahead: true }, /원격 변경은 이미 들어 있어 그대로 돌린다/],
  ["받는 사이 주 checkout 이 다른 브랜치로 옮겼으면", { moved: true }, /feature\/x 에 있어 기준 브랜치\(main\)를 맞추지 않고/],
] as const) {
  test(`${what} main 을 옮기지 않고 after-queue 를 돌린다`, () => {
    const c = checkout(given)
    const before = c.head()
    const got = syncBaseForHook(c.git, "main")
    assert.equal(got.run, true)
    assert.match(got.line ?? "", line)
    assert.equal(c.head(), before)
  })
}

test("받은 뒤 커밋을 읽지 못하면 머지한 스크립트인지 확인할 수 없어 after-queue 를 부르지 않는다", () => {
  const got = syncBaseForHook(checkout({ unread: true }).git, "main")
  assert.equal(got.run, false)
  assert.match(got.line ?? "", /커밋을 읽지 못했다/)
})

describe("머지한 PR 의 after-queue", () => {
  const world = (t: TestContext) => {
    const w = stepsWorld(t)
    const after: number[][] = []
    w.hook("after-queue", (input) => {
      after.push(JSON.parse(input).merged_prs)
      return { code: 0 }
    })
    // 시간 제한이 양수가 아니면 그 이벤트를 낼 때 설정 오류가 난다
    const timeouts = (over: object) => writeFileSync(join(w.dir, ".orch", "config.json"), JSON.stringify({ hooks: { timeouts: over } }))
    return { w, after, timeouts }
  }

  test("주 checkout 의 기준 브랜치를 맞추지 못하면 부르지 않고, 머지는 그대로 두고 후처리 실패로 알린다", async (t) => {
    const { w, after } = world(t)
    // 주 checkout 은 main 에 있고, 받은 origin/main 의 커밋은 읽지 못한다
    w.git = (args) => (args.includes("--show-current") ? { ...ok, stdout: "main\n" } : undefined)
    const r = await w.run({ 1: pr(1) }, "1")
    assert.deepEqual([r.code, w.merged(), after], [3, ["1 abc"], []], both(r))
    assert.match(r.stdout, /1 MERGED[^]*^AFTER-MERGED-FAILED base-stale/m)
  })

  test("부르기 전에 설정 오류가 나면 사용법 오류로 끝내고, 설정을 고친 다음 큐가 이어 부른다", async (t) => {
    const { w, after, timeouts } = world(t)
    w.before = (method) => {
      if (method === "pulls.merge") timeouts({ "after-queue": -1 })
    }
    const broken = await w.run({ 1: pr(1) }, "1")
    assert.deepEqual([broken.code, after], [2, []], both(broken))
    assert.match(broken.stdout, /머지한 PR 1 의 after-queue 를 돌리지 못했다. 다음 큐가 이어 한다/)
    w.before = () => {}
    timeouts({})
    const next = await w.run({ 1: pr(1, { state: "MERGED" }) }, "1")
    assert.deepEqual([next.code, after], [0, [[1]]], both(next))
  })

  for (const [what, over, called] of [
    ["앞에서 머지한 PR 의 after-queue 는 부르고 멈춘다", { "before-merge": -1 }, [[1]]],
    ["after-queue 의 설정도 틀렸으면 그것도 알리고 멈춘다", { "before-merge": -1, "after-queue": -1 }, []],
  ] as const) {
    test(`뒤 PR 에서 설정 오류가 나면 ${what}`, async (t) => {
      const { w, after, timeouts } = world(t)
      w.hook("before-merge", () => ({ code: 0 }))
      w.before = (method) => {
        if (method === "pulls.merge") timeouts(over)
      }
      const r = await w.run({ 1: pr(1), 2: pr(2) }, "1", "2")
      assert.deepEqual([r.code, w.merged(), after], [2, ["1 abc"], called], both(r))
      assert.equal(/^AFTER-MERGED-FAILED error/m.test(r.stdout), called.length === 0)
    })
  }

  test("핸들러를 띄우다 예상 못 한 오류가 나도 머지를 실패로 알리지 않고 후처리 실패로 끝낸다", async (t) => {
    const { w } = world(t)
    w.git = (args) => {
      if (args.includes("--show-current") && w.count("pulls.merge") > 0) throw new Error("git 을 띄우지 못했다")
      return undefined
    }
    const r = await w.run({ 1: pr(1) }, "1")
    assert.deepEqual([r.code, w.merged()], [3, ["1 abc"]], both(r))
    assert.match(r.stdout, /1 MERGED[^]*^AFTER-MERGED-FAILED error/m)
    assert.doesNotMatch(r.stdout, /^STOP/m)
  })
})

test("한 기준 브랜치의 정리가 실패해도 다른 기준 브랜치를 마저 정리하고 경고로 끝낸다", async () => {
  const bases: string[] = []
  const state = { sweepBases: new Set(["stack", "main"]), o: { sweepArgs: [] } } as unknown as StepState
  let kind = ""
  const r = await callIn(
    async () => {
      kind = (await sweep({} as StepContext, state)).kind
      return 0
    },
    { ...process.env, CLEANUP_SWEEP: "/sweep.py" },
    {
      python3: (argv) => {
        const base = argv[argv.indexOf("--base") + 1]
        bases.push(base)
        return { ...ok, code: base === "stack" ? 1 : 0 }
      },
    },
  )
  assert.deepEqual([bases, kind], [["stack", "main"], "warning"], both(r))
})

test("충돌 알림을 보내지 못해도 경고만 내고 큐를 이어 간다", async () => {
  const state = { o: { sweepArgs: ["--run", "run_x"] } } as unknown as StepState
  const r = await callIn(
    () => {
      notifyConflict({} as StepContext, state, "1", "1 이 충돌한다")
      return 0
    },
    { ...process.env, ORCA: "orca" },
    { orca: () => ({ ...ok, code: 1, stderr: "보내지 못했다" }) },
  )
  assert.equal(r.code, 0, both(r))
  assert.match(r.stderr, /^경고: QUEUE-CONFLICT 알림을 쓰지 못했다/m)
})

// 보류 이유를 worker 에게 보낸 뒤 코디네이터가 받을 이유에 붙는 글. outcome 은 Orca 의 보내기 결과다
async function heldNote(t: { after(fn: () => void): void }, outcome: "sent" | "refused" | "stalled" | "absent"): Promise<{ note: string; stdout: string }> {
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
  const workers = outcome === "absent" ? [] : [{ dispatchId: "ctx_w", dispatchStatus: "running", resource: { worktreeId: `repo::${path}` } }]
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

test("보류한 PR 에 살아 있는 worker 가 없으면 없는 worker 에게 이유를 대신 전하라고 붙이지 않는다", async (t) => {
  const absent = await heldNote(t, "absent")
  assert.equal(absent.note, "")
  assert.match(absent.stdout, /7 worker 에게 알리지 않았다/)
})
