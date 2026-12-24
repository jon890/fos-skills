// 머지 뒤 커밋 알림(loop/steps/merged.ts 의 tellLate)을 메모리 git 과 가짜 Orca 로 본다. 머지 알림(tellMerged)은 loop/orch-loop-ci.spec.ts 가 본다.
import assert from "node:assert/strict"
import { mkdirSync, readFileSync, writeFileSync } from "node:fs"
import { basename, dirname, join } from "node:path"
import type { TestContext } from "node:test"
import { MemoryGit } from "../../../../../modules/testkit/git-memory.ts"
import { tempDir } from "../../../../../modules/testkit/temp.ts"
import { memoryLoopRepo, must } from "../../../tests/helpers/loop-tick.ts"
import { test } from "../../../tests/helpers/repo-path-test.ts"
import { renderVerification } from "../../core/verifications.schema.ts"
import type { VerificationEvent } from "../../core/verifications.schema.ts"
import { saveText } from "../../lib/fs.ts"
import { currentRunner, withRun } from "../../lib/proc.ts"
import type { RunResult } from "../../lib/proc.ts"
import { stateFile } from "../../lib/state-layout.ts"
import { verificationFile } from "../../lib/verification/store.ts"
import { LATE_MS, tellLate } from "./merged.ts"
import type { OwnPr, Prs } from "./shared.ts"

const NOW = Date.parse("2026-12-24T00:00:00Z")
const MIN = 60_000
const done = (stdout = "", code = 0): RunResult => ({ code, stdout, stderr: "", timedOut: false })

function setup(t: TestContext) {
  const tmp = tempDir("merged-late-", t)
  const model = new MemoryGit()
  const repo = join(tmp, "repo")
  const { origin } = memoryLoopRepo(model, repo, { "a.txt": "a\n" })
  const env = { ORCH_DIR: join(repo, ".orch"), ORCH_MACHINE_DIR: join(tmp, "machine"), ORCA: "/fake/orca", GH: "/fake/gh" }
  const before = Object.fromEntries(Object.keys(env).map((key) => [key, process.env[key]]))
  Object.assign(process.env, env)
  t.after(() => {
    for (const [key, value] of Object.entries(before)) {
      if (value === undefined) delete process.env[key]
      else process.env[key] = value
    }
  })
  // worker 의 clone. 여기서 push 하고 저장소는 루프의 다른 단계처럼 fetch 만 한다
  const worker = join(tmp, "worker")
  must(model, ["clone", "-q", origin, worker])
  const git = (...args: string[]) => must(model, args, worker).trim()
  const commit = (files: Record<string, string>, message: string): string => {
    for (const [name, text] of Object.entries(files)) {
      mkdirSync(dirname(join(worker, name)), { recursive: true })
      writeFileSync(join(worker, name), text)
    }
    git("add", "-A")
    git("commit", "-q", "-m", message)
    return git("rev-parse", "HEAD")
  }
  const sent: { subject: string; body: string }[] = []
  const calls: string[][] = []
  const world = { sendFails: false }
  const fallback = currentRunner()
  const runner: typeof fallback = (argv, opts) => {
    if (argv[0] === env.ORCA) {
      if (world.sendFails) return done(JSON.stringify({ ok: false, error: { code: "offline", message: "보내지 못했다" } }), 1)
      const option = (name: string) => argv[argv.indexOf(name) + 1]
      sent.push({ subject: option("--subject"), body: option("--body") })
      return done(JSON.stringify({ ok: true, result: { message: { id: "m" } } }))
    }
    calls.push(argv)
    return basename(argv[0]) === "git" ? model.run(argv.slice(1), { cwd: opts?.cwd }) : fallback(argv, opts)
  }
  const merged = (branch: string, pr: number, head: string, minutesAgo = 5, step: "attempt" | "done" | "failed" = "done") => {
    const event: VerificationEvent = { id: "m1", at: new Date(NOW - minutesAgo * MIN).toISOString(), type: "merge", pr, head, step }
    saveText(verificationFile(repo, branch), renderVerification(branch, [event]))
  }
  const file = stateFile(repo, "merged-notified.json")
  return {
    git,
    commit,
    sent,
    calls,
    world,
    merged,
    fetch: () => must(model, ["fetch", "-q", "--prune", "origin"], repo),
    tick: (open: string[] = [], now = NOW) => {
      const prs: Prs & { ok: true } = { ok: true, mine: open.map((branch) => ({ branch }) as OwnPr) }
      return withRun(runner, () => tellLate(repo, "run_x", prs, now))
    },
    save: (value: unknown) => saveText(file, JSON.stringify(value)),
    saved: () => file.read((path) => JSON.parse(readFileSync(path, "utf8")) as Record<string, string>),
  }
}

