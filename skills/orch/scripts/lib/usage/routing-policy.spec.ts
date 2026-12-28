import assert from "node:assert/strict"
import { existsSync, readFileSync, writeFileSync } from "node:fs"
import { join } from "node:path"
import { test } from "node:test"
import { tempDir } from "../../../../../modules/testkit/temp.ts"
import { collectCandidateObservations, type CandidateRecord, type RoutingCohorts } from "../../core/routing-candidates.ts"
import type { Prices } from "../../core/task-cost.ts"
import { claude, codex, MODEL_GRADES, MODEL_LIMITS, type ModelRow, type ModelTable, type RowWorker } from "../../core/model-table.ts"
import { WATCH_MS } from "../../loop/model-watch.ts"
import type { PolicyCandidate } from "./routing-policy.schema.ts"
import { assignRatios, buildCatalog, collectStarts, nextDefault, readRoutingPolicy, refreshRoutingPolicy, routingRecommendation, type RankedShare, type StartRow } from "./routing-policy.ts"

const close = (actual: number, expected: number) => assert.ok(Math.abs(actual - expected) <= 1e-10, `${actual} 와 ${expected} 의 차가 1e-10 보다 크다`)

const share = (agent: string, model: string, effort: string | null, rank: number | null): RankedShare => ({ agent, model, effort, rank })

test("허용 후보 넷의 순위 1, 2, 없음, 없음은 0.625, 0.325, 0.025, 0.025 이고 키 순서로 나온다", () => {
  const first = share("claude", "claude-haiku-5-5", "high", 1)
  const second = share("claude", "claude-opus-5-5", "high", 2)
  const unranked = share("claude", "claude-sonnet-5-5", "high", null)
  const other = share("codex", "gpt-6.3-sol", "medium", null)
  const row = assignRatios([other, unranked, first, second], null)
  assert.equal(row.status, "ready")
  if (row.status !== "ready") return
  assert.deepEqual(
    row.shares.map((candidate) => [candidate.agent, candidate.model, candidate.effort, candidate.rank]),
    [
      ["claude", "claude-haiku-5-5", "high", 1],
      ["claude", "claude-opus-5-5", "high", 2],
      ["claude", "claude-sonnet-5-5", "high", null],
      ["codex", "gpt-6.3-sol", "medium", null],
    ],
  )
  const expected = [0.625, 0.325, 0.025, 0.025]
  row.shares.forEach((candidate, index) => close(candidate.ratio, expected[index]))
  close(
    row.shares.reduce((sum, candidate) => sum + candidate.ratio, 0),
    1,
  )
})

test("같은 모델의 effort 없음은 high 보다 뒤에 온다", () => {
  const row = assignRatios([share("claude", "claude-sonnet-5-5", null, null), share("codex", "gpt-6.3-sol", "medium", 1), share("claude", "claude-sonnet-5-5", "high", null)], null)
  assert.equal(row.status, "ready")
  if (row.status !== "ready") return
  assert.deepEqual(
    row.shares.map((candidate) => [candidate.agent, candidate.model, candidate.effort]),
    [
      ["claude", "claude-sonnet-5-5", "high"],
      ["claude", "claude-sonnet-5-5", null],
      ["codex", "gpt-6.3-sol", "medium"],
    ],
  )
})

test("순위 1 이 둘이면 두 비율이 같고 순위 2 보다 크다", () => {
  const row = assignRatios([share("claude", "claude-opus-5-5", "high", 1), share("claude", "claude-sonnet-5-5", "high", 1), share("codex", "gpt-6.3-sol", "medium", 2)], null)
  assert.equal(row.status, "ready")
  if (row.status !== "ready") return
  const [first, tied, second] = row.shares
  close(first.ratio, tied.ratio)
  assert.ok(first.ratio > second.ratio, `${first.ratio} 가 ${second.ratio} 보다 커야 한다`)
})

test("순위가 없고 수신자가 허용 집합에 있으면 그 후보만 0.90 을 더 받는다", () => {
  const receiver = share("claude", "claude-sonnet-5-5", "기본", null)
  const other = share("codex", "gpt-6.3-sol", "medium", null)
  const row = assignRatios([other, receiver], { agent: receiver.agent, model: receiver.model, effort: null })
  assert.equal(row.status, "ready")
  if (row.status !== "ready") return
  const found = row.shares.find((candidate) => candidate.agent === "claude")
  const rest = row.shares.find((candidate) => candidate.agent === "codex")
  assert.ok(found && rest)
  close(found.ratio, 0.1 / 2 + 0.9)
  close(rest.ratio, 0.1 / 2)
  close(found.ratio + rest.ratio, 1)
})

test("순위가 없고 수신자가 없거나 허용 집합에 없으면 비율을 만들지 않는다", () => {
  const candidates = [share("claude", "claude-sonnet-5-5", "high", null)]
  assert.equal(assignRatios(candidates, null).status, "withheld")
  assert.equal(assignRatios(candidates, share("codex", "gpt-6.3-sol", "medium", null)).status, "withheld")
  assert.equal(assignRatios([], share("claude", "claude-sonnet-5-5", "high", null)).status, "withheld")
})

test("후보가 하나이고 순위가 1 이면 비율은 1 이다", () => {
  const row = assignRatios([share("claude", "claude-sonnet-5-5", "high", 1)], null)
  assert.equal(row.status, "ready")
  if (row.status !== "ready") return
  close(row.shares[0].ratio, 1)
})

test("단독 1위가 현재 기본 후보와 다르면 기본 후보와 변경 기록이 바뀐다", () => {
  const current = share("claude", "claude-sonnet-5-5", "high", null)
  const next = share("codex", "gpt-6.3-sol", "medium", 1)
  const at = 1_700_000_000_000
  const changed = nextDefault(current, next, at)
  assert.deepEqual(changed.default, next)
  assert.deepEqual(changed.changed, { from: current, to: next, at, reason: "품질 기준을 통과한 단독 1위" })
})

