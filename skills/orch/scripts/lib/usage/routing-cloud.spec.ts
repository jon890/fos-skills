import assert from "node:assert/strict"
import { mkdirSync, readFileSync, rmSync, writeFileSync } from "node:fs"
import { join } from "node:path"
import { afterEach, beforeEach, type TestContext } from "node:test"
import { test as commandTest } from "../../../tests/helpers/command-test.ts"
import { cloudRow, cloudSpec } from "../../../tests/helpers/cloud-world.ts"
import { withRepoPathGit } from "../../../tests/helpers/repo-path-test.ts"
import { fixture, launch, PR } from "../../../tests/fixtures/routing-fakes.ts"
import { collectCandidateObservations, mergeMinutes } from "../../core/routing-candidates.ts"
import { recordCost, type Prices } from "../../core/task-cost.ts"
import { cloudRecords, editCloudRecords, type CloudRecord } from "../cloud/records.ts"
import { HEADER_PROBES } from "../github/gh-rate-limit.ts"
import { withGitHub } from "../github/port.ts"
import { currentRunner, withRun } from "../proc.ts"
import { BACKFILL_GAP_MS } from "./backfill-turn.ts"
import { cloudDispatch, cloudWork } from "./routing-cloud.ts"
import type { RoutingRecord } from "./routing-log.schema.ts"
import { BACKFILL_LIMIT, recordRouting, routingRecords, sweepRouting } from "./routing-log.ts"
import { reportRows } from "./routing-report.ts"

const STARTED = Date.parse("2026-11-06T01:00:00Z")
const SWEPT = Date.parse("2026-11-07T00:00:00Z")
// 다음 차례가 확실히 온 시각. 차례는 훑기 안에서 흐른 시간도 센다
const NEXT = BACKFILL_GAP_MS + 60_000
const SMALL = { version: 1, todo_count: 1, owned_file_count: 1, planned_file_count: null, bucket: "small" as const, sources: {} }
const WORK = { task_row: "small-fix", input_size: SMALL, model: "claude-opus-5-6" }

let f: ReturnType<typeof fixture>
// 조회 한도 확인은 원격 주소를 git 에 묻는다. 그 확인을 보는 테스트만 켠다
let ghCache: string | undefined
let machine: string | undefined
beforeEach(() => {
  machine = process.env.ORCH_MACHINE_DIR
  ghCache = process.env.ORCH_GH_CACHE
  process.env.ORCH_GH_CACHE = "0"
  f = fixture()
  f.config()
  process.env.ORCH_MACHINE_DIR = join(f.dir, "machine")
})
afterEach(() => {
  f.close()
  if (machine === undefined) delete process.env.ORCH_MACHINE_DIR
  else process.env.ORCH_MACHINE_DIR = machine
  if (ghCache === undefined) delete process.env.ORCH_GH_CACHE
  else process.env.ORCH_GH_CACHE = ghCache
})

const test = (name: string, body: (context: TestContext) => unknown) => commandTest(name, (context) => withGitHub(f.github, () => body(context)))

const cloud = (id: string, edit: Partial<CloudRecord> = {}): CloudRecord => cloudRow(id, f.dir, { branch: "feat/a", state: "ended", launchedAt: STARTED, pr: 7, prBy: "mark", work: WORK, ...edit })

const save = (...rows: CloudRecord[]) => editCloudRecords(f.dir, (all) => void all.push(...rows))

const body = (text: string) => {
  Object.assign(f.state.pr, { body: text })
  f.save()
}

const macLaunch = (at: string) => withRepoPathGit(() => f.history(launch({ at })))

test("클라우드 PR 은 몇 번을 처리해도 한 줄이고, 읽지 못한 값은 0 이 아니라 모름이다", async () => {
  save(cloud("job1"))
  body("<!-- orch-cloud job1 -->")
  await recordRouting(f.dir, 7, "merged")
  await recordRouting(f.dir, 7, "merged")
  await sweepRouting(f.dir, SWEPT)
  assert.equal(f.rows().length, 1)
  const row = f.rows()[0]
  assert.deepEqual(
    row.dispatches.map((d) => [d.dispatch, d.place, d.at, d.agent, d.model, d.effort, d.effective, d.row, d.opened_pr, d.tokens]),
    [["cloud:job1", "cloud", "2026-11-06T01:00:00.000Z", "claude", "claude-opus-5-6", "medium", null, "small-fix", true, null]],
  )
  assert.equal(row.task_row, "small-fix")
  assert.deepEqual(row.input_size, SMALL)
  assert.equal(row.tokens, null)
  assert.equal(row.tokens_source, "unavailable")
  assert.deepEqual([row.questions, row.escalations, row.human_questions, row.minutes_to_ready, row.stopped, row.events?.questions], [null, null, null, null, null, null])
  assert.equal(row.ci_failures, 1)
  assert.equal(row.fix_commits_after_review, 1)
  assert.equal(row.redispatched, false)
  assert.equal(row.follow_up?.state, "observing")
  assert.equal(mergeMinutes(row).value, 60)
  assert.deepEqual(
    reportRows([row], new Map()).map((group) => [group.agent, group.model, group.samples]),
    [["claude", "claude-opus-5-6", 1]],
  )
})

