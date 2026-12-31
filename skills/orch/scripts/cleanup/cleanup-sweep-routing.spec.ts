import assert from "node:assert/strict"
import { mkdirSync, readFileSync, writeFileSync } from "node:fs"
import { join } from "node:path"
import { prepare } from "./steps/prepare.ts"
import type { StepContext, StepState } from "./steps/context.ts"
import { withCleanupGitHub } from "../../tests/fixtures/cleanup-github.ts"
import { fx, runSweepFull, inWorld, save } from "../../tests/fixtures/cleanup-sweep.ts"
import { afterEach, beforeEach, mock, type TestContext } from "node:test"
import { test } from "../../tests/helpers/command-test.ts"
import { cloudRow } from "../../tests/helpers/cloud-world.ts"
import { editCloudRecords } from "../lib/cloud/records.ts"
import { BACKFILL_LIMIT, recordRouting, storeFollowUps, sweepRouting } from "../lib/usage/routing-log.ts"
import { FOLLOW_UP_MS } from "../lib/usage/routing-follow-up.ts"
import { QUIET_TTL } from "../lib/usage/closed-prs.ts"
import { markFinishStarted } from "../lib/queue/finish-marks.ts"
import { fixture, launch, PR } from "../../tests/fixtures/routing-fakes.ts"
import { recordGhNetworkResult, withGhTick } from "../lib/github/gh-tick.ts"
import { currentRunner, withRun } from "../lib/proc.ts"

let f: ReturnType<typeof fixture>
beforeEach(() => {
  f = fixture()
})
afterEach(() => f.close())
const NOW = Date.parse("2026-11-06T03:00:00Z")

test("같은 브랜치와 시각에 시작한 작업도 실행이 다르면 종료 PR을 각각 기록한다", async () => {
  for (const state of ["CLOSED", "MERGED"]) {
    Object.assign(f.state.pr, { ...PR, state, number: state === "CLOSED" ? 7 : 8, mergedAt: state === "CLOSED" ? null : PR.mergedAt, closedAt: state === "CLOSED" ? PR.mergedAt : null })
    f.history(launch({ dispatch: `ctx_${state}` }))
    f.save()
    await sweepRouting(f.dir, NOW)
  }
  assert.deepEqual(
    f.rows().map((row) => row.outcome),
    ["closed", "merged"],
  )
})

// 응답 캐시를 켠다. 다른 테스트 묶음(tests/fixtures/fake-bin.ts)이 ORCH_GH_CACHE=0 으로 끈다
function cacheOn(t: TestContext) {
  const previous = { ORCH_GH_CACHE: process.env.ORCH_GH_CACHE, ORCH_GH_CACHE_TTL_SECONDS: process.env.ORCH_GH_CACHE_TTL_SECONDS }
  process.env.ORCH_GH_CACHE = "1"
  delete process.env.ORCH_GH_CACHE_TTL_SECONDS
  t.after(() => {
    for (const [key, value] of Object.entries(previous)) {
      if (value === undefined) delete process.env[key]
      else process.env[key] = value
    }
  })
}

const sweepCalls = (calls: string[][]) =>
  calls.filter((args) => args[0] === "repo" || (args[0] === "api" && args[1] === "graphql") || (args[0] === "pr" && args[1] === "list" && args.includes("closed")))

test("이전 작업의 종료 PR만 있으면 조용한 캐시 시간이 지난 뒤 새 작업의 종료 PR을 다시 조회한다", async (t) => {
  cacheOn(t)
  let now = NOW
  t.mock.method(Date, "now", () => now)
  f.history(launch({ at: "2026-11-06T02:05:00Z" }))
  await sweepRouting(f.dir, now)
  assert.deepEqual(f.rows(), [])
  const calls = f.calls().length
  await sweepRouting(f.dir, now)
  assert.equal(f.calls().length, calls)

  now += 61_000
  Object.assign(f.state.pr, { number: 8, createdAt: "2026-11-06T02:15:00Z", mergedAt: "2026-11-06T02:55:00Z" })
  f.state.siblings = [f.state.pr, PR]
  f.save()
  await sweepRouting(f.dir, now)
  assert.deepEqual(f.rows(), [], "조용한 캐시 시간 안에는 다시 조회하지 않는다")
  now += QUIET_TTL * 1000
  await sweepRouting(f.dir, now)
  assert.deepEqual(
    f.rows().map((row) => row.pr),
    [8],
  )
})