test("단독 1위가 이미 기본 후보이거나 없으면 기본 후보를 유지한다", () => {
  const current = share("claude", "claude-sonnet-5-5", "기본", null)
  const same = share("claude", "claude-sonnet-5-5", null, 1)
  assert.equal(nextDefault(current, same, 10).changed, null)
  assert.deepEqual(nextDefault(current, same, 10).default, current)
  assert.equal(nextDefault(current, null, 10).changed, null)
  assert.deepEqual(nextDefault(current, null, 10).default, current)
})

const tokens = { input: 1_000_000, output: null, cache_read: null, cache_write: null }
const NOW = 1_700_000_000_000

const modelRow = (id: string, ...candidates: RowWorker[]): ModelRow => ({ id, work: "일", candidates, basis: "근거" })

function selectionTable(rows: ModelRow[]): ModelTable {
  return { rows, grades: MODEL_GRADES, limits: MODEL_LIMITS }
}

function listed(slug: string, efforts: string[], description = "Current.", visibility: string | null = "list") {
  return { slug, visibility, description, efforts }
}

function stamp(input: RoutingCohorts, rankOf: (candidate: RoutingCohorts["candidates"][number]) => number | null) {
  const candidates = input.candidates.map((candidate) => {
    const rank = rankOf(candidate)
    return { ...candidate, rank, verdict: rank === null ? "판단 보류" : null, issues: [], weighted_cost: rank === null ? null : 1, weighted_minutes: null }
  })
  return { ...input, candidates, recommendations: candidates.filter((candidate) => candidate.rank === 1) }
}

function byModel(candidates: Array<{ model: string; ratio: number | null }> | null | undefined) {
  return new Map((candidates ?? []).map((candidate) => [candidate.model, candidate.ratio]))
}

type Saved = {
  recalculated_at: number
  account_id: string | null
  catalog: PolicyCandidate[]
  rows: Array<{
    id: string
    calculated_at: number | null
    held_reason: string | null
    distribution: string
    policy_version: string | null
    default_candidate: PolicyCandidate | null
    previous_default: PolicyCandidate | null
    changed_at: number | null
    change_reason: string | null
    history: Array<{ from: PolicyCandidate; to: PolicyCandidate; reason: string }> | null
    candidates: Array<{ agent: string; model: string; effort: string | null; ratio: number | null; rank: number | null }> | null
  }>
}

function runPolicy(opts: {
  now?: number
  file?: string
  table?: ModelTable
  models?: ReturnType<typeof listed>[]
  codexFailure?: string | null
  starts?: StartRow[] | null
  startsThrow?: boolean
  snapshot?: { records: CandidateRecord[]; assignments: []; factor: null }
  accountId?: string | null
  selectedAccount?: (agent: "claude" | "grok") => string | null
  rankOf?: (rowId: string, candidate: RoutingCohorts["candidates"][number]) => number | null
  rankThrow?: string
  pricesThrow?: boolean
  tableThrow?: boolean
  snapshotThrow?: boolean
}) {
  const file = opts.file ?? join(tempDir("routing-policy-"), "routing-policy.json")
  const calls = { codex: 0, prices: 0, starts: 0, snapshot: 0, table: 0, account: 0, selected: 0, reset: 0 }
  const order: string[] = []
  const lines: string[] = []
  refreshRoutingPolicy({
    now: opts.now ?? NOW,
    file,
    log: (line) => lines.push(line),
    resetCodex: () => {
      calls.reset++
      order.push("reset")
    },
    codexList: () => {
      calls.codex++
      order.push("list")
      if (opts.codexFailure !== undefined) return { models: null, failure: opts.codexFailure }
      return { models: opts.models ?? [listed("gpt-6.3-sol", ["medium"])], failure: null }
    },
    table: () => {
      calls.table++
      if (opts.tableThrow) throw new Error("모델 표를 읽지 못했다")
      return opts.table ?? selectionTable([modelRow("work", claude("claude-opus-5-6", "high"), claude("claude-fable-5-2", "high"))])
    },
    prices: () => {
      calls.prices++
      if (opts.pricesThrow) throw new Error("단가를 읽지 못했다")
      return new Map() as Prices
    },
    starts: () => {
      calls.starts++
      if (opts.startsThrow) throw new Error("시작 기록을 읽지 못했다")
      return opts.starts === undefined ? [] : opts.starts
    },
    snapshot: () => {
      calls.snapshot++
      if (opts.snapshotThrow) throw new Error("순위 스냅샷을 읽지 못했다")
      return opts.snapshot ?? { records: [], assignments: [], factor: null }
    },
    accountId: () => {
      calls.account++
      return opts.accountId === undefined ? "acct" : opts.accountId
    },
    selectedAccount: (agent) => {
      calls.selected++
      return opts.selectedAccount ? opts.selectedAccount(agent) : "system-default"
    },
    rank: (rowId, input) => {
      if (opts.rankThrow === rowId) throw new Error("이 행의 순위를 만들지 못했다")
      return stamp(input, (candidate) => (opts.rankOf ? opts.rankOf(rowId, candidate) : null))
    },
  })
  const snap = existsSync(file) ? (JSON.parse(readFileSync(file, "utf8")) as Saved) : null
  return { file, calls, lines, snap, order }
}