type Ctx = ReturnType<typeof setup>

// feat 를 만들어 PR 12 로 머지한다. squash 면 기준 브랜치에는 원래 커밋이 아니라 합친 커밋 하나만 남는다
function mergeFeat(c: Ctx, squash = false): string {
  c.git("checkout", "-q", "-b", "feat")
  c.commit({ "b.txt": "b\n" }, "feat: b")
  const head = c.commit({ "c.txt": "c\n" }, "feat: c")
  c.git("push", "-q", "origin", "feat")
  c.git("checkout", "-q", "main")
  if (squash) c.commit({ "b.txt": "b\n", "c.txt": "c\n" }, "feat (#12)")
  else c.git("merge", "-q", "feat")
  c.git("push", "-q", "origin", "main")
  c.merged("feat", 12, head)
  return head
}

for (const squash of [false, true]) {
  test(`${squash ? "스쿼시로 " : ""}머지한 뒤 같은 브랜치에 올라온 커밋을 한 번만 알린다`, (t) => {
    const c = setup(t)
    const head = mergeFeat(c, squash)
    c.fetch()
    assert.equal(c.tick(), null)
    assert.deepEqual(c.sent, [])
    c.git("checkout", "-q", "feat")
    const first = c.commit({ "d.txt": "d\n" }, "fix: d")
    const second = c.commit({ "e.txt": "e\n" }, "fix: e")
    c.git("push", "-q", "origin", "feat")
    c.fetch()
    assert.equal(c.tick(), null)
    assert.equal(c.sent.length, 1)
    assert.equal(
      c.sent[0].body,
      `#12 머지한 뒤 브랜치 feat 에 커밋 2개(${second.slice(0, 7)} fix: e, ${first.slice(0, 7)} fix: d)가 더 올라왔다. 머지한 HEAD 는 ${head.slice(0, 8)} 이고 이 커밋은 기준 브랜치에 없다. 다음: 커밋을 읽고 필요한 고침이면 새 PR 로 연다`,
    )
    assert.equal(c.tick(), null)
    assert.equal(c.sent.length, 1)
    // GitHub 를 부르거나 fetch 하지 않는다
    assert.ok(c.calls.every((argv) => basename(argv[0]) === "git" && !argv.includes("fetch")))
  })
}

test("지운 브랜치에 같은 이름으로 다시 올라온 커밋도 알리고, 더 올라오면 다시 알린다", (t) => {
  const c = setup(t)
  mergeFeat(c)
  c.git("push", "-q", "origin", "--delete", "feat")
  c.fetch()
  assert.equal(c.tick(), null)
  assert.deepEqual(c.sent, [])
  c.git("checkout", "-q", "feat")
  c.commit({ "d.txt": "d\n" }, "fix: d")
  c.git("push", "-q", "origin", "feat")
  c.fetch()
  assert.equal(c.tick(), null)
  assert.match(c.sent[0].body, /커밋 1개\(\w+ fix: d\)/)
  c.commit({ "e.txt": "e\n" }, "fix: e")
  c.git("push", "-q", "origin", "feat")
  c.fetch()
  assert.equal(c.tick(), null)
  assert.equal(c.sent.length, 2)
  assert.match(c.sent[1].body, /커밋 2개/)
})