test("닫힌 PR 이 없는 브랜치 셋을 한 번의 묶음 조회로 읽고 캐시 시간 안에는 다시 부르지 않는다", async (t) => {
  cacheOn(t)
  f.history(...["feat/x", "feat/y", "feat/z"].map((branch, i) => launch({ dispatch: `ctx_${i}`, branch })))
  await sweepRouting(f.dir, NOW)
  const first = sweepCalls(f.calls())
  // 고치기 전에는 브랜치마다 gh pr list --head 를 불러 셋이었다
  assert.deepEqual(
    first.map((args) => args.slice(0, 2).join(" ")),
    ["repo view", "api graphql"],
    JSON.stringify(first),
  )
  assert.equal(first.filter((args) => args[0] === "pr").length, 0)
  await sweepRouting(f.dir, NOW + 60_000)
  assert.equal(sweepCalls(f.calls()).length, first.length, "닫힌 PR 이 없어도 캐시해 다시 부르지 않는다")
})

test("캐시 시간을 0 으로 주면 남아 있던 훑기 캐시를 읽지 않고 다시 조회한다", async (t) => {
  cacheOn(t)
  f.history(launch({ dispatch: "ctx_x", branch: "feat/x" }))
  await sweepRouting(f.dir, NOW)
  const calls = sweepCalls(f.calls()).length
  process.env.ORCH_GH_CACHE_TTL_SECONDS = "0"
  await sweepRouting(f.dir, NOW)
  assert.ok(sweepCalls(f.calls()).length > calls, "캐시를 끈 설정에서는 다시 조회한다")
})

test("오래전에 띄워 방금 끝난 PR도 기록하고 이미 기록한 이력은 종료 PR을 다시 찾지 않는다", async () => {
  f.history(launch({ at: "2026-09-01T00:00:00Z" }))
  await sweepRouting(f.dir, NOW)
  assert.deepEqual(
    f.rows().map((row) => [row.pr, row.outcome]),
    [[7, "merged"]],
  )
  f.history(launch({ dispatch: "ctx_new" }))
  await sweepRouting(f.dir, NOW)
  await sweepRouting(f.dir, NOW)
  const count = f.calls().length
  await sweepRouting(f.dir, NOW)
  assert.equal(f.calls().length, count)
})

test("이미 적은 PR 은 같은 브랜치에 새 실행 이력이 남아 있어도 다시 조회하지 않는다", async () => {
  f.history(launch())
  f.save()
  await sweepRouting(f.dir, NOW)
  assert.equal(f.rows().length, 1)
  // PR 이 끝나기 전에 띄웠지만 기록에 들지 않은 실행
  f.history(launch({ dispatch: "ctx_left" }))
  const count = f.calls().filter((args) => args[0] === "pr" && args[1] === "view").length
  await sweepRouting(f.dir, NOW + 60_000)
  assert.equal(f.calls().filter((args) => args[0] === "pr" && args[1] === "view").length, count)
})