test("Claude 관측은 같은 세대의 후보에만 붙고 5.5 와 5.6 은 따로 남으며 Codex 관측은 같은 slug 에만 붙는다", () => {
  const prices: Prices = new Map([
    ["claude-opus-5-5", { input: 4 }],
    ["claude-opus-5-6", { input: 3 }],
  ])
  const record: CandidateRecord = {
    repo: "repo",
    pr: 7,
    outcome: "merged",
    merged_at: "2026-12-01T00:00:00.000Z",
    closed_at: null,
    dispatches: [{ dispatch: "d1", at: "2026-12-01T00:00:00.000Z", agent: "claude", model: "claude-opus-5-6", effort: "high", opened_pr: true, tokens }],
  }
  const old: CandidateRecord = { ...record, pr: 6, dispatches: [{ ...record.dispatches[0], dispatch: "d0", model: "claude-opus-5-5" }] }
  const eligible = [{ agent: "claude", model: "claude-opus-5-6", effort: "high" }]
  const got = collectCandidateObservations([record, old], eligible, { prices, factor: null })
  const current = got.find((candidate) => candidate.model === "claude-opus-5-6")
  assert.equal(current?.prs, 1)
  assert.equal(current?.cost_per_pr.value, 3)
  assert.equal(got.find((candidate) => candidate.model === "claude-opus-5-5")?.prs, 1)

  const codexPrices: Prices = new Map([["gpt-6.2-sol", { input: 3 }]])
  const codexRecord: CandidateRecord = {
    ...record,
    dispatches: [{ dispatch: "d2", at: record.dispatches[0].at, agent: "codex", model: "gpt-6.2-sol", effort: "medium", opened_pr: true, tokens }],
  }
  const crossed = collectCandidateObservations([codexRecord], [{ agent: "codex", model: "gpt-6.3-sol", effort: "medium" }], { prices: codexPrices, factor: null })
  assert.equal(crossed.find((candidate) => candidate.model === "gpt-6.3-sol")?.prs, 0)
  const same = collectCandidateObservations([codexRecord], [{ agent: "codex", model: "gpt-6.2-sol", effort: "medium" }], { prices: codexPrices, factor: null })
  assert.equal(same.find((candidate) => candidate.model === "gpt-6.2-sol")?.prs, 1)
})

test("Codex 카탈로그는 현재 세대 가운데 effort 를 지원하는 가장 새 slug 만 남긴다", () => {
  const got = buildCatalog({
    table: selectionTable([]),
    codex: {
      failure: null,
      models: [
        listed("gpt-6.3-sol", ["medium", "high"]),
        listed("gpt-6.2-sol", ["medium", "low"]),
        listed("gpt-6.1-sol", ["medium"], "Legacy model"),
        listed("gpt-6.4-sol", ["medium"], "Hidden.", "hidden"),
        listed("codex-auto-review", ["medium"]),
        listed("codex-empty", []),
      ],
    },
    starts: [],
    previous: [],
    selectedAccount: () => "system-default",
  })
  assert.equal(got.status, "ready")
  if (got.status !== "ready") return
  assert.deepEqual(
    got.catalog.filter((candidate) => candidate.agent === "codex"),
    [
      { agent: "codex", model: "codex-auto-review", effort: "medium" },
      { agent: "codex", model: "gpt-6.2-sol", effort: "low" },
      { agent: "codex", model: "gpt-6.3-sol", effort: "high" },
      { agent: "codex", model: "gpt-6.3-sol", effort: "medium" },
    ],
  )
  assert.deepEqual(
    got.catalog.filter((candidate) => candidate.agent === "grok"),
    [],
  )
})

test("Haiku, Luna, Terra, Grok 은 목록과 표, 시작 기록, 이전 후보에 있어도 후보군에 넣지 않는다", () => {
  const got = buildCatalog({
    table: selectionTable([modelRow("work", claude("claude-haiku-5-5", "high"), claude("claude-sonnet-5-6", "high"))]),
    codex: { failure: null, models: [listed("gpt-6-luna", ["medium"]), listed("gpt-6.1-terra", ["medium"]), listed("gpt-6.2-sol", ["medium"])] },
    starts: [{ agent: "claude", model: "claude-haiku-5-5", effort: "high", account: null }],
    previous: [{ agent: "grok", model: "grok-4.7", effort: "high" }],
    selectedAccount: () => "system-default",
  })
  assert.equal(got.status, "ready")
  if (got.status !== "ready") return
  assert.deepEqual(
    got.catalog.map((candidate) => candidate.model),
    ["claude-sonnet-5-6", "gpt-6.2-sol"],
  )
})

test("보안 리뷰 행은 Sonnet high 하나의 비율이 1 이고 다른 행은 Claude 와 Codex 를 본다", () => {
  const got = runPolicy({
    table: selectionTable([modelRow("review", claude("claude-fable-5-2", "high"), codex("gpt-6.3-sol", "medium")), modelRow("security-review", claude("claude-sonnet-5-6", "high"))]),
  })
  const security = got.snap?.rows.find((row) => row.id === "security-review")
  const review = got.snap?.rows.find((row) => row.id === "review")
  assert.equal(security?.candidates?.length, 1)
  assert.equal(security?.candidates?.[0].model, "claude-sonnet-5-6")
  assert.equal(security?.candidates?.[0].effort, "high")
  close(security?.candidates?.[0].ratio ?? NaN, 1)
  assert.equal(security?.distribution, "ready")
  assert.deepEqual([...new Set(review?.candidates?.map((candidate) => candidate.agent) ?? [])].sort(), ["claude", "codex"])
})

test("Claude 시작 기록의 옛 세대는 지금 세대 후보가 되고 계열 밖 이름과 Grok 은 빠진다", () => {
  const got = runPolicy({
    table: selectionTable([modelRow("work", codex("gpt-6.3-sol", "medium"))]),
    starts: [
      { agent: "claude", model: "claude-opus-5-5", effort: "high", account: null },
      { agent: "claude", model: "not-a-family", effort: "high", account: null },
      { agent: "grok", model: "grok-4.7-build", effort: "high", account: null },
    ],
  })
  const models = got.snap?.catalog.map((candidate) => `${candidate.agent} ${candidate.model} ${candidate.effort}`)
  assert.ok(models?.includes("claude claude-opus-5-6 high"))
  assert.equal(models?.includes("claude claude-opus-5-5 high"), false)
  assert.equal(
    models?.some((item) => item.includes("not-a-family") || item.startsWith("grok")),
    false,
  )
})

