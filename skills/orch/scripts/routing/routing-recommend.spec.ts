import assert from "node:assert/strict"
import { mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { afterEach, beforeEach, test } from "node:test"
import { main as orch } from "../../bin/orch.ts"
import { throughEntry } from "../../tests/helpers/entry-start.ts"
import { inProcess } from "../../tests/helpers/in-process.ts"
import { main } from "./routing-recommend.ts"
import { refreshRoutingPolicy } from "../lib/usage/routing-policy.ts"
import { modelPrices } from "../lib/usage/model-prices.ts"

let dir: string
beforeEach(() => {
  dir = realpathSync(mkdtempSync(join(tmpdir(), "routing-recommend-")))
})
afterEach(() => rmSync(dir, { recursive: true, force: true }))

const opus = { agent: "claude", model: "claude-opus-5-5", effort: "medium" }
const sol = { agent: "codex", model: "gpt-6.2-sol", effort: "medium" }
const NOW = Date.parse("2026-12-17T00:00:00Z")
const ago = (h: number) => new Date(NOW - h * 3600_000).toISOString()

function record(pr: number, worker = opus, row = "impl-planned", hours = 1) {
  const tokens = { input: 1_000_000, output: 0, cache_read: 0, cache_write: 0 }
  return {
    version: 1,
    recorded_at: ago(pr),
    repo: "test/a",
    pr,
    branch: `feat/${pr}`,
    outcome: "merged",
    merged_at: ago(pr),
    closed_at: null,
    task_row: row,
    tokens_reader: 2,
    tokens_source: "session",
    tokens,
    minutes_waiting_user_to_end: 0,
    ci_failures: 0,
    redispatched: false,
    human_questions: 0,
    input_size: { bucket: "small" },
    follow_up: { state: "complete", prs: [] },
    first_review: { P1: 0, P2: 0, P3: 0, P4: 0, P5: 0 },
    dispatches: [{ dispatch: `d${pr}`, at: ago(pr + hours), agent: worker.agent, model: null, effort: null, effective: worker, row, opened_pr: true, tokens }],
  }
}

function savePolicy(records = [1, 2, 3, 4, 5, 6].map((pr) => record(pr, sol))) {
  refreshRoutingPolicy({
    now: NOW,
    file: join(dir, "routing-policy.json"),
    codexList: () => ({ models: [{ slug: sol.model, visibility: "list", description: "Current.", efforts: ["medium"] }], failure: null }),
    prices: modelPrices,
    starts: () => [],
    accountId: () => null,
    selectedAccount: () => null,
    resetCodex: () => {},
    snapshot: () => ({
      records,
      assignments: [{ work_id: "started", task_row: "impl-planned", first_started_at: ago(10), input_size: { bucket: "small" }, tasks: [], dispatches: [] }],
      factor: null,
    }),
  })
}

async function cli(args: string[]) {
  const done = await inProcess(() => main(args), { cwd: dir, env: { ORCH_MACHINE_DIR: dir } })
  return { status: done.code, stdout: done.stdout, stderr: done.stderr }
}

test("하루 스냅샷의 순위와 비율 및 크기별 실측을 보여 준다", async () => {
  savePolicy()
  const result = await cli(["--row", "impl-planned"])
  assert.equal(result.status, 0, result.stderr)
  assert.match(result.stdout, /rank=1 candidate="codex gpt-6\.2-sol medium" verdict=- prs=6 merged=6 weighted_cost_usd=[\d.]+ weighted_minutes=60 top=yes ratio=/)
  assert.match(result.stdout, /CI 실패 0 · 관측 6건/)
  assert.match(result.stdout, /^크기 비중을 정한 작업 1건 · 할 일 수로만 등급을 정한 작업 0건$/m)
  assert.match(result.stdout, /ROUTING-RECOMMEND-TOP row=impl-planned candidate="codex gpt-6\.2-sol medium"/)
})

test("스냅샷이 없으면 비율과 순위를 비워 두고 모델 표의 기본 후보를 보여 준다", async () => {
  const plain = await cli(["--row", "impl-planned"])
  assert.equal(plain.status, 0, plain.stderr)
  assert.match(plain.stdout, /배정 비율 없음/)
  assert.match(plain.stdout, /현재 기본 후보 codex/)
  const json = await cli(["--row", "impl-planned", "--json"])
  const { distribution, candidates, recommendations, top, default_candidate } = JSON.parse(json.stdout)
  assert.deepEqual([distribution, candidates, recommendations, top], ["withheld", [], [], null])
  assert.equal(default_candidate.agent, "codex")
})

test("스냅샷의 과거 후보는 실측을 유지하고 비율을 비워 둔다", async () => {
  const previous = { ...sol, model: "gpt-6.1-sol" }
  savePolicy([...Array.from({ length: 6 }, (_, i) => record(i + 1, sol)), record(7, previous)])
  const result = await cli(["--row", "impl-planned", "--json"])
  assert.equal(result.status, 0, result.stderr)
  const historical = JSON.parse(result.stdout).candidates.find((candidate) => candidate.model === previous.model)
  assert.equal(historical.ratio, null)
  assert.equal(historical.rank, null)
  assert.equal(historical.by_size.small.prs, 1)
})

test("전체 집계가 없는 이전 스냅샷에서도 크기별 실측과 저장 비율을 출력한다", async () => {
  savePolicy()
  const file = join(dir, "routing-policy.json")
  const snapshot = JSON.parse(readFileSync(file, "utf8"))
  const row = snapshot.rows.find(({ id }) => id === "impl-planned")
  row.candidates = row.candidates.map(({ agent, model, effort, ratio, rank, verdict, issues, weighted_cost, by_size }) => ({
    agent,
    model,
    effort,
    ratio,
    rank,
    verdict,
    issues,
    weighted_cost,
    by_size,
  }))
  writeFileSync(file, JSON.stringify(snapshot))
  const result = await cli(["--row", row.id])
  assert.equal(result.status, 0, result.stderr)
  assert.match(result.stdout, /prs=- merged=-.*top=yes ratio=/)
  assert.match(result.stdout, /small 비용 .*관측 6건/)
})

test("스냅샷 파일이 깨졌으면 자료가 없는 것으로 보이지 않고 조회 실패 1 로 끝난다", async () => {
  for (const text of ["{bad", '{"rows": 1}']) {
    writeFileSync(join(dir, "routing-policy.json"), text)
    const result = await cli(["--row", "impl-planned"])
    assert.deepEqual([result.status, result.stdout], [1, ""], text)
    assert.match(result.stderr, /^ROUTING-RECOMMEND-FAIL .*routing-policy\.json/)
  }
})

test("순위를 다시 계산하지 못해 앞 순위를 보일 때 그 이유도 보인다", async () => {
  savePolicy()
  const file = join(dir, "routing-policy.json")
  const snapshot = JSON.parse(readFileSync(file, "utf8"))
  snapshot.rows.find(({ id }) => id === "impl-planned").held_reason = "순위 입력 읽기 실패"
  writeFileSync(file, JSON.stringify(snapshot))
  const result = await cli(["--row", "impl-planned"])
  assert.equal(result.status, 0, result.stderr)
  assert.match(result.stdout, /순위 입력 읽기 실패/)
  assert.match(result.stdout, /rank=1/)
})

test("--row 가 없거나 모델 표에 없는 행이면 사용법 오류 2 로 끝난다", async () => {
  assert.equal((await cli([])).status, 2)
  const result = await cli(["--row", "no-such-row"])
  assert.equal(result.status, 2)
  assert.match(result.stderr, /모델 표에 없는 행이다: no-such-row/)
})

test("진입점이 orch routing recommend 를 이 스크립트에 같은 인자로 넘긴다", async () => {
  const r = await throughEntry((start) => orch(["routing", "recommend", "--row", "impl-planned", "--json"], start), dir)
  assert.equal(r.code, 0, r.stderr)
  assert.deepEqual(
    r.started.map((s) => [s.script, s.args]),
    [["routing/routing-recommend.ts", ["--row", "impl-planned", "--json"]]],
  )
})