test("모의 정리와 워크트리 일부 정리는 이력을 쓰지 않고 전체 정리 적용 때만 쓴다", async () => {
  const state = join(fx.repo, ".orch/state")
  mkdirSync(state, { recursive: true })
  writeFileSync(join(state, "launch-history.jsonl"), JSON.stringify(launch({ at: new Date(Date.now() - 3600_000).toISOString() })) + "\n")
  const pr = { ...PR, state: "CLOSED", createdAt: new Date(Date.now() - 3000_000).toISOString(), mergedAt: null, closedAt: new Date(Date.now() - 1000).toISOString() }
  fx.ghRaw["feat/a"] = JSON.stringify([pr])
  fx.prViews["7"] = pr
  fx.env.ORCA_USAGE_DIR = join(fx.tmp, "missing-usage")
  await runSweepFull([])
  assert.throws(() => readFileSync(join(state, "routing-log.jsonl")))
  const args = { base: "main", apply: true, specsDir: fx.tmp, guardWorktrees: new Map([[fx.repo, new Set<string>()]]) }
  save()
  const ctx = { repo: fx.repo, args, workers: [], terminals: [], log: () => {} } as unknown as StepContext
  await inWorld(() => withCleanupGitHub(fx.env, () => prepare(ctx, {} as StepState)))
  assert.throws(() => readFileSync(join(state, "routing-log.jsonl")))
  const done = await runSweepFull(["--apply"])
  assert.ok(!done.stderr.includes("ROUTING-LOG-FAIL"), done.stderr)
  const recorded = JSON.parse(readFileSync(join(state, "routing-log.jsonl"), "utf8"))
  assert.equal(recorded.pr, 7)
  assert.equal(recorded.outcome, "closed")
})

test("머지 마무리가 끝날 때마다 부르는 정리도 지난 클라우드 PR 을 상한만큼만 채우고, 5분 안의 다음 마무리는 채우지 않는다", async () => {
  const numbers = Array.from({ length: BACKFILL_LIMIT + 3 }, (_, i) => 101 + i)
  for (const number of numbers) {
    const pr = { ...PR, number, url: `https://github.com/test/repo/pull/${number}`, headRefName: `feat/${number}` }
    fx.ghRaw[`feat/${number}`] = JSON.stringify([pr])
    fx.prViews[`${number}`] = pr
  }
  fx.env.ORCH_MACHINE_DIR = join(fx.tmp, "machine")
  // 앞 fixture 의 기록 폴더가 아니라 정리하는 저장소에 적는다
  const orch = process.env.ORCH_DIR
  delete process.env.ORCH_DIR
  editCloudRecords(
    fx.repo,
    (all) => void all.push(...numbers.map((pr) => cloudRow(`job${pr}`, fx.repo, { branch: `feat/${pr}`, state: "ended", launchedAt: Date.parse("2026-11-06T01:00:00Z"), pr, prBy: "mark" }))),
  )
  process.env.ORCH_DIR = orch
  const rows = () => readFileSync(join(fx.repo, ".orch/state/routing-log.jsonl"), "utf8").trim().split("\n").length
  // finish-pr.ts 의 cleanupWorker 가 부르는 인자
  const done = await runSweepFull(["--apply", "--kill-holders"])
  assert.ok(!done.stderr.includes("ROUTING-LOG-FAIL"), done.stderr)
  assert.equal(rows(), BACKFILL_LIMIT)
  await runSweepFull(["--apply", "--kill-holders"])
  assert.equal(rows(), BACKFILL_LIMIT)
})

test("finish가 worker 종료를 기다리는 동안 sweep이 먼저 값을 굳히지 않는다", async () => {
  f.history(launch())
  markFinishStarted(f.dir, 7)
  f.usage("codex", [{ firstTimestamp: "2026-11-06T01:01:00Z", primaryWorktreeId: "wt_a", totalInputTokens: 100, totalCachedInputTokens: 40, totalOutputTokens: 30 }])
  await sweepRouting(f.dir, NOW)
  assert.deepEqual(f.rows(), [])
  // worker가 끝난 뒤 사용량이 늘어난 상태에서 finish가 기록한다.
  f.usage("codex", [{ firstTimestamp: "2026-11-06T01:01:00Z", primaryWorktreeId: "wt_a", totalInputTokens: 1000, totalCachedInputTokens: 400, totalOutputTokens: 300 }])
  await recordRouting(f.dir, 7, "merged")
  assert.equal(f.rows().length, 1)
  assert.equal(f.rows()[0].tokens?.input, 600)
})