test("Codex 목록을 읽지 못하면 기존 파일을 유지하고 파일이 없으면 만들지 않으며 다른 읽기를 하지 않는다", () => {
  const missing = runPolicy({ codexFailure: "목록 실패" })
  assert.equal(missing.snap, null)
  assert.deepEqual(missing.order, ["reset", "list"])
  assert.equal(missing.calls.prices, 0)
  assert.equal(missing.calls.starts, 0)
  assert.equal(missing.calls.snapshot, 0)
  assert.equal(missing.calls.table, 0)
  assert.match(missing.lines[0] ?? "", /^ROUTING-POLICY-FAIL /)

  const first = runPolicy({})
  assert.ok(first.snap)
  const text = readFileSync(first.file, "utf8")
  const again = runPolicy({ file: first.file, now: NOW + WATCH_MS, codexFailure: "목록 실패" })
  assert.equal(readFileSync(again.file, "utf8"), text)
  assert.equal(again.calls.prices, 0)
  assert.match(again.lines[0] ?? "", /^ROUTING-POLICY-FAIL /)
})

test("단가, 모델 표, 순위 스냅샷을 읽지 못하면 파일을 만들지 않는다", () => {
  for (const key of ["pricesThrow", "tableThrow", "snapshotThrow"] as const) {
    const got = runPolicy({ [key]: true })
    assert.equal(got.snap, null, key)
    assert.match(got.lines.join("\n"), /ROUTING-POLICY-FAIL/, key)
  }
})

test("시작 이력은 홈이 아닌 저장소에서 ORCH_DIR 을 지운 뒤에 읽고 끝나면 되돌린다", () => {
  const saved = process.env.ORCH_DIR
  process.env.ORCH_DIR = "/tmp/shared-orch"
  const seen: Array<{ path: string; dir: string | undefined }> = []
  try {
    const rows = collectStarts(
      [
        { path: "/repos/a", home: false },
        { path: "/repos/b", home: true },
      ],
      (repo) => {
        seen.push({ path: repo, dir: process.env.ORCH_DIR })
        if (repo === "/repos/a") {
          return [
            { effective: { agent: "claude", model: "claude-opus-5-6", effort: "high" }, account: "acct-1" },
            { effective: { agent: "codex", model: "gpt-6.3-sol", effort: "medium" }, account: null },
            { effective: { agent: "claude", model: "claude-fable-5-2", effort: "high", model_unverified: true }, account: null },
          ]
        }
        return [{ effective: { agent: "grok", model: "grok-4.7-build", effort: "high" }, account: null }]
      },
    )
    assert.deepEqual(seen, [
      { path: "/repos/a", dir: undefined },
      { path: "/repos/b", dir: "/tmp/shared-orch" },
    ])
    assert.deepEqual(
      rows.map((row) => `${row.agent} ${row.model} ${row.effort} ${row.account}`),
      ["claude claude-opus-5-6 high acct-1"],
    )
    assert.throws(
      () =>
        collectStarts([{ path: "/repos/a", home: false }], () => {
          throw new Error("시작 이력을 읽지 못했다")
        }),
      /시작 이력을 읽지 못했다/,
    )
    assert.equal(process.env.ORCH_DIR, "/tmp/shared-orch")
  } finally {
    if (saved === undefined) delete process.env.ORCH_DIR
    else process.env.ORCH_DIR = saved
  }
})

test("시작 기록을 읽지 못하면 이전 Claude 를 유지하고 Grok 은 남기지 않으며 Codex 는 갱신한다", () => {
  const first = runPolicy({
    table: selectionTable([modelRow("work", claude("claude-fable-5-2", "high"))]),
    models: [listed("gpt-6.2-sol", ["medium"])],
    starts: [
      { agent: "claude", model: "claude-opus-5-6", effort: "high", account: null },
      { agent: "grok", model: "grok-4.6", effort: "high", account: null },
    ],
  })
  const second = runPolicy({
    file: first.file,
    now: NOW + WATCH_MS,
    table: selectionTable([modelRow("work", claude("claude-sonnet-5-6", "high"))]),
    models: [listed("gpt-6.3-sol", ["medium"])],
    startsThrow: true,
  })
  const models = second.snap?.catalog.map((candidate) => `${candidate.agent} ${candidate.model}`)
  assert.ok(models?.includes("claude claude-fable-5-2"))
  assert.ok(models?.includes("claude claude-opus-5-6"))
  assert.equal(models?.includes("claude claude-sonnet-5-6"), false)
  assert.equal(
    models?.some((item) => item.startsWith("grok")),
    false,
  )
  assert.ok(models?.includes("codex gpt-6.3-sol"))
  assert.equal(models?.includes("codex gpt-6.2-sol"), false)
  assert.equal(second.calls.selected, 0)
  assert.equal(second.snap?.recalculated_at, NOW + WATCH_MS)
})

test("시작 기록이 비어 있으면 실패가 아니어서 표의 Claude 시드를 쓰고 이전만 있던 Claude 는 빠진다", () => {
  const first = runPolicy({
    table: selectionTable([modelRow("work", claude("claude-fable-5-2", "high"))]),
    starts: [{ agent: "claude", model: "claude-opus-5-6", effort: "high", account: null }],
  })
  const second = runPolicy({
    file: first.file,
    now: NOW + WATCH_MS,
    table: selectionTable([modelRow("work", claude("claude-sonnet-5-6", "high"))]),
    starts: [],
  })
  const models = second.snap?.catalog.map((candidate) => candidate.model)
  assert.ok(models?.includes("claude-sonnet-5-6"))
  assert.equal(models?.includes("claude-opus-5-6"), false)
  assert.equal(models?.includes("claude-fable-5-2"), false)
})