test("시작할 때 정한 모델과 확인한 실제 모델을 따로 남기고, 확인하지 못하면 만들지 않는다", async () => {
  save(cloud("job1"))
  body("<!-- orch-cloud job1 -->\n실행 모델: claude-sonnet-5-6, effort: high")
  await recordRouting(f.dir, 7, "merged")
  const [dispatch] = f.rows()[0].dispatches
  assert.equal(dispatch.model, "claude-opus-5-6")
  assert.deepEqual(dispatch.effective, { agent: "claude", model: "claude-sonnet-5-6", effort: "high" })
})

test("닫힌 뒤 머지한 클라우드 PR 은 한 줄을 바꾼다", async () => {
  save(cloud("job1"))
  Object.assign(f.state.pr, { state: "CLOSED", mergedAt: null, closedAt: PR.mergedAt, body: "실행 모델: 적지 않음(환경이 막음)" })
  f.save()
  await sweepRouting(f.dir, SWEPT)
  assert.deepEqual(
    f.rows().map((row) => [row.outcome, row.dispatches[0].effective]),
    [["closed", null]],
  )
  Object.assign(f.state.pr, PR)
  f.save()
  await recordRouting(f.dir, 7, "merged")
  assert.deepEqual(
    f.rows().map((row) => row.outcome),
    ["merged"],
  )
})

test("맥이 이어받아 끝낸 PR 은 두 실행을 한 줄에 두고 일부만 더한 토큰을 적지 않는다", async () => {
  save(cloud("job1"))
  body("<!-- orch-cloud job1 -->")
  // PR 을 만든 01:10 뒤에 이어받았다
  macLaunch("2026-11-06T01:30:00Z")
  f.usage("codex", [{ firstTimestamp: "2026-11-06T01:31:00Z", primaryWorktreeId: "wt_a", totalInputTokens: 100, totalCachedInputTokens: 40, totalOutputTokens: 30 }])
  await sweepRouting(f.dir, SWEPT)
  await recordRouting(f.dir, 7, "merged")
  assert.equal(f.rows().length, 1)
  const row = f.rows()[0]
  assert.deepEqual(
    row.dispatches.map((d) => [d.dispatch, d.opened_pr]),
    [
      ["cloud:job1", true],
      ["ctx_a", false],
    ],
  )
  assert.equal(row.task_row, "small-fix")
  assert.deepEqual(row.input_size, SMALL)
  assert.equal(row.tokens, null)
  assert.equal(row.redispatched, true)
  assert.equal(row.ci_failures, 1)
})

test("push 를 본 적 없는 클라우드 작업은 맥이 띄워 만든 PR 에 붙이지 않는다", async () => {
  save(cloud("job1", { prBy: "branch" }))
  macLaunch("2026-11-06T01:05:00Z")
  await recordRouting(f.dir, 7, "merged")
  assert.deepEqual(
    f.rows()[0].dispatches.map((d) => d.dispatch),
    ["ctx_a"],
  )
})

for (const [name, codex] of [
  ["원격 브랜치 확인", { remote: "있음" }],
  ["결과에 적은 커밋", { result: "done", head: "b".repeat(40), turnAt: STARTED, finishedAt: STARTED }],
] as const) {
  test(`push 근거가 ${name}뿐인 Codex 작업도 맥이 이어받아 연 PR 의 앞선 시도로 남긴다`, async () => {
    save(cloud("job1", { provider: "codex", pr: null, prBy: undefined, model: "gpt-6.2-sol", base: "main", codex: { slug: "test/repo", start: "a".repeat(40), ...codex } }))
    macLaunch("2026-11-06T01:05:00Z")
    await recordRouting(f.dir, 7, "merged")
    const row = f.rows()[0]
    assert.deepEqual(
      row.dispatches.map((d) => [d.dispatch, d.opened_pr]),
      [
        ["cloud:job1", false],
        ["ctx_a", true],
      ],
    )
    assert.deepEqual([row.redispatched, row.input_size], [true, SMALL])
  })
}

