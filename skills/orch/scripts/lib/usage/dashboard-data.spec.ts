// 로컬 대시보드 탭 JSON(model-measurement 스펙 REQ8, REQ9). 가짜 기록을 넣은 임시 저장소 둘과 기록 없는 저장소 하나로 본다.
import assert from "node:assert/strict"
import { appendFileSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, realpathSync, rmSync, statSync, symlinkSync, utimesSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { afterEach, beforeEach } from "node:test"
import { test } from "../../../tests/helpers/repo-path-test.ts"
import {
  candidatesJson,
  recommendation,
  recommendationSnapshot,
  topFor,
  diagnosisJson,
  listRepos,
  overviewJson,
  periodRange,
  reasonOf,
  reposJson,
  snapshot,
  taskCardsJson,
  taskLogJson,
  tasksJson,
  tasksReading,
  weekStart,
  type Context,
} from "./dashboard-data.ts"
import { codexTokenFactor, readCodexFactor } from "./codex-token-factor.ts"
import { createCoordinatorReader } from "./coordinator-tokens.ts"
import { claudeProjectName } from "./tokens-claude.ts"
import { createSessionFileReader } from "./session-files.ts"
import type { RoutingRecord } from "./routing-log.schema.ts"
import { claude, codex, type ModelTable } from "../../core/model-table.ts"
import type { Prices } from "../../core/task-cost.ts"
import { withRun } from "../proc.ts"
import { fixtureReason, writeTaskCardFixtures } from "../../../tests/helpers/dashboard-task-card-fixture.ts"
import { linkedWorktree } from "../../../tests/helpers/repo-git.ts"

const KEYS = ["HOME", "ORCH_DIR", "ORCH_DASHBOARD_REPOS", "CLAUDE_CONFIG_DIR", "CODEX_HOME", "ORCA_CLAUDE_PROFILES", "ORCA_CODEX_ACCOUNTS", "GROK_HOME", "GIT_CEILING_DIRECTORIES"]
let dir: string, a: string, b: string, empty: string, saved: Record<string, string | undefined>
const NOW = Date.parse("2026-12-12T03:00:00Z")
const prices: Prices = new Map([["claude-opus-5-5", { input: 5, output: 25, cache_read: 0.5, cache_write: 6.25 }]])
const TABLE: ModelTable = {
  rows: [{ id: "impl-planned", work: "구현", candidates: [claude("claude-opus-5-5", "medium"), codex("gpt-6.2-sol", "기본")], basis: "아무거나" }],
  grades: [],
  limits: [],
}
const opus = { agent: "claude", model: "claude-opus-5-5", effort: "medium" }
const M = (input: number, cache_read = 0) => ({ input, output: 0, cache_read, cache_write: 0 })

function record(repo: string, pr: number, ended: string, extra: Record<string, unknown> = {}, dispatches?: unknown[]) {
  return {
    version: 1,
    recorded_at: ended,
    repo,
    pr,
    branch: `feat/task-${pr}`,
    outcome: "merged",
    merged_at: ended,
    closed_at: null,
    task_row: "impl-planned",
    tokens_reader: 2,
    tokens_source: "session",
    tokens: M(1_000_000),
    minutes_waiting_user_to_end: 0,
    review_rounds: 1,
    reviews: [{ source: "bot", at: ended, commit: null }],
    events: { ready_at: ended, questions: [], ci: [] },
    dispatches: dispatches ?? [
      { dispatch: `d-${repo}-${pr}`, at: new Date(Date.parse(ended) - 3600_000).toISOString(), agent: "claude", effective: opus, opened_pr: true, tokens: M(1_000_000), account: "acct" },
    ],
    ...extra,
  }
}

function state(root: string) {
  const s = join(root, ".orch", "state")
  mkdirSync(s, { recursive: true })
  return s
}

function write(root: string, name: string, rows: unknown[]) {
  writeFileSync(join(state(root), name), rows.map((r) => JSON.stringify(r)).join("\n") + "\n")
}

const ctx = (): Context => ({ now: NOW, prices, home: null, coordinator: createCoordinatorReader(), table: TABLE })

beforeEach(() => {
  dir = realpathSync(mkdtempSync(join(tmpdir(), "dashboard-data-")))
  saved = Object.fromEntries(KEYS.map((k) => [k, process.env[k]]))
  for (const k of KEYS) delete process.env[k]
  process.env.HOME = join(dir, "home")
  process.env.ORCA_CLAUDE_PROFILES = join(dir, "profiles")
  process.env.ORCA_CODEX_ACCOUNTS = join(dir, "codex-accounts")
  process.env.GROK_HOME = join(dir, "grok")
  process.env.GIT_CEILING_DIRECTORIES = dir
  a = join(dir, "alpha")
  b = join(dir, "beta")
  empty = join(dir, "gamma")
  for (const p of [a, b, empty, process.env.HOME]) mkdirSync(p, { recursive: true })
  process.env.ORCH_DASHBOARD_REPOS = [a, b, empty, join(dir, "gone")].join("\n")
  const thisWeek = new Date(weekStart(NOW) + 3600_000).toISOString()
  write(a, "routing-log.jsonl", [
    record("test/alpha", 1, thisWeek),
    record("test/alpha", 2, thisWeek, { tokens: M(1_000_000, 70_000_000), review_rounds: 6 }, [
      { dispatch: "d-a-2", at: new Date(Date.parse(thisWeek) - 7200_000).toISOString(), agent: "claude", effective: opus, opened_pr: true, tokens: M(1_000_000, 70_000_000) },
    ]),
    record("test/alpha", 3, "2026-11-01T00:00:00Z"),
    record("test/alpha", 4, thisWeek, { tokens: null, tokens_source: "unavailable" }, [{ dispatch: "d-a-4", at: thisWeek, agent: "claude", effective: opus, opened_pr: true, tokens: null }]),
  ])
  appendFileSync(join(state(a), "routing-log.jsonl"), "{broken\n")
  write(a, "local-checks.jsonl", [{ at: thisWeek, worktree: a, branch: "feat/task-1", ran_sec: 2400, waited_sec: 0, code: 0 }])
  write(b, "routing-log.jsonl", [
    record("test/beta", 7, new Date(weekStart(NOW) + 7200_000).toISOString(), { outcome: "closed", merged_at: null, closed_at: new Date(weekStart(NOW) + 7200_000).toISOString() }),
  ])
  // 진행 중인 작업 하나와, 이미 기록된(정리 전 머지된) 작업 하나
  const wt = join(dir, "wt-beta")
  mkdirSync(join(state(b), "launched-workers"), { recursive: true })
  writeFileSync(join(state(b), "launched-workers", "live1.json"), JSON.stringify({ dispatch: "live1", terminal: "t", worktree: wt, run: null, branch: "feat/live", agent: "claude", effective: opus }))
  mkdirSync(join(state(a), "launched-workers"), { recursive: true })
  writeFileSync(join(state(a), "launched-workers", "d-a-2.json"), JSON.stringify({ dispatch: "d-a-2", terminal: "t", worktree: join(dir, "wt-alpha"), run: null, branch: "feat/task-2" }))
  write(a, "launch-history.jsonl", [{ dispatch: "d-a-2", at: thisWeek, worktree: join(dir, "wt-alpha"), terminal: "t", run: null, branch: "feat/task-2", title: null, row: null, retry_of: null }])
  write(b, "launch-history.jsonl", [
    {
      dispatch: "live1",
      at: new Date(NOW - 3600_000).toISOString(),
      worktree: wt,
      terminal: "t",
      run: null,
      branch: "feat/live",
      agent: "claude",
      effective: opus,
      row: "impl-planned",
      title: null,
      retry_of: null,
    },
  ])
  write(a, "limit-cycles.json", [])
  writeFileSync(
    join(state(a), "limit-cycles.json"),
    JSON.stringify({ k: { provider: "claude", account: "acct", limit: "주간", label: "주간", max_used: 40, first_at: thisWeek, last_at: thisWeek, resets_at: "2026-12-14T08:00:00.000Z" } }),
  )
  // 코디네이터 세션 하나(alpha)
  const project = join(dir, "home", ".claude", "projects", claudeProjectName(a))
  mkdirSync(project, { recursive: true })
  writeFileSync(
    join(project, "s.jsonl"),
    JSON.stringify({
      type: "assistant",
      timestamp: new Date(NOW - 600_000).toISOString(),
      message: {
        id: "c1",
        model: "claude-opus-5-5",
        usage: { input_tokens: 2_000_000, output_tokens: 0, cache_read_input_tokens: 0, cache_creation_input_tokens: 0 },
        content: [{ type: "tool_use", input: { command: "orca orchestration check" } }],
      },
    }) + "\n",
  )
})
afterEach(() => {
  for (const [k, v] of Object.entries(saved))
    if (v === undefined) delete process.env[k]
    else process.env[k] = v
  rmSync(dir, { recursive: true, force: true })
})

test("등록 저장소마다 기록 유무와 손상 줄 수를 보이고 기록이 없거나 경로가 없는 저장소는 기록 없음이다", () => {
  const repos = reposJson(snapshot(ctx()))
  assert.deepEqual(
    repos.map((r) => [r.name, r.has_records, r.corrupt]),
    [
      ["alpha", true, 1],
      ["beta", true, 0],
      ["gamma", false, 0],
      ["gone", false, 0],
    ],
  )
  assert.equal(repos[2].status, "기록 없음")
})

test("기간 기본값 이번 주는 로컬 월요일 0시부터이고 전체는 앞 기간이 없다", () => {
  const start = new Date(periodRange("this-week", NOW).current.from)
  assert.equal(start.getDay(), 1)
  assert.equal(start.getHours(), 0)
  assert.equal(periodRange("all", NOW).previous, null)
})

test("개요 카드는 고른 저장소와 기간의 끝난 작업으로 계산하고 한도 카드는 저장소와 무관하며 빠진 수를 적는다", () => {
  const s = snapshot(ctx())
  const all = overviewJson(s, ctx(), "all", "this-week")
  assert.equal(all.merged_prs, 3)
  // alpha 두 건(5, 40)과 머지 없이 닫힌 beta 한 건(5). 토큰 없는 한 건은 빠진 수로 센다
  assert.deepEqual(all.cost_total, { value: 50, missing: 1 })
  assert.equal(all.merge_minutes_median.value, 60)
  assert.deepEqual(all.merge_minutes_previous, { value: null, reason: "기록 없음" })
  const beta = overviewJson(s, ctx(), b, "this-week")
  assert.equal(beta.merged_prs, 0)
  assert.deepEqual(beta.limits, all.limits)
  assert.match(beta.limits_note, /계정 전체/)
  assert.deepEqual(overviewJson(s, ctx(), "all", "all").merge_minutes_previous, { value: null, reason: "앞 기간 없음" })
  assert.ok(all.cache_read_ratio.value! > 0.9)
})

const SCOPE = "사용 한도는 계정 전체 값이라 저장소 고르기와 상관없이 같다."
const PAST = "2026-12-07T08:00:00.000Z"
const AHEAD = "2026-12-14T08:00:00.000Z"

const weekly = (provider: string, resets_at: string, limit = provider === "codex" ? "codex 주간" : "주간") => ({
  provider,
  account: "acct",
  limit,
  label: limit.replace("codex ", ""),
  max_used: 40,
  first_at: PAST,
  last_at: PAST,
  resets_at,
})

function limitOverview(...cycles: ReturnType<typeof weekly>[]) {
  writeFileSync(join(state(a), "limit-cycles.json"), JSON.stringify(Object.fromEntries(cycles.map((c, i) => [`k${i}`, c]))))
  const got = overviewJson(snapshot(ctx()), ctx(), "all", "this-week")
  return { limits: Array.isArray(got.limits) ? got.limits.map((l) => l.provider) : got.limits, note: got.limits_note }
}

test("일부 제공자만 지금 한도가 있으면 기록만 남은 제공자를 한도 모름으로 함께 적는다", () => {
  // codex 는 주기가 지났고 grok 은 계정 한도가 아닌 창만 있다
  const got = limitOverview(weekly("grok", AHEAD, "5시간"), weekly("claude", AHEAD), weekly("codex", PAST))
  assert.deepEqual(got, { limits: ["claude"], note: `한도 모름: codex, grok. ${SCOPE}` })
})

test("기록이 있는 제공자를 모두 읽으면 지난 주기가 남아 있어도 한도 모름을 적지 않고, 쓰지 않은 제공자는 내지 않는다", () => {
  const got = limitOverview(weekly("claude", AHEAD), weekly("codex", PAST), weekly("codex", AHEAD))
  assert.deepEqual(got, { limits: ["claude", "codex"], note: SCOPE })
})

test("모두 읽지 못하면 한도 칸 하나만 한도 모름이고 설명에 제공자를 덧붙이지 않는다", () => {
  const unknown = { limits: { value: null, reason: "한도 모름" }, note: SCOPE }
  assert.deepEqual(limitOverview(weekly("claude", PAST), weekly("codex", PAST)), unknown)
  assert.deepEqual(limitOverview(), unknown)
})

test("작업 목록은 저장소별로 진행 중인 작업과 기간 안의 끝난 작업, 코디네이터 행, PR 몫과 코디네이터 몫을 나눈 합계를 낸다", () => {
  const groups = tasksJson(snapshot(ctx()), ctx(), "all", "this-week")
  const alpha = groups[0],
    beta = groups[1]
  assert.deepEqual(alpha.done.map((t) => t.pr).sort(), [1, 2, 4])
  assert.equal(alpha.total.prs, 3)
  assert.deepEqual(alpha.total.cost, { value: 45, missing: 1 })
  const missingTokens = alpha.done.find((t) => t.pr === 4)!
  assert.deepEqual(missingTokens.tokens, { value: null, reason: "토큰 기록 없음" })
  assert.deepEqual(missingTokens.cost, { value: null, reason: "토큰 기록 없음" })
  assert.equal(alpha.coordinator.turns, 1)
  assert.deepEqual(alpha.total.coordinator_cost, { value: 10, missing_turns: 0 })
  // 정리 전 머지된 작업(d-a-2)은 진행 중 목록에 다시 나오지 않는다
  assert.equal(alpha.active.length, 0)
  assert.equal(beta.active.length, 1)
  assert.equal(beta.active[0].status, "진행 중")
  assert.equal(beta.done[0].status, "닫힘")
  assert.equal(beta.coordinator.status, "기록 없음")
  assert.deepEqual(alpha.done[0].models, ["claude claude-opus-5-5 medium"])
})

test("코디네이터 턴의 단가를 하나도 모르면 0 이 아니라 단가 없음이고 토큰 기록이 모두 없는 저장소 합계는 토큰 기록 없음이다", () => {
  const c = { ...ctx(), prices: new Map() }
  const alpha = tasksJson(snapshot(c), c, a, "this-week")[0]
  assert.deepEqual(alpha.coordinator.cost, { value: null, reason: "단가 없음" })
  write(b, "routing-log.jsonl", [
    record("test/beta", 9, new Date(weekStart(NOW) + 3600_000).toISOString(), { tokens: null, tokens_source: "unavailable" }, [
      { dispatch: "d9", at: new Date(weekStart(NOW) + 1800_000).toISOString(), agent: "claude", effective: opus, opened_pr: true, tokens: null },
    ]),
  ])
  const beta = tasksJson(snapshot(ctx()), ctx(), b, "this-week")[0]
  assert.deepEqual(beta.total.tokens, { value: null, reason: "토큰 기록 없음", missing: 1 })
})

test("등록을 지운 저장소는 다음 읽기에서 바로 빠진다", () => {
  const c = { ...ctx(), memo: new Map() }
  assert.equal(reposJson(snapshot(c)).length, 4)
  process.env.ORCH_DASHBOARD_REPOS = a
  assert.deepEqual(
    reposJson(snapshot(c)).map((r) => r.name),
    ["alpha"],
  )
})

test("진행 중 작업이 한도 초기화를 걸쳐도 두 턴의 비용을 합산한다", () => {
  const wt = join(dir, "wt-beta")
  const reset = new Date(NOW - 1800_000).toISOString()
  write(b, "launch-history.jsonl", [
    {
      dispatch: "live1",
      at: new Date(NOW - 3600_000).toISOString(),
      worktree: wt,
      terminal: "t",
      run: null,
      branch: "feat/live",
      agent: "claude",
      effective: opus,
      row: "impl-planned",
      title: null,
      retry_of: null,
      account: "acct2",
    },
  ])
  const cycle = (resets_at: string, max_used: number) => ({ provider: "claude", account: "acct2", limit: "주간", label: "주간", max_used, first_at: resets_at, last_at: resets_at, resets_at })
  // 앞 주기를 세 시간 전 초기화로 잘라, 계정 없는 다른 옛 기록이 앞 주기에 섞이지 않게 한다
  writeFileSync(join(state(b), "limit-cycles.json"), JSON.stringify({ pp: cycle(new Date(NOW - 3 * 3600_000).toISOString(), 0), p: cycle(reset, 10), c: cycle("2026-12-17T00:00:00.000Z", 20) }))
  const project = join(dir, "home", ".claude", "projects", claudeProjectName(wt))
  mkdirSync(project, { recursive: true })
  const turn = (id: string, at: number) =>
    JSON.stringify({
      type: "assistant",
      timestamp: new Date(at).toISOString(),
      message: { id, model: "claude-opus-5-5", usage: { input_tokens: 1_000_000, output_tokens: 0, cache_read_input_tokens: 0, cache_creation_input_tokens: 0 } },
    })
  writeFileSync(join(project, "w.jsonl"), [turn("w1", NOW - 2400_000), turn("w2", NOW - 600_000)].join("\n") + "\n")
  const live = tasksJson(snapshot(ctx()), ctx(), b, "this-week")[0].active[0]
  assert.equal(Object.hasOwn(live, "limit_share"), false)
  assert.deepEqual(live.cost, { value: 10 })
})

test("세션 읽기가 늦어지면 진행 중 작업의 비용만 읽는 중으로 표시하고 다음 요청에서 채운다", () => {
  const start = new Date(NOW - 3600_000).toISOString()
  const end = new Date(NOW - 1800_000).toISOString()
  const earlier = new Date(NOW - 2000_000).toISOString()
  write(a, "routing-log.jsonl", [
    record("test/alpha", 1, end, {}, [{ dispatch: "done", at: start, effective: opus, account: "acct", opened_pr: true, tokens: M(1_000_000) }]),
    record("test/alpha", 2, earlier, { outcome: "closed", merged_at: null, closed_at: earlier }, [
      { dispatch: "other", at: start, effective: opus, account: "other", opened_pr: true, tokens: M(1_000_000) },
    ]),
  ])
  writeFileSync(
    join(state(a), "limit-cycles.json"),
    JSON.stringify(
      Object.fromEntries(
        ["acct", "other"].map((account, i) => [
          account,
          { provider: "claude", account, limit: "주간", label: "주간", max_used: i === 0 ? 40 : 30, first_at: end, last_at: end, resets_at: "2026-12-14T08:00:00.000Z" },
        ]),
      ),
    ),
  )
  const worktree = join(dir, "wt-beta")
  write(b, "routing-log.jsonl", [])
  write(b, "launch-history.jsonl", [
    { dispatch: "live1", at: start, worktree, terminal: "t", run: null, branch: "feat/live", agent: "claude", effective: opus, account: "acct", row: "impl-planned", title: null, retry_of: null },
  ])
  const project = join(dir, "home", ".claude", "projects", claudeProjectName(worktree))
  mkdirSync(project, { recursive: true })
  writeFileSync(
    join(project, "live.jsonl"),
    JSON.stringify({ type: "assistant", timestamp: end, message: { id: "live", usage: { input_tokens: 1_000_000, output_tokens: 0, cache_read_input_tokens: 0, cache_creation_input_tokens: 0 } } }) +
      "\n",
  )
  const context = ctx()
  const data = snapshot(context)
  const costs = (deadline: number) => {
    const groups = tasksJson(data, context, "all", "all", deadline)
    return [...groups.find((g) => g.repo === a)!.done, ...groups.find((g) => g.repo === b)!.active].map((row) => row.cost)
  }
  const reading = { value: null, reason: "읽는 중" }
  assert.deepEqual(costs(Date.now() - 1), [{ value: 5 }, { value: 5 }, reading])
  assert.deepEqual(costs(Date.now() + 5000), [{ value: 5 }, { value: 5 }, { value: 5 }])
})

test("진행 중 세션이 그대로면 판독 결과를 다시 쓰고 크기나 수정 시각이 바뀌면 새로 읽는다", () => {
  const file = join(dir, "session.jsonl")
  const read = createSessionFileReader()
  let reads = 0
  const parse = (text: string) => {
    reads++
    return JSON.parse(text).tokens
  }
  writeFileSync(file, '{"tokens":1}')
  assert.equal(read(file, parse), 1)
  assert.equal(read(file, parse), 1)
  assert.equal(reads, 1)
  writeFileSync(file, '{"tokens":2}')
  const newTime = new Date(Date.now() + 1000)
  utimesSync(file, newTime, newTime)
  assert.equal(read(file, parse), 2)
  writeFileSync(file, '{"tokens":200}')
  utimesSync(file, newTime, newTime)
  assert.equal(read(file, parse), 200)
  assert.equal(reads, 3)
})

test("작업 줄을 펼치면 처리 로그가 시각순이고 진행 중인 작업도 띄우기부터 보인다", () => {
  const s = snapshot(ctx())
  const log = taskLogJson(s, a, "1")!
  assert.deepEqual(
    log.steps.map((x) => x.kind),
    ["launch", "review", "ready", "merged"],
  )
  const live = taskLogJson(s, b, "live1")!
  assert.equal(live.steps[0].kind, "launch")
})

test("저장소와 종료 기간과 작업 종류를 함께 고르고 지난 기간에도 진행 중인 작업을 보여 준다", () => {
  const { a, b } = writeTaskCardFixtures(dir, NOW)
  process.env.ORCH_DASHBOARD_REPOS = [a, b].join("\n")
  const context = ctx()
  const s = snapshot(context)
  const design = taskCardsJson(s, context, "all", "this-week", "design", 0)
  const opusCard = design.cards.find((c) => c.worker.model === "claude-opus-5-5")!
  assert.equal(opusCard.name, "Opus 5.5 medium")
  assert.deepEqual(
    opusCard.tasks.map((r) => r.key),
    ["1", "2", "3", "4", "5", "6"],
  )
  assert.equal(opusCard.tasks.find((r) => r.key === "3")?.input_size, null)
  assert.equal(opusCard.cohorts[0].by_size.small.cost_per_pr.observed, 5)
  assert.equal(opusCard.cohorts[0].by_size.small.ci_failures_per_pr.observed, 4)
  assert.ok(opusCard.cohorts[0].insufficient_metrics.small.includes("ci_failures_per_pr"))
  assert.ok(!opusCard.cohorts[0].insufficient_metrics.small.includes("cost_per_pr"))
  assert.deepEqual(design.scope.rows, ["design", "impl-explore"])
  assert.deepEqual(
    design.active.map((t) => [t.key, t.model_name]),
    [["live-design", "Codex sol medium"]],
  )
  assert.deepEqual(design.active[0].cost, { value: null, reason: "읽는 중" })
  assert.equal(design.cards.find((c) => c.worker.model === "gpt-6.1-sol")?.name, "Codex sol 6.1 medium")
  assert.equal(design.cards.find((c) => c.worker.effort === "low")?.name, "Codex sol low")
  assert.deepEqual(
    taskCardsJson(s, context, b, "last-week", "impl-explore", 0).active.map((t) => t.key),
    ["live-explore"],
  )
  const last = taskCardsJson(s, context, "all", "last-week", "impl-explore", 0)
  assert.deepEqual(
    last.cards.flatMap((c) => c.tasks.map((t) => t.key)),
    ["11"],
  )
  assert.equal(
    taskCardsJson(s, context, b, "this-week", "all", 0)
      .cards.flatMap((c) => c.tasks)
      .find((t) => t.key === "10")?.row,
    null,
  )
  const empty = taskCardsJson(s, context, a, "this-week", "old-row", 0)
  assert.equal(empty.scope.row, "old-row")
  assert.deepEqual(empty.cards, [])
  assert.deepEqual(empty.active, [])
})

test("평균 비용은 토큰을 쓴 모델마다 나누고 0달러를 넣으며 일부 토큰이 빠진 PR은 미기록으로 표시한다", () => {
  const recent = new Date(NOW - 60_000).toISOString()
  const second = { dispatch: "retry", at: recent, effective: { agent: "codex", model: "gpt-6.2-sol", effort: "low" }, opened_pr: false, tokens: M(500_000) }
  const first = { dispatch: "open", at: recent, effective: opus, opened_pr: true, tokens: M(1_000_000) }
  const quality = { input_size: { bucket: "small" }, ci_failures: 0, follow_up: { state: "observing", prs: [] } }
  write(a, "routing-log.jsonl", [
    record("test/alpha", 1, recent, quality, [{ ...first, tokens: M(0) }]),
    record("test/alpha", 2, recent, quality, [first, second]),
    record("test/alpha", 3, recent, quality, [{ ...first, tokens: null }, second]),
    record("test/alpha", 4, recent, quality, [{ ...second, opened_pr: true, tokens: M(1_000_000) }]),
  ])
  const context = ctx()
  context.prices = new Map([...context.prices, ["gpt-6.2-sol", { input: 2 }]])
  const s = snapshot(context)
  const result = taskCardsJson(s, context, a, "this-week", "impl-planned", 0)
  const card = result.cards.find((c) => c.worker.model === opus.model)!
  assert.deepEqual([card.done_count, card.cost_observed, card.cost_missing, card.average_cost.value, card.insufficient], [3, 2, 1, 2.5, true])
  assert.deepEqual(
    card.tasks.map((t) => t.cost.value),
    [0, 6, null],
  )
  assert.equal(card.cohorts[0].by_size.small.cost_per_pr.value, 2.5)
  assert.equal(card.cohorts[0].by_size.small.ci_failures_per_pr.value, 0)
  assert.deepEqual(card.cohorts[0].by_size.small.follow_up_ratio.reasons, { "관찰 중": 3 })
  const retry = result.cards.find((c) => c.worker.model === "gpt-6.2-sol")!
  assert.deepEqual(
    retry.tasks.map((t) => t.key),
    ["4"],
  )
  // 직접 연 PR 의 2달러에 다른 모델이 연 PR 에서 쓴 1달러를 더한다
  assert.deepEqual([retry.done_count, retry.cost_observed, retry.cost_missing, retry.average_cost.value], [1, 1, 0, 3])
  assert.equal(retry.cohorts[0].by_size.small.cost_per_pr.value, 3)
})

test("작업 상세에서 입력과 결과 크기, 실행별 비용, 제공자 관계와 기존 로그를 함께 보여 준다", () => {
  const { a } = writeTaskCardFixtures(dir, NOW)
  process.env.ORCH_DASHBOARD_REPOS = a
  const context = ctx()
  const s = snapshot(context)
  const log = taskLogJson(s, a, "1", context)!
  assert.equal(log.steps.at(-1)?.kind, "merged")
  assert.equal(log.input_size?.bucket, "small")
  assert.equal(log.size?.bucket, "large")
  assert.equal(log.executions?.[0].reason, fixtureReason)
  assert.deepEqual(
    log.reviews?.map((r) => r.relation),
    ["same", "different", "unknown"],
  )
  assert.ok(log.exclusions?.includes("재수정 관찰 중"))
  assert.ok(taskLogJson(s, a, "3", context)?.exclusions?.includes("재수정 조회 불가"))
  const live = taskLogJson(s, a, "live-design", context, 0)!
  assert.equal(live.status, "active")
  assert.equal(live.steps[0].kind, "launch")
  assert.deepEqual(
    live.executions?.map((r) => r.worker.model),
    ["claude-opus-5-5", "gpt-6.2-sol"],
  )
  assert.equal(live.size, undefined)
})

test("토큰 절약 진단은 패턴마다 해당 작업과 더 든 비용을 내고 저장소마다 코디네이터 몫 비율을 낸다", () => {
  const d = diagnosisJson(snapshot(ctx()), ctx(), "all", "this-week")
  const by = (id: string) => d.patterns.find((p) => p.id === id)!
  assert.deepEqual(
    by("cache-read").tasks.map((t) => t.pr),
    [2],
  )
  assert.equal(by("cache-read").extra_total, 5)
  assert.deepEqual(
    by("local-tests").tasks.map((t) => t.pr),
    [1],
  )
  assert.deepEqual(
    by("reviews").tasks.map((t) => t.pr),
    [2],
  )
  const alpha = d.coordinator.find((c) => c.repo === a)!
  assert.equal(alpha.coordinator_tokens, 2_000_000)
  assert.ok(alpha.share.value! > 0 && alpha.share.value! < 1)
})

test("작업 상세가 토큰을 입력, 출력, 캐시 읽기, 캐시 쓰기로 나눠 내고, 못 읽었으면 이유를 낸다", () => {
  const started = new Date(NOW - 1000).toISOString()
  write(a, "routing-log.jsonl", [record("test/known", 1, started), record("test/unread", 2, started, { tokens: null })])
  const s = snapshot(ctx())
  assert.deepEqual(taskLogJson(s, a, "1", ctx())!.tokens, M(1_000_000))
  assert.deepEqual(taskLogJson(s, a, "2", ctx())!.tokens, { value: null, reason: "토큰 기록 없음" })
})

test("진단은 토큰을 읽지 못한 PR 을 0 으로 세지 않고, 빠진 수나 이유를 보인다", () => {
  const started = new Date(NOW - 1000).toISOString()
  const known = record("test/known", 1, started, {})
  const unread = record("test/unread", 2, started, { tokens: null })
  const alpha = () => diagnosisJson(snapshot(ctx()), ctx(), "all", "this-week").coordinator.find((c) => c.repo === a)!
  write(a, "routing-log.jsonl", [unread])
  assert.deepEqual(alpha().task_tokens, { value: null, reason: "토큰 기록 없음", missing: 1 })
  assert.equal(alpha().share.value, null)
  write(a, "routing-log.jsonl", [known, unread])
  assert.ok(alpha().task_tokens.value! > 0)
  assert.equal(alpha().task_tokens.missing, 1)
  assert.equal(alpha().share.missing, 1)
})

test("옛 Codex 기록의 보정은 tasks 나 report 를 부르기 전과 뒤에 화면과 추천에서 같다", () => {
  process.env.ORCH_DASHBOARD_REPOS = [a, b].join("\n")
  const sessions = join(dir, "home", ".codex", "sessions")
  mkdirSync(sessions, { recursive: true })
  for (const id of ["a1", "a2", "a3"]) {
    mkdirSync(join(dir, "codex-accounts", id, "home"), { recursive: true })
    symlinkSync(sessions, join(dir, "codex-accounts", id, "home", "sessions"))
  }
  const ended = new Date(NOW - 1000).toISOString()
  const sol = { agent: "codex", model: "gpt-6.2-sol", effort: null }
  const old = record("test/alpha", 1, ended, { tokens: M(4_000_000), tokens_reader: undefined, input_size: { bucket: "small" } }, [{ dispatch: "old", at: ended, effective: sol, opened_pr: true }])
  write(a, "routing-log.jsonl", [old])
  write(b, "routing-log.jsonl", [])
  const context = ctx()
  context.prices = new Map([["gpt-6.2-sol", { input: 2 }]])
  const read = () => {
    const s = snapshot(context)
    const recommended = recommendation(recommendationSnapshot(context), context, "impl-planned").candidates.find((c) => c.model === sol.model)!
    return { tokens: taskLogJson(s, a, "1", context)!.tokens, cost: overviewJson(s, context, a, "all").cost_total.value, recommended: recommended.cost_per_pr.value }
  }
  const expected = { tokens: M(1_000_000), cost: 2, recommended: 2 }
  assert.deepEqual(read(), expected)
  assert.equal(readCodexFactor(a), null, "화면과 추천은 값을 재기만 하고 파일을 쓰지 않는다")
  // 뒤 저장소에만 고정한 값이 있어도 다시 재지 않고 그 값을 쓴다
  assert.equal(codexTokenFactor(b), 4)
  mkdirSync(join(dir, "codex-accounts", "a4", "home"), { recursive: true })
  symlinkSync(sessions, join(dir, "codex-accounts", "a4", "home", "sessions"))
  assert.deepEqual(read(), expected)
})

test("저장된 옛 기록은 읽을 때 할 일 수로 등급을 얻고, 할 일 수가 없거나 시작을 확인하지 못한 기록은 등급이 없으며 파일은 바뀌지 않는다", () => {
  process.env.ORCH_DASHBOARD_REPOS = a
  const started = new Date(NOW - 1000).toISOString()
  const unsized = (todo_count: number | null, reason: string) => ({ todo_count, owned_file_count: null, bucket: null, reason })
  const sizes = [unsized(7, "scope_unverified"), unsized(null, "spec_unmeasurable"), unsized(3, "first_dispatch_unverified"), unsized(3, "plan_ambiguous"), { todo_count: 1, bucket: "small" }]
  write(
    a,
    "routing-log.jsonl",
    sizes.map((input_size, i) => record("test/alpha", i + 1, started, { input_size })),
  )
  writeFileSync(
    join(state(a), "work-assignments.json"),
    JSON.stringify(sizes.map((input_size, i) => ({ work_id: `w${i}`, task_row: "impl-planned", first_started_at: started, input_size, tasks: [], dispatches: [] }))),
  )
  const stored = () => ["routing-log.jsonl", "work-assignments.json"].map((name) => readFileSync(join(state(a), name), "utf8"))
  const before = stored()

  const c = candidatesJson(recommendationSnapshot(ctx()), ctx(), "impl-planned")
  assert.deepEqual(c.size_weights, { small: 0.5, medium: 0, large: 0.5 })
  assert.deepEqual(c.size_works, { total: 2, todos_only: 1 })
  const { by_size } = c.candidates.find((x) => x.model === opus.model)!
  assert.deepEqual(
    [by_size.small, by_size.medium, by_size.large].map((cell) => [cell.prs, cell.todos_only]),
    [
      [1, 0],
      [0, 0],
      [1, 1],
    ],
  )

  const s = snapshot(ctx())
  const [card] = taskCardsJson(s, ctx(), a, "this-week", null).cards
  assert.deepEqual(Object.fromEntries(card.tasks.map((t) => [t.key, t.input_size])), { 1: "large", 2: null, 3: null, 4: null, 5: "small" })
  assert.equal(card.cohorts[0].by_size.large.todos_only, 1)
  const log = taskLogJson(s, a, "1", ctx())!
  assert.deepEqual([log.input_size?.bucket, log.input_size?.bucket_basis], ["large", "todos"])
  assert.equal(log.exclusions?.includes("입력 크기 미기록"), false)
  for (const key of ["2", "3", "4"]) assert.ok(taskLogJson(s, a, key, ctx())!.exclusions?.includes("입력 크기 미기록"), key)
  assert.deepEqual(stored(), before)
})

test("추천은 존재하는 등록 저장소의 최초 배정과 PR을 합치고 표본이 부족해도 관측값을 보인다", () => {
  process.env.ORCH_DASHBOARD_REPOS = [a, b, b, empty].join("\n")
  const started = new Date(NOW - 1000).toISOString()
  write(a, "routing-log.jsonl", [record("test/alpha", 1, started, { input_size: { bucket: "small" }, ci_failures: 0 })])
  write(b, "routing-log.jsonl", [record("test/beta", 1, started, { input_size: { bucket: "medium" }, ci_failures: 1 })])
  for (const [repo, bucket] of [
    [a, "small"],
    [b, "medium"],
  ]) {
    writeFileSync(
      join(state(repo), "work-assignments.json"),
      JSON.stringify([{ work_id: repo, task_row: "impl-planned", first_started_at: started, input_size: { bucket }, tasks: [], dispatches: [] }]),
    )
  }
  const c = candidatesJson(recommendationSnapshot(ctx()), ctx(), "없는 행")
  assert.equal(c.row, "impl-planned")
  assert.deepEqual(c.size_weights, { small: 0.5, medium: 0.5, large: 0 })
  const candidate = c.candidates.find((x) => x.model === opus.model)!
  assert.equal(candidate.prs, 2)
  assert.deepEqual(candidate.by_size.small.ci_failures_per_pr, { value: 0, observed: 1, missing: 0, reasons: {} })
  assert.equal(candidate.verdict, "판단 보류")
  assert.deepEqual(c.recommendations, [])
})

test("추천 조회는 등록 경로와 기록 읽기 오류를 알리고 지시서 검사는 같은 실패와 시간 초과를 건너뛴다", () => {
  assert.throws(() => recommendationSnapshot(ctx()), /ENOENT/)
  process.env.ORCH_DASHBOARD_REPOS = [a, b, empty].join("\n")
  assert.throws(() => recommendationSnapshot(ctx()), /routing 기록 형식 오류/)
  write(a, "routing-log.jsonl", [])
  writeFileSync(join(state(a), "work-assignments.json"), "{}")
  assert.throws(() => recommendationSnapshot(ctx()), /최초 배정 기록 형식 오류/)
  assert.doesNotThrow(() => snapshot(ctx()))
  assert.deepEqual(topFor(a, "impl-planned", { table: TABLE }), [])
  assert.deepEqual(topFor(a, "impl-planned", { budgetMs: 0, table: TABLE }), [])
})

test("띄울 때 1등과 다른 후보로 뜬 작업 줄은 지시서의 이유와 그때의 1등을 보이고, 1등으로 뜬 줄은 비운다", () => {
  const at = new Date(weekStart(NOW) + 3600_000).toISOString()
  const codex = { agent: "codex", model: "gpt-6.2-sol", effort: null }
  const d = (id: string, recommended: unknown) => [{ dispatch: id, at, agent: "claude", effective: opus, opened_pr: true, tokens: M(1), reason: "CI 리뷰가 Claude 다", recommended }]
  appendFileSync(join(state(b), "routing-log.jsonl"), [record("test/beta", 21, at, {}, d("r1", codex)), record("test/beta", 22, at, {}, d("r2", opus))].map((r) => JSON.stringify(r)).join("\n") + "\n")
  const rows = tasksJson(snapshot(ctx()), ctx(), b, "this-week")[0].done
  assert.equal(rows.find((r) => r.pr === 21)!.reason, "CI 리뷰가 Claude 다 (띄울 때 1등: codex gpt-6.2-sol 기본)")
  assert.equal(rows.find((r) => r.pr === 22)!.reason, null)
})

test("화면을 읽어도 orch 루트에 파일이 생기거나 바뀌지 않고 기록을 더하면 다시 읽는다", () => {
  const list = () =>
    [a, b, empty]
      .flatMap((r) => {
        try {
          return readdirSync(join(r, ".orch", "state")).map((f) => `${f}:${statSync(join(r, ".orch", "state", f)).mtimeMs}`)
        } catch {
          return []
        }
      })
      .sort()
  const before = list()
  const s = snapshot(ctx())
  overviewJson(s, ctx(), "all", "this-week")
  tasksJson(s, ctx(), "all", "this-week")
  diagnosisJson(s, ctx(), "all", "this-week")
  assert.throws(() => recommendationSnapshot(ctx()), /ENOENT/)
  assert.deepEqual(list(), before)
  appendFileSync(join(state(b), "routing-log.jsonl"), JSON.stringify(record("test/beta", 8, new Date(weekStart(NOW) + 3600_000).toISOString())) + "\n")
  assert.equal(overviewJson(snapshot(ctx()), ctx(), b, "this-week").merged_prs, 1)
})

test("진행 중인 작업도 띄우기 이력의 이유와 그때의 1등으로 1등이 아닌 이유를 보인다", () => {
  write(b, "launch-history.jsonl", [
    {
      dispatch: "live1",
      at: new Date(NOW - 3600_000).toISOString(),
      worktree: join(dir, "wt-beta"),
      terminal: "t",
      run: null,
      branch: "feat/live",
      agent: "claude",
      effective: opus,
      row: "impl-planned",
      title: null,
      retry_of: null,
      reason: "탐색이 많아 Claude 로 띄운다",
      recommended: { agent: "codex", model: "gpt-6.2-sol", effort: null },
    },
  ])
  const active = tasksJson(snapshot(ctx()), ctx(), b, "this-week")[0].active
  assert.equal(active[0].reason, "탐색이 많아 Claude 로 띄운다 (띄울 때 1등: codex gpt-6.2-sol 기본)")
})

test("모든 토큰과 비용 기록이 빠져도 작업 합계와 개요 평균에 빠진 건수가 남는다", () => {
  const end = new Date(weekStart(NOW) + 3600_000).toISOString()
  write(
    a,
    "routing-log.jsonl",
    [1, 2].map((pr) => record("test/alpha", pr, end, { tokens: null, tokens_source: "unavailable" }, [{ dispatch: `missing-${pr}`, at: end, effective: opus, opened_pr: true, tokens: null }])),
  )
  const context = ctx()
  const data = snapshot(context)
  const missing = { value: null, reason: "토큰 기록 없음", missing: 2 }
  assert.deepEqual(tasksJson(data, context, a, "all")[0].total.tokens, missing)
  assert.deepEqual(overviewJson(data, context, a, "all").cost_per_pr, missing)
  assert.deepEqual(overviewJson(data, context, a, "all").cache_read_ratio, missing)
})

test("같은 계열의 다른 세대를 고른 이유는 작업 목록에 남고 같은 정식 모델의 별칭은 생략한다", () => {
  const dispatches = [
    {
      dispatch: "older",
      at: new Date(NOW).toISOString(),
      agent: "codex",
      model: "gpt-6.1-sol",
      effort: "low",
      recommended: { agent: "codex", model: "gpt-6.2-sol", effort: "low" },
      reason: "표에서 고른 세대",
    },
    { dispatch: "alias", at: new Date(NOW).toISOString(), agent: "claude", model: "opus", effort: "기본", recommended: { agent: "claude", model: "claude-opus-5-5", effort: null }, reason: "별칭" },
  ] as RoutingRecord["dispatches"]
  assert.equal(reasonOf(dispatches), "표에서 고른 세대 (띄울 때 1등: codex gpt-6.2-sol low)")
})

test("요청의 토큰 판독 예산을 다 쓰면 작업은 먼저 남기고 진행 중 작업과 코디네이터 토큰은 읽는 중으로 표시한다", () => {
  const context = ctx()
  const s = snapshot(context)
  const groups = tasksJson(s, context, "all", "this-week", Date.now() - 1)
  assert.ok(groups.find((x) => x.repo === a)!.done.length)
  assert.deepEqual(groups.find((x) => x.repo === b)!.active[0].tokens, { value: null, reason: "읽는 중" })
  assert.equal(groups.find((x) => x.repo === a)!.coordinator.status, "읽는 중")
})

test("한도가 일찍 초기화돼 같은 계정의 두 주기가 남아 있으면 마지막에 읽은 주기만 보인다", () => {
  const cycle = (max_used: number, last_at: string, resets_at: string) => ({ ...weekly("claude", resets_at), max_used, last_at })
  writeFileSync(join(state(a), "limit-cycles.json"), JSON.stringify({ old: cycle(97, "2026-12-11T00:00:00.000Z", AHEAD), now: cycle(1, "2026-12-12T00:00:00.000Z", "2026-12-18T21:00:00.000Z") }))
  // 다른 저장소의 루프가 같은 계정을 다른 때에 읽은 기록도 함께 본다
  write(b, "limit-cycles.json", [])
  writeFileSync(join(state(b), "limit-cycles.json"), JSON.stringify({ old: cycle(90, "2026-12-10T00:00:00.000Z", AHEAD), other: { ...cycle(30, PAST, AHEAD), account: "acct2" } }))
  const { limits } = overviewJson(snapshot(ctx()), ctx(), "all", "this-week")
  assert.ok(Array.isArray(limits))
  assert.deepEqual(
    limits.map((l) => [l.account, l.used_pct]),
    [
      ["acct", 1],
      ["acct2", 30],
    ],
  )
})

const live = (dispatch: string, at: number, agent: string, extra: Record<string, unknown> = {}) => ({
  dispatch,
  at: new Date(at).toISOString(),
  worktree: join(dir, "wt-beta"),
  terminal: "t",
  run: null,
  branch: "feat/live",
  agent,
  effective: { agent, model: agent === "claude" ? "claude-opus-5-5" : null, effort: null },
  row: "impl-planned",
  title: null,
  retry_of: null,
  ...extra,
})

test("진행 중 Grok 작업이 주지 않은 캐시 쓰기는 0 이 아니라 모름이다", () => {
  write(b, "launch-history.jsonl", [live("live1", NOW - 3600_000, "grok")])
  const session = join(dir, "grok", "sessions", encodeURIComponent(join(dir, "wt-beta")), "s1")
  mkdirSync(session, { recursive: true })
  writeFileSync(join(session, "usage.json"), JSON.stringify({ turns: [{ endedAt: new Date(NOW - 600_000).toISOString(), inputTokens: 50, cachedReadTokens: 20, outputTokens: 3 }] }))
  const got = snapshot(ctx()).readActiveRecords()[0].record
  assert.deepEqual(got.tokens, { input: 30, output: 3, cache_read: 20, cache_write: null })
})

test("진행 중 작업을 다른 에이전트가 넘겨받으면 앞 실행의 마지막 5분 토큰도 센다", () => {
  const next = NOW - 1800_000
  write(b, "launch-history.jsonl", [live("live0", NOW - 3600_000, "claude"), live("live1", next, "codex")])
  const project = join(dir, "home", ".claude", "projects", claudeProjectName(join(dir, "wt-beta")))
  mkdirSync(project, { recursive: true })
  const turn = (id: string, at: number, input: number) =>
    JSON.stringify({ type: "assistant", timestamp: new Date(at).toISOString(), message: { id, model: "claude-opus-5-5", usage: { input_tokens: input, output_tokens: 0 } } })
  writeFileSync(join(project, "w.jsonl"), [turn("w1", next - 600_000, 100), turn("w2", next - 60_000, 2000)].join("\n") + "\n")
  const got = snapshot(ctx()).readActiveRecords()[0].record
  assert.deepEqual(
    got.dispatches.map((d) => [d.dispatch, d.tokens?.input ?? null]),
    [
      ["live0", 2100],
      ["live1", null],
    ],
  )
})

const sonnet = { agent: "claude", model: "claude-sonnet-5-5", effort: "medium" }
const sol = { agent: "codex", model: "gpt-6.2-sol", effort: "medium" }
const HOUR = 3600_000
const iso = (at: number) => new Date(at).toISOString()

const run = (dispatch: string, at: number, worker: typeof opus, tokens: unknown, extra: Record<string, unknown> = {}) => ({
  dispatch,
  at: iso(at),
  agent: worker.agent,
  effective: worker,
  tokens,
  ...extra,
})

// opus 하나로 연 PR. 입력 100만 토큰이 5달러다
const paid = (pr: number, ended: number, dollars: number | null, extra: Record<string, unknown> = {}, minutes = 60) => {
  const tokens = dollars === null ? null : M(dollars * 200_000)
  return record("test/alpha", pr, iso(ended), { tokens, tokens_source: tokens ? "session" : "unavailable", ...extra }, [run(`p-${pr}`, ended - minutes * 60_000, opus, tokens, { opened_pr: true })])
}

const closed = (ended: number) => ({ outcome: "closed", merged_at: null, closed_at: iso(ended) })

function onlyAlpha(...rows: unknown[]): Context {
  process.env.ORCH_DASHBOARD_REPOS = a
  write(a, "routing-log.jsonl", rows)
  write(a, "launch-history.jsonl", [])
  return ctx()
}

function claudeSession(checkout: string, name: string, turns: Array<{ at: number; input: number; model?: string }>, command?: string): void {
  const project = join(dir, "home", ".claude", "projects", claudeProjectName(checkout))
  mkdirSync(project, { recursive: true })
  const rows = turns.map(({ at, input, model = "claude-opus-5-5" }, i) => ({
    type: "assistant",
    timestamp: iso(at),
    message: { id: `${name}-${i}`, model, usage: { input_tokens: input, output_tokens: 0 }, content: command ? [{ type: "tool_use", input: { command } }] : [] },
  }))
  writeFileSync(join(project, `${name}.jsonl`), rows.map((r) => JSON.stringify(r)).join("\n") + "\n")
}

// beta 에 띄우기 기록 파일을 둔다. touched 는 파일을 마지막으로 고친 시각이다
function launched(row: ReturnType<typeof live>, touched = NOW): void {
  const file = join(state(b), "launched-workers", `${row.dispatch}.json`)
  writeFileSync(file, JSON.stringify(row))
  utimesSync(file, touched / 1000, touched / 1000)
}

const activeOf = (c = ctx()) => tasksJson(snapshot(c), c, b, "this-week")[0].active

test("기간마다 그 안에 끝난 PR 만 더하고 바로 앞의 같은 길이 기간과 비교한다", () => {
  const week = weekStart(NOW)
  const day = 24 * HOUR
  const c = onlyAlpha(
    // 월요일 0시에 끝난 PR 은 이번 주에만 든다
    paid(1, week, 1),
    paid(2, week + HOUR, 2),
    paid(3, week - 7 * day + HOUR, 4, {}, 30),
    // 지난주지만 이번 주의 지금 시각보다 늦게 끝나 이번 주와 비교하지 않는다
    paid(4, week - HOUR, 8, {}, 90),
    paid(5, week - 7 * day - HOUR, 16, {}, 50),
    paid(6, NOW - 27 * day, 32),
    paid(7, NOW - 29 * day, 64, {}, 70),
    paid(8, NOW - 57 * day, 128, {}, 10),
  )
  const s = snapshot(c)
  const got = (["this-week", "last-week", "4-weeks", "all"] as const).map((period) => {
    const { cost_total, merge_minutes_previous } = overviewJson(s, c, "all", period)
    const diagnosed = diagnosisJson(s, c, "all", period).coordinator[0].task_tokens.value
    return [period, cost_total.value, (diagnosed ?? 0) / 200_000, merge_minutes_previous.value]
  })
  assert.deepEqual(got, [
    ["this-week", 3, 3, 30],
    ["last-week", 12, 12, 50],
    ["4-weeks", 63, 63, 70],
    ["all", 255, 255, null],
  ])
})

test("PR 하나의 비용은 머지된 PR 가운데 비용을 아는 수로 나누고 닫힌 PR 은 시간에 넣지 않는다", () => {
  const at = weekStart(NOW) + 10 * HOUR
  const heavy = { input: 10_000_000, output: 0, cache_read: 30_000_000, cache_write: 0 }
  const c = onlyAlpha(
    paid(1, at, 5, {}, 60),
    paid(2, at, 15, {}, 80),
    paid(3, at, null, {}, 100),
    record("test/alpha", 4, iso(at), { ...closed(at), tokens: heavy }, [run("p-4", at - 9 * HOUR, opus, heavy, { opened_pr: true })]),
  )
  const s = snapshot(c)
  const got = overviewJson(s, c, "all", "this-week")
  assert.deepEqual(
    [got.cost_total, got.cost_per_pr],
    [
      { value: 85, missing: 1 },
      { value: 10, missing: 1 },
    ],
  )
  assert.equal(got.merge_minutes_median.value, 80)
  assert.deepEqual(got.cache_read_ratio, { value: 30 / 44, missing: 1 })
  const { total } = tasksJson(s, c, "all", "this-week")[0]
  assert.deepEqual(total.cost, { value: 85, missing: 1 })
  assert.deepEqual(total.tokens, { value: M(14_000_000, 30_000_000), missing: 1 })
  assert.deepEqual(total.merge_minutes_median, { value: null, reason: "기록 없음" })
})

test("끝난 PR 이 없는 기간의 비용과 시간은 0 이 아니라 이유를 낸다", () => {
  const s = snapshot(ctx())
  const none = { value: null, reason: "기록 없음" }
  const got = overviewJson(s, ctx(), empty, "this-week")
  assert.deepEqual([got.cost_total, got.cost_per_pr, got.merge_minutes_median], [{ ...none, missing: 0 }, { value: null, reason: "머지 없음", missing: 0 }, none])
  const { total } = tasksJson(s, ctx(), empty, "this-week")[0]
  assert.deepEqual([total.cost, total.merge_minutes_median], [{ ...none, missing: 0 }, none])
})

test("코디네이터 몫은 고른 기간의 턴만 더하고 단가를 모르는 턴은 빠진 수로 센다", () => {
  const c = onlyAlpha()
  const week = weekStart(NOW)
  claudeSession(
    a,
    "s",
    [
      { at: week - HOUR, input: 4_000_000 },
      { at: week, input: 1_000_000 },
      { at: week + HOUR, input: 2_000_000 },
      { at: week + 2 * HOUR, input: 8_000_000, model: "claude-unknown-9" },
    ],
    "orca orchestration check",
  )
  const s = snapshot(c)
  const part = (period: "this-week" | "last-week") => {
    const { turns, tokens, cost } = tasksJson(s, c, a, period)[0].coordinator
    return { turns, tokens, cost }
  }
  assert.deepEqual(part("this-week"), { turns: 3, tokens: M(11_000_000), cost: { value: 15, missing_turns: 1 } })
  assert.deepEqual(part("last-week"), { turns: 1, tokens: M(4_000_000), cost: { value: 20, missing_turns: 0 } })
})

test("코디네이터가 그 기간에 쉬었으면 단가 없음이 아니라 0 이고 비율은 모름이다", () => {
  const c = onlyAlpha()
  claudeSession(a, "s", [{ at: weekStart(NOW) - HOUR, input: 1_000_000 }], "orca orchestration check")
  const s = snapshot(c)
  assert.deepEqual(tasksJson(s, c, a, "this-week")[0].coordinator.cost, { value: 0, missing_turns: 0 })
  const idle = diagnosisJson(s, c, a, "this-week").coordinator[0]
  assert.deepEqual([idle.task_tokens.value, idle.share.value], [0, null])
  assert.equal(diagnosisJson(s, c, a, "last-week").coordinator[0].share.value, 1)
})

test("코디네이터 비율은 PR 마다의 모든 토큰을 더한 값으로 나눈다", () => {
  const at = weekStart(NOW) + HOUR
  const c = onlyAlpha(paid(1, at, 5), record("test/alpha", 2, iso(at), { tokens: M(2_000_000, 3_000_000) }))
  assert.deepEqual(diagnosisJson(snapshot(c), c, a, "this-week").coordinator[0].share, { value: 0.25, missing: 0 })
})

test("읽지 못한 코디네이터 파일이 있으면 읽은 비용을 합하고 진단에 빠진 수를 표시한다", () => {
  const at = weekStart(NOW) + HOUR
  const c = onlyAlpha(paid(1, at, 5))
  c.coordinatorTurns = new Map()
  c.coordinator.turns = () => ({
    sessions: 1,
    turns: [{ at, model: opus.model, tokens: M(1_000_000) }],
    missing: 1,
  })
  const s = snapshot(c)
  // 화면 서버는 백그라운드 판독을 마친 뒤 파일을 다시 읽지 않고 캐시로 응답한다.
  tasksJson(s, c, a, "this-week")
  assert.deepEqual(tasksJson(s, c, a, "this-week", 0)[0].coordinator.cost, { value: 5, missing_turns: 0, missing: 1 })
  assert.deepEqual(diagnosisJson(s, c, a, "this-week", 0).coordinator[0].share, { value: 0.5, missing: 1 })
})

test("Codex 토큰 감소분은 앞 주의 기존 토큰에서 빼고 이번 주에 음수 비용을 넣지 않는다", () => {
  const at = weekStart(NOW)
  const c = onlyAlpha()
  rmSync(join(dir, "home", ".claude", "projects", claudeProjectName(a), "s.jsonl"))
  const day = join(dir, "home", ".codex", "sessions", iso(at).slice(0, 10).replaceAll("-", "/"))
  mkdirSync(day, { recursive: true })
  const model = "gpt-6.2-sol"
  c.prices = new Map([[model, { input: 5, output: 10 }]])
  const inputCounts = [1_000_000, 500_000, 1_100_000]
  const rows = [
    { type: "session_meta", timestamp: iso(at), payload: { cwd: a } },
    { type: "turn_context", payload: { model } },
    { type: "response_item", payload: { type: "function_call", arguments: JSON.stringify({ cmd: "orca orchestration check" }) } },
    ...inputCounts.map((input, index) => ({
      type: "event_msg",
      timestamp: iso(at + (index - 1) * HOUR),
      payload: { type: "token_count", info: { total_token_usage: { input_tokens: input, output_tokens: (index + 1) * 100_000 } } },
    })),
  ]
  writeFileSync(join(day, "rollout-coordinator.jsonl"), rows.map((row) => JSON.stringify(row)).join("\n") + "\n")
  const s = snapshot(c)
  const all = tasksJson(s, c, a, "all")[0].coordinator
  assert.deepEqual(all.tokens, { input: 1_100_000, output: 300_000, cache_read: 0, cache_write: 0 })
  assert.deepEqual(all.cost, { value: 8.5, missing_turns: 0 })
  const current = tasksJson(s, c, a, "this-week")[0].coordinator
  assert.deepEqual(current.tokens, { input: 600_000, output: 200_000, cache_read: 0, cache_write: 0 })
  assert.deepEqual(current.cost, { value: 5, missing_turns: 0 })
  const prior = tasksJson(s, c, a, "last-week")[0].coordinator
  assert.deepEqual(prior.tokens, { input: 500_000, output: 100_000, cache_read: 0, cache_write: 0 })
  assert.deepEqual(prior.cost, { value: 3.5, missing_turns: 0 })
})

test("시간이 모자라 읽지 못한 코디네이터 몫은 기억하지 않고 다음 요청에서 다시 읽는다", () => {
  const c = { ...onlyAlpha(), coordinatorTurns: new Map() }
  const real = c.coordinator
  let calls = 0
  c.coordinator = { turns: (...args) => (calls++ ? real.turns(...args) : { reason: "읽는 중" as const }) }
  const s = snapshot(c)
  const status = () => tasksJson(s, c, a, "this-week")[0].coordinator.status
  assert.deepEqual([status(), status(), status()], ["읽는 중", null, null])
  assert.equal(calls, 2, "다 읽은 값은 같은 스냅샷에서 다시 읽지 않는다")
})

test("한 PR 이 닫힘과 머지로 두 번 적혀 있으면 순서와 상관없이 머지 하나로 센다", () => {
  const at = weekStart(NOW) + HOUR
  const c = onlyAlpha(paid(1, at, 5, closed(at)), paid(1, at, 10), paid(2, at, 20), paid(2, at, 5, closed(at)))
  const got = overviewJson(snapshot(c), c, "all", "this-week")
  assert.deepEqual([got.merged_prs, got.cost_total.value], [2, 30])
})

test("같은 저장소가 링크나 워크트리 경로로 겹쳐 등록돼도 비용을 한 번만 더한다", () => {
  const c = onlyAlpha(paid(1, weekStart(NOW) + HOUR, 5))
  mkdirSync(join(a, ".git"))
  linkedWorktree(a, join(dir, "alpha-wt"))
  symlinkSync(a, join(dir, "alpha-link"))
  process.env.ORCH_DASHBOARD_REPOS = [a, join(dir, "alpha-link"), join(dir, "alpha-wt"), a].join("\n")
  const s = snapshot(c)
  assert.deepEqual(
    reposJson(s).map((r) => r.path),
    [a],
  )
  assert.equal(overviewJson(s, c, "all", "this-week").cost_total.value, 5)
})

test("ORCH_DIR 은 서버를 띄운 저장소에만 쓰고 다른 저장소는 자기 기록을 읽는다", () => {
  const at = weekStart(NOW) + HOUR
  process.env.ORCH_DASHBOARD_REPOS = [a, b].join("\n")
  const custom = join(dir, "custom")
  mkdirSync(join(custom, "state"), { recursive: true })
  writeFileSync(join(custom, "state", "routing-log.jsonl"), JSON.stringify(paid(1, at, 50)) + "\n")
  write(b, "routing-log.jsonl", [paid(1, at, 5)])
  process.env.ORCH_DIR = custom
  const c = { ...ctx(), home: a }
  const s = snapshot(c)
  assert.deepEqual(
    [a, b].map((repo) => overviewJson(s, c, repo, "all").cost_total.value),
    [50, 5],
  )
  assert.equal(process.env.ORCH_DIR, custom)
})

test("한 저장소의 기록 파일을 읽지 못해도 다른 저장소와 읽은 기록은 그대로 보인다", () => {
  process.env.ORCH_DASHBOARD_REPOS = [a, empty].join("\n")
  write(a, "routing-log.jsonl", [paid(1, weekStart(NOW) + HOUR, 5)])
  // 파일 자리에 폴더가, 폴더 자리에 파일이 있으면 읽기가 오류로 끝난다
  mkdirSync(join(state(empty), "routing-log.jsonl"))
  const costs = () => tasksJson(snapshot(ctx()), ctx(), "all", "this-week").map((g) => g.total.cost.value)
  assert.deepEqual(costs(), [5, null])
  const other = join(dir, "delta")
  mkdirSync(other)
  process.env.ORCH_DASHBOARD_REPOS = other
  write(other, "routing-log.jsonl", [paid(1, weekStart(NOW) + HOUR, 5)])
  mkdirSync(join(state(other), "launch-history.jsonl"))
  assert.deepEqual(costs(), [5], "띄우기 이력")
  writeFileSync(join(state(other), "launched-workers"), "")
  assert.deepEqual(costs(), [5], "띄운 기록 폴더")
})

test("실행이 하나도 적히지 않은 PR 줄은 화면에서 손상으로 세어 빼고 추천은 멈춘다", () => {
  const at = weekStart(NOW) + HOUR
  const c = onlyAlpha(paid(1, at, 5), record("test/alpha", 2, iso(at), {}, []), { ...paid(3, at, 5), dispatches: undefined })
  const s = snapshot(c)
  assert.deepEqual(overviewJson(s, c, "all", "this-week").cost_total, { value: 5, missing: 0 })
  assert.deepEqual(taskCardsJson(s, c, "all", "this-week", null, 0).corrupt, [{ name: "alpha", count: 2 }])
  for (const dispatches of [[], undefined]) {
    write(a, "routing-log.jsonl", [{ ...paid(2, at, 5), dispatches }])
    assert.throws(() => recommendationSnapshot(c), /종료 PR 기록 형식 오류/)
  }
})

test("진행 중 작업에는 같은 워크트리에서 그 브랜치로 띄운 아직 기록되지 않은 실행만 넣는다", () => {
  const before = NOW - 5 * HOUR
  write(b, "routing-log.jsonl", [record("test/beta", 7, iso(NOW - 4 * HOUR), {}, [run("merged", before, opus, M(1), { opened_pr: true })])])
  const first = live("first", NOW - 2 * HOUR, "claude")
  const last = live("live1", NOW - HOUR, "claude")
  write(b, "launch-history.jsonl", [
    live("merged", before, "claude"),
    live("other-branch", NOW - 3 * HOUR, "claude", { branch: "feat/other" }),
    live("other-worktree", NOW - 3 * HOUR, "claude", { worktree: join(dir, "wt-other") }),
    first,
    last,
    live("review", NOW - HOUR, "claude", { worktree: join(dir, "wt-review") }),
  ])
  launched(last)
  // PR 을 열지 않는 리뷰 worker 와, 이력이 없는 실행이 있어도 목록이 나온다
  launched({ ...live("review", NOW - HOUR, "claude", { worktree: join(dir, "wt-review") }), completion: "none" } as ReturnType<typeof live>)
  launched(live("no-history", NOW - HOUR, "claude", { worktree: join(dir, "wt-none") }))
  const running = snapshot(ctx()).readActiveRecords()
  assert.deepEqual(
    running.filter((r) => r.active.launch.dispatch !== "no-history").map((r) => [r.active.launch.dispatch, r.record.dispatches.map((d) => d.dispatch)]),
    [["live1", ["first", "live1"]]],
  )
})

test("같은 브랜치를 다른 작업이 이어 쓰면 앞 작업의 실행을 진행 중 작업의 비용에 넣지 않는다", () => {
  const last = live("live1", NOW - HOUR, "claude", { work_id: "w2" })
  write(b, "launch-history.jsonl", [live("other-work", NOW - 3 * HOUR, "claude", { work_id: "w1" }), last])
  launched(last)
  const [{ record }] = snapshot(ctx()).readActiveRecords()
  assert.deepEqual(
    record.dispatches.map((d) => d.dispatch),
    ["live1"],
  )
})

test("메인이 넘겨받은 작업은 같은 워크트리와 브랜치의 최근 이력으로 진행 시간과 비용을 낸다", () => {
  rmSync(join(state(b), "launched-workers", "live1.json"))
  const original = live("original", NOW - HOUR, "claude", { work_id: "current-work", run: "old-run" })
  const other = live("other-work", NOW - 2 * HOUR, "claude", { work_id: "old-work" })
  write(b, "launch-history.jsonl", [
    original,
    other,
    live("other-worktree", NOW - HOUR / 2, "claude", { worktree: join(dir, "wt-other") }),
    live("other-branch", NOW - HOUR / 2, "claude", { branch: "feat/other" }),
  ])
  launched(live("moved", NOW - HOUR / 4, "claude", { run: "new-run" }))
  claudeSession(original.worktree, "worker", [
    { at: NOW - HOUR * 0.75, input: 1_000_000 },
    { at: NOW - HOUR / 2, input: 2_000_000 },
  ])
  assert.deepEqual(
    activeOf().map((r) => [r.key, r.cost.value, r.minutes.value]),
    [["moved", 5, null]],
  )
  assert.deepEqual(
    snapshot(ctx())
      .readActiveRecords()[0]
      .record.dispatches.map((d) => d.dispatch),
    ["original"],
  )
})

test("다시 띄우기에 실패한 기록이 더 새로워도 기존 진행 중 작업을 가리지 않는다", () => {
  const original = live("live1", NOW - HOUR, "claude", { run: "current-run" })
  const failed = live("failed-start", NOW - HOUR / 4, "claude", { run: "current-run" })
  write(b, "launch-history.jsonl", [original])
  launched(original, NOW - 1000)
  launched(failed)
  write(b, "dispatch-links.jsonl", [{ before: original.dispatch, after: failed.dispatch, at: iso(NOW) }])
  assert.deepEqual(
    activeOf().map((r) => r.key),
    [original.dispatch],
  )
})

test("옛 이력에 터미널과 브랜치가 없어도 메인이 넘겨받은 작업을 보이고 뒤이은 시작 실패는 뺀다", () => {
  rmSync(join(state(b), "launched-workers", "live1.json"))
  const original = live("original", NOW - HOUR, "claude", { run: "old-run", terminal: null })
  const moved = live("moved", NOW - HOUR / 2, "claude", { run: "new-run" })
  const failed = live("failed", NOW - HOUR / 4, "claude", { run: "new-run" })
  write(b, "launch-history.jsonl", [original])
  write(b, "dispatch-links.jsonl", [
    { before: original.dispatch, after: moved.dispatch, at: iso(NOW - HOUR / 2) },
    { before: moved.dispatch, after: failed.dispatch, at: iso(NOW - HOUR / 4) },
  ])
  launched(moved, NOW - 1000)
  launched(failed)
  assert.deepEqual(
    activeOf().map((r) => r.key),
    [moved.dispatch],
  )
  write(b, "launch-history.jsonl", [{ ...original, branch: null }])
  assert.deepEqual(
    activeOf().map((r) => r.key),
    [moved.dispatch],
  )
  // 재시도는 영구 이력과 같은 터미널을 찾아 인수 전 실행에 직접 연결될 수도 있다.
  write(b, "launch-history.jsonl", [{ ...original, terminal: "t" }])
  const movedLink = { before: original.dispatch, after: moved.dispatch, at: iso(NOW - HOUR / 2) }
  const failedLink = { before: original.dispatch, after: failed.dispatch, at: iso(NOW - HOUR / 4) }
  write(b, "dispatch-links.jsonl", [movedLink, failedLink])
  assert.deepEqual(
    activeOf().map((r) => r.key),
    [moved.dispatch],
  )
  // 배정이 있으면 연결 순서보다 저장된 시작 결과를 먼저 확인한다.
  write(b, "dispatch-links.jsonl", [failedLink, movedLink])
  writeFileSync(
    join(state(b), "work-assignments.json"),
    JSON.stringify([{ work_id: "assigned", input_size: { bucket: "small" }, tasks: [], dispatches: [failed.dispatch], failed_dispatches: [failed.dispatch] }]),
  )
  assert.deepEqual(
    activeOf().map((r) => r.key),
    [moved.dispatch],
  )
})

test("메인이 두 번 바뀐 뒤 원래 실행에 연결된 시작 실패가 진행 중 작업을 가리지 않는다", () => {
  rmSync(join(state(b), "launched-workers", "live1.json"))
  const original = live("original", NOW - HOUR, "claude", { run: "first-run" })
  const moved = live("moved-twice", NOW - HOUR / 2, "claude", { run: "current-run" })
  const failed = live("failed", NOW - HOUR / 4, "claude", { run: "current-run" })
  write(b, "launch-history.jsonl", [original])
  write(b, "dispatch-links.jsonl", [
    { before: original.dispatch, after: "first-move", at: iso(NOW - HOUR / 2 - 1000) },
    { before: "first-move", after: moved.dispatch, at: iso(NOW - HOUR / 2) },
    { before: original.dispatch, after: failed.dispatch, at: iso(NOW - HOUR / 4) },
  ])
  launched(moved, NOW - 1000)
  launched(failed)
  const failedAfterMove = activeOf().map((r) => r.key)
  const firstMove = { before: original.dispatch, after: "first-move", at: iso(NOW - HOUR / 2 - 1000) }
  const secondMove = { before: "first-move", after: moved.dispatch, at: iso(NOW - HOUR / 2) }
  const failedLink = { before: original.dispatch, after: failed.dispatch, at: iso(NOW - HOUR / 2 - 500) }
  write(b, "dispatch-links.jsonl", [firstMove, failedLink, secondMove])
  const failedBeforeMove = activeOf().map((r) => r.key)
  write(b, "dispatch-links.jsonl", [firstMove, secondMove, failedLink])
  launched({ ...failed, run: "other-run" })
  const failedInAnotherRun = activeOf().map((r) => r.key)
  assert.deepEqual({ failedAfterMove, failedBeforeMove, failedInAnotherRun }, { failedAfterMove: [moved.dispatch], failedBeforeMove: [moved.dispatch], failedInAnotherRun: [moved.dispatch] })
})

test("다시 띄운 작업은 띄우기 기록이 둘 다 남아 있어도 한 줄이고 두 실행의 비용을 한 번씩 더한다", () => {
  const first = live("live0", NOW - HOUR, "claude")
  const second = live("live1", NOW - HOUR / 2, "claude", { retry_of: "live0" })
  write(b, "launch-history.jsonl", [first, second])
  claudeSession(first.worktree, "w", [
    { at: NOW - 50 * 60_000, input: 1_000_000 },
    { at: NOW - 10 * 60_000, input: 2_000_000 },
  ])
  // 옛 기록이 나중에 고쳐져 파일 시각이 더 새로워도 마지막에 띄운 실행이 그 작업이다
  for (const [older, newer] of [
    [NOW - 2000, NOW - 1000],
    [NOW - 1000, NOW - 2000],
  ]) {
    launched(first, older)
    launched(second, newer)
    const rows = activeOf()
    assert.deepEqual(
      rows.map((r) => [r.key, r.cost.value, r.minutes.value]),
      [["live1", 15, null]],
    )
  }
})

test("진행 중 작업의 실행 하나라도 토큰을 읽지 못하면 읽은 몫만 전체인 것처럼 내지 않는다", () => {
  const unread = live("live0", NOW - HOUR, "grok")
  const last = live("live1", NOW - HOUR / 2, "claude")
  write(b, "launch-history.jsonl", [unread, last])
  launched(last)
  claudeSession(last.worktree, "w", [{ at: NOW - 10 * 60_000, input: 2_000_000 }])
  const [row] = activeOf()
  const none = { value: null, reason: "토큰 기록 없음" }
  assert.deepEqual([row.tokens, row.cost], [none, none])
})

test("진행 중 작업의 비용은 띄운 모델이 아니라 세션이 실제로 쓴 모델의 단가로 계산한다", () => {
  const last = live("live1", NOW - HOUR, "claude")
  write(b, "launch-history.jsonl", [last])
  claudeSession(last.worktree, "w", [
    { at: NOW - 20 * 60_000, input: 1_000_000 },
    { at: NOW - 10 * 60_000, input: 1_000_000, model: "claude-sonnet-5-5" },
  ])
  const c = ctx()
  c.prices = new Map([...c.prices, ["claude-sonnet-5-5", { input: 1 }]])
  assert.deepEqual(activeOf(c)[0].cost, { value: 6 })
})

test("Codex 계정이 여럿이어도 진행 중 Codex 작업의 토큰을 옛 기록처럼 나누지 않는다", () => {
  const last = live("live1", NOW - HOUR, "codex", { effective: sol })
  write(b, "launch-history.jsonl", [last])
  const sessions = join(dir, "home", ".codex", "sessions")
  const day = join(sessions, "2026", "12", "12")
  mkdirSync(day, { recursive: true })
  for (const id of ["a1", "a2", "a3"]) {
    mkdirSync(join(dir, "codex-accounts", id, "home"), { recursive: true })
    symlinkSync(sessions, join(dir, "codex-accounts", id, "home", "sessions"))
  }
  const rows = [
    { type: "session_meta", timestamp: iso(NOW - 50 * 60_000), payload: { cwd: last.worktree } },
    { type: "event_msg", timestamp: iso(NOW - 40 * 60_000), payload: { type: "token_count", info: { total_token_usage: { input_tokens: 4_000_000, cached_input_tokens: 0, output_tokens: 0 } } } },
  ]
  writeFileSync(join(day, "rollout-a.jsonl"), rows.map((r) => JSON.stringify(r)).join("\n") + "\n")
  assert.deepEqual(activeOf()[0].tokens, M(4_000_000))
})

test("새 한도 주기가 옛 주기보다 먼저 적혀 있어도 마지막에 읽은 주기를 보인다", () => {
  const cycle = (max_used: number, last_at: string, resets_at: string) => ({ ...weekly("claude", resets_at), max_used, last_at })
  writeFileSync(join(state(a), "limit-cycles.json"), JSON.stringify({ now: cycle(1, "2026-12-12T00:00:00.000Z", "2026-12-18T21:00:00.000Z"), old: cycle(97, "2026-12-11T00:00:00.000Z", AHEAD) }))
  assert.deepEqual(overviewJson(snapshot(ctx()), ctx(), "all", "this-week").limits, [{ provider: "claude", account: "acct", label: "주간", used_pct: 1, resets_at: "2026-12-18T21:00:00.000Z" }])
})

test("작업 도중 모델이 바뀐 PR 은 모델 카드의 평균에서 빼고 뺀 수를 알린다", () => {
  const at = weekStart(NOW) + HOUR
  const mixed = record("test/alpha", 2, iso(at), {}, [run("mixed", at - HOUR, opus, M(9_000_000), { opened_pr: true, models: [opus.model, sonnet.model] })])
  const c = onlyAlpha(paid(1, at, 5), mixed)
  const got = taskCardsJson(snapshot(c), c, "all", "this-week", null, 0)
  assert.deepEqual([got.excluded_mixed, got.cards.map((card) => [card.done_count, card.average_cost.value])], [1, [[1, 5]]])
})

test("모델 카드는 비용을 아는 PR 이 다섯 건 이상인 모델을 싼 순서로 먼저 보이고 비용을 모르는 모델을 끝에 둔다", () => {
  const at = weekStart(NOW) + HOUR
  let pr = 0
  const many = (count: number, worker: typeof opus, input: number | null) =>
    Array.from({ length: count }, () => {
      const tokens = input === null ? null : M(input)
      return record("test/alpha", ++pr, iso(at), { tokens }, [run(`c-${pr}`, at - HOUR, worker, tokens, { opened_pr: true })])
    })
  const c = onlyAlpha(...many(1, { ...opus, effort: "low" }, null), ...many(4, sonnet, 100_000), ...many(5, opus, 1_000_000), ...many(5, sol, 1_000_000))
  c.prices = new Map([
    [opus.model, { input: 5 }],
    [sol.model, { input: 2 }],
    [sonnet.model, { input: 1 }],
  ])
  const { cards } = taskCardsJson(snapshot(c), c, "all", "this-week", null, 0)
  assert.deepEqual(
    cards.map((card) => [card.worker.model, card.insufficient, card.average_cost]),
    [
      [sol.model, false, { value: 2 }],
      [opus.model, false, { value: 5 }],
      [sonnet.model, true, { value: 0.1 }],
      [opus.model, true, { value: null, reason: "토큰 기록 없음" }],
    ],
  )
})

test("옛 Codex 기록의 비용은 작업 상세와 실행과 모델 카드에서도 겹친 홈 수로 나눈다", () => {
  const at = weekStart(NOW) + HOUR
  const old = record("test/alpha", 1, iso(at), { tokens: M(4_000_000), tokens_reader: undefined }, [{ dispatch: "old", at: iso(at - HOUR), effective: sol, opened_pr: true }])
  const c = onlyAlpha(old)
  writeFileSync(join(state(a), "codex-token-factor.json"), JSON.stringify({ factor: 4, measured_at: iso(NOW) }))
  assert.equal(readCodexFactor(a)?.factor, 4)
  c.prices = new Map([[sol.model, { input: 2 }]])
  const s = snapshot(c)
  const log = taskLogJson(s, a, "1", c)!
  const [card] = taskCardsJson(s, c, a, "this-week", null, 0).cards
  assert.deepEqual([log.cost, log.executions![0].cost, card.average_cost], [{ value: 2 }, { value: 2 }, { value: 2 }])
})

test("작업 상세는 기록하지 않은 항목만 빠졌다고 적고 0 으로 기록한 항목은 적지 않는다", () => {
  const at = weekStart(NOW) + HOUR
  const full = { input_size: { bucket: "small" }, ci_failures: 0, redispatched: false, human_questions: 0, first_review: { P0: 0, P1: 0 }, follow_up: { state: "complete", prs: [] } }
  const unknown = { ...full, input_size: null, ci_failures: null, redispatched: null, human_questions: null, first_review: null, follow_up: null, minutes_waiting_user_to_end: null }
  const c = onlyAlpha(paid(1, at, 5, full), paid(2, at, null, unknown), paid(3, at, 5, { ...full, ...closed(at), follow_up: null, minutes_waiting_user_to_end: null }))
  const s = snapshot(c)
  assert.deepEqual(
    ["1", "2", "3"].map((key) => taskLogJson(s, a, key, c)!.exclusions),
    [
      [],
      ["입력 크기 미기록", "토큰 기록 없음", "머지 시간 미기록", "CI 실패 횟수 미기록", "재실행 여부 미기록", "사용자 질문 수 미기록", "심각 리뷰 지적 수 미기록", "재수정 미기록"],
      ["닫힌 PR은 머지 기준 지표에서 제외"],
    ],
  )
})

test("없는 저장소나 작업의 상세는 다른 작업을 대신 보이지 않고 비어 있다", () => {
  const c = ctx()
  const s = snapshot(c)
  assert.deepEqual([taskLogJson(s, b, "gone", c), taskLogJson(s, a, "live1", c), taskLogJson(s, join(dir, "none"), "1", c)], [null, null, null])
})

test("한도로 멈춘 뒤 다른 모델이 이어받은 PR 만 멈출 때까지 쓴 비용을 더 든 비용으로 센다", () => {
  const at = weekStart(NOW) + 10 * HOUR
  const pr = (n: number, ...runs: Array<[string, typeof opus, number | null]>) =>
    record(
      "test/alpha",
      n,
      iso(at),
      {},
      // 기록의 줄 순서가 아니라 띄운 시각으로 앞뒤를 가른다
      runs.map(([id, worker, input], i) => run(id, at - (9 - i) * HOUR, worker, input === null ? null : M(input), { opened_pr: i === 0 })).reverse(),
    )
  const c = onlyAlpha(
    pr(1, ["first", opus, 1_000_000], ["stop-1", opus, 2_000_000], ["next", sol, 4_000_000]),
    // 같은 모델로 이어 갔거나, 멈춘 뒤 이어받은 실행이 없거나, 멈춘 적이 없다
    pr(2, ["stop-2", opus, 1_000_000], ["same", opus, 1_000_000]),
    pr(3, ["before", sol, 1_000_000], ["stop-3", opus, 1_000_000]),
    pr(4, ["never", opus, 1_000_000], ["changed", sol, 1_000_000]),
    pr(5, ["unread", opus, null], ["stop-5", opus, 1_000_000], ["after", sol, 1_000_000]),
  )
  write(
    a,
    "limit-stops.jsonl",
    ["stop-1", "stop-2", "stop-3", "stop-5"].map((dispatch) => ({ at: iso(at), dispatch, provider: "claude" })),
  )
  const got = diagnosisJson(snapshot(c), c, a, "this-week").patterns.find((p) => p.id === "limit-handoff")!
  assert.deepEqual(
    got.tasks.map((t) => [t.pr, t.extra]),
    [
      [1, 15],
      [5, null],
    ],
  )
  assert.deepEqual([got.extra_total, got.unknown], [15, 1])
})

test("여러 번 이어 띄운 실행이 한도로 멈추면 원래 실행의 PR 에 이어받기 비용을 표시한다", () => {
  const at = weekStart(NOW) + 10 * HOUR
  const c = onlyAlpha(record("test/alpha", 1, iso(at), {}, [run("original", at - 2 * HOUR, opus, M(1_000_000)), run("replacement", at - HOUR, sol, M(1_000_000))]))
  const launches = join(state(a), "launched-workers")
  for (const [dispatch, from] of [
    ["resumed", "original"],
    ["resumed-again", "resumed"],
  ]) {
    writeFileSync(join(launches, `${dispatch}.json`), JSON.stringify({ dispatch, worktree: join(dir, "wt-alpha"), resumed: { from, session: "s1", at: iso(at - HOUR) } }))
  }
  write(a, "limit-stops.jsonl", [{ at: iso(at - HOUR), dispatch: "resumed-again", provider: "claude" }])
  const handoff = diagnosisJson(snapshot(c), c, a, "this-week").patterns.find((p) => p.id === "limit-handoff")
  assert.deepEqual(
    handoff?.tasks.map((t) => [t.pr, t.extra]),
    [[1, 5]],
  )
  write(a, "dispatch-links.jsonl", [
    { before: "original", after: "resumed", at: iso(at - HOUR) },
    { before: "resumed", after: "resumed-again", at: iso(at - HOUR) },
    { before: "original", after: "ordinary-retry", at: iso(at - HOUR) },
  ])
  rmSync(join(launches, "resumed.json"))
  rmSync(join(launches, "resumed-again.json"))
  const afterCleanup = diagnosisJson(snapshot(c), c, a, "this-week").patterns.find((p) => p.id === "limit-handoff")
  assert.deepEqual(
    afterCleanup?.tasks.map((t) => [t.pr, t.extra]),
    [[1, 5]],
  )
  write(a, "launch-history.jsonl", [live("ordinary-retry", at - HOUR, "claude")])
  write(a, "limit-stops.jsonl", [{ at: iso(at - HOUR), dispatch: "ordinary-retry", provider: "claude" }])
  const afterRetry = diagnosisJson(snapshot(c), c, a, "this-week").patterns.find((p) => p.id === "limit-handoff")
  assert.deepEqual(afterRetry?.tasks, [])
})

test("로컬 테스트 시간은 같은 브랜치에서 첫 실행부터 끝까지 돌린 것만 더한다", () => {
  const end = weekStart(NOW) + 10 * HOUR
  const c = onlyAlpha(paid(1, end, 8))
  const check = (at: number, ran_sec: number, branch = "feat/task-1") => ({ at: iso(at), worktree: a, branch, ran_sec, waited_sec: 0, code: 0 })
  write(a, "local-checks.jsonl", [check(end - 2 * HOUR, 9000), check(end - HOUR / 2, 1200), check(end - HOUR / 4, 1200), check(end - HOUR / 4, 9000, "feat/other"), check(end + HOUR, 9000)])
  const got = diagnosisJson(snapshot(c), c, a, "this-week").patterns.find((p) => p.id === "local-tests")!
  // 2400초 가운데 30분을 넘은 600초의 몫
  assert.deepEqual([got.tasks.length, got.extra_total], [1, 2])
})

test("캐시 읽기의 더 든 비용은 PR 을 연 모델의 단가로 계산한다", () => {
  const end = weekStart(NOW) + 10 * HOUR
  const heavy = M(0, 35_000_000)
  const c = onlyAlpha(
    record("test/alpha", 1, iso(end), { tokens: M(0, 70_000_000) }, [run("helper", end - 2 * HOUR, sol, heavy, { opened_pr: false }), run("opener", end - HOUR, opus, heavy, { opened_pr: true })]),
  )
  c.prices = new Map([...c.prices, [sol.model, { input: 2, cache_read: 0.2 }]])
  assert.equal(diagnosisJson(snapshot(c), c, a, "this-week").patterns.find((p) => p.id === "cache-read")!.extra_total, 5)
})

// 등록 저장소를 orca 가 준 목록에서 읽게 하고 reply 를 그 응답으로 쓴다
function withRepoList<T>(reply: unknown, action: () => T): T {
  delete process.env.ORCH_DASHBOARD_REPOS
  // git 도 이 가짜로 온다. 임시 폴더는 git 저장소가 아니므로 실패로 답한다
  const list = (argv: string[]) => argv.includes("repo") && argv.includes("list")
  return withRun((argv) => ({ code: list(argv) ? 0 : 128, stdout: list(argv) ? JSON.stringify(reply) : "", stderr: "", timedOut: false }), action)
}

test("등록 저장소 목록을 읽지 못하면 화면은 빈 목록을 내고 추천은 기록이 없는 것처럼 고르지 않고 멈춘다", () => {
  const row = { path: a, displayName: "알파" }
  write(a, "routing-log.jsonl", [paid(1, weekStart(NOW) + HOUR, 5)])
  for (const [name, reply, shown] of [
    ["명령 실패", { ok: false, error: { code: "denied" } }, []],
    ["목록 없음", { ok: true, result: {} }, []],
    ["경로 없는 줄", { ok: true, result: { repos: [row, { displayName: "경로 없음" }] } }, ["알파"]],
    ["빈 경로", { ok: true, result: { repos: [row, { path: " " }] } }, null],
  ] as const) {
    withRepoList(reply, () => {
      if (shown)
        assert.deepEqual(
          listRepos(null).map((r) => r.name),
          shown,
          name,
        )
      assert.throws(() => recommendationSnapshot(ctx()), /등록 저장소 목록을 읽지 못했다/, name)
    })
  }
  withRepoList({ ok: true, result: { repos: [row, { path: b }] } }, () => {
    assert.deepEqual(
      listRepos(null).map((r) => [r.path, r.name]),
      [
        [a, "알파"],
        [b, "beta"],
      ],
    )
    assert.equal(recommendationSnapshot(ctx()).records.length, 2)
  })
})

test("모델 카드에서 작업 종류를 고르지 않으면 진행 중 작업도 모두 보이고 그 모델의 수에 센다", () => {
  const c = ctx()
  const { active, cards } = taskCardsJson(snapshot(c), c, b, "this-week", null, 0)
  assert.deepEqual(
    active.map((t) => t.key),
    ["live1"],
  )
  assert.deepEqual(
    cards.map((card) => [card.worker.model, card.done_count, card.active_count]),
    [[opus.model, 1, 1]],
  )
})

test("작업 하나라도 토큰을 읽는 중이면 목록과 상세가 기록 없음이 아니라 읽는 중이라고 알린다", () => {
  const c = { ...ctx(), coordinatorTurns: new Map([a, b, empty].map((repo) => [repo, { turns: [], sessions: 0 }])) }
  const s = snapshot(c)
  const reading = { value: null, reason: "읽는 중" }
  assert.equal(tasksReading(tasksJson(s, c, "all", "this-week", 0)), true)
  const early = taskLogJson(s, b, "live1", c, 0)!
  assert.deepEqual([early.tokens, early.executions![0].cost], [reading, reading])
  // 다 읽었는데 세션이 없으면 다시 읽으라고 하지 않는다
  const none = { value: null, reason: "토큰 기록 없음" }
  assert.equal(tasksReading(tasksJson(s, c, "all", "this-week")), false)
  const done = taskLogJson(s, b, "live1", c)!
  assert.deepEqual([done.tokens, done.executions![0].cost], [none, none])
})

test("지시서 파일이 지워진 진행 중 작업은 목록 전체를 막지 않고 브랜치 이름으로 보인다", () => {
  const spec = join(dir, "spec.md")
  const last = live("live1", NOW - HOUR, "claude", { spec })
  write(b, "launch-history.jsonl", [last])
  launched(last)
  writeFileSync(spec, "# 지시서 제목\n")
  assert.equal(activeOf()[0].title, "지시서 제목")
  rmSync(spec)
  assert.equal(activeOf()[0].title, "feat/live")
})

test("끝난 PR 이 아직 없어도 진행 중 작업이 있는 저장소를 기록 없음으로 내지 않는다", () => {
  write(b, "routing-log.jsonl", [])
  const c = ctx()
  assert.deepEqual(
    tasksJson(snapshot(c), c, "all", "this-week").map((g) => [g.name, g.status]),
    [
      ["alpha", null],
      ["beta", null],
      ["gamma", "기록 없음"],
      ["gone", "기록 없음"],
    ],
  )
})

test("하루를 걸쳐 재개한 작업에서 겹친 도구와 모델 시간을 한 번만 세고 답변 대기를 빼며 완료 뒤에도 같은 값을 낸다", () => {
  const first = live("live1", NOW - 23 * HOUR, "claude")
  write(b, "launch-history.jsonl", [first])
  const project = join(dir, "home", ".claude", "projects", claudeProjectName(first.worktree))
  mkdirSync(project, { recursive: true })
  const events = [
    { type: "api-request", id: "req", timestamp: iso(NOW - 22 * HOUR) },
    { type: "assistant", requestRef: "req", timestamp: iso(NOW - 21 * HOUR) },
    { type: "call-started", name: "AskUserQuestion", toolUseId: "wait", timestamp: iso(NOW - 20 * HOUR) },
    { type: "user", message: { content: [{ type: "tool_result", tool_use_id: "wait" }] }, timestamp: iso(NOW - 3 * HOUR) },
    { type: "call-started", name: "Bash", toolUseId: "build", timestamp: iso(NOW - 2 * HOUR) },
    { type: "user", message: { content: [{ type: "tool_result", tool_use_id: "build" }] }, timestamp: iso(NOW - HOUR) },
  ]
  writeFileSync(join(project, "main.jsonl"), events.map((x) => JSON.stringify(x)).join("\n"))
  writeFileSync(
    join(project, "sub.jsonl"),
    events
      .slice(0, 2)
      .map((x, i) => JSON.stringify({ ...x, timestamp: iso(NOW - (1.5 - i) * HOUR) }))
      .join("\n"),
  )
  assert.equal(activeOf()[0].minutes.value, 150)
  write(b, "routing-log.jsonl", [record("test/beta", 77, iso(NOW - 1), { minutes_waiting_user_to_end: 900 }, [run("live1", NOW - 23 * HOUR, opus, null, { opened_pr: true })])])
  const c = ctx(),
    s = snapshot(c)
  assert.equal(tasksJson(s, c, b, "all")[0].done[0].minutes.value, 150)
  assert.equal(taskCardsJson(s, c, b, "all", null).cards[0].tasks[0].minutes.value, 150)
})

test("Grok은 하위 요청까지 한 번만 세고 입력 20만부터 캐시와 출력 단가도 두 배로 계산하며 옛 기록은 보존한다", () => {
  const worker = { agent: "grok", model: "grok-4.7", effort: "high" }
  const first = live("live1", NOW - HOUR, "grok", { effective: worker })
  write(b, "launch-history.jsonl", [first])
  const root = join(dir, "grok", "sessions", encodeURIComponent(first.worktree))
  mkdirSync(join(root, "parent", "subagents", "child"), { recursive: true })
  mkdirSync(join(root, "child"), { recursive: true })
  const turn = { primaryModelId: "grok-4.7-build", endedAt: iso(NOW - 10000), inputTokens: 399999, cachedReadTokens: 300000, outputTokens: 30, modelCalls: 2, costUsdTicks: 1 }
  writeFileSync(join(root, "parent", "usage.json"), JSON.stringify({ turns: [turn] }))
  writeFileSync(join(root, "child", "usage.json"), JSON.stringify({ turns: [{ ...turn, inputTokens: 200000, cachedReadTokens: 150000, outputTokens: 20, modelCalls: 1 }] }))
  const log = join(dir, "grok", "logs")
  mkdirSync(log, { recursive: true })
  const calls = ["parent", "child"].map((sid, i) =>
    JSON.stringify({
      ts: iso(NOW - 30000 + i * 5000),
      sid,
      msg: "shell.turn.inference_done",
      ctx: { model_elapsed_ms: 10000, prompt_tokens: 199999 + i, cached_prompt_tokens: 150000, completion_tokens: 10 + i * 10 },
    }),
  )
  const file = join(log, "unified.jsonl")
  writeFileSync(file, calls.join("\n"))
  const c = ctx()
  c.prices = new Map([...prices, ["grok-4.7", { input: 2, cache_read: 0.5, output: 6, cache_write: null }]])
  const expected = (49999 * 2 + 150000 * 0.5 + 10 * 6 + 2 * (50000 * 2 + 150000 * 0.5 + 20 * 6)) / 1e6
  const active = tasksJson(snapshot(c), c, b, "all")[0].active[0]
  assert.deepEqual(active.cost, { value: expected })
  assert.equal(active.minutes.value, 0.25)
  write(b, "routing-log.jsonl", [record("test/beta", 88, iso(NOW - 1), {}, [run("live1", NOW - HOUR, worker, M(999999), { opened_pr: true })])])
  const s = snapshot(c)
  assert.equal(taskCardsJson(s, c, b, "all", null).cards[0].tasks[0].cost.value, expected)
  assert.equal(taskLogJson(s, b, "88", c)?.cost?.value, expected)
  assert.equal(s.data.find((d) => d.repo.path === b)?.records[0].dispatches[0].tokens?.input, 999999)
  writeFileSync(file, calls[0])
  const partial = tasksJson(snapshot(c), c, b, "all")[0].done[0]
  assert.deepEqual(partial.cost, { value: null, reason: "요청별 사용량 미확인" })
  assert.equal(partial.minutes.value, null)
})

test("같은 폴더를 다른 브랜치가 이어 쓰면 완료한 작업은 다음 실행 전의 시간만 센다", () => {
  const first = live("old", NOW - 3 * HOUR, "claude")
  write(b, "launch-history.jsonl", [first, live("new", NOW - HOUR, "claude", { branch: "other" })])
  write(b, "routing-log.jsonl", [record("test/beta", 89, iso(NOW - 1), {}, [run("old", NOW - 3 * HOUR, opus, M(100), { opened_pr: true })])])
  const project = join(dir, "home", ".claude", "projects", claudeProjectName(first.worktree))
  mkdirSync(project, { recursive: true })
  const events = [2, 0.5].flatMap((h) => [
    { type: "api-request", id: String(h), timestamp: iso(NOW - h * HOUR) },
    { type: "assistant", requestRef: String(h), timestamp: iso(NOW - h * HOUR + 60000) },
  ])
  writeFileSync(join(project, "s.jsonl"), events.map((x) => JSON.stringify(x)).join("\n"))
  const c = ctx()
  assert.equal(tasksJson(snapshot(c), c, b, "all")[0].done[0].minutes.value, 1)
})

test("긴 판독 중 스냅샷이 바뀌어도 같은 작업의 결과를 받고 바뀐 기록은 다시 읽는다", () => {
  const first = live("old", NOW - 3 * HOUR, "claude")
  write(b, "launch-history.jsonl", [first])
  const saved = record("test/beta", 90, iso(NOW - 1), {}, [run("old", NOW - 3 * HOUR, opus, M(100), { opened_pr: true })])
  write(b, "routing-log.jsonl", [saved])
  const c = ctx(),
    s = snapshot(c)
  const value = (snap: ReturnType<typeof snapshot>) => tasksJson(snap, c, b, "all", 0)[0].done[0].minutes
  assert.equal(value(s).value, null)
  const next = snapshot({ ...c, now: NOW + 31000 }, undefined, s)
  const [key, job] = [...s.pending][0]
  s.measured.set(key, { record: job.record, minutes: { value: 7 } })
  s.pending.delete(key)
  assert.equal(value(next).value, 7)
  write(b, "routing-log.jsonl", [{ ...saved, merged_at: iso(NOW - 10000) }])
  assert.equal(value(snapshot(c, undefined, next)).value, null)
})

test("Grok의 마지막 턴 뒤에 요청이 있으면 비용은 미확인이고 실행 길이가 빠지면 시간만 미확인이다", () => {
  const worker = { agent: "grok", model: "grok-4.7", effort: "high" }
  const row = live("live1", NOW - HOUR, "grok", { effective: worker })
  write(b, "launch-history.jsonl", [row])
  const root = join(dir, "grok", "sessions", encodeURIComponent(row.worktree), "main"),
    logs = join(dir, "grok", "logs")
  mkdirSync(root, { recursive: true })
  mkdirSync(logs, { recursive: true })
  const c = ctx()
  c.prices = new Map([["grok-4.7", { input: 2, cache_read: 0.5, output: 6, cache_write: null }]])
  const calls = [10000, 5000].map((before) => ({
    ts: iso(NOW - before),
    sid: "main",
    msg: "shell.turn.inference_done",
    ctx: { model_elapsed_ms: 1000, prompt_tokens: 200000, cached_prompt_tokens: 0, completion_tokens: 10 },
  }))
  const turns = calls.map(({ ts }) => ({ endedAt: ts, primaryModelId: worker.model, inputTokens: 200000, cachedReadTokens: 0, outputTokens: 10, modelCalls: 1 }))
  const measure = (n: number) => {
    writeFileSync(join(root, "usage.json"), JSON.stringify({ turns: turns.slice(0, n) }))
    writeFileSync(join(logs, "unified.jsonl"), calls.map((x) => JSON.stringify(x)).join("\n"))
    const task = tasksJson(snapshot(c), c, b, "all")[0].active[0]
    return [task.minutes.value, task.cost.value]
  }
  assert.deepEqual(measure(1), [2 / 60, null])
  assert.deepEqual(measure(2), [2 / 60, 1.60024])
  Reflect.deleteProperty(calls[1].ctx, "model_elapsed_ms")
  assert.deepEqual(measure(2), [null, 1.60024])
})