test("선택 계정이 특정 id 이면 계정 칸이 없거나 다른 시작 행은 빠지고 system-default 는 계정 칸이 없는 행을 남긴다", () => {
  const starts: StartRow[] = [
    { agent: "claude", model: "claude-opus-5-6", effort: "high", account: "acct-1" },
    { agent: "claude", model: "claude-sonnet-5-6", effort: "high", account: null },
    { agent: "claude", model: "claude-fable-5-2", effort: "high", account: "acct-2" },
  ]
  const table = selectionTable([modelRow("work", codex("gpt-6.3-sol", "medium"))])
  const picked = runPolicy({ table, starts, selectedAccount: (agent) => (agent === "claude" ? "acct-1" : "system-default") })
  const pickedModels = picked.snap?.catalog.filter((candidate) => candidate.agent === "claude").map((candidate) => candidate.model)
  assert.deepEqual(pickedModels, ["claude-opus-5-6"])

  const system = runPolicy({
    table,
    starts: [
      { agent: "claude", model: "claude-opus-5-6", effort: "high", account: null },
      { agent: "claude", model: "claude-sonnet-5-6", effort: "high", account: "system-default" },
      { agent: "claude", model: "claude-fable-5-2", effort: "high", account: "acct-2" },
    ],
  })
  assert.deepEqual(
    system.snap?.catalog.filter((candidate) => candidate.agent === "claude").map((candidate) => candidate.model),
    ["claude-opus-5-6", "claude-sonnet-5-6"],
  )
})

test("Claude 계정을 확인하지 못하면 이전 Claude 만 유지하고 시작 행과 표 시드는 더하지 않는다", () => {
  const first = runPolicy({ table: selectionTable([modelRow("work", claude("claude-fable-5-2", "high"))]) })
  const second = runPolicy({
    file: first.file,
    now: NOW + WATCH_MS,
    table: selectionTable([modelRow("work", claude("claude-sonnet-5-6", "high"))]),
    starts: [{ agent: "claude", model: "claude-opus-5-6", effort: "high", account: "acct-1" }],
    selectedAccount: (agent) => (agent === "claude" ? null : "system-default"),
  })
  const models = second.snap?.catalog.filter((candidate) => candidate.agent === "claude").map((candidate) => candidate.model)
  assert.deepEqual(models, ["claude-fable-5-2"])
  assert.equal(
    second.snap?.catalog.some((candidate) => candidate.agent === "grok"),
    false,
  )
})

test("한 행의 순위만 실패하면 그 행의 해시와 시각을 유지하고 다른 행의 비율은 갱신한다", () => {
  const table = selectionTable([modelRow("work", claude("claude-opus-5-6", "high"), claude("claude-fable-5-2", "high")), modelRow("other", claude("claude-opus-5-6", "high"))])
  const rankOf = (rowId: string, candidate: RoutingCohorts["candidates"][number]) => {
    if (rowId !== "work") return null
    if (candidate.model === "claude-fable-5-2") return 1
    if (candidate.model === "claude-opus-5-6") return 2
    return null
  }
  const models = [listed("gpt-6.3-sol", ["medium"]), listed("gpt-6.3-astra", ["medium"])]
  const first = runPolicy({ table, rankOf, models })
  const workBefore = first.snap?.rows.find((row) => row.id === "work")
  const otherBefore = first.snap?.rows.find((row) => row.id === "other")
  assert.ok(workBefore?.policy_version && otherBefore?.policy_version)
  const second = runPolicy({
    file: first.file,
    now: NOW + WATCH_MS,
    table,
    models,
    rankOf: (rowId, candidate) => {
      if (rowId !== "work") return null
      if (candidate.model === "claude-opus-5-6") return 1
      if (candidate.model === "claude-fable-5-2") return 2
      return null
    },
    rankThrow: "other",
  })
  const work = second.snap?.rows.find((row) => row.id === "work")
  const other = second.snap?.rows.find((row) => row.id === "other")
  assert.equal(other?.policy_version, otherBefore?.policy_version)
  assert.equal(other?.calculated_at, otherBefore?.calculated_at)
  assert.equal(other?.held_reason, "이 행의 순위를 만들지 못했다")
  assert.notEqual(work?.policy_version, workBefore?.policy_version)
  assert.equal(work?.calculated_at, NOW + WATCH_MS)
  close(byModel(work?.candidates).get("claude-opus-5-6") ?? NaN, 0.625)
  close(byModel(work?.candidates).get("claude-fable-5-2") ?? NaN, 0.325)
  assert.equal(second.snap?.recalculated_at, NOW + WATCH_MS)
})

test("재계산 시각부터 24시간이 지나기 전에는 단가와 목록과 시작 기록과 순위 스냅샷을 읽지 않고 파일을 한 번만 쓴다", () => {
  const first = runPolicy({ now: NOW, accountId: "acct-a" })
  const text = readFileSync(first.file, "utf8")
  const inside = runPolicy({ file: first.file, now: NOW + WATCH_MS - 1, accountId: "acct-b" })
  assert.equal(inside.calls.codex, 0)
  assert.equal(inside.calls.prices, 0)
  assert.equal(inside.calls.starts, 0)
  assert.equal(inside.calls.snapshot, 0)
  assert.equal(inside.calls.account, 0)
  assert.equal(readFileSync(inside.file, "utf8"), text)
  const due = runPolicy({ file: first.file, now: NOW + WATCH_MS, accountId: "acct-c" })
  assert.equal(due.calls.codex, 1)
  assert.equal(due.calls.reset, 1)
  assert.equal(inside.calls.reset, 0)
  assert.equal(due.snap?.account_id, "acct-c")
  assert.equal(due.snap?.recalculated_at, NOW + WATCH_MS)
})

test("재계산 시점이 되면 Codex 목록 캐시를 비운 뒤에 목록을 읽는다", () => {
  const first = runPolicy({})
  assert.deepEqual(first.order, ["reset", "list"])
  const inside = runPolicy({ file: first.file, now: NOW + WATCH_MS - 1 })
  assert.deepEqual(inside.order, [])
  const due = runPolicy({ file: first.file, now: NOW + WATCH_MS })
  assert.deepEqual(due.order, ["reset", "list"])
  assert.equal(due.calls.reset, 1)
  assert.equal(due.calls.codex, 1)
})

