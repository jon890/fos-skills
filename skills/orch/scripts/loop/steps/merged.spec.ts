// 머지 알림 가운데 목록에서 빠진 PR 을 GitHub 가 OPEN 으로 답한 경우와, 머지 뒤 커밋 알림(tellLate)을 본다. 나머지 알림은 orch-loop-ci.spec.ts 가 본다.
// git, orca, GitHub 는 메모리 가짜가 답한다. 앞의 틱은 이 프로세스에서 돌고(tests/helpers/loop-tick.ts) 프로세스를 띄우지 않는다.

import assert from "node:assert/strict"
import { mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { basename, dirname, join } from "node:path"
import type { TestContext } from "node:test"
import { codexWeekly } from "../../../tests/fixtures/codex-cap.ts"
import { MemoryGit } from "../../../../../modules/testkit/git-memory.ts"
import { tempDir } from "../../../../../modules/testkit/temp.ts"
import type { MemoryFailure } from "../../../tests/fixtures/github-memory-model.ts"
import { memoryCalls, memoryOf, writeMemorySpec } from "../../../tests/fixtures/github-spec.ts"
import { cloudWorld } from "../../../tests/helpers/cloud-world.ts"
import { noticeHead } from "../../../tests/helpers/notice-head.ts"
import { memoryLoopRepo, must, tickCall } from "../../../tests/helpers/loop-tick.ts"
import { test } from "../../../tests/helpers/repo-path-test.ts"
import type { LoopState } from "../../core/loop.schema.ts"
import { renderVerification } from "../../core/verifications.schema.ts"
import type { VerificationEvent } from "../../core/verifications.schema.ts"
import { withLocker } from "../../lib/flock.ts"
import { jsonOf, saveText } from "../../lib/fs.ts"
import { currentRunner, RunDeadline, withRun } from "../../lib/proc.ts"
import type { RunResult } from "../../lib/proc.ts"
import { stateFile } from "../../lib/state-layout.ts"
import { verificationFile } from "../../lib/verification/store.ts"
import { context, initialState, stepContext } from "./context.ts"
import { LATE_MS, notifyMerged, tellLate } from "./merged.ts"
import type { OwnPr, Prs } from "./shared.ts"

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
  // deadline 은 부른 쪽의 전체 시한이 끝나는 자리다. writeFail 을 켜면 알림이 간 뒤부터 기록 쓰기만 계속 실패한다
  // noticeFail 을 켜면 코디네이터에게 보내는 알림이 실패한다. recordFail 을 켜면 그 알림이 간 뒤 merged-notified.json 을 쓸 수 없게 된다
  const net: { timeout: boolean; noticeFail: boolean; recordFail: boolean; writeFail: boolean; deadline: "worker-show" | "send" | null } = {
    timeout: false,
    noticeFail: false,
    recordFail: false,
    writeFail: false,
    deadline: null,
  }
  const blocked = join(repo, ".orch", "state", `merged-notified.json.${process.pid}.tmp`)
  const freeRecord = () => rmSync(blocked, { recursive: true })
  const notices: string[] = []
  const reply = (result: unknown): RunResult => ({ code: 0, stdout: `${JSON.stringify({ ok: true, result })}\n`, stderr: "", timedOut: false })
  const row = { resource: { worktreeId: `wt::${path}` }, dispatchId: "d1", dispatchStatus: "running", taskId: "t1" }
  const orca = (args: string[]): RunResult => {
    const opt = (name: string) => (args.includes(name) ? args[args.indexOf(name) + 1] : "")
    if (args[1] === "send" && opt("--to") === "dispatch:d1") sent.push(opt("--body"))
    if (args[1] === "send" && opt("--to") === "dispatch:d1" && net.timeout) return { code: 124, stdout: "", stderr: "", timedOut: true }
    if (net.deadline === args[1] && (args[1] === "worker-show" || opt("--to") === "dispatch:d1")) throw new RunDeadline()
    if (args[1] === "send" && args.includes("--payload")) {
      if (net.noticeFail) return { code: 1, stdout: "", stderr: "offline", timedOut: false }
      notices.push(`${(JSON.parse(opt("--payload")) as { kind: string }).kind} ${noticeHead(opt("--body"))}`)
      if (net.writeFail) mkdirSync(blocked, { recursive: true })
      if (net.recordFail) {
        const file = join(repo, ".orch", "state", "merged-notified.json")
        rmSync(file)
        mkdirSync(file)
      }
    }
    if (args[1] === "send") return reply({ message: { id: "m" } })
    if (args[1] === "worker-list") return reply({ workers: [row], page: {} })
    if (args[1] === "worker-show")
      return reply({
        dispatch: { id: "d1", status: "running", runId: "r" },
        worker: { worktreeId: row.resource.worktreeId, agentTerminalHandle: "", startOptions: { agent: (row as { projection?: { provider: { id: string } } }).projection?.provider.id } },
      })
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
  const views = () => memoryCalls(env.GITHUB_MEMORY_CALLS!).filter((call) => call.method === "pulls.viewJson" && call.args[1] === "state,headRefName,mergeCommit,headRefOid,isCrossRepository").length
  const record = () => (JSON.parse(readFileSync(join(repo, ".orch", "state", "merged-notified.json"), "utf8")) as Record<string, string>)["1"]
  // 머지 알림이 갔는지 모른다고 코디네이터에게 낸 알림
  const unsure = () => notices.filter((text) => text.includes("갔는지 모른다"))
  // 틱이 결과 줄을 내고 끝났는지 보는 상태 파일
  // 갔는지 모른다는 알림을 아직 보내지 못한 PR 들
  const owed = (...prs: number[]) =>
    saveText(stateFile(repo, "merged-notified.json"), `${JSON.stringify(Object.fromEntries(prs.map((n) => [`unsure:${n}`, `r d${n} 시간 초과 ${new Date(START).toISOString()}`])))}\n`)
  const loopFile = () => readFileSync(join(repo, ".orch", "state", "loop.json"), "utf8")
  // 선택 창에 막혀 다시 보내기를 기다리던 PR 로 만든다
  const waiting = () => saveText(stateFile(repo, "merged-notified.json"), `${JSON.stringify({ 1: `WAITING d1 ${new Date(START).toISOString()}` })}\n`)
  return { tick, sent, views, record, net, unsure, loopFile, waiting, owed, freeRecord, notices, env, row }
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

test("Codex 주간 상한에 이르렀으면 쉬는 Codex worker 에게 머지를 알리지 않고, 다시 보내거나 다른 제공자로 바꾸지도 않는다", async (t) => {
  const { tick, sent, record, notices, env, row } = setup(t)
  Object.assign(row, { projection: { provider: { id: "codex" } } })
  env.ORCH_MACHINE_CONFIG = join(env.ORCH_MACHINE_DIR!, "config.json")
  // 임시 머신 설정에서도 실제 디스크 여유에 따라 정리 프로세스를 띄우지 않는다.
  codexWeekly(env, { now: START, config: { machine: { disk_free_gb: 0 } } })
  await tick(0, true)
  await tick(5, false, "MERGED")
  assert.match(record(), /^MERGED d1 Codex 주간 상한/)
  await tick(8, false, "MERGED")
  assert.deepEqual(sent, [])
  // 틱이 상한 단계를 부른다. 바꾸려 했으면 MOVED 나 FAIL 이 함께 온다
  assert.deepEqual(notices.map((text) => /CODEX-CAP-\w+/.exec(text)?.[0]).filter(Boolean), ["CODEX-CAP-REACHED"])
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
  const { tick, sent, record, net, unsure } = setup(t)
  await tick(0, true)
  await tick(5, false)
  net.timeout = true
  await tick(10, false, "MERGED")
  const first = sent.length
  assert.ok(first > 0)
  assert.match(record(), /^MERGED d1 종료 코드 (?:4|5|124) /)
  // 갔는지 모르는 것을 말없이 넘기지 않는다
  assert.deepEqual(unsure(), ["MERGED-UNSURE #1 d1 에 머지 알림이 갔는지 모른다(종료 코드 4). worker 화면을 확인한 뒤 필요할 때만 전한다"])
  await tick(15, false, "MERGED")
  assert.equal(sent.length, first)
  assert.equal(unsure().length, 1)
})

test("머지 알림이 갔는지 모른다는 말을 코디네이터에게 보내지 못하면, worker 에게 다시 보내지 않고 그 말만 다음 틱에 보낸다", async (t) => {
  const { tick, sent, net, unsure } = setup(t)
  await tick(0, true)
  net.timeout = true
  net.noticeFail = true
  await tick(5, false, "MERGED")
  await tick(10, false, "MERGED")
  assert.deepEqual(unsure(), [])
  net.timeout = false
  net.noticeFail = false
  await tick(15, false, "MERGED")
  await tick(20, false, "MERGED")
  assert.equal(unsure().length, 1)
  assert.equal(sent.length, 1)
})

test("갔는지 모르는 머지 알림의 기록을 쓰지 못해도 틱을 끝내지 않는다", async (t) => {
  const { tick, net, unsure, loopFile } = setup(t)
  await tick(0, true)
  net.timeout = true
  net.recordFail = true
  await tick(5, false, "MERGED")
  assert.equal(unsure().length, 1)
  const loop = JSON.parse(loopFile()) as { errors?: Record<string, string | null> }
  assert.deepEqual(
    Object.entries(loop.errors ?? {}).filter(([key, value]) => key.startsWith("tick") && value),
    [],
  )
})

test("막혔던 머지 알림을 다시 보내다 전체 시한이 끝나면 다시 보내지 않고 한 번 알린다", async (t) => {
  const { tick, sent, record, net, unsure, waiting } = setup(t)
  waiting()
  net.deadline = "send"
  await tick(5, false, "MERGED")
  net.deadline = null
  await tick(10, false, "MERGED")
  assert.equal(sent.length, 1)
  assert.match(record(), /^MERGED d1 종료 코드 124 /)
  assert.deepEqual(unsure(), ["MERGED-UNSURE #1 d1 에 머지 알림이 갔는지 모른다(시간 초과). worker 화면을 확인한 뒤 필요할 때만 전한다"])
})

test("막혔던 머지 알림을 보내기 전에 전체 시한이 끝났으면 다음 틱에 다시 보낸다", async (t) => {
  const { tick, sent, record, net, unsure, waiting } = setup(t)
  waiting()
  net.deadline = "worker-show"
  await tick(5, false, "MERGED")
  assert.match(record(), /^WAITING d1 종료 코드 124 /)
  net.deadline = null
  await tick(10, false, "MERGED")
  assert.equal(sent.length, 1)
  assert.deepEqual(unsure(), [])
})

test("갔는지 모른다고 알린 표시를 계속 지우지 못해도 틱마다 다시 알리지 않는다", async (t) => {
  const { tick, net, unsure, loopFile, freeRecord } = setup(t)
  await tick(0, true)
  net.timeout = true
  net.writeFail = true
  await tick(5, false, "MERGED")
  await tick(10, false, "MERGED")
  await tick(15, false, "MERGED")
  assert.equal(unsure().length, 1)
  net.writeFail = false
  freeRecord()
  await tick(20, false, "MERGED")
  assert.equal(unsure().length, 1)
  assert.equal((JSON.parse(loopFile()) as { errors: Record<string, unknown> }).errors["told:merged"], null)
})

test("PR 이 여럿이어도 쓰기가 회복된 틱에 이미 알린 PR 을 다시 알리지 않는다", async (t) => {
  const { tick, net, unsure, owed, freeRecord } = setup(t)
  owed(1, 2, 3)
  net.writeFail = true
  await tick(5, true)
  await tick(10, true)
  assert.equal(unsure().length, 3)
  net.writeFail = false
  freeRecord()
  await tick(15, true)
  await tick(20, true)
  assert.equal(unsure().length, 3)
})

// ---- 머지 뒤 커밋 ----

const NOW = Date.parse("2026-12-24T00:00:00Z")
const MIN = 60_000
const done = (stdout = "", code = 0): RunResult => ({ code, stdout, stderr: "", timedOut: false })

function lateSetup(t: TestContext) {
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
  // gitFails 에 적은 git 명령이 실패한다
  const world = { sendFails: false, gitFails: "" }
  const fallback = currentRunner()
  const runner: typeof fallback = (argv, opts) => {
    if (argv[0] === env.ORCA) {
      if (world.sendFails) return done(JSON.stringify({ ok: false, error: { code: "offline", message: "보내지 못했다" } }), 1)
      const option = (name: string) => argv[argv.indexOf(name) + 1]
      sent.push({ subject: option("--subject"), body: option("--body") })
      return done(JSON.stringify({ ok: true, result: { message: { id: "m" } } }))
    }
    calls.push(argv)
    if (world.gitFails && argv.includes(world.gitFails)) return done("", 128)
    return basename(argv[0]) === "git" ? model.run(argv.slice(1), { cwd: opts?.cwd }) : fallback(argv, opts)
  }
  const merged = (branch: string, pr: number, head: string, minutesAgo = 5, step: "attempt" | "done" | "failed" = "done") => {
    const event: VerificationEvent = { id: "m1", at: new Date(NOW - minutesAgo * MIN).toISOString(), type: "merge", pr, head, step }
    saveText(verificationFile(repo, branch), renderVerification(branch, [event]))
  }
  const events = (branch: string, rows: VerificationEvent[]) => saveText(verificationFile(repo, branch), renderVerification(branch, rows))
  const file = stateFile(repo, "merged-notified.json")
  return {
    git,
    commit,
    sent,
    calls,
    world,
    merged,
    events,
    fetch: () => must(model, ["fetch", "-q", "--prune", "origin"], repo),
    tick: (open: string[] = [], now = NOW, others: string[] = []) => {
      const rows = (branches: string[]) => branches.map((branch) => ({ branch }) as OwnPr)
      const prs: Prs & { ok: true } = { ok: true, mine: rows(open), ...(others.length > 0 && { others: rows(others) }) }
      return withRun(runner, () => tellLate(repo, "run_x", prs, now))
    },
    save: (value: unknown) => saveText(file, JSON.stringify(value)),
    saved: () => file.read((path) => JSON.parse(readFileSync(path, "utf8")) as Record<string, string>),
  }
}

type Ctx = ReturnType<typeof lateSetup>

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
    const c = lateSetup(t)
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
      `#12 머지한 뒤 브랜치 feat 에 커밋 2개(${second.slice(0, 7)} fix: e, ${first.slice(0, 7)} fix: d)가 더 올라왔다. 머지한 HEAD 는 ${head.slice(0, 8)} 이고 이 커밋은 기준 브랜치에 없다. 다음: 커밋을 읽고 이 PR 의 고침이면 새 PR 로 연다. 같은 이름의 브랜치에서 시작한 새 작업이면 둔다`,
    )
    assert.equal(c.tick(), null)
    assert.equal(c.sent.length, 1)
    // GitHub 를 부르거나 fetch 하지 않는다
    assert.ok(c.calls.every((argv) => basename(argv[0]) === "git" && !argv.includes("fetch")))
  })
}