test("마무리 표시가 있어도 머지 없이 닫힌 PR은 sweep이 기록한다", async () => {
  f.history(launch())
  markFinishStarted(f.dir, 7)
  Object.assign(f.state.pr, { state: "CLOSED", mergedAt: null, closedAt: PR.mergedAt })
  f.save()
  await sweepRouting(f.dir, NOW)
  assert.equal(f.rows()[0].outcome, "closed")
})

test("묶음 조회의 한 쪽을 넘긴 브랜치는 따로 읽고, 그 조회가 실패해도 다음 브랜치를 기록한다", async () => {
  f.history(launch(), launch({ dispatch: "ctx_b", branch: "feat/b" }))
  Object.assign(f.state.pr, { number: 8, headRefName: "feat/b" })
  f.state.paged = ["feat/a"]
  f.state.fail = "--head feat/a"
  f.save()
  const errors = await sweepErrors()
  assert.ok(
    f.calls().some((args) => args.join(" ").includes("--head feat/a --state closed --limit 1000")),
    "다음 쪽이 있는 브랜치는 예전처럼 따로 읽는다",
  )
  assert.ok(
    errors.some((line) => line.startsWith("ROUTING-LOG-FAIL feat/a ")),
    errors.join(""),
  )
  assert.equal(f.rows().length, 1)
  assert.equal(f.rows()[0].pr, 8)
  assert.equal(f.rows()[0].branch, "feat/b")
})

async function sweepErrors(sweep = () => sweepRouting(f.dir, NOW)): Promise<string[]> {
  const errors: string[] = []
  const mocked = mock.method(process.stderr, "write", (chunk: string) => {
    errors.push(String(chunk))
    return true
  })
  try {
    await sweep()
  } finally {
    mocked.mock.restore()
  }
  return errors
}

for (const [label, stderr] of [
  ["이미 연결이 끊긴 틱", ""],
  ["gh 연결 오류", "error connecting to api.github.com"],
  ["gh DNS 조회 실패", "lookup api.github.com: no such host"],
  ["호스트 이름 해석 실패", "Could not resolve host: api.github.com"],
]) {
  test(`${label}에는 브랜치 293개의 조회를 한 줄로 보류하고 다음 정상 틱에서 이어 조회한다`, async (t) => {
    cacheOn(t)
    const cacheFile = join(f.dir, ".orch/state/routing-closed.json")
    const old = launch()
    f.history(old)
    await withGhTick(() => sweepRouting(f.dir, NOW))
    const original = f.rows()[0]
    await storeFollowUps(f.dir, [{ original, merge_sha: original.merge_sha, follow_up: { state: "complete", checked_at: new Date(NOW).toISOString(), prs: [9] } }])
    const before = readFileSync(cacheFile, "utf8")
    const pending = Array.from({ length: 293 }, (_, i) => launch({ dispatch: `ctx_${i}`, branch: `feat/b${i}` }))
    f.history(...pending)
    const fallBack = currentRunner()
    const failure = { code: 1, stdout: "", stderr: stderr || "error connecting to api.github.com", timedOut: false }
    let calls = 0
    const errors = await sweepErrors(() =>
      withGhTick(async () => {
        if (!stderr) recordGhNetworkResult(failure, "github.com")
        await withRun(
          (argv, opts) => {
            if (argv[0] !== process.env.GH) return fallBack(argv, opts)
            calls++
            return failure
          },
          () => sweepRouting(f.dir, NOW),
        )
      }),
    )
    assert.deepEqual({ calls, logs: errors.length }, { calls: stderr ? 1 : 0, logs: 1 })
    assert.match(errors[0], /^ROUTING-LOG-FAIL sweep .*연결.*보류/)
    assert.equal(readFileSync(cacheFile, "utf8"), before)
    assert.deepEqual(
      f.rows().map((row) => row.pr),
      [7],
    )
    assert.deepEqual(f.rows()[0].follow_up?.prs, [9])

    const beforeRetry = sweepCalls(f.calls()).length
    assert.deepEqual(await sweepErrors(() => withGhTick(() => sweepRouting(f.dir, NOW))), [])
    assert.ok(sweepCalls(f.calls()).length > beforeRetry)
    assert.equal(Object.keys(JSON.parse(readFileSync(cacheFile, "utf8"))).length, pending.length + 1)
  })
}