test("이미 머지한 커밋을 rebase 해 다시 올렸거나 기준 브랜치를 합치기만 했으면 알리지 않는다", (t) => {
  const c = setup(t)
  mergeFeat(c, true)
  c.fetch()
  // 같은 변경을 순서만 바꿔 다시 만들면 커밋 번호가 모두 달라진다
  c.git("checkout", "-q", "-b", "again", "main~1")
  c.commit({ "c.txt": "c\n" }, "feat: c")
  const rebased = c.commit({ "b.txt": "b\n" }, "feat: b")
  c.git("push", "-q", "--force", "origin", "again:feat")
  c.fetch()
  assert.equal(c.tick(), null)
  c.git("checkout", "-q", "main")
  c.commit({ "z.txt": "z\n" }, "main 에만 있는 일")
  c.git("push", "-q", "origin", "main")
  c.git("checkout", "-q", "again")
  c.git("merge", "-q", "main")
  assert.notEqual(c.git("rev-parse", "HEAD"), rebased)
  c.git("push", "-q", "origin", "again:feat")
  c.fetch()
  assert.equal(c.tick(), null)
  assert.deepEqual(c.sent, [])
})

test("열린 PR 이 있는 브랜치, 실패한 머지, 확인하는 기간이 지난 머지는 보지 않는다", (t) => {
  const c = setup(t)
  const head = mergeFeat(c)
  c.git("checkout", "-q", "feat")
  c.commit({ "d.txt": "d\n" }, "fix: d")
  c.git("push", "-q", "origin", "feat")
  c.fetch()
  assert.equal(c.tick(["feat"]), null)
  assert.equal(c.tick([], NOW + LATE_MS), null)
  c.merged("feat", 12, head, 5, "failed")
  assert.equal(c.tick(), null)
  assert.deepEqual(c.sent, [])
  // 볼 머지가 없으면 git 도 부르지 않는다
  assert.deepEqual(c.calls, [])
})

test("보내지 못하면 적지 않고 다음 틱에 다시 보낸다", (t) => {
  const c = setup(t)
  mergeFeat(c)
  c.git("checkout", "-q", "feat")
  c.commit({ "d.txt": "d\n" }, "fix: d")
  c.git("push", "-q", "origin", "feat")
  c.fetch()
  c.world.sendFails = true
  assert.match(c.tick() ?? "", /#12: 머지 뒤 올라온 커밋을 알리지 못했다/)
  c.world.sendFails = false
  assert.equal(c.tick(), null)
  assert.equal(c.sent.length, 1)
})

test("큐를 거치지 않은 머지는 머지 알림이 적어 둔 HEAD 로 확인하고, 기간이 지난 기록은 지운다", (t) => {
  const c = setup(t)
  const head = mergeFeat(c)
  c.merged("other", 9, head)
  c.git("checkout", "-q", "feat")
  c.git("checkout", "-q", "-b", "direct")
  const tip = c.commit({ "d.txt": "d\n" }, "fix: d")
  c.git("push", "-q", "origin", "direct")
  c.fetch()
  const at = new Date(NOW - MIN).toISOString()
  const old = new Date(NOW - LATE_MS).toISOString()
  c.save({ "7": "CLOSED 2020-01-01T00:00:00Z", "head:20": `${head} direct ${at}`, "head:3": `${head} gone ${old}`, "late:3": `${head} ${old}` })
  assert.equal(c.tick(), null)
  assert.equal(c.sent.length, 1)
  assert.match(c.sent[0].body, /^#20 머지한 뒤 브랜치 direct 에 커밋 1개/)
  assert.deepEqual(c.saved(), { "7": "CLOSED 2020-01-01T00:00:00Z", "head:20": `${head} direct ${at}`, "late:20": `${tip} ${new Date(NOW).toISOString()}` })
})