test("세션이 PR 을 닫고 같은 작업 표시로 다시 만들면 새 PR 도 적는다", async () => {
  save(cloud("job1", { pr: 5 }))
  body("<!-- orch-cloud job1 -->")
  await sweepRouting(f.dir, SWEPT)
  assert.deepEqual(
    f.rows().map((row) => [row.pr, row.dispatches[0].dispatch, row.dispatches[0].opened_pr]),
    [[7, "cloud:job1", true]],
  )
})

test("적은 뒤 같은 세션이 다시 연 PR 도 적고, 앞 PR 의 CI 와 시간은 다시 세지 않는다", async () => {
  const sibling = (number: number, createdAt: string, mergedAt: string) => ({
    ...PR,
    number,
    url: `https://github.com/test/repo/pull/${number}`,
    createdAt,
    mergedAt,
    body: "<!-- orch-cloud job1 -->",
  })
  const earlier = sibling(5, "2026-11-06T01:05:00Z", "2026-11-06T02:00:00Z")
  f.state.siblings = [earlier]
  f.state.pr = earlier as typeof f.state.pr
  f.save()
  save(cloud("job1", { pr: 5 }))
  await sweepRouting(f.dir, SWEPT)
  f.state.siblings = [earlier, sibling(7, "2026-11-07T05:00:00Z", "2026-11-07T05:30:00Z")]
  f.save()
  await sweepRouting(f.dir, SWEPT + 2 * 86_400_000)
  assert.deepEqual(
    f.rows().map((row) => [row.pr, mergeMinutes(row).value]),
    [
      [5, 60],
      [7, null],
    ],
  )
  const ran = f
    .calls()
    .map((call) => decodeURIComponent(String(call[1])))
    .filter((endpoint) => endpoint.includes("/actions/runs?"))
  assert.match(ran.at(-1)!, /created=2026-11-06T02:00:00\.000Z\.\./)
})

for (const [name, quoted] of [
  ["코드 블록", "```\n<!-- orch-cloud job1 -->\n```"],
  ["인용문", "> <!-- orch-cloud job1 -->"],
] as const) {
  test(`${name}에 옮겨 적은 작업 표시로는 맥 PR 을 클라우드 작업에 붙이지 않는다`, async () => {
    save(cloud("job1", { pr: 5 }))
    body(quoted)
    macLaunch("2026-11-06T01:05:00Z")
    await recordRouting(f.dir, 7, "merged")
    assert.deepEqual(
      f.rows()[0].dispatches.map((d) => [d.dispatch, d.opened_pr]),
      [["ctx_a", true]],
    )
  })
}

test("PR 번호를 아직 모르는 작업은 본문의 작업 표시로 연결한다", async () => {
  save(cloud("job1", { pr: null, prBy: undefined }))
  body("<!-- orch-cloud job1 -->")
  await recordRouting(f.dir, 7, "merged")
  assert.deepEqual(
    f.rows()[0].dispatches.map((d) => [d.dispatch, d.opened_pr]),
    [["cloud:job1", true]],
  )
})

test("다른 인스턴스의 작업 표시가 있는 PR 은 적지 않는다", async () => {
  save(cloud("job1", { prBy: "branch" }))
  body("<!-- orch-cloud other -->")
  await recordRouting(f.dir, 7, "merged")
  await sweepRouting(f.dir, SWEPT)
  assert.deepEqual(f.rows(), [])
})

test("시작할 때 읽은 종류와 크기는 지시서를 지워도 남고, 계열 이름은 그때의 세대로 적는다", () => {
  const spec = join(f.dir, "a.md")
  const text = readFileSync(cloudSpec(f.dir, "a", { lines: ["cloud: true", "paths: [ a.ts ]", "worker: { agent: claude, model: opus, effort: medium, row: small-fix, reason: 작은 변경 }"] }), "utf8")
  const work = cloudWork(f.dir, f.dir, spec, text, "opus", "small-fix")
  rmSync(spec)
  save(cloud("job1", { work }))
  const [stored] = cloudRecords(f.dir)
  assert.equal(stored.work?.task_row, "small-fix")
  assert.equal(stored.work?.input_size.bucket, "small")
  assert.equal(stored.work?.model, "claude-opus-5-6")
})