for (const inTick of [true, false]) {
  test(`${inTick ? "정기 틱" : "단독 정리"}에서 연결이 끊긴 호스트는 보류하고 다른 호스트의 종료 PR은 기록한다`, async () => {
    const same = join(f.dir, "same")
    const other = join(f.dir, "other")
    writeFileSync(join(f.dir, ".orch/config.json"), JSON.stringify({ pipeline: { main_repos: [same, other] } }))
    f.history(launch())
    const orch = process.env.ORCH_DIR
    delete process.env.ORCH_DIR
    try {
      for (const repo of [same, other]) {
        mkdirSync(join(repo, ".git"), { recursive: true })
        editCloudRecords(repo, (rows) => void rows.push(cloudRow("job", repo, { branch: "feat/a", state: "ended", launchedAt: Date.parse("2026-11-06T01:00:00Z"), pr: 7 })))
      }
    } finally {
      process.env.ORCH_DIR = orch
    }

    const host = "github.example.org"
    Object.assign(f.state.pr, { url: `https://${host}/test/repo/pull/7` })
    f.save()
    const calls: string[] = []
    const fallback = currentRunner()
    const unavailable = { code: 1, stdout: "", stderr: "error connecting to api.github.com", timedOut: false }
    const sweep = () =>
      withRun(
        (argv, opts) => {
          if (argv[0] === "git" && argv.join(" ").endsWith("remote get-url origin")) {
            return { code: 0, stdout: `https://${argv[2] === other ? host : "github.com"}/test/repo.git\n`, stderr: "", timedOut: false }
          }
          if (argv[0] === "git" && argv[3] === "config" && argv[4] === "--get-regexp") {
            return { code: 1, stdout: "", stderr: "", timedOut: false }
          }
          if (argv[0] === "git" && argv[3] === "remote" && argv.length === 4) {
            return { code: 0, stdout: "origin\n", stderr: "", timedOut: false }
          }
          if (argv[0] === process.env.GH) {
            calls.push(opts?.cwd ?? "")
            if (opts?.cwd !== other) return unavailable
            if (argv[1] === "repo") return { code: 0, stdout: JSON.stringify({ url: `https://${host}/test/repo` }), stderr: "", timedOut: false }
          }
          return fallback(argv, opts)
        },
        () => sweepRouting(f.dir, NOW),
      )
    const errors = await sweepErrors(() =>
      inTick
        ? withGhTick(async () => {
            recordGhNetworkResult(unavailable, "github.com")
            await sweep()
          })
        : sweep(),
    )
    assert.equal(errors.length, 1, errors.join(""))
    assert.match(errors[0], /연결.*보류/)
    assert.equal(calls.filter((cwd) => cwd === f.dir).length, inTick ? 0 : 1)
    assert.equal(calls.includes(same), false)
    assert.equal(calls.includes(other), true)
    const row = JSON.parse(readFileSync(join(other, ".orch/state/routing-log.jsonl"), "utf8"))
    assert.equal(row.pr, 7)
  })
}