test("지운 브랜치에 같은 이름으로 다시 올라온 커밋도 알리고, 더 올라오면 다시 알린다", (t) => {
  const c = lateSetup(t)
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
  const c = lateSetup(t)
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
  const c = lateSetup(t)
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
  const c = lateSetup(t)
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
  const c = lateSetup(t)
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

test("머지한 뒤 그 브랜치에 다른 검증 기록이 더 쌓여도 올라온 커밋을 알리고, PR 번호가 없는 머지는 알리지 않는다", (t) => {
  const c = lateSetup(t)
  const head = mergeFeat(c)
  c.git("checkout", "-q", "feat")
  c.commit({ "d.txt": "d\n" }, "fix: d")
  c.git("push", "-q", "origin", "feat")
  c.fetch()
  const at = new Date(NOW - 5 * MIN).toISOString()
  c.events("feat", [{ id: "m1", at, type: "merge", pr: null, head, step: "done" }])
  assert.equal(c.tick(), null)
  assert.deepEqual(c.sent, [])
  c.events("feat", [
    { id: "m1", at, type: "merge", pr: 12, head, step: "done" },
    { id: "s1", at, type: "request", pr: 12, round: "r1", source: "worker", key: "d1", reason: "다시 본다" },
  ])
  assert.equal(c.tick(), null)
  assert.equal(c.sent.length, 1)
})

test("같은 브랜치를 여러 번 머지했으면 마지막 머지의 HEAD 뒤에 올라온 커밋만 센다", (t) => {
  const c = lateSetup(t)
  const first = mergeFeat(c)
  c.git("checkout", "-q", "feat")
  const second = c.commit({ "d.txt": "d\n" }, "fix: d")
  c.git("push", "-q", "origin", "feat")
  c.fetch()
  const newer = `${second} feat ${new Date(NOW - MIN).toISOString()}`
  const older = `${first} feat ${new Date(NOW - 9 * MIN).toISOString()}`
  // 큐가 남긴 5분 전의 머지(#12)보다 나중에 큐를 거치지 않고 #21 을 머지했다
  for (const record of [
    { "head:20": older, "head:21": newer },
    { "head:21": newer, "head:20": older },
  ]) {
    c.save(record)
    assert.equal(c.tick(), null)
    assert.deepEqual(c.sent, [])
  }
  const third = c.commit({ "e.txt": "e\n" }, "fix: e")
  c.git("push", "-q", "origin", "feat")
  c.fetch()
  assert.equal(c.tick(), null)
  assert.deepEqual(
    c.sent.map((one) => one.body.slice(0, one.body.indexOf(")") + 1)),
    [`#21 머지한 뒤 브랜치 feat 에 커밋 1개(${third.slice(0, 7)} fix: e)`],
  )
})

test("남이 그 브랜치로 연 PR 이 열려 있으면 뒤에 올라온 커밋을 알리지 않는다", (t) => {
  const c = lateSetup(t)
  mergeFeat(c)
  c.git("checkout", "-q", "feat")
  c.commit({ "d.txt": "d\n" }, "fix: d")
  c.git("push", "-q", "origin", "feat")
  c.fetch()
  assert.equal(c.tick([], NOW, ["feat"]), null)
  assert.deepEqual(c.sent, [])
})

test("원격 브랜치 목록이나 커밋을 읽지 못한 틱에는 이유를 내고, 읽은 다음 틱에 알린다", (t) => {
  const c = lateSetup(t)
  mergeFeat(c)
  c.git("checkout", "-q", "feat")
  c.commit({ "d.txt": "d\n" }, "fix: d")
  c.git("push", "-q", "origin", "feat")
  c.fetch()
  c.world.gitFails = "for-each-ref"
  assert.match(c.tick() ?? "", /^원격 브랜치 목록을 읽지 못했다/)
  c.world.gitFails = "cherry"
  assert.match(c.tick() ?? "", /^#12: 머지 뒤 올라온 커밋을 확인하지 못했다/)
  assert.deepEqual(c.sent, [])
  c.world.gitFails = ""
  assert.equal(c.tick(), null)
  assert.equal(c.sent.length, 1)
})

// ---- 단계를 바로 부르는 머지 알림 ----
// 틱 전체 대신 notifyMerged 만 돌려 GitHub, worker 목록, 맡은 Run 의 답을 틱마다 바꾼다

type Merge = Record<string, unknown> | null
type Worker = { branch: string; run: string; status?: string }

function direct(t: TestContext) {
  const world = cloudWorld()
  t.after(() => world.close())
  const file = stateFile(world.repo, "merged-notified.json")
  const merge = (branch: string, edit: Record<string, unknown> = {}): Merge => ({ state: "MERGED", headRefName: branch, mergeCommit: { oid: "c0ffee" }, ...edit })
  const c = {
    runs: ["run_a"] as (string | null)[],
    workers: [{ branch: "feat-1", run: "run_a" }] as Worker[],
    prs: { 1: merge("feat-1") } as Record<string, Merge>,
    // 없으면 목록이 실패한다
    lists: true,
    trees: true,
    // feat-7 에 머지한 HEAD 뒤의 커밋이 하나 있다
    late: false,
    // worker 에게 보내는 답. lost 는 갔는지 모르는 것, refused 는 가지 않은 것이다
    send: "ok" as "ok" | "lost" | "refused",
    noticeFails: false,
    previous: {} as Record<string, unknown>,
    // worker 에게 간 글과 코디네이터에게 간 알림
    sent: [] as { dispatch: string; run: string; body: string }[],
    notices: [] as { run: string; text: string }[],
    merge,
    save: (value: unknown) => saveText(file, JSON.stringify(value)),
    saved: () => (jsonOf(file) ?? {}) as Record<string, string>,
    // gone 은 앞 틱의 ci 에 있던 PR, open 은 이번 틱에 열려 있는 내 PR 이다. 앞 틱의 오류는 다음 틱에 넘긴다
    tick: async (gone: number[], open: number[] = [], before?: () => void) => {
      world.github = memoryOf({ state: { user: "octo", prs: c.prs as never } })
      before?.()
      const { errors } = await world.run(async () => {
        const ctx = stepContext(context(world.repo, "run_a", undefined), 1)
        const runs = c.runs.map((run) => ({ run, specsDir: null }))
        const loaded = { ci: Object.fromEntries(gone.map((n) => [n, { head: "a".repeat(40), state: "passed" }])) } as unknown as LoopState
        const mine = open.map((number) => ({ number, branch: `feat-${number}` }) as OwnPr)
        return notifyMerged({ ...ctx, runs, primary: runs[0].run, loaded, previous: c.previous, lookup: { runs, rows: new Map() } }, { ...initialState(), prs: { ok: true, mine } })
      })
      c.previous = errors
      return errors[`merged${c.runs[0] ? `@${c.runs[0]}` : ""}`] ?? null
    },
    views: () => world.github.calls.filter((call) => call.method === "pulls.viewJson").map((call) => call.args[0]),
    empty: () => {
      const view = world.github.pulls.viewJson
      world.github.pulls.viewJson = ((n, fields, read) => (String(n) === "1" ? { ok: true, value: "" } : view(n, fields, read))) as typeof view
    },
    explode: () =>
      void (world.github.pulls.viewJson = () => {
        throw new Error("연결이 끊겼다")
      }),
    fail: (failure: MemoryFailure) => world.github.failNext("pulls.viewJson", failure),
    pulls: () => world.github.pulls,
  }
  const at = (branch: string) => join(world.root, branch)
  const id = (one: Worker) => `d-${one.branch}`
  const reply = (result: unknown) => done(JSON.stringify({ ok: true, result }))
  world.extra = (argv) => {
    if (argv.includes("worktree") && argv.includes("list") && !c.trees) return done("", 128)
    if (argv.includes("worktree") && argv.includes("list"))
      return done(c.workers.map((one) => `worktree ${at(one.branch)}\nbranch refs/heads/${one.branch}\n\n`).join("") || `worktree ${world.repo}\nbranch refs/heads/main\n\n`)
    if (argv.includes("for-each-ref")) return done(c.late ? `${"f".repeat(40)} refs/remotes/origin/feat-7\n` : "")
    if (argv.includes("cherry")) return done(`+ ${"f".repeat(40)}\n`)
    if (argv.includes("log")) return done(`${"f".repeat(40)} fffffff fix: 뒤에 올린 커밋\n`)
    if (basename(argv[0]) !== "orca") return null
    const opt = (name: string) => (argv.includes(name) ? argv[argv.indexOf(name) + 1] : "")
    const row = (one: Worker) => ({ resource: { worktreeId: `wt::${at(one.branch)}` }, dispatchId: id(one), dispatchStatus: one.status ?? "running", taskId: `t-${one.branch}` })
    if (argv[2] === "worker-list") return c.lists ? reply({ workers: c.workers.filter((one) => one.run === opt("--run")).map(row), page: {} }) : done("", 1)
    if (argv[2] === "worker-show") {
      const one = c.workers.find((own) => id(own) === opt("--dispatch"))!
      return reply({ dispatch: { id: id(one), status: "running", runId: one.run }, worker: { worktreeId: row(one).resource.worktreeId, agentTerminalHandle: "" } })
    }
    if (argv[2] === "check" || argv[2] === "inbox") return reply({ messages: [] })
    if (argv[2] !== "send") return reply({})
    if (argv.includes("--payload")) {
      if (c.noticeFails) return done("", 1)
      c.notices.push({ run: opt("--to"), text: noticeHead(opt("--body")) })
    } else {
      if (c.send === "refused") return done(JSON.stringify({ ok: false, error: { code: "worker_gone", message: "없다" } }), 1)
      c.sent.push({ dispatch: opt("--to"), run: opt("--run"), body: opt("--body") })
      if (c.send === "lost") return { code: 124, stdout: "", stderr: "", timedOut: true }
    }
    return reply({ message: { id: "m" } })
  }
  return c
}

test("다른 Run 의 worker 에게는 그 Run 으로 머지를 알리고, 갔는지 모른다는 말도 그 Run 에 보내되 등록에서 빠졌으면 주 Run 에 보낸다", async (t) => {
  for (const later of [["run_a", "run_b"], ["run_a"]]) {
    const c = direct(t)
    c.runs = ["run_a", "run_b"]
    c.workers = [{ branch: "feat-1", run: "run_b" }]
    c.send = "lost"
    c.noticeFails = true
    assert.equal(await c.tick([1]), null)
    assert.deepEqual([c.sent.map(({ dispatch, run }) => [dispatch, run]), c.notices], [[["dispatch:d-feat-1", "run_b"]], []])
    c.noticeFails = false
    c.runs = later
    await c.tick([])
    await c.tick([])
    assert.deepEqual([c.notices.map((one) => one.run), c.sent.length], [[`run:${later.at(-1)}`], 1])
  }
})

test("표시를 지우지 못해 들고 있던 것과 다른 새 전송이면 갔는지 모른다고 다시 알린다", async (t) => {
  const c = direct(t)
  const [old, now] = ["run_a d1 시간 초과 2026-12-24T00:00:00.000Z", "run_a d2 시간 초과 2026-12-24T01:00:00.000Z"]
  c.previous = { "told:merged": JSON.stringify({ "unsure:1": old, "unsure:2": old }) }
  c.save({ "unsure:1": old, "unsure:2": now })
  await c.tick([])
  assert.deepEqual(
    c.notices.map((one) => /#\d d\d/.exec(one.text)?.[0]),
    ["#2 d2"],
  )
  assert.deepEqual(c.saved(), {})
})

test("PR 을 조회하지 못한 틱에는 이유를 내고 뒤 PR 은 알리며, 다음 틱에 앞 PR 을 다시 조회해 알린다", async (t) => {
  for (const broken of [(c: ReturnType<typeof direct>) => c.fail({ kind: "exit", code: 1, stderr: "HTTP 502" }), (c: ReturnType<typeof direct>) => c.empty()]) {
    const c = direct(t)
    c.workers.push({ branch: "feat-2", run: "run_a" })
    c.prs[2] = c.merge("feat-2")
    assert.match((await c.tick([1, 2], [], () => broken(c))) ?? "", /^#1: /)
    assert.deepEqual(
      c.sent.map((one) => one.dispatch),
      ["dispatch:d-feat-2"],
    )
    assert.equal(await c.tick([]), null)
    assert.deepEqual(
      c.sent.map((one) => one.dispatch),
      ["dispatch:d-feat-2", "dispatch:d-feat-1"],
    )
  }
})

test("워크트리나 worker 목록을 읽지 못한 틱에는 이유를 내고 기다린다. 워크트리가 없는 PR 은 worker 목록과 상관없이 끝낸다", async (t) => {
  const c = direct(t)
  c.prs[2] = c.merge("feat-2")
  c.lists = false
  assert.equal(await c.tick([1, 2]), "#1: worker 목록을 읽지 못했다")
  assert.match(c.saved()[1], /^WAITING /)
  assert.match(c.saved()[2], /^MERGED /)
  c.lists = true
  c.trees = false
  assert.equal(await c.tick([]), "#1: 워크트리 목록을 읽지 못했다")
  assert.deepEqual(c.sent, [])
  c.trees = true
  assert.equal(await c.tick([]), null)
  assert.equal(c.sent.length, 1)
})

test("끝난 dispatch 와 Run 을 모르는 worker 에게는 보내지 않고, 뒤 PR 은 머지 커밋을 읽지 못했어도 알린다", async (t) => {
  const c = direct(t)
  c.workers = [
    { branch: "feat-1", run: "run_a", status: "completed" },
    { branch: "feat-2", run: "run_a" },
  ]
  c.prs[2] = c.merge("feat-2", { mergeCommit: null })
  assert.equal(await c.tick([1, 2]), null)
  assert.deepEqual(
    c.sent.map((one) => one.dispatch),
    ["dispatch:d-feat-2"],
  )
  assert.match(c.saved()[1], /^MERGED /)
  c.runs = [null, "run_a"]
  c.workers = [{ branch: "feat-3", run: "" }]
  c.prs[3] = c.merge("feat-3")
  assert.equal(await c.tick([3]), null)
  assert.equal(c.sent.length, 1)
})

test("맡은 Run 이 없는 틱에는 머지를 판정하지 않고, Run 이 생긴 틱에 알린다", async (t) => {
  const c = direct(t)
  c.runs = [null]
  assert.equal(await c.tick([1]), null)
  assert.deepEqual([c.views(), c.saved()], [[], {}])
  c.runs = ["run_a"]
  await c.tick([1])
  assert.equal(c.sent.length, 1)
})

test("처음 보내다 거절된 머지 알림은 이유를 내고 되풀이하지 않는다. OPEN 을 기다리던 PR 도 그때가 처음이다", async (t) => {
  for (const before of [{}, { 1: `WAITING OPEN ${new Date().toISOString()}` }]) {
    const c = direct(t)
    c.save(before)
    c.send = "refused"
    assert.match((await c.tick([1])) ?? "", /^#1: d-feat-1 에 머지를 알리지 못했다\(종료 코드 5\)$/)
    assert.match(c.saved()[1], /^MERGED d-feat-1 종료 코드 5 /)
    c.send = "ok"
    assert.equal(await c.tick([1]), null)
    assert.deepEqual([c.sent, c.views()], [[], []])
  }
})

test("막혀서 기다리던 머지 알림은 묵은 열린 목록에 그 PR 이 다시 나와도 잃지 않는다", async (t) => {
  const c = direct(t)
  c.save({ 1: `WAITING d-feat-1 ${new Date().toISOString()}` })
  await c.tick([], [1])
  assert.deepEqual([c.views(), c.sent], [[], []])
  c.send = "refused"
  await c.tick([1])
  c.send = "ok"
  await c.tick([])
  assert.equal(c.sent.length, 1)
})

test("기다리던 PR 이 머지 없이 닫혔거나 언제부터 OPEN 으로 읽혔는지 알 수 없으면 더 조회하지 않는다", async (t) => {
  for (const [state, waiting] of [
    ["CLOSED", "WAITING PR 조회 2026-12-24T00:00:00Z"],
    ["OPEN", "WAITING OPEN 모름"],
  ]) {
    const c = direct(t)
    c.prs[1] = c.merge("feat-1", { state })
    c.save({ 1: waiting })
    await c.tick([])
    assert.deepEqual(c.views(), ["1"])
    await c.tick([])
    assert.deepEqual([c.views(), c.sent], [[], []])
  }
})

test("머지한 HEAD 는 이 저장소의 브랜치일 때만 처음 본 값으로 적고, fork 의 PR 이나 HEAD 를 모르는 PR 은 적지 않는다", async (t) => {
  const c = direct(t)
  c.workers = [{ branch: "feat-9", run: "run_a" }]
  const headRefOid = "b".repeat(40)
  const first = `${"c".repeat(40)} feat-4 ${new Date(Date.now() - MIN).toISOString()}`
  c.prs = {
    1: c.merge("feat-1", { headRefOid }),
    2: c.merge("feat-2", { headRefOid, isCrossRepository: true }),
    3: c.merge("feat-3", { headRefOid: "" }),
    4: c.merge("feat-4", { headRefOid }),
    5: c.merge("feat-5"),
  }
  c.save({ "head:4": first })
  assert.equal(await c.tick([1, 2, 3, 4, 5]), null)
  const heads = Object.entries(c.saved()).filter(([key]) => key.startsWith("head:"))
  assert.deepEqual(
    heads.map(([key, value]) => [key, value.split(" ").slice(0, 2).join(" ")]),
    [
      ["head:4", `${"c".repeat(40)} feat-4`],
      ["head:1", `${headRefOid} feat-1`],
    ],
  )
  assert.equal(c.saved()["head:4"], first)
})

test("머지 알림의 조회가 예외로 끝나도 같은 틱에 머지 뒤 커밋을 알리고 이유를 낸다", async (t) => {
  const c = direct(t)
  c.late = true
  c.save({ "head:7": `${"a".repeat(40)} feat-7 ${new Date(Date.now() - MIN).toISOString()}` })
  assert.match((await c.tick([1], [], () => c.explode())) ?? "", /연결이 끊겼다/)
  assert.deepEqual(
    c.notices.map((one) => one.text.slice(0, one.text.indexOf(" 에 "))),
    ["#7 머지한 뒤 브랜치 feat-7"],
  )
})

test("한 worker 에게 머지 알림이 갔는지 모르는 틱이 다음 PR 의 조회에서 예외로 끝나도 그 worker 에게 다시 보내지 않는다", async (t) => {
  const c = direct(t)
  c.workers.push({ branch: "feat-2", run: "run_a" })
  c.prs[2] = c.merge("feat-2")
  c.send = "lost"
  const breaks = () => {
    const pulls = c.pulls()
    const view = pulls.viewJson
    pulls.viewJson = ((n, fields, read) => {
      if (String(n) === "2") throw new Error("연결이 끊겼다")
      return view(n, fields, read)
    }) as typeof view
  }
  assert.match((await c.tick([1, 2], [], breaks)) ?? "", /연결이 끊겼다/)
  c.send = "ok"
  assert.equal(await c.tick([1, 2]), null)
  assert.deepEqual(
    c.sent.map((one) => one.dispatch),
    ["dispatch:d-feat-1", "dispatch:d-feat-2"],
  )
})