test("계열 이름만 남은 옛 작업은 시작한 때의 세대로 센다", () => {
  const model = (at: string) => cloudDispatch(cloud("job1", { work: undefined, model: "opus", launchedAt: Date.parse(at) }), PR, true, true).model
  assert.deepEqual([model("2026-12-21T00:00:00Z"), model("2026-12-23T00:00:00Z")], ["opus", "claude-opus-5-6"])
})

test("이 칸이 생기기 전의 기록은 지시서를 다시 읽지 않고 종류와 크기를 모름으로 둔다", async () => {
  save(cloud("job1", { work: undefined }))
  body("<!-- orch-cloud job1 -->")
  await recordRouting(f.dir, 7, "merged")
  const row = f.rows()[0]
  assert.equal(row.task_row, null)
  assert.equal(row.input_size?.bucket, null)
})

test("토큰을 모르는 클라우드 PR 은 비용 비교에 넣지 않고 다른 지표에는 넣는다", async () => {
  save(cloud("job1"))
  body("<!-- orch-cloud job1 -->")
  await recordRouting(f.dir, 7, "merged")
  const unknown = f.rows()[0]
  const prices: Prices = new Map([["claude-opus-5-6", { input: 1, output: 1, cache_read: 1, cache_write: 1 }]])
  const known: RoutingRecord = {
    ...unknown,
    pr: 8,
    tokens: null,
    dispatches: [{ ...unknown.dispatches[0], dispatch: "ctx_a", place: undefined, tokens: { input: 1_000_000, output: 0, cache_read: 0, cache_write: 0 } }],
  }
  const opts = { prices, factor: null }
  const [alone] = collectCandidateObservations([known], [], opts)
  const [both] = collectCandidateObservations([known, unknown], [], opts)
  assert.equal(recordCost(unknown, null, prices).value, null)
  assert.equal(both.cost_per_pr.value, alone.cost_per_pr.value)
  assert.equal(both.cost_per_pr.observed, 1)
  assert.equal(both.by_size.small.ci_failures_per_pr.observed, 2)
  assert.equal(both.by_size.small.merge_minutes_median.observed, 2)
})

// 브랜치와 PR 이 하나씩인 끝난 작업 count 개. 모두 끝난 지 30일이 지났다
function finished(count: number): void {
  const numbers = Array.from({ length: count }, (_, i) => 101 + i)
  f.state.siblings = numbers.map((number) => ({ ...PR, number, url: `https://github.com/test/repo/pull/${number}`, headRefName: `feat/${number}` }))
  f.state.pr = f.state.siblings[0] as typeof f.state.pr
  f.save()
  save(...numbers.map((number) => cloud(`job${number}`, { branch: `feat/${number}`, pr: number })))
}

test("끝난 클라우드 PR 은 한 번에 정한 수만 채우고, 다음 훑기가 이어 채우며 두 번 적지 않는다", async () => {
  finished(BACKFILL_LIMIT + 3)
  const later = Date.parse("2027-01-10T00:00:00Z")
  await sweepRouting(f.dir, later)
  assert.equal(f.rows().length, BACKFILL_LIMIT)
  await sweepRouting(f.dir, later + BACKFILL_GAP_MS - 60_000)
  assert.equal(f.rows().length, BACKFILL_LIMIT, "방금 채웠으면 쉰다")
  await sweepRouting(f.dir, later + NEXT)
  assert.equal(f.rows().length, BACKFILL_LIMIT + 3)
  await sweepRouting(f.dir, later + 2 * NEXT)
  assert.equal(new Set(routingRecords(f.dir).map((row) => row.pr)).size, f.rows().length)
})

test("적을 수 없는 작업이 상한만큼 앞에 있어도 다음 훑기가 뒤의 작업을 적고, 본 작업은 하루 동안 다시 보지 않는다", async () => {
  finished(BACKFILL_LIMIT + 1)
  for (const pr of f.state.siblings.slice(0, BACKFILL_LIMIT)) pr.body = "<!-- orch-cloud other -->"
  f.save()
  const later = Date.parse("2027-01-10T00:00:00Z")
  await sweepRouting(f.dir, later)
  assert.equal(f.rows().length, 0)
  await sweepRouting(f.dir, later + NEXT)
  assert.deepEqual(
    f.rows().map((row) => row.pr),
    [101 + BACKFILL_LIMIT],
  )
  await sweepRouting(f.dir, later + 2 * NEXT)
  assert.equal(cloudRecords(f.dir).find((row) => row.id === "job101")?.routingTriedAt, later)
})

