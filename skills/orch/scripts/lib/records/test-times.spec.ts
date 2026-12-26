// lib/records/test-times.ts 의 틱에서 실패가 이어질 때의 기록을 본다. 프로세스를 띄우지 않는다.
//   gh 는 lib/proc.ts 의 withRun 에 준 가짜가 답하고, 저장소 위치를 묻는 git 은 tests/helpers/repo-git.ts 가 답한다.
// 수집, 보드 항목, 알림의 보통 흐름은 scripts/test-times/test-times-loop.spec.ts 가 본다.

import assert from "node:assert/strict"
import { mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { after, beforeEach, test } from "node:test"
import { repoGit } from "../../../tests/helpers/repo-git.ts"
import { BOARD_ITEM_ID, DAY_MS } from "../../core/test-times.ts"
import type { RunResult } from "../proc.ts"
import { withRun } from "../proc.ts"
import { appendRecord, POLL_MS, readNotified, testTimesTick } from "./test-times.ts"

const NOW = Date.parse("2026-12-06T12:00:00Z")
const FAKE_GH = "/fake/bin/gh"
const result = (code: number, stdout: string, stderr = ""): RunResult => ({ code, stdout, stderr, timedOut: false })
const git = repoGit((argv) => result(127, "", `테스트는 프로세스를 띄우지 않는다: ${argv.join(" ")}\n`))
const env = { GH: process.env.GH, ORCH_DIR: process.env.ORCH_DIR, BOARD_LOCK_WAIT_MS: process.env.BOARD_LOCK_WAIT_MS }

let dir: string, repo: string, board: string
let gh: (args: string[]) => RunResult
const dirs: string[] = []
beforeEach(() => {
  dir = realpathSync(mkdtempSync(join(tmpdir(), "test-times-records-")))
  dirs.push(dir)
  repo = join(dir, "repo")
  board = join(dir, "board.json")
  mkdirSync(join(repo, ".git"), { recursive: true })
  mkdirSync(join(repo, ".orch"))
  writeFileSync(join(repo, ".orch", "config.json"), JSON.stringify({ finish: { board }, test_times: { workflow: "ci.yml", format: "junit" } }))
  setBoard([])
  process.env.GH = FAKE_GH
  process.env.ORCH_DIR = join(repo, ".orch")
  // 잠긴 보드를 기다리지 않는다
  process.env.BOARD_LOCK_WAIT_MS = "0"
  gh = (args) => result(args[1] === "list" ? 0 : 1, "[]")
})
after(() => {
  for (const [key, value] of Object.entries(env)) {
    if (value === undefined) delete process.env[key]
    else process.env[key] = value
  }
  for (const one of dirs) rmSync(one, { recursive: true, force: true })
})

const setBoard = (items: unknown[]) => writeFileSync(board, JSON.stringify({ items }))
const inRepo = <T>(work: () => T): T => withRun((argv, opts) => (argv[0] === FAKE_GH ? gh(argv.slice(1)) : git(argv, opts ?? {})), work)
const tick = (now = NOW) => inRepo(() => testTimesTick(repo, () => {}, now, true))
const closedAt = () => inRepo(() => readNotified(repo).closed_at)

const add = (run: string, daysAgo: number, file: string, sec: number) =>
  inRepo(() => appendRecord(repo, { v: 1, source: "ci", run, sha: null, at: new Date(NOW - daysAgo * DAY_MS).toISOString(), totalSec: 100, files: { [file]: sec }, failed: [], machine: null }, NOW))

// 다른 명령이 보드 잠금을 쥔 동안 work 를 부른다
function whileBoardLocked<T>(work: () => T): T {
  writeFileSync(`${board}.lock`, "other-writer")
  try {
    return work()
  } finally {
    rmSync(`${board}.lock`, { force: true })
  }
}

test("오래된 실행의 내려받기가 계속 실패해도 뒤 실행을 모은다", () => {
  const runs = [1, 2, 3, 4, 5].map((id) => ({ databaseId: id, headSha: "a", conclusion: "success", updatedAt: new Date(NOW - (10 - id) * 3600_000).toISOString() }))
  let downloads = 0
  gh = (args) => {
    if (args[1] === "list") return result(0, JSON.stringify(args.includes("push") ? runs : []))
    if (args[1] === "view") return result(0, '{"jobs":[]}')
    downloads++
    if (Number(args[2]) <= 3) return result(1, "", "error downloading unit: HTTP 500")
    const out = join(args[args.indexOf("--dir") + 1], "test-times-unit")
    mkdirSync(out, { recursive: true })
    writeFileSync(join(out, "results.xml"), '<testsuite name="unit" time="2"/>')
    return result(0, "")
  }
  const first = tick()
  assert.deepEqual(first.collected?.recorded.sort(), ["4", "5"])
  assert.match(first.collected?.error ?? "", /HTTP 500/)
  // 실패한 실행은 다음 조회가 다시 받는다
  downloads = 0
  tick(NOW + POLL_MS)
  assert.equal(downloads, 3)
})

test("오래된 실행 여섯 개가 계속 실패해도 최근 실행을 모은다", () => {
  const runs = Array.from({ length: 10 }, (_, i) => ({ databaseId: i + 1, headSha: "a", conclusion: "success", updatedAt: new Date(NOW - (20 - i) * 3600_000).toISOString() }))
  gh = (args) => {
    if (args[1] === "list") return result(0, JSON.stringify(args.includes("push") ? runs : []))
    if (args[1] === "view") return result(0, '{"jobs":[]}')
    if (Number(args[2]) <= 6) return result(1, "", "HTTP 500")
    const out = join(args[args.indexOf("--dir") + 1], "test-times-unit")
    mkdirSync(out, { recursive: true })
    writeFileSync(join(out, "results.xml"), '<testsuite name="unit" time="2"/>')
    return result(0, "")
  }
  const recorded = [0, 1].flatMap((i) => tick(NOW + i * POLL_MS).collected!.recorded)
  assert.deepEqual(recorded.sort(), ["10", "7", "8", "9"])
})

test("내려받기가 모두 실패하면 한 번 조회의 시도 수를 묶는다", () => {
  const runs = Array.from({ length: 10 }, (_, i) => ({ databaseId: i + 1, headSha: "a", conclusion: "success", updatedAt: new Date(NOW - (20 - i) * 3600_000).toISOString() }))
  let downloads = 0
  gh = (args) => {
    if (args[1] === "list") return result(0, JSON.stringify(args.includes("push") ? runs : []))
    if (args[1] === "view") return result(0, '{"jobs":[]}')
    downloads++
    return result(1, "", "HTTP 500")
  }
  tick()
  assert.equal(downloads, 6)
})

test("지운 항목을 다시 만들지 못하면 닫은 시각을 잊지 않는다", () => {
  for (const [i, days] of [9, 8, 7, 6, 5].entries()) add(`old${i}`, days, "removed.spec.ts", 300)
  const stepAt = new Date(NOW - 4 * DAY_MS).toISOString()
  setBoard([{ id: BOARD_ITEM_ID, title: "x", status: "done", stepAt, details: [] }])
  tick()
  assert.equal(closedAt(), stepAt)
  setBoard([])
  for (const [i, days] of [3, 2, 1].entries()) add(`new${i}`, days, "other.spec.ts", 200)
  assert.match(whileBoardLocked(() => tick()).board?.error ?? "", /잠금/)
  assert.equal(closedAt(), stepAt)
  assert.equal(tick().board?.action, "created")
  const item = JSON.parse(readFileSync(board, "utf8")).items[0] as { details: { text: string }[] }
  const lines = item.details.map((line) => line.text).join("\n")
  assert.match(lines, /other\.spec\.ts/)
  assert.doesNotMatch(lines, /removed\.spec\.ts/)
  assert.equal(closedAt(), null)
})

test("닫힌 항목을 다시 열지 못해도 닫은 시각을 적는다", () => {
  const stepAt = new Date(NOW - 4 * DAY_MS).toISOString()
  setBoard([{ id: BOARD_ITEM_ID, title: "x", status: "done", stepAt, details: [] }])
  for (const [i, days] of [3, 2, 1].entries()) add(`new${i}`, days, "other.spec.ts", 200)
  assert.match(whileBoardLocked(() => tick()).board?.error ?? "", /잠금/)
  assert.equal(closedAt(), stepAt)
})
