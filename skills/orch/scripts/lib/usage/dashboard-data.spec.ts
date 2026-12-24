// 로컬 대시보드 탭 JSON(model-measurement 스펙 REQ8, REQ9). 가짜 기록을 넣은 임시 저장소 둘과 기록 없는 저장소 하나로 본다.
import assert from "node:assert/strict"
import { appendFileSync, mkdirSync, mkdtempSync, readdirSync, realpathSync, rmSync, statSync, symlinkSync, utimesSync, writeFileSync } from "node:fs"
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
  overviewJson,
  periodRange,
  reasonOf,
  reposJson,
  snapshot,
  taskCardsJson,
  taskLogJson,
  tasksJson,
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
import { fixtureReason, writeTaskCardFixtures } from "../../../tests/helpers/dashboard-task-card-fixture.ts"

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