test("네 후보의 저장 비율은 0.625, 0.325, 0.025, 0.025 이고 단독 1위는 기본 후보와 이력을 바꾼다", () => {
  const record: CandidateRecord = {
    repo: "repo",
    pr: 3,
    outcome: "merged",
    merged_at: new Date(NOW - 1_000).toISOString(),
    closed_at: null,
    task_row: "work",
    dispatches: [{ dispatch: "old", at: new Date(NOW - 2_000).toISOString(), agent: "codex", model: "gpt-6.0-sol", effort: "medium", opened_pr: true, tokens }],
  }
  const models = [listed("gpt-6.3-sol", ["medium"]), listed("gpt-6.3-astra", ["medium"])]
  const got = runPolicy({
    models,
    snapshot: { records: [record], assignments: [], factor: null },
    rankOf: (_rowId, candidate) => {
      if (candidate.model === "claude-fable-5-2") return 1
      if (candidate.model === "claude-opus-5-6") return 2
      return null
    },
  })
  const row = got.snap?.rows.find((item) => item.id === "work")
  const ratios = byModel(row?.candidates)
  close(ratios.get("claude-fable-5-2") ?? NaN, 0.625)
  close(ratios.get("claude-opus-5-6") ?? NaN, 0.325)
  close(ratios.get("gpt-6.3-sol") ?? NaN, 0.025)
  close(ratios.get("gpt-6.3-astra") ?? NaN, 0.025)
  assert.equal(ratios.get("gpt-6.0-sol"), null)
  const known = [...ratios.values()].filter((ratio): ratio is number => ratio !== null)
  close(
    known.reduce((sum, ratio) => sum + ratio, 0),
    1,
  )
  assert.equal(row?.distribution, "ready")
  assert.equal(row?.default_candidate?.model, "claude-fable-5-2")
  assert.equal(row?.previous_default?.model, "claude-opus-5-6")
  assert.equal(row?.change_reason, "품질 기준을 통과한 단독 1위")
  assert.equal(row?.history?.length, 1)
  assert.equal(row?.history?.[0].reason, "품질 기준을 통과한 단독 1위")
  assert.equal(row?.history?.[0].from.model, "claude-opus-5-6")
  assert.equal(row?.history?.[0].to.model, "claude-fable-5-2")
  assert.match(row?.policy_version ?? "", /^[0-9a-f]{64}$/)
})

test("저장한 기본 후보가 옛 세대면 같은 계열의 지금 세대로 옮기고 이력을 남겨 배정이 이어진다", () => {
  const first = runPolicy({})
  const saved = JSON.parse(readFileSync(first.file, "utf8")) as Saved
  const old: PolicyCandidate = { agent: "claude", model: "claude-opus-5-5", effort: "high" }
  saved.rows[0].default_candidate = old
  saved.rows[0].history = [{ from: old, to: old, reason: "옛 이력" }]
  writeFileSync(first.file, JSON.stringify(saved))
  const row = runPolicy({
    file: first.file,
    now: NOW + WATCH_MS,
    table: selectionTable([modelRow("work", claude("claude-fable-5-2", "high"), claude("claude-opus-5-6", "high"))]),
  }).snap?.rows[0]
  assert.equal(row?.default_candidate?.model, "claude-opus-5-6")
  assert.equal(row?.distribution, "ready")
  assert.equal(row?.previous_default?.model, "claude-opus-5-5")
  assert.equal(row?.history?.length, 2)
})

test("공동 1위와 순위 없음은 기본 후보 이력을 늘리지 않는다", () => {
  const tie = runPolicy({
    rankOf: (_rowId, candidate) => (candidate.model === "claude-fable-5-2" || candidate.model === "claude-opus-5-6" ? 1 : null),
  })
  const tied = tie.snap?.rows[0]
  assert.equal(tied?.history?.length, 0)
  assert.equal(tied?.default_candidate?.model, "claude-opus-5-6")
  assert.equal(tied?.change_reason, null)

  const none = runPolicy({ models: [listed("gpt-6.3-sol", ["medium"]), listed("gpt-6.3-astra", ["medium"])] })
  const unranked = none.snap?.rows[0]
  assert.equal(unranked?.history?.length, 0)
  assert.equal(unranked?.default_candidate?.model, "claude-opus-5-6")
  close(byModel(unranked?.candidates).get("claude-opus-5-6") ?? NaN, 0.1 / 4 + 0.9)
  close(byModel(unranked?.candidates).get("gpt-6.3-astra") ?? NaN, 0.1 / 4)
})

test("Codex 수신자는 세대 선택이 가리키는 slug 이고 그 slug 가 허용 집합에 없으면 비율을 만들지 않는다", () => {
  const upgraded = runPolicy({
    table: selectionTable([modelRow("work", codex("gpt-6.2-sol", "medium"))]),
    models: [listed("gpt-6.2-sol", ["medium"]), listed("gpt-6.3-sol", ["medium"])],
  })
  const up = upgraded.snap?.rows[0]
  assert.equal(up?.default_candidate?.model, "gpt-6.3-sol")
  assert.equal(up?.distribution, "ready")
  assert.equal(
    upgraded.snap?.catalog.some((candidate) => candidate.model === "gpt-6.2-sol"),
    false,
  )

  const current = runPolicy({
    table: selectionTable([modelRow("work", codex("gpt-6.3-sol", "medium"))]),
    models: [listed("gpt-6.3-sol", ["medium"])],
  })
  assert.equal(current.snap?.rows[0].default_candidate?.model, "gpt-6.3-sol")
  assert.equal(current.snap?.rows[0].distribution, "ready")

  const withheld = runPolicy({
    table: selectionTable([modelRow("work", codex("gpt-6.2-sol", "medium"))]),
    models: [listed("gpt-6.1-sol", ["medium"], "Previous generation model")],
  })
  const held = withheld.snap?.rows[0]
  assert.equal(held?.distribution, "withheld")
  assert.equal(held?.default_candidate?.model, "gpt-6.1-sol")
  assert.ok(held?.candidates?.every((candidate) => candidate.ratio === null))
  assert.equal(held?.history?.length, 0)
})

