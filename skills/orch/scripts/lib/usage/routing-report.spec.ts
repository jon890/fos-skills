import assert from "node:assert/strict"
import { mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { join, resolve } from "node:path"
import { afterEach, beforeEach, test } from "node:test"
import { main as orch } from "../../../bin/orch.ts"
import { throughEntry } from "../../../tests/helpers/entry-start.ts"
import { inProcess } from "../../../tests/helpers/in-process.ts"
import { main as routingReport } from "../../routing/routing-report.ts"
import { canonicalModel, reportRows, UNKNOWN_SOURCE } from "./routing-report.ts"
import { modelPrices } from "./model-prices.ts"
import type { RoutingRecord } from "./routing-log.schema.ts"

let dir: string
beforeEach(() => {
  dir = realpathSync(mkdtempSync(join(tmpdir(), "routing-report-")))
})
afterEach(() => rmSync(dir, { recursive: true, force: true }))
const sol = { agent: "codex", model: "gpt-6.1-sol", effort: "medium" }
const opus = { agent: "claude", model: "claude-opus-5-5", effort: "medium" }

function record(pr: number, extra: Partial<RoutingRecord> = {}): RoutingRecord {
  return {
    version: 1,
    recorded_at: "2026-11-06T12:00:00Z",
    repo: "test/a",
    pr,
    branch: `feat/${pr}`,
    outcome: "merged",
    merged_at: "2026-11-06T12:00:00Z",
    closed_at: null,
    dispatches: [
      { dispatch: "d1", at: "2026-11-06T00:00:00Z", agent: "claude", model: "requested-other", effort: "high", effective: sol, row: "impl-explore", experiment: null, retry_of: null, opened_pr: true },
    ],
    task_row: "impl-explore",
    size_grade: "B",
    first_review: { P1: 0, P2: 2 },
    fix_commits_after_review: 2,
    ci_failures: 0,
    questions: 1,
    escalations: 0,
    coordinator_messages: 0,
    minutes_to_ready: 10,
    minutes_waiting_user: 0,
    tokens: { input: 1_000_000, output: 100_000, cache_read: 500_000, cache_write: 0 },
    ...extra,
  }
}

function repo(name: string, rows: RoutingRecord[], text = ""): string {
  const root = join(dir, name)
  mkdirSync(join(root, ".orch/state"), { recursive: true })
  writeFileSync(join(root, ".orch/state/routing-log.jsonl"), text + rows.map((row) => JSON.stringify(row)).join("\n") + "\n")
  return root
}

// orch routing report 를 같은 프로세스에서 부른다. git 은 거절되어 저장소 밖 폴더가 그대로 주 checkout 이 된다
async function cli(args: string[]) {
  const done = await inProcess(() => routingReport(args), { env: { ORCH_DIR: ".orch", ORCH_OUTPUT: undefined } })
  return { status: done.code, stdout: done.stdout, stderr: done.stderr }
}

test("실제 진입점으로 두 저장소를 모아 중앙값·평균·요청과 다른 effective·비용을 계산한다", async () => {
  const a = repo("a", [
    record(1),
    record(2, {
      minutes_to_ready: 30,
      questions: 3,
      first_review: { P1: 2, P2: 4 },
      ci_failures: 2,
      fix_commits_after_review: 4,
      tokens: { input: 2_000_000, output: 300_000, cache_read: 0, cache_write: 0 },
    }),
  ])
  const b = repo("b", [record(1, { repo: "test/b", minutes_to_ready: null, first_review: null, tokens: null, ci_failures: null, questions: null, fix_commits_after_review: null })])
  const result = await cli(["--repo", a, "--repo", b, "--json"])
  assert.equal(result.status, 0, result.stderr)
  assert.deepEqual(JSON.parse(result.stdout), [
    {
      ...sol,
      task_row: "impl-explore",
      size: null,
      samples: 3,
      small_sample: true,
      hours_to_ready_median: 1 / 3,
      first_review: { [UNKNOWN_SOURCE]: { samples: 2, means: { P1: 1, P2: 3 } } },
      fix_commits_after_review_mean: 3,
      ci_failures_mean: 1,
      questions_mean: 2,
      returned_mean: null,
      stopped_mean: null,
      output_tokens_median: 200_000,
      estimated_cost_usd_median: 5.025,
      estimated_cost_missing: { "토큰 기록 없음": 1 },
      first_dispatch_samples: 3,
      retried_pr_ratio: 0,
    },
  ])
  const full = await cli(["--repo", a, "--repo", b, "--full"])
  assert.match(full.stdout, /^\| agent \|/)
  assert.match(full.stdout, /표본 적음/)
  assert.match(full.stdout, /준비 중앙\(시간\)/)
  assert.match(full.stdout, /0\.333333/)
  assert.match(full.stdout, /첫 리뷰 출처 미기록 \|/)
  assert.match(full.stdout, /P1 1, P2 3 \(2건\)/)
  const short = await cli(["--repo", a])
  assert.match(short.stdout, /^ROUTING-ROW /)
  assert.match(short.stdout, /samples=2/)
})

test("품질은 PR을 연 모델에, 재시도 비율만 시각상 첫 모델에 돌리고 task_row를 유지한다", () => {
  const r = record(1)
  const first = { ...r.dispatches[0], effective: opus, row: "hard-design", opened_pr: false }
  r.dispatches = [{ ...r.dispatches[0], at: "2026-11-06T01:00:00Z", dispatch: "retry", retry_of: "d1" }, first]
  const rows = reportRows([r, record(2)], modelPrices())
  const a = rows.find((row) => row.model === sol.model)!
  const b = rows.find((row) => row.model === opus.model)!
  assert.equal(a.samples, 2)
  assert.equal(a.first_dispatch_samples, 1)
  assert.equal(a.retried_pr_ratio, 0)
  assert.equal(b.task_row, "impl-explore")
  assert.equal(b.samples, 0)
  assert.equal(b.hours_to_ready_median, null)
  assert.equal(b.first_dispatch_samples, 1)
  assert.equal(b.retried_pr_ratio, 1)
})

test("단가표의 모델 id를 읽고 표에 없는 모델과 단가표 부재는 비용을 비운다", async () => {
  const prices = modelPrices()
  assert.deepEqual(prices.get("gpt-6.1-sol"), { input: 2, output: 10, cache_read: 0.1, cache_write: null })
  const r = record(1)
  r.dispatches[0].effective = { ...sol, model: "unknown" }
  assert.equal(reportRows([r], prices)[0].estimated_cost_usd_median, null)
  assert.equal(reportRows([record(1)], modelPrices([]))[0].estimated_cost_usd_median, null)
  const unknownRepo = repo("unknown", [r])
  const full = await cli(["--repo", unknownRepo, "--full"])
  assert.equal(full.status, 0, full.stderr)
  const head = full.stdout
    .trim()
    .split("\n")[0]
    .split("|")
    .map((cell) => cell.trim())
  assert.equal(full.stdout.trim().split("\n")[2].split("|")[head.indexOf("비용 추정 중앙($)")].trim(), "단가 없음 1건")
  const other = modelPrices([{ model: "gpt-6.1-sol", input: 3, output: 15, cache_read: 0.15, cache_write: null, checked: "2026-12-23", source: "테스트" }])
  assert.equal(reportRows([record(1)], other)[0].estimated_cost_usd_median, 4.575)
})

test("비용 칸은 모두 계산하면 값, 일부면 값과 빠진 건수, 하나도 못 하면 단가 없음·토큰 기록 없음을 보인다", async () => {
  const unpriced = (pr: number, task_row: string) => {
    const r = record(pr, { task_row })
    r.dispatches[0].effective = { ...sol, model: "unknown" }
    return r
  }
  // 단가 없는 모델과 토큰 없는 PR 이 한 행에 모이면 두 이유를 함께 낸다
  const both = unpriced(6, "both")
  const a = repo("a", [
    record(1, { task_row: "all" }),
    record(2, { task_row: "partial" }),
    record(3, { task_row: "partial", tokens: null }),
    unpriced(4, "no-price"),
    record(5, { task_row: "no-tokens", tokens: null }),
    both,
    { ...unpriced(7, "both"), tokens: null },
  ])
  const full = await cli(["--repo", a, "--full"])
  assert.equal(full.status, 0, full.stderr)
  const lines = full.stdout
    .trim()
    .split("\n")
    .map((line) => line.split("|").map((cell) => cell.trim()))
  const column = (title: string) => lines[0].indexOf(title)
  const costs = Object.fromEntries(lines.slice(2).map((cells) => [cells[column("지침 행")], cells[column("비용 추정 중앙($)")]]))
  assert.deepEqual(costs, {
    all: "3.05",
    partial: "3.05 (토큰 기록 없음 1건 제외)",
    "no-price": "단가 없음 1건",
    "no-tokens": "토큰 기록 없음 1건",
    both: "단가 없음 1건, 토큰 기록 없음 1건",
  })
  const json = JSON.parse((await cli(["--repo", a, "--json"])).stdout) as Array<{ task_row: string; estimated_cost_usd_median: number | null; estimated_cost_missing: object }>
  const partial = json.find((row) => row.task_row === "partial")!
  assert.equal(partial.estimated_cost_usd_median, 3.05)
  assert.deepEqual(partial.estimated_cost_missing, { "토큰 기록 없음": 1 })
  assert.deepEqual(json.find((row) => row.task_row === "all")!.estimated_cost_missing, {})
  const compared = await cli(["--repo", a, "--compare", "--full"])
  assert.match(compared.stdout, /\| 3\.05 \(토큰 기록 없음 1건 제외\) \|/)
})

test("Claude 캐시 읽기와 5분 쓰기 배수를 쓴다", () => {
  const r = record(1, { tokens: { input: 1_000_000, output: 100_000, cache_read: 1_000_000, cache_write: 1_000_000 } })
  r.dispatches[0].effective = opus
  assert.equal(reportRows([r], modelPrices())[0].estimated_cost_usd_median, 11.2)
})

test("깨진 줄과 잘못된 집계 필드를 경고하고 뒤의 정상 줄을 읽으며 원본은 바꾸지 않는다", async () => {
  const malformed = record(3)
  ;(malformed.dispatches[0] as unknown as { opened_pr: string }).opened_pr = "false"
  const a = repo("a", [record(1), { ...record(2), dispatches: null } as unknown as RoutingRecord, malformed], "\n{PRIVATE broken\n")
  const file = join(a, ".orch/state/routing-log.jsonl"),
    original = readFileSync(file, "utf8")
  const result = await cli(["--repo", a, "--json"])
  assert.equal(result.status, 0, result.stderr)
  assert.equal(JSON.parse(result.stdout)[0].samples, 1)
  assert.match(result.stderr, new RegExp("routing-log.jsonl:2:"))
  assert.match(result.stderr, /PR 2: 집계 필드/)
  assert.match(result.stderr, /PR 3: 집계 필드/)
  assert.ok(!result.stderr.includes("PRIVATE"))
  assert.equal(readFileSync(file, "utf8"), original)
})

test("종료일 필터는 UTC 경계를 포함하고 중복 저장소·PR을 중복 집계하지 않는다", async () => {
  const a = repo("a", [record(1, { merged_at: "2026-11-05T23:59:59Z" }), record(2, { outcome: "closed", merged_at: null, closed_at: "2026-11-06T00:00:00Z" })])
  const b = repo("b", [record(2, { outcome: "closed", merged_at: null, closed_at: "2026-11-06T00:00:00Z" })])
  const result = await cli(["--repo", a, "--repo", a, "--repo", b, "--since", "2026-11-06", "--json"])
  assert.equal(result.status, 0, result.stderr)
  assert.equal(JSON.parse(result.stdout)[0].samples, 1)
  for (const since of ["2026-02-30", "yesterday", "2026-13-01"]) assert.equal((await cli(["--repo", a, "--since", since])).status, 2)
})

test("10건부터 표본 적음 표시를 없애며 누락 effective는 요청 모델로 대체하지 않는다", () => {
  const rows = Array.from({ length: 10 }, (_, n) => record(n))
  assert.equal(reportRows(rows, modelPrices())[0].small_sample, false)
  const r = record(1)
  r.dispatches[0].effective = null
  const row = reportRows([r], modelPrices())[0]
  assert.equal(row.model, null)
  assert.equal(row.estimated_cost_usd_median, null)
})

test("없는 폴더와 기록 파일마다 경고하며 빈 JSON을 내고 읽기 실패는 1이다", async () => {
  const missing = resolve(dir, "empty")
  const a = repo("a", [])
  const file = join(a, ".orch/state/routing-log.jsonl")
  rmSync(file)
  const result = await cli(["--repo", missing, "--repo", a, "--json"])
  assert.equal(result.status, 0, result.stderr)
  assert.equal(result.stdout.trim(), "[]")
  assert.deepEqual(result.stderr.trim().split("\n").sort(), [`ROUTING-LOG-WARN ${join(missing, ".orch/state/routing-log.jsonl")}: 기록 없음`, `ROUTING-LOG-WARN ${file}: 기록 없음`].sort())
  mkdirSync(file)
  assert.equal((await cli(["--repo", a])).status, 1)
})

test("Codex 캐시 쓰기는 단가가 - 라 더하지 않고 캐시 읽기 단가가 빈 모델의 비용은 비운다", () => {
  const r = record(1, { tokens: { input: 0, output: 0, cache_read: 0, cache_write: 1_000_000 } })
  assert.equal(reportRows([r], modelPrices())[0].estimated_cost_usd_median, 0)
  r.dispatches[0].effective = { ...sol, model: "future" }
  r.tokens!.cache_read = 1
  assert.equal(reportRows([r], new Map([["future", { input: 1, output: 5, cache_read: undefined, cache_write: null }]]))[0].estimated_cost_usd_median, null)
})

test("PR을 연 뒤 붙은 후속 dispatch는 다시 띄운 PR로 세지 않는다", () => {
  for (const retry_of of [null, "d1"]) {
    const r = record(1)
    const opener = r.dispatches[0]
    r.dispatches = [{ ...opener, dispatch: "follow-up", at: "2026-11-06T01:00:00Z", opened_pr: false, retry_of }, opener]
    const row = reportRows([r], modelPrices())[0]
    assert.equal(row.samples, 1)
    assert.equal(row.first_dispatch_samples, 1)
    assert.equal(row.retried_pr_ratio, 0)
  }
})

test("JSON과 전체 표 출력을 함께 고르면 진입점에서 사용법 오류로 끝낸다", async () => {
  const a = repo("a", [record(1)])
  for (const flags of [
    ["--json", "--full"],
    ["--full", "--json"],
  ]) {
    const result = await cli(["--repo", a, ...flags])
    assert.equal(result.status, 2)
    assert.equal(result.stdout, "")
    assert.match(result.stderr, /--json 과 --full 은 함께 쓸 수 없다/)
  }
})

test("계열 이름 기록은 정식 id 로 합치고 단가표에 없는 옛 세대는 같은 계열 단가로 추정하지 않는다", () => {
  const prices = modelPrices()
  assert.equal(canonicalModel("opus"), "claude-opus-5-5")
  assert.equal(canonicalModel("fable"), "claude-fable-5-2")
  const short = record(1)
  short.dispatches[0].effective = { ...opus, model: "opus" }
  const full = record(2)
  full.dispatches[0].effective = opus
  const rows = reportRows([short, full], prices)
  assert.equal(rows.length, 1)
  assert.equal(rows[0].model, "claude-opus-5-5")
  assert.equal(rows[0].samples, 2)
  assert.notEqual(rows[0].estimated_cost_usd_median, null)
  const old = record(3)
  old.dispatches[0].effective = { ...sol, model: "gpt-6-sol" }
  assert.equal(reportRows([old], prices)[0].estimated_cost_usd_median, null)
})

test("첫 리뷰는 출처마다 따로 세고 되돌림·멈춤 평균을 낸다", () => {
  const a = record(1, {
    first_review: { P0: 0, P1: 1, P2: 0, P3: 0 },
    first_review_source: "codex[bot]",
    returned: 1,
    stopped: 2,
    first_reviews: [
      { source: "codex[bot]", at: "2026-11-06T01:00:00Z", counts: { P0: 0, P1: 1, P2: 0, P3: 0 } },
      { source: "reviewer", at: "2026-11-06T02:00:00Z", counts: { P1: 0, P2: 3, P3: 0, P4: 0, P5: 0 } },
    ],
  })
  const b = record(2, { first_review: { P1: 1, P2: 1 }, returned: 0, stopped: 0 })
  const row = reportRows([a, b], modelPrices())[0]
  assert.deepEqual(Object.keys(row.first_review).sort(), ["codex[bot]", "reviewer", UNKNOWN_SOURCE].sort())
  assert.equal(row.first_review["codex[bot]"].means.P1, 1)
  assert.equal(row.first_review.reviewer.means.P2, 3)
  assert.equal(row.first_review[UNKNOWN_SOURCE].samples, 1)
  assert.equal(row.returned_mean, 0.5)
  assert.equal(row.stopped_mean, 1)
})

test("--compare 는 지침 행과 크기 구간마다 두 모델을 한 줄에 나란히 둔다", async () => {
  const opusRecord = (pr: number, bucket: "small" | "large") => {
    const r = record(pr, { size: { lines: 10, files: 1, modules: 1, bucket } })
    r.dispatches[0].effective = opus
    return r
  }
  const a = repo("a", [record(1, { size: { lines: 10, files: 1, modules: 1, bucket: "small" } }), opusRecord(2, "small"), opusRecord(3, "large"), record(4)])
  const json = await cli(["--repo", a, "--compare", "--json"])
  assert.equal(json.status, 0, json.stderr)
  const groups = JSON.parse(json.stdout)
  assert.deepEqual(
    groups.map((g: { size: string | null; models: unknown[] }) => [g.size, g.models.length]),
    [
      ["small", 2],
      ["large", 1],
      [null, 1],
    ],
  )
  const full = await cli(["--repo", a, "--compare", "--full"])
  assert.equal(full.status, 0, full.stderr)
  const small = full.stdout.split("\n").find((line) => line.includes("| 작음 |"))!
  assert.match(small, /claude claude-opus-5-5 medium \/ codex gpt-6\.1-sol medium/)
  assert.match(small, /\| 1 \/ 1 \|/)
  assert.match(full.stdout, /\| 미기록 \|/)
  const bySize = await cli(["--repo", a, "--by-size", "--full"])
  assert.match(bySize.stdout, /\| 크기 \|/)
  assert.equal((await cli(["--repo", a, "--by-size", "--compare"])).status, 2)
})

test("진입점은 orch routing report 를 routing/routing-report.ts 로 넘긴다", async () => {
  const a = repo("a", [record(1)])
  const done = await throughEntry((start) => orch(["routing", "report", "--repo", a, "--json"], start), dir)
  assert.equal(done.code, 0, done.stderr)
  assert.deepEqual(
    done.started.map((s) => [s.script, s.args]),
    [["routing/routing-report.ts", ["--repo", a, "--json"]]],
  )
})
