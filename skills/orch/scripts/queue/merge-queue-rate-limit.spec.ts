// 머지 큐가 GitHub API 한도로 조회하지 못한 PR 을 빼지 않고, 풀린 뒤 처음부터 다시 판정하는지 본다.
// GitHub 는 메모리 모델, git 은 가짜가 답하고 대기는 MERGE_QUEUE_SLEEP_SCALE=0 이라 실제로 자지 않는다.
import assert from "node:assert/strict"
import { existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { describe, test } from "node:test"
import type { TestContext } from "node:test"
import { MemoryGitHub, setMemoryReserve } from "../../tests/fixtures/github-memory-model.ts"
import { FAKE_GIT } from "../../tests/fixtures/queue-fake-git.ts"
import { fail, ghRestWorld, restPull } from "../../tests/helpers/gh-rest-world.ts"
import { testReport } from "../../tests/helpers/in-process.ts"
import { queueIn, shell } from "../../tests/helpers/queue-world.ts"
import type { HookFake } from "../../tests/helpers/queue-world.ts"
import { gh, GhRateLimit, withGhRateLimitErrors } from "../lib/github/gh.ts"
import { resumeSpread } from "../lib/github/gh-rate-limit.ts"
import { withGitHub } from "../lib/github/port.ts"
import { withRun } from "../lib/proc.ts"
import { repoGit } from "../../tests/helpers/repo-git.ts"
import { finishedTurns, parseTurn, readTurns } from "../lib/queue/queue-turn.ts"
import { LIMIT_WAITS, LimitStop, LimitWaits } from "./steps/limit.ts"
import { StepState } from "./steps/model.ts"
import type { StepContext } from "./steps/model.ts"
import { parseArgs } from "./steps/options.ts"
import { endTurn } from "./steps/pr.ts"
import { resumeDelay } from "./steps/runtime.ts"

type Json = Record<string, unknown>
const HEAD = "a".repeat(40)
const OTHER = "b".repeat(40)
const passed = [{ name: "CI", status: "COMPLETED", conclusion: "SUCCESS" }]
const failed = [{ name: "CI", status: "COMPLETED", conclusion: "FAILURE" }]
const soon = () => Math.floor(Date.now() / 1000) * 1000 + 20 * 60_000

function setup(t: TestContext, config: Json = {}) {
  const dir = mkdtempSync(join(tmpdir(), "queue-rate-limit-"))
  t.after(() => rmSync(dir, { recursive: true, force: true }))
  mkdirSync(join(dir, ".orch", "hooks"), { recursive: true })
  writeFileSync(join(dir, ".orch", "config.json"), JSON.stringify(config))
  const stateFile = join(dir, "state.json")
  const logFile = join(dir, "calls.txt")
  const env: NodeJS.ProcessEnv = { ...process.env, FAKE_STATE: stateFile, FAKE_LOG: logFile, FAKE_REMOTE_HEAD: HEAD, MERGE_QUEUE_FAKE_GIT: "1", MERGE_QUEUE_SLEEP_SCALE: "0", ORCH_GH_CACHE: "0" }
  delete env.ORCH_DIR
  delete env.GH
  const hooks: Record<string, HookFake> = {}
  const pr = (over: Json = {}): Json => ({
    state: "OPEN",
    headRefOid: HEAD,
    headRefName: "feat",
    baseRefName: "main",
    url: "https://git.example.com/owner/repo/pull/1",
    isCrossRepository: false,
    mergeable: "MERGEABLE",
    statusCheckRollup: passed,
    ...over,
  })
  return {
    dir,
    pr,
    hook: (event: string, fake: HookFake) => {
      writeFileSync(join(dir, ".orch", "hooks", `${event}.ts`), "")
      hooks[`${event}.ts`] = fake
    },
    write: (state: Json) => writeFileSync(stateFile, JSON.stringify(state)),
    merges: () => (existsSync(logFile) ? (readFileSync(logFile, "utf8").match(/^pulls\.merge \d+/gm) ?? []) : []),
    run: (...args: string[]) => queueIn(["--repo", dir, "--threads-cmd", "echo 0", "--no-sweep", "--keep-branch", ...args], env, { git: FAKE_GIT, bash: shell() }, { hooks }),
  }
}

const git = repoGit((argv) => assert.fail(`테스트는 프로세스를 띄우지 않는다: ${argv.join(" ")}`))
const inRepo = <T>(action: () => T): T => withRun(git, action)

describe("한도로 조회하지 못한 PR", () => {
  for (const [what, at, args] of [
    ["PR 상태 조회", "pulls.view state", []],
    ["체크 조회", "checks.rollup", []],
    ["기준 브랜치와의 비교 조회", "repos.behindBy", ["--require-up-to-date", "--required", "CI"]],
  ] as const) {
    test(`${what}가 한도로 거절되면 빼지 않고 풀린 뒤 처음부터 다시 판정해 머지한다`, async (t) => {
      const c = setup(t)
      c.write({ 1: c.pr(), limits: [{ at, reset_at: soon() }] })
      const r = await c.run(...args, "1")
      assert.equal(r.code, 0, r.stdout + r.stderr)
      assert.match(r.stdout, /API-WAIT 1 GitHub API 한도\(graphql\)로 .* \d\d-\d\d \d\d:\d\d 까지 기다린다\(1\/3\)\n.*API-RESUME 1 처음부터 다시 판정한다/)
      assert.doesNotMatch(r.stdout, /^STOP /m)
      assert.match(r.stdout, /^QUEUE-DONE$/m)
      assert.deepEqual(c.merges(), ["pulls.merge 1"])
    })
  }

  test("큐를 시작할 때 마이그레이션 파일 조회가 한도로 거절되면 큐를 끝내지 않고 기다린 뒤 다시 읽어 번호 순서대로 머지한다", async (t) => {
    const c = setup(t, { migrations: { dirs: { app: "app" } } })
    const files = (version: number) => ({ files: [{ path: `app/V${version}__x.sql`, changeType: "ADDED" }] })
    c.write({ 1: c.pr(files(8)), 2: c.pr(files(7)), limits: [{ at: "pulls.view files,state", reset_at: soon() }] })
    const r = await c.run("1", "2")
    assert.equal(r.code, 0, r.stdout + r.stderr)
    assert.match(r.stdout, /API-WAIT 시작 준비 .*마이그레이션 파일을 조회하지 못했다/)
    assert.deepEqual(c.merges(), ["pulls.merge 2", "pulls.merge 1"])
  })

  test("before-merge 를 마친 뒤 한도에 걸리면 처음부터 다시 판정하되 같은 HEAD 에 before-merge 를 다시 내지 않는다", async (t) => {
    const c = setup(t)
    let fired = 0
    c.hook("before-merge", () => {
      fired += 1
      return { code: 0 }
    })
    c.write({ 1: c.pr(), limits: [{ at: "pulls.view isDraft,baseRefName", reset_at: soon() }] })
    const r = await c.run("1")
    assert.equal(r.code, 0, r.stdout + r.stderr)
    assert.equal(fired, 1)
    assert.match(r.stdout, /API-RESUME 1 /)
  })

  test("한도와 상관없는 비교 조회 실패는 기다리지 않고 지금처럼 이유를 알리고 뺀다", async (t) => {
    const c = setup(t)
    c.write({ 1: c.pr(), _api_fails: true })
    const r = await c.run("--require-up-to-date", "--required", "CI", "1")
    assert.equal(r.code, 1, r.stdout + r.stderr)
    assert.match(r.stdout, /^STOP 1 /m)
    assert.doesNotMatch(r.stdout, /API-WAIT/)
    assert.deepEqual(c.merges(), [])
  })

  test("연결 실패는 한도 대기로 가지 않고 지금의 재시도를 타서 머지한다", async (t) => {
    const c = setup(t)
    c.write({ 1: c.pr(), error: { at: "state", stderr: "error connecting to api.github.com", once: true } })
    const r = await c.run("1")
    assert.equal(r.code, 0, r.stdout + r.stderr)
    assert.doesNotMatch(r.stdout, /API-WAIT/)
    assert.deepEqual(c.merges(), ["pulls.merge 1"])
  })
})

describe("기다리는 동안 바뀐 PR", () => {
  test("새 커밋이 push 되면 머지하지 않고 빼며, 정리 전 재판정에도 넣지 않는다", async (t) => {
    const c = setup(t)
    c.write({ 1: c.pr(), limits: [{ at: "checks.rollup", reset_at: soon(), pr: { headRefOid: OTHER } }] })
    const r = await c.run("1")
    assert.equal(r.code, 1, r.stdout + r.stderr)
    assert.match(r.stdout, /^STOP 1 GitHub API 한도가 풀리기를 기다리는 동안 HEAD 가 바뀌었다 checked=aaaaaaaa now=bbbbbbbb/m)
    assert.doesNotMatch(r.stdout, /보류 사유를 다시 판정한다/)
    assert.deepEqual(c.merges(), [])
  })

  test("CI 가 실패로 바뀌면 앞에서 통과로 본 결과를 쓰지 않고 머지하지 않는다", async (t) => {
    const c = setup(t)
    // 체크를 통과로 판정한 뒤, 머지 직전의 조회가 거절된다
    c.write({ 1: c.pr(), limits: [{ at: "pulls.view isDraft,baseRefName", reset_at: soon(), pr: { statusCheckRollup: failed } }] })
    const r = await c.run("1")
    assert.equal(r.code, 1, r.stdout + r.stderr)
    assert.match(r.stdout, /API-RESUME 1/)
    assert.match(r.stdout, /^STOP 1 .*실패한 체크/m)
    assert.deepEqual(c.merges(), [])
  })

  test("PR 이 닫히면 머지하지 않고 상태를 이유로 뺀다", async (t) => {
    const c = setup(t)
    c.write({ 1: c.pr(), limits: [{ at: "checks.rollup", reset_at: soon(), pr: { state: "CLOSED" } }] })
    const r = await c.run("1")
    assert.match(r.stdout, /^STOP 1 state=CLOSED/m)
    assert.deepEqual(c.merges(), [])
  })
})

describe("머지 요청과 한도", () => {
  test("이미 머지된 것을 한도로 알 수 없으면 기다린 뒤 확인하고, 머지된 PR 에 다시 요청하지 않는다", async (t) => {
    const c = setup(t)
    // 메모리 모델은 머지 요청을 거절해도 PR 을 MERGED 로 둔다. 거절된 요청이 실제로는 머지된 경우다
    c.write({
      1: c.pr(),
      limits: [
        { at: "pulls.merge", reset_at: soon() },
        { at: "pulls.view state", reset_at: soon() },
      ],
    })
    const r = await c.run("1")
    assert.equal(r.code, 0, r.stdout + r.stderr)
    assert.match(r.stdout, /머지 결과를 확인하지 못했다.*\(2\/3\)/)
    assert.deepEqual(c.merges(), ["pulls.merge 1"])
  })

  test("머지 요청 직후의 상태 조회가 한도로 거절되면 기다린 뒤 상태를 확인하고 머지 뒤 처리를 한 번 한다", async (t) => {
    const c = setup(t)
    let after = 0
    c.hook("after-merge", () => {
      after += 1
      return { code: 0 }
    })
    // 첫 state 조회는 차례를 시작할 때의 것이다
    c.write({ 1: c.pr(), limits: [{ at: "pulls.view state", skip: 1, reset_at: soon() }] })
    const r = await c.run("1")
    assert.equal(r.code, 0, r.stdout + r.stderr)
    assert.match(r.stdout, /API-WAIT 1 .*머지 결과를 확인하지 못했다.*\(1\/3\)/)
    assert.match(r.stdout, /API-RESUME 1 머지됐는지 확인한다/)
    assert.deepEqual(c.merges(), ["pulls.merge 1"], "이미 머지된 PR 에 다시 요청하지 않는다")
    assert.equal(after, 1)
  })

  test("머지 요청이 한도로 거절되고 PR 이 아직 열려 있으면 상태를 확인하고 처음부터 다시 판정한 뒤 다시 요청한다", async (t) => {
    const c = setup(t)
    c.write({ 1: c.pr(), limits: [{ at: "pulls.merge", reset_at: soon(), pr: { state: "OPEN" } }] })
    const r = await c.run("1")
    assert.equal(r.code, 0, r.stdout + r.stderr)
    assert.deepEqual(c.merges(), ["pulls.merge 1", "pulls.merge 1"])
  })

  test("머지 요청이 거절된 뒤 CI 가 실패로 바뀌면 다시 요청하지 않는다", async (t) => {
    const c = setup(t)
    c.write({ 1: c.pr(), limits: [{ at: "pulls.merge", reset_at: soon(), pr: { state: "OPEN", statusCheckRollup: failed } }] })
    const r = await c.run("1")
    assert.equal(r.code, 1, r.stdout + r.stderr)
    assert.deepEqual(c.merges(), ["pulls.merge 1"])
  })
})

describe("다른 서비스의 몫을 남기려고 자동 조회를 쉬는 동안", () => {
  const pending = [{ name: "CI", status: "IN_PROGRESS", conclusion: null }]

  test("체크가 끝난 PR 은 머지 직전의 확인과 머지가 모두 나가 쉬지 않고 머지한다", async (t) => {
    t.after(() => setMemoryReserve(null))
    const c = setup(t)
    c.write({ 1: c.pr() })
    setMemoryReserve({ until: soon() })
    const r = await c.run("1")
    assert.equal(r.code, 0, r.stdout + r.stderr)
    assert.doesNotMatch(r.stdout, /API-WAIT/)
    assert.deepEqual(c.merges(), ["pulls.merge 1"])
  })

  test("CI 를 기다리며 되풀이하는 확인만 쉬고, 쉰 뒤 처음부터 다시 판정해 머지한다", async (t) => {
    t.after(() => setMemoryReserve(null))
    const c = setup(t)
    c.write({ 1: c.pr({ statusCheckRollup: pending }), transition: { after: 2, pr: { statusCheckRollup: passed } } })
    setMemoryReserve({ until: soon() })
    const r = await c.run("--required", "CI", "1")
    assert.equal(r.code, 0, r.stdout + r.stderr)
    assert.match(r.stdout, /API-WAIT 1 다른 서비스 몫\(1000\)을 남기려고 \d\d:\d\d 까지 쉰다\(.*한도 초과가 아니라 횟수로 세지 않는다\)/)
    assert.doesNotMatch(r.stdout, /^STOP /m)
    assert.deepEqual(c.merges(), ["pulls.merge 1"])
  })
})

describe("before-merge 의 합치기 요청과 한도", () => {
  test("한도로 거절된 합치기는 요청 횟수로 세지 않아, 풀린 뒤 합쳐서 머지한다", async (t) => {
    const c = setup(t)
    let merged = false
    c.hook("before-merge", (input) => {
      merged = (JSON.parse(input) as { pr: { head: string } }).pr.head !== HEAD
      return { code: merged ? 0 : 11, stderr: "base 를 합친다" }
    })
    const pr = c.pr({ after_update_heads: [OTHER], after_update: passed })
    c.write({ 1: pr, _behind: 1, limits: Array.from({ length: LIMIT_WAITS }, () => ({ at: "pulls.updateBranch", reset_at: soon() })) })
    const r = await c.run("1")
    assert.equal(r.code, 0, r.stdout + r.stderr)
    assert.equal(r.stdout.match(/합치기를 요청했다\(1\/3\)/g)?.length, LIMIT_WAITS + 1)
    assert.ok(merged)
    assert.deepEqual(c.merges(), ["pulls.merge 1"])
  })
})

describe("풀리지 않는 한도", () => {
  test("풀리는 시각을 모르고 계속 거절되면 정한 횟수만 기다린 뒤 이유를 알리고 빼며, 다음 PR 은 다시 기다리지 않는다", async (t) => {
    const c = setup(t)
    const limits = Array.from({ length: LIMIT_WAITS + 2 }, () => ({ at: "pulls.view state", secondary: true }))
    c.write({ 1: c.pr(), 2: c.pr(), limits })
    const r = await c.run("1", "2")
    assert.equal(r.code, 1, r.stdout + r.stderr)
    assert.equal(r.stdout.match(/API-WAIT /g)?.length, LIMIT_WAITS)
    assert.match(r.stdout, /초기화 시각을 몰라/)
    assert.match(r.stdout, /^STOP 1 GitHub API 한도로 .* 3번 기다렸지만 계속 거절됐다/m)
    assert.match(r.stdout, /^STOP 2 GitHub API 한도로 .* 앞 PR 에서 기다렸지만 계속 거절됐다/m)
    assert.match(r.stdout, /^QUEUE-HELD 1 2/m)
    assert.deepEqual(c.merges(), [])
  })

  test("마이그레이션 파일을 끝내 읽지 못하면 지금처럼 머지를 시작하지 않고 끝낸다", async (t) => {
    const c = setup(t, { migrations: { dirs: { app: "app" } } })
    c.write({ 1: c.pr(), limits: Array.from({ length: LIMIT_WAITS + 1 }, () => ({ at: "pulls.view files,state", secondary: true })) })
    const r = await c.run("1")
    assert.equal(r.code, 2, r.stdout + r.stderr)
    assert.match(r.stderr, /마이그레이션 파일을 조회하지 못했다/)
    const ended = await inRepo(() => finishedTurns(c.dir, () => false)[0].turn)
    assert.deepEqual(
      ended?.held.map(({ pr }) => pr),
      [1],
    )
    assert.match(ended?.held[0].reason ?? "", /GitHub API 한도로 마이그레이션 파일을 조회하지 못했다/)
    assert.equal(existsSync(join(c.dir, ".orch", "state", "merge-queue.lock")), false)
    assert.deepEqual(c.merges(), [])
  })
})

describe("대기 하나", () => {
  function world(t: TestContext) {
    const c = setup(t)
    mkdirSync(join(c.dir, ".git"))
    const state = new StepState(parseArgs(["1", "2"]))
    state.repoDir = c.dir
    state.remaining = [1, 2]
    const slept: number[] = []
    const stepContext: StepContext = { script: "", here: "", sleepScale: 0, slept: (seconds) => void slept.push(seconds) }
    const total = () => slept.reduce((a, b) => a + b, 0)
    return { c, state, stepContext, total }
  }
  const quiet = async (t: TestContext, action: () => Promise<void>) => {
    // 테스트 결과 보고도 stdout 으로 나가므로 그대로 흘려보낸다
    const write = process.stdout.write
    t.mock.method(process.stdout, "write", (data: string | Uint8Array) => (testReport(data) ? write.call(process.stdout, data) : true))
    await inRepo(() => withGitHub(new MemoryGitHub(), action))
  }

  test("알려 준 초기화 시각까지 자고, 모르면 60초부터 늘려 가며 잔다", async (t) => {
    t.mock.timers.enable({ apis: ["Date"], now: Date.parse("2026-12-23T00:00:00Z") })
    const known = world(t)
    await quiet(t, () => new LimitWaits(known.stepContext, known.state, "1").wait(new GhRateLimit("github.com", "graphql", Date.now() + 1200_000, false), "조회"))
    assert.equal(known.total(), 1201)
    const unknown = world(t)
    const waits = new LimitWaits(unknown.stepContext, unknown.state, "1")
    const refused = new GhRateLimit("github.com", "graphql", undefined, true)
    await quiet(t, async () => {
      for (const seconds of [60, 180, 420]) {
        await waits.wait(refused, "조회")
        assert.equal(unknown.total(), seconds)
      }
      await assert.rejects(waits.wait(refused, "조회"), LimitStop)
    })
  })

  test("다른 서비스의 몫을 남기려고 쉰 조회는 몇 번이든 초기화 시각까지 기다리고 포기 횟수로 세지 않는다", async (t) => {
    t.mock.timers.enable({ apis: ["Date"], now: Date.parse("2026-12-23T00:00:00Z") })
    const w = world(t)
    const waits = new LimitWaits(w.stepContext, w.state, "1")
    const until = Date.now() + 1200_000
    const held = new GhRateLimit("github.com", "core", until, false, undefined, { resource: "core", remaining: 900, limit: 5000, reset: until / 1000, until, reserve: 1000 })
    await quiet(t, async () => {
      for (let i = 1; i <= LIMIT_WAITS + 2; i++) {
        assert.equal(await waits.wait(held, "조회"), false)
        assert.equal(w.total(), i * 1201)
      }
      // 한도 초과의 횟수는 그대로 남아 있다
      assert.equal(await waits.wait(new GhRateLimit("github.com", "core", until, false), "조회"), true)
    })
    assert.equal(w.state.limitGaveUp, false)
  })

  test("풀리는 시각을 알면 그 뒤를 큐마다 45초 안에서 흩어 다시 시작하고, 모르면 흩지 않는다", async (t) => {
    t.mock.timers.enable({ apis: ["Date"], now: Date.parse("2026-12-23T00:00:00Z") })
    assert.deepEqual([resumeSpread(() => 0), resumeSpread(() => 0.5), resumeSpread(() => 0.999999)], [0, 22_500, 44_999])
    for (const [resetAt, seconds] of [
      [Date.now() + 1200_000, 1201 + 30],
      [undefined, 60],
    ] as const) {
      const w = world(t)
      w.stepContext.resumeSpread = () => 30_000
      await quiet(t, () => new LimitWaits(w.stepContext, w.state, "1").wait(new GhRateLimit("github.com", "graphql", resetAt, resetAt === undefined), "조회"))
      assert.equal(w.total(), seconds)
    }
  })

  test("이미 머지를 요청했으면 한도가 풀리자마자 확인과 뒤처리를 이어가고 흩지 않는다", async (t) => {
    t.mock.timers.enable({ apis: ["Date"], now: Date.parse("2026-12-23T00:00:00Z") })
    const w = world(t)
    w.stepContext.resumeSpread = () => 30_000
    const refused = new GhRateLimit("github.com", "graphql", Date.now() + 1200_000, false)
    await quiet(t, () => new LimitWaits(w.stepContext, w.state, "1", true).wait(refused, "머지 결과를 확인"))
    assert.equal(w.total(), 1201)
  })

  test("사람이 터미널에서 직접 부른 명령은 흩지 않는다", (t) => {
    const context: StepContext = { script: "", here: "", sleepScale: 1 }
    t.mock.method(Math, "random", () => 0.5)
    const was = process.stdout.isTTY
    t.after(() => void (process.stdout.isTTY = was))
    process.stdout.isTTY = true
    assert.equal(resumeDelay(context), 0)
    process.stdout.isTTY = false
    if (!process.stderr.isTTY) assert.equal(resumeDelay(context), 22_500)
  })

  test("한도 조회가 많이 남았다고 답해도 거절한 구간의 초기화 시각까지 한 번에 기다려 대기 횟수를 다 쓰지 않는다", async (t) => {
    t.mock.timers.enable({ apis: ["Date"], now: Date.parse("2026-12-23T00:00:00Z") })
    const w = world(t)
    const github = new MemoryGitHub()
    const reset = Date.now() / 1000 + 1200
    github.state.rateLimits = { graphql: { remaining: 4657, limit: 5000, reset: reset + 2400 } }
    github.state.rateLimitHeaders = { graphql: { remaining: 0, limit: 5000, reset } }
    await quiet(t, () => withGitHub(github, () => new LimitWaits(w.stepContext, w.state, "1").wait(new GhRateLimit("github.com", "graphql", undefined, false), "조회")))
    assert.equal(w.total(), 1201)
  })

  // GraphQL 은 graphqlMin 분 뒤에 풀리고 REST 는 restMin 분 동안 Retry-After 60 으로 거절한다. 실제 gh() 와 LimitWaits 를 가짜 시계로 돌린다.
  // again 을 주면 읽은 뒤 같은 판정이 이어지다 again.from 분에 둘 다 다시 막힌다. 그때부터 graphqlMin, restMin 은 again 의 값이다
  async function bothLimited(t: TestContext, graphqlMin: number, restMin: number, again?: { from: number; graphqlMin: number; restMin: number }) {
    const start = Date.parse("2026-12-23T00:00:00Z")
    t.mock.timers.enable({ apis: ["Date"], now: start })
    const w = world(t)
    const rest = ghRestWorld(t)
    const minutes = () => (Date.now() - start) / 60_000
    w.stepContext.slept = (seconds) => t.mock.timers.tick(seconds * 1000)
    rest.rest.set("repos/o/r/pulls/7", () => restPull(7))
    rest.graphql = () =>
      minutes() < graphqlMin
        ? fail("GraphQL: API rate limit already exceeded\n", `HTTP/2.0 200 OK\r\nX-Ratelimit-Remaining: 0\r\nX-Ratelimit-Reset: ${start / 1000 + graphqlMin * 60}\r\n\r\n{}`)
        : { code: 0, stdout: '{"state":"OPEN"}\n', stderr: "", timedOut: false }
    const waits = new LimitWaits(w.stepContext, w.state, "1")
    const refused: number[] = []
    let ended = "읽었다"
    await quiet(t, async () => {
      for (;;) {
        rest.restFailure = minutes() < restMin ? fail("gh: You have exceeded a secondary rate limit. (HTTP 403)\n", "HTTP/2.0 403 Forbidden\r\nRetry-After: 60\r\n\r\n{}") : null
        try {
          rest.run(() => withGhRateLimitErrors(() => gh(["pr", "view", "7", "--json", "state"], { cwd: rest.repo, cache: false })))
          if (!again) return
          t.mock.timers.tick(start + again.from * 60_000 - Date.now())
          ;({ graphqlMin, restMin } = again)
          again = undefined
        } catch (error) {
          assert.ok(error instanceof GhRateLimit)
          refused.push(Math.floor(minutes()))
          try {
            await waits.wait(error, "조회")
          } catch (stopped) {
            assert.ok(stopped instanceof LimitStop)
            ended = "포기했다"
            return
          }
        }
      }
    })
    return { refused, ended, minutes: minutes() }
  }

  test("GraphQL 이 바닥난 동안 REST 가 두 번째 한도에 되풀이해 걸려도 GraphQL 이 풀리기 전의 거절로 포기하지 않는다", async (t) => {
    const done = await bothLimited(t, 40, 10)
    assert.equal(done.ended, "읽었다")
    assert.deepEqual(done.refused, [0, 1, 3, 7])
    assert.ok(done.minutes > 10 && done.minutes < 12, "REST 가 풀리면 GraphQL 을 기다리지 않고 읽는다")
  })

  test("REST 거절이 1분 만에 끝나면 바로 읽는다", async (t) => {
    const done = await bothLimited(t, 40, 1)
    assert.deepEqual([done.ended, done.refused], ["읽었다", [0]])
    assert.ok(done.minutes < 1.1)
  })

  test("REST 가 끝까지 거절해도 GraphQL 이 풀리면 바로 그쪽으로 읽는다", async (t) => {
    const done = await bothLimited(t, 40, 1000)
    assert.equal(done.ended, "읽었다")
    assert.ok(done.minutes < 41, String(done.minutes))
  })

  test("처음 막힌 때부터 1시간이 지나 둘 다 다시 막혀도 늦은 쪽이 풀리는 시각까지 한 번에 기다려 읽는다", async (t) => {
    const done = await bothLimited(t, 5, 5, { from: 80, graphqlMin: 120, restMin: 90 })
    assert.deepEqual([done.ended, done.refused], ["읽었다", [0, 1, 3, 80]])
    assert.ok(done.minutes >= 120 && done.minutes < 121, String(done.minutes))
  })

  test("세지 않는 1시간이 끝나기 직전에 다시 막혀도 늦은 쪽이 풀리는 시각까지 기다려 읽는다", async (t) => {
    const done = await bothLimited(t, 5, 5, { from: 58, graphqlMin: 110, restMin: 90 })
    assert.equal(done.ended, "읽었다", String(done.refused))
    assert.ok(done.minutes >= 110 && done.minutes < 111, String(done.minutes))
  })

  test("늦은 쪽의 시각이 지난 뒤의 거절은 세어 끝없이 기다리지 않는다", async (t) => {
    t.mock.timers.enable({ apis: ["Date"], now: Date.parse("2026-12-23T00:00:00Z") })
    const w = world(t)
    w.stepContext.slept = (seconds) => t.mock.timers.tick(seconds * 1000)
    const start = Date.now()
    const later = start + 10 * 60_000
    const waits = new LimitWaits(w.stepContext, w.state, "1")
    const counted: number[] = []
    // 늦은 쪽의 시각이 부를 때마다 뒤로 밀리는 경우와 그대로인 경우
    const until = async (laterOf: () => number) => {
      for (;;) {
        const at = Date.now()
        if (await waits.wait(new GhRateLimit("github.com", "core", at + 60_000, true, laterOf()), "조회")) counted.push((at - start) / 60_000)
      }
    }
    await quiet(t, () =>
      assert.rejects(
        until(() => later),
        LimitStop,
      ),
    )
    assert.equal(counted.length, LIMIT_WAITS)
    assert.ok(counted[0] >= 10 && counted[0] < 11, String(counted))
    const sliding = new LimitWaits(w.stepContext, w.state, "1", true)
    const from = Date.now()
    await quiet(t, () =>
      assert.rejects(async () => {
        for (;;) await sliding.wait(new GhRateLimit("github.com", "core", Date.now() + 60_000, true, Date.now() + 40 * 60_000), "확인")
      }, LimitStop),
    )
    assert.ok(Date.now() - from < 75 * 60_000)
  })

  test("머지를 요청한 뒤 기다리다 끝나면 그 PR 만 상태를 먼저 확인하라고 알리고, 뒤 PR 은 다시 걸라고 알린다", async (t) => {
    const w = world(t)
    let reasons: string[] = []
    w.stepContext.slept = () => {
      reasons = w.state.waiting.map(({ reason }) => reason)
    }
    await quiet(t, () => new LimitWaits(w.stepContext, w.state, "1", true).wait(new GhRateLimit("github.com", "core", Date.now() + 5_000, false), "확인"))
    assert.match(reasons[0], /머지 요청은 이미 보냈다/)
    assert.doesNotMatch(reasons[1], /이미 보냈다/)
    assert.match(reasons[1], /다시 건다/)
  })

  test("기다리다 끝난 큐는 남은 PR 을 뺀 PR 로 알리고, 도는 큐는 알리지 않으며, 다 기다리면 기록을 지운다", async (t) => {
    const w = world(t)
    w.state.heldReasons = [{ pr: 2, reason: "앞에서 뺐다" }]
    const turnFiles = join(w.c.dir, ".orch", "state", "queue-turn")
    const waiting = w.stepContext
    waiting.slept = () => {
      const running = readTurns(w.c.dir, () => true)[0]
      assert.equal(running.phase, "GitHub 한도 대기")
      assert.deepEqual(running.held, [{ pr: 2, reason: "앞에서 뺐다" }])
      // 신호로 끝나는 큐가 남기는 마지막 기록이다
      endTurn(waiting, w.state)
      const ended = finishedTurns(w.c.dir, () => false)[0].turn
      assert.equal(ended?.phase, "끝")
      assert.deepEqual(
        ended?.held.map(({ pr }) => pr),
        [2, 1],
      )
      assert.match(ended?.held[1].reason ?? "", /기다리다 머지 큐가 끝났다.*다시 건다/)
    }
    await quiet(t, () => new LimitWaits(waiting, w.state, "1").wait(new GhRateLimit("github.com", "core", Date.now() + 5_000, false), "조회"))
    const [file] = readdirSync(turnFiles)
    assert.equal(parseTurn(readFileSync(join(turnFiles, file), "utf8"))?.waiting, undefined)
  })
})