test("보안 리뷰 행에 Sonnet high 가 없으면 다른 모델이나 표에 없는 effort 를 배정하지 않고 비율을 만들지 않는다", () => {
  for (const worker of [claude("claude-opus-5-6", "high"), claude("claude-sonnet-5-6", "medium"), codex("gpt-6.3-sol", "medium")]) {
    const row = runPolicy({ table: selectionTable([modelRow("security-review", worker)]) }).snap?.rows[0]
    assert.equal(row?.distribution, "withheld", worker.model)
    assert.deepEqual(row?.candidates, [], worker.model)
  }
})

test("모델 표가 옛 세대 Claude 를 적고 있어도 후보군에는 지금 세대만 넣는다", () => {
  const got = runPolicy({ table: selectionTable([modelRow("work", claude("claude-opus-5-5", "high"))]) })
  assert.deepEqual(
    got.snap?.catalog.filter((candidate) => candidate.agent === "claude"),
    [{ agent: "claude", model: "claude-opus-5-6", effort: "high" }],
  )
})

test("실행 설정이나 모델이 없는 옛 시작 기록은 그 줄만 건너뛰고 나머지 시작 기록을 남긴다", () => {
  const rows = collectStarts([{ path: "/repos/a", home: true }], () => [
    { effective: null, account: null },
    { account: null },
    { effective: { agent: "claude", effort: "high" }, account: null },
    { effective: { agent: "claude", model: "claude-opus-5-6", effort: "high" }, account: null },
  ])
  assert.deepEqual(rows, [{ agent: "claude", model: "claude-opus-5-6", effort: "high", account: null }])
})

test("기본 후보가 바뀐 적이 없으면 모델 표의 첫 후보를 바꿀 때 기본 후보도 따라 바뀐다", () => {
  const [opus, fable] = [claude("claude-opus-5-6", "high"), claude("claude-fable-5-2", "high")]
  const first = runPolicy({ table: selectionTable([modelRow("work", opus, fable)]) })
  assert.equal(first.snap?.rows[0].default_candidate?.model, "claude-opus-5-6")
  const row = runPolicy({ file: first.file, now: NOW + WATCH_MS, table: selectionTable([modelRow("work", fable, opus)]) }).snap?.rows[0]
  assert.equal(row?.default_candidate?.model, "claude-fable-5-2")
  assert.deepEqual(row?.history, [])
})

test("단독 1위로 바뀐 기본 후보는 다음 계산에 순위가 없어도 바뀐 시각, 이유와 함께 남고 다시 바뀌면 이력을 잇는다", () => {
  const only = (model: string) => (_rowId: string, candidate: { model: string | null }) => (candidate.model === model ? 1 : null)
  const first = runPolicy({ rankOf: only("claude-fable-5-2") })
  assert.equal(first.snap?.rows[0].changed_at, NOW)

  const kept = runPolicy({ file: first.file, now: NOW + WATCH_MS }).snap?.rows[0]
  assert.equal(kept?.default_candidate?.model, "claude-fable-5-2")
  assert.equal(kept?.previous_default?.model, "claude-opus-5-6")
  assert.equal(kept?.changed_at, NOW)
  assert.equal(kept?.change_reason, "품질 기준을 통과한 단독 1위")
  assert.equal(kept?.history?.length, 1)

  const again = runPolicy({ file: first.file, now: NOW + 2 * WATCH_MS, rankOf: only("claude-opus-5-6") }).snap?.rows[0]
  assert.equal(again?.changed_at, NOW + 2 * WATCH_MS)
  assert.deepEqual(
    again?.history?.map((change) => [change.from.model, change.to.model]),
    [
      ["claude-opus-5-6", "claude-fable-5-2"],
      ["claude-fable-5-2", "claude-opus-5-6"],
    ],
  )
})

test("저장한 기본 후보가 계열째 목록에서 사라지면 모델 표의 첫 후보로 옮기고 시각과 이유를 남긴다", () => {
  const first = runPolicy({
    models: [listed("gpt-6.3-sol", ["medium"]), listed("gpt-6.3-astra", ["medium"])],
    rankOf: (_rowId, candidate) => (candidate.model === "gpt-6.3-astra" ? 1 : null),
  })
  assert.equal(first.snap?.rows[0].default_candidate?.model, "gpt-6.3-astra")
  const row = runPolicy({ file: first.file, now: NOW + WATCH_MS, models: [listed("gpt-6.3-sol", ["medium"])] }).snap?.rows[0]
  assert.equal(row?.default_candidate?.model, "claude-opus-5-6")
  assert.equal(row?.distribution, "ready")
  assert.equal(row?.previous_default?.model, "gpt-6.3-astra")
  assert.equal(row?.changed_at, NOW + WATCH_MS)
  assert.equal(row?.change_reason, "저장한 기본 후보가 후보군에서 빠져 지금 후보로 옮김")
  assert.equal(row?.history?.length, 2)
})