test("채우다 조회 한도에 걸리면 거기서 멈추고 다음 훑기가 남은 것을 모두 적는다", async () => {
  finished(3)
  f.github.failNext("pulls.viewJson", { kind: "rateLimit" })
  await sweepRouting(f.dir, SWEPT)
  assert.equal(f.rows().length, 0)
  await sweepRouting(f.dir, SWEPT + NEXT)
  assert.equal(f.rows().length, 3)
})

test("한 번 채울 때 PR 하나가 막히는 카운터를 쓰는 REST 조회는 댓글과 리뷰, 파일, 커밋, 실행 목록 하나씩 다섯이다", async () => {
  finished(1)
  f.github.calls.length = 0
  await sweepRouting(f.dir, SWEPT)
  const paths = f.github.calls
    .filter(({ method }) => method === "repos.rest")
    .map(({ args }) =>
      String(args[1])
        .replace(/^repos\/[^/]+\/[^/]+\//, "")
        .replace(/\?.*$/, ""),
    )
  assert.deepEqual(paths.toSorted(), ["actions/runs", "issues/101/comments", "pulls/101/commits", "pulls/101/files", "pulls/101/reviews"])
})

test("막히는 REST 카운터(user 조회의 머리말)만 적게 남고 rate_limit 은 넉넉하다고 답해도 채우기를 미룬다", async () => {
  process.env.ORCH_GH_CACHE = "1"
  finished(1)
  const reset = SWEPT / 1000 + 3600
  const plenty = { remaining: 4900, limit: 5000, reset }
  f.github.state.rateLimits = { graphql: plenty, core: plenty }
  const headers = f.github.checks.rateLimitHeaders
  const asked: string[] = []
  f.github.checks = {
    ...f.github.checks,
    rateLimitHeaders: (host, name, read) => {
      asked.push(name)
      return name === "core" ? { ok: true, value: { remaining: 2400, limit: 5000, reset } } : headers(host, name, read)
    },
  }
  const fallback = currentRunner()
  const origin = { code: 0, stdout: "https://github.com/test/repo.git\n", stderr: "", timedOut: false }
  await withRun(
    (argv, opts) => (argv.join(" ") === "git remote get-url origin" ? origin : fallback(argv, opts)),
    () => sweepRouting(f.dir, SWEPT),
  )
  assert.ok(asked.includes("core"))
  assert.deepEqual(HEADER_PROBES.core, ["-i", "user"])
  assert.deepEqual(f.rows(), [])
})

test("GitHub 조회 한도가 적게 남았으면 채우기를 미룬다", async () => {
  process.env.ORCH_GH_CACHE = "1"
  finished(1)
  const reset = SWEPT / 1000 + 3600
  const low = { remaining: 10, limit: 5000, reset }
  f.github.state.rateLimits = { graphql: low, core: low }
  // 한도를 읽는 쪽이 원격의 호스트를 묻는다
  const fallback = currentRunner()
  const origin = { code: 0, stdout: "https://github.com/test/repo.git\n", stderr: "", timedOut: false }
  await withRun(
    (argv, opts) => (argv.join(" ") === "git remote get-url origin" ? origin : fallback(argv, opts)),
    () => sweepRouting(f.dir, SWEPT),
  )
  assert.deepEqual(f.rows(), [])
})

test("메인이 함께 맡은 저장소의 클라우드 PR 도 그 저장소의 기록에 적는다", async () => {
  const other = join(f.dir, "other")
  mkdirSync(join(other, ".orch"), { recursive: true })
  writeFileSync(join(f.dir, ".orch/config.json"), JSON.stringify({ pipeline: { main_repos: [other] } }))
  const orch = process.env.ORCH_DIR
  delete process.env.ORCH_DIR
  editCloudRecords(other, (all) => void all.push(cloud("job1")))
  process.env.ORCH_DIR = orch
  body("<!-- orch-cloud job1 -->")
  await withRepoPathGit(() => sweepRouting(f.dir, SWEPT))
  assert.equal(process.env.ORCH_DIR, orch)
  delete process.env.ORCH_DIR
  const rows = routingRecords(other)
  process.env.ORCH_DIR = orch
  assert.deepEqual(
    rows.map((row) => [row.pr, row.dispatches[0].dispatch]),
    [[7, "cloud:job1"]],
  )
  assert.deepEqual(f.rows(), [])
})