test("묶음 조회가 GitHub API 한도에 걸리면 이전 캐시를 보존하고 브랜치별 호출 없이 한 줄만 알린다", async (t) => {
  cacheOn(t)
  f.history(launch({ dispatch: "ctx_saved", branch: "feat/saved" }))
  assert.deepEqual(await sweepErrors(), [])
  const cacheFile = join(f.dir, ".orch/state/routing-closed.json")
  const before = readFileSync(cacheFile, "utf8")
  f.history(launch(), launch({ dispatch: "ctx_b", branch: "feat/b" }))
  f.state.limit = "graphql"
  f.save()
  const errors = await sweepErrors()
  assert.deepEqual(errors, ["ROUTING-LOG-FAIL sweep GitHub API 한도에 걸려 훑기를 멈췄다. 남은 브랜치 3개는 다음 훑기에서 읽는다\n"])
  assert.equal(f.calls().filter((args) => args[0] === "pr").length, 0)
  assert.equal(readFileSync(cacheFile, "utf8"), before)
  assert.deepEqual(f.rows(), [])
})

test("기록 중 GitHub API 한도에 걸리면 남은 브랜치를 기록하지 않고 한 줄만 알린다", async () => {
  f.history(launch(), launch({ dispatch: "ctx_b", branch: "feat/b" }))
  f.state.siblings = [PR, { ...PR, number: 8, headRefName: "feat/b" }]
  f.state.limit = "pr view"
  f.save()
  const errors = await sweepErrors()
  assert.deepEqual(errors, ["ROUTING-LOG-FAIL sweep GitHub API 한도에 걸려 훑기를 멈췄다. 남은 브랜치 2개는 다음 훑기에서 읽는다\n"])
  assert.equal(f.calls().filter((args) => args[0] === "pr" && args[1] === "view").length, 1)
})

test("새 브랜치 없이 관찰을 보강하고 늦게 끝난 예전 조회는 최신 관측을 덮지 않는다", async () => {
  f.history(launch())
  await recordRouting(f.dir, 7, "merged")
  const before = f.rows()[0]
  const now = Date.parse(PR.mergedAt) + FOLLOW_UP_MS
  assert.equal(before.follow_up?.state, "observing")
  await sweepRouting(f.dir, now)
  assert.deepEqual(f.rows()[0].follow_up, { state: "complete", checked_at: new Date(now).toISOString(), prs: [] })
  await storeFollowUps(f.dir, [
    {
      original: before,
      merge_sha: before.merge_sha,
      follow_up: { state: "unavailable", checked_at: new Date(now - 1).toISOString(), prs: [9] },
    },
  ])
  const after = f.rows()
  assert.equal(after.length, 1)
  assert.deepEqual(after[0].follow_up?.prs, [])
  assert.equal(after[0].follow_up?.state, "complete")
  assert.deepEqual(after[0].dispatches, before.dispatches)
})

test("저장한 커밋 파일이 없어도 훑기가 파일을 만들고, 한 시간 뒤 훑기는 같은 후속 PR의 커밋을 다시 읽지 않는다", async () => {
  f.history(launch())
  await recordRouting(f.dir, 7, "merged")
  const merged = Date.parse(f.rows()[0].merged_at!)
  const at = new Date(merged + 3600_000).toISOString()
  f.state.followUps = [{ number: 9, merged_at: at, updated_at: at, title: "기능", body: null }]
  f.state.commits = [{ sha: "c", commit: { message: "Revert #7", committer: { date: at } } }]
  f.save()
  const commitReads = () => f.calls().filter((args) => args.some((arg) => arg.includes("/pulls/9/commits"))).length
  await sweepRouting(f.dir, merged + 2 * 3600_000)
  assert.deepEqual(f.rows()[0].follow_up?.prs, [9])
  assert.equal(commitReads(), 1)
  await sweepRouting(f.dir, merged + 4 * 3600_000)
  assert.equal(f.rows()[0].follow_up?.checked_at, new Date(merged + 4 * 3600_000).toISOString())
  assert.equal(commitReads(), 1)
})