test("저장한 기본 후보와 옮길 후보가 모두 목록에서 빠지면 저장한 기본 후보를 두고, 목록이 돌아오면 이력과 맞는 채로 배정을 잇는다", () => {
  const table = selectionTable([modelRow("work", codex("gpt-6.3-sol", "medium"), claude("claude-opus-5-6", "high"))])
  const both = [listed("gpt-6.3-sol", ["medium"]), listed("gpt-6.3-astra", ["medium"])]
  const only = (model: string) => (_rowId: string, candidate: { model: string | null }) => (candidate.model === model ? 1 : null)
  const start = () => runPolicy({ table, models: both, rankOf: only("gpt-6.3-astra") })
  const first = start()
  const before = first.snap?.rows[0]
  assert.equal(before?.default_candidate?.model, "gpt-6.3-astra")

  const gone = runPolicy({ file: first.file, now: NOW + WATCH_MS, table, models: [] }).snap?.rows[0]
  assert.equal(gone?.distribution, "withheld")
  const back = runPolicy({ file: first.file, now: NOW + 2 * WATCH_MS, table, models: both }).snap?.rows[0]
  assert.equal(back?.distribution, "ready")
  close(byModel(back?.candidates).get("gpt-6.3-astra") ?? NaN, 0.1 / 3 + 0.9)
  for (const row of [gone, back]) {
    assert.equal(row?.default_candidate?.model, "gpt-6.3-astra")
    assert.deepEqual(row?.history, before?.history)
    assert.deepEqual([row?.previous_default, row?.changed_at, row?.change_reason], [before?.previous_default, before?.changed_at, before?.change_reason])
  }

  // 빠져 있는 동안 다른 후보가 단독 1위가 되면 이력은 저장한 기본 후보에서 이어진다
  const moved = runPolicy({ file: start().file, now: NOW + WATCH_MS, table, models: [], rankOf: only("claude-opus-5-6") }).snap?.rows[0]
  assert.equal(moved?.default_candidate?.model, "claude-opus-5-6")
  assert.deepEqual(
    moved?.history?.map((change) => [change.from.model, change.to.model]),
    [
      ["gpt-6.3-sol", "gpt-6.3-astra"],
      ["gpt-6.3-astra", "claude-opus-5-6"],
    ],
  )
})

test("비율과 순위가 같아도 기본 후보나 계산 시각이 다르면 배정 기록이 가리키는 버전이 다르다", () => {
  const [opus, fable] = [claude("claude-opus-5-6", "high"), claude("claude-fable-5-2", "high")]
  const version = (now: number, ...workers: RowWorker[]) => runPolicy({ now, table: selectionTable([modelRow("work", ...workers)]), rankOf: () => 1 }).snap?.rows[0].policy_version
  const base = version(NOW, opus, fable)
  assert.equal(version(NOW, opus, fable), base)
  assert.notEqual(version(NOW, fable, opus), base)
  assert.notEqual(version(NOW + 1, opus, fable), base)
})

test("추천은 순위 순서로 보이고 순위 없는 후보는 끝에 두며 1위만 추천한다", () => {
  const [opus, fable, sol] = ["claude-opus-5-6", "claude-fable-5-2", "gpt-6.3-sol"]
  const table = selectionTable([modelRow("work", claude(opus, "high"), claude(fable, "high"))])
  for (const order of [
    [sol, opus, fable],
    [fable, opus, sol],
  ]) {
    const got = runPolicy({ table, rankOf: (_rowId, candidate) => (candidate.model === order[0] ? 1 : candidate.model === order[1] ? 2 : null) })
    const shown = routingRecommendation(readRoutingPolicy(got.file), "work", table)
    assert.deepEqual(
      shown.candidates.map((candidate) => candidate.model),
      order,
    )
    assert.deepEqual(
      shown.recommendations.map((candidate) => candidate.model),
      [order[0]],
    )
    assert.equal(shown.default_candidate?.model, order[0], "계산한 행은 표의 첫 후보가 아니라 저장한 기본 후보를 보인다")
  }
})

test("순위가 없으면 기본 후보, 실적이 많은 후보 순으로 보이고 고를 수 없는 후보는 맨 뒤에 둔다", () => {
  const opus = "claude-opus-5-6"
  const table = selectionTable([modelRow("work", claude(opus, "high"), claude("claude-fable-5-2", "high"))])
  const got = runPolicy({ table, rankOf: () => null })
  const snapshot = readRoutingPolicy(got.file)!
  const [base] = snapshot.rows[0].candidates!
  const candidate = (model: string, merged: number, eligible = true) => ({ ...base, agent: "claude", model, effort: "high", rank: null, merged, prs: merged, eligible })
  snapshot.rows[0].candidates = [candidate("claude-a", 1), candidate("claude-old", 90, false), candidate("claude-b", 7), candidate(opus, 3)]
  assert.deepEqual(
    routingRecommendation(snapshot, "work", table).candidates.map((each) => each.model),
    [opus, "claude-b", "claude-a", "claude-old"],
  )
})

test("모델 표에 없는 행의 추천을 물으면 다른 행의 순위를 대신 주지 않고, 첫 행으로 바꾸라고 했을 때만 첫 행을 준다", () => {
  const table = selectionTable([modelRow("work", claude("claude-opus-5-6", "high")), modelRow("other", claude("claude-fable-5-2", "high"))])
  const got = runPolicy({ table, rankOf: () => 1 })
  const snapshot = readRoutingPolicy(got.file)
  const unknown = routingRecommendation(snapshot, "no-such-row", table)
  assert.equal(unknown.row, null)
  assert.deepEqual(unknown.candidates, [])
  assert.equal(unknown.default_candidate, null)
  assert.equal(routingRecommendation(snapshot, "no-such-row", table, true).row, "work")
  assert.equal(routingRecommendation(snapshot, "other", table, true).row, "other")
})

test("한 번도 계산하지 못한 행은 빈 기본 후보 대신 모델 표의 첫 후보를 보인다", () => {
  const table = selectionTable([modelRow("work", claude("claude-opus-5-6", "high"))])
  const got = runPolicy({ table, rankThrow: "work" })
  assert.equal(got.snap?.rows[0].default_candidate, null)
  assert.equal(got.snap?.rows[0].held_reason, "이 행의 순위를 만들지 못했다")
  assert.equal(routingRecommendation(readRoutingPolicy(got.file), "work", table).default_candidate?.model, "claude-opus-5-6")
})
