// 합친 보드 항목(absorbed 칸)의 보드 맞추기를 실제 board-sync 로 본다. 설계: docs/features/board/board-morning-tidy/design.md 「합칠 때 PR 머지 단계의 연결」
import assert from "node:assert/strict"
import { mkdirSync, writeFileSync } from "node:fs"
import { join } from "node:path"
import { test } from "node:test"
import { load, states, step, sync, run, board, tmp, worker, type Json } from "../../tests/helpers/board-sync-world.ts"

const merged = (rest: Json = {}): Json => ({
  id: "a",
  title: "합친 항목",
  status: "doing",
  pr: 5,
  stages: "merge=2",
  absorbed: ["b"],
  details: [step("1. 문서 확인", false), step("2. PR #5 머지", false), step("3. 옛 제목: 정리 PR #5 머지", false)],
  ...rest,
})
const done = (item: Json) => (item.details as { done: boolean }[]).map((one) => one.done)
async function again(): Promise<Json> {
  writeFileSync(join(tmp, "state.json"), JSON.stringify(states))
  const result = await run(["--board", board, "--repo", tmp])
  assert.equal(result.code, 0, result.stderr)
  return load().a
}

test("합친 항목은 PR 이 머지되면 그 PR 의 단계만 끝나고 앞의 수동 단계는 남는다", async () => {
  states["5"] = "MERGED"
  const { board: after } = await sync([merged()])
  assert.deepEqual(done(after.a), [false, true, true])
  assert.equal(after.a.status, "doing")
  assert.equal(after.a.pr, undefined)
  assert.equal(after.a["merged-pr"], 5)
  assert.deepEqual(await again(), after.a, "다음 동기화가 남은 단계를 건드리지 않는다")
})

test("absorbed 가 없는 같은 항목은 지금처럼 마지막 PR 의 머지로 앞의 수동 단계까지 끝난다", async () => {
  states["5"] = "MERGED"
  const { absorbed: _absorbed, ...plain } = merged({ details: [step("1. 문서 확인", false), step("2. PR #5 머지", false)] })
  const { board: after } = await sync([plain])
  assert.equal(after.a.status, "done")
  assert.deepEqual(done(after.a), [true, true])
})

test("합친 항목은 stages 가 있어도 단계가 모두 끝나면 다음 동기화가 닫는다", async () => {
  states["5"] = "MERGED"
  const { board: after } = await sync([merged({ details: [step("1. 문서 확인", true), step("2. PR #5 머지", false)] })])
  assert.equal(after.a.status, "doing")
  assert.equal((await again()).status, "done")
})

test("absorbed 가 없고 stages 가 있는 항목은 PR 없이 단계가 모두 끝나도 지금처럼 닫지 않는다", async () => {
  const { absorbed: _absorbed, pr: _pr, ...plain } = merged({ details: [step("1. 문서 확인", true), step("2. 머지", true)] })
  const { board: after } = await sync([plain])
  assert.equal(after.a.status, "doing")
})

test("합친 항목의 첫 PR 과 후속 PR 은 어떤 순서로 머지돼도 자기 단계만 끝난다", async () => {
  const both = () =>
    merged({
      pr: "5, 6",
      details: [step("1. 문서 확인", false), step("2. PR #5 머지", false), step("3. PR #6 머지 (w6)", false)],
      workers: [{ worktree: "w6", branch: "feat/w6", role: "follow", status: "done", pr: 6, stages: "merge=3", at: "2026-12-24" }],
    })
  for (const [first, second, middle] of [
    ["5", "6", [false, true, false]],
    ["6", "5", [false, false, true]],
  ] as const) {
    for (const key of Object.keys(states)) delete states[key]
    states[first] = "MERGED"
    states[second] = "OPEN"
    const { board: after } = await sync([both()])
    assert.deepEqual(done(after.a), middle, `${first} 먼저`)
    states[second] = "MERGED"
    const last = await again()
    assert.deepEqual(done(last), [false, true, true], `${first} 다음 ${second}`)
    assert.equal(last.status, "doing")
  }
})

test("stages 가 없는 합친 항목도 마지막 PR 판정 없이 그 PR 을 적은 단계만 끝나고 남은 일 줄이 생기지 않는다", async () => {
  states["5"] = "MERGED"
  // 판정 규칙이 있어도 합친 항목에는 쓰지 않는다
  mkdirSync(join(tmp, ".orch"), { recursive: true })
  writeFileSync(join(tmp, ".orch", "config.json"), JSON.stringify({ finish: { task_pattern: "^\\[(P-[0-9]+)\\]" } }))
  const { stages: _stages, ...plain } = merged()
  const { board: after, result } = await sync([plain])
  assert.deepEqual(done(after.a), [false, true, true])
  assert.doesNotMatch(result.stdout, /마지막 PR 판정/)
})

test("stages 가 없는 합친 항목은 어느 PR 이 먼저 머지돼도 다른 PR 을 pr 칸에 남기고, 둘 다 끝나야 닫힌다", async () => {
  const two = (): Json => ({
    id: "a",
    title: "합친 항목",
    status: "doing",
    absorbed: ["b"],
    pr: "5, 7",
    details: [step("1. PR #5 머지", false)],
    workers: [5, 7].map((pr) => ({ worktree: `w${pr}`, branch: `f${pr}`, role: pr === 5 ? "impl" : "follow", status: "done", pr, at: "2026-12-24" })),
  })
  for (const [first, second] of [
    ["5", "7"],
    ["7", "5"],
  ]) {
    for (const key of Object.keys(states)) delete states[key]
    states[first] = "MERGED"
    states[second] = "OPEN"
    const { board: after } = await sync([two()])
    assert.equal(after.a.status, "doing", `${first} 먼저`)
    assert.equal(String(after.a.pr), second)
    assert.equal(String(after.a["merged-pr"]), first)
    const still = await again()
    assert.deepEqual([still.status, String(still.pr)], ["doing", second])
    states[second] = "MERGED"
    await again()
    assert.equal((await again()).status, "done")
  }
})

test("합친 항목은 단계를 모두 끝냈어도 번호 없는 다음 할 일이 남았으면 닫지 않는다", async () => {
  const { stages: _stages, pr: _pr, ...plain } = merged({ details: [step("1. 문서", true)], next: [step("비용 확인", false)] })
  const { board: after } = await sync([plain])
  assert.equal(after.a.status, "doing")
})

// 합친 기능 항목. 마지막 PR 줄에 #5 가 걸렸다
const rowsItem = (rest: Json = {}): Json => ({
  id: "a",
  title: "합친 기능 항목",
  status: "doing",
  feature: "docs/features/a",
  pr: 5,
  absorbed: ["b"],
  details: [step("1. 기능 technical-design", true)],
  "pr-rows": [{ id: "r1", number: 1, name: "저장", requirements: "REQ1", after: "", prs: [{ repo: "", number: 5 }], status: "열림" }],
  ...rest,
})
const rowStatus = (item: Json) => (item["pr-rows"] as { status: string }[]).map((row) => row.status)

test("합친 기능 항목은 마지막 PR 줄이 머지돼도 할 일이 남으면 닫지 않고, 그 할 일을 끝내면 다음 동기화가 닫는다", async () => {
  states["5"] = "MERGED"
  const { board: after } = await sync([rowsItem({ next: [step("비용 확인", false)] })])
  assert.deepEqual([after.a.status, rowStatus(after.a), after.a["merged-pr"]], ["doing", ["머지됨"], 5])
  assert.equal((await again()).status, "doing")
  writeFileSync(board, JSON.stringify({ items: [{ ...load().a, next: [step("비용 확인", true)] }] }))
  assert.equal((await again()).status, "done")
})

test("합친 기능 항목은 다른 PR 이 열려 있으면 닫지 않고, 그 PR 이 머지 없이 닫히면 닫는다", async () => {
  states["5"] = "MERGED"
  states["6"] = "OPEN"
  const { board: after } = await sync([rowsItem({ pr: "5, 6" })])
  assert.deepEqual([after.a.status, after.a.pr, rowStatus(after.a)], ["doing", 6, ["머지됨"]])
  assert.equal((await again()).status, "doing")
  states["6"] = "CLOSED"
  assert.equal((await again()).status, "done")
})

test("합친 기능 항목에 남은 PR 이 머지 없이 닫힌 것뿐이면 마지막 PR 줄이 머지될 때 바로 닫는다", async () => {
  states["5"] = "MERGED"
  states["6"] = "CLOSED"
  const { board: after } = await sync([rowsItem({ pr: "5, 6" })])
  assert.equal(after.a.status, "done")
})

test("합친 기능 항목은 마지막 PR 줄이 머지될 때 worker 가 작업 중이면 닫지 않고, worker 가 끝나면 닫는다", async () => {
  states["5"] = "MERGED"
  const { board: after } = await sync([rowsItem({ workers: [worker("impl", "w", "d1", { pr: 5, "pr-row": "r1" })] })])
  assert.equal(after.a.status, "doing")
  const ended = await run(["--board", board, "--repo", tmp, "--worker-ends", '{"d1":"done"}'])
  assert.equal(ended.code, 0, ended.stderr)
  assert.equal((await again()).status, "done")
})

test("합친 기능 항목의 마지막 단계를 PR 없는 보고로 끝낼 때 할 일이 남으면 닫지 않고, 그 할 일을 끝내면 닫는다", async () => {
  const item = {
    id: "a",
    title: "합친 기능 항목",
    status: "doing",
    feature: "docs/features/a",
    absorbed: ["b"],
    details: [step("1. 기능 docs-consolidate", false)],
    next: [step("비용 확인", false)],
    workers: [worker("impl", "w", "d1", { "feature-steps": "1", "feature-report": "pending" })],
  }
  const { board: after } = await sync([item], ["--worker-ends", '{"d1":"done"}'])
  assert.deepEqual([after.a.status, done(after.a)], ["doing", [true]])
  assert.equal((await again()).status, "doing")
  writeFileSync(board, JSON.stringify({ items: [{ ...load().a, next: [step("비용 확인", true)] }] }))
  assert.equal((await again()).status, "done")
})

test("머지를 반영한 항목은 doing 으로 바꾸되, 결정을 기다리는 합친 항목은 decide 로 둔다", async () => {
  states["5"] = "MERGED"
  const details = [step("1. PR #5 머지", false), step("2. 문서 확인", false)]
  const { absorbed: _absorbed, ...plain } = merged({ id: "plain", status: "decide", stages: undefined, details })
  const { board: after } = await sync([merged({ id: "decide", status: "decide", stages: undefined, details }), merged({ id: "wait", status: "wait", stages: undefined, details }), plain])
  assert.deepEqual(
    ["decide", "wait", "plain"].map((id) => [after[id].status, after[id]["merged-pr"]]),
    [
      ["decide", 5],
      ["doing", 5],
      ["doing", 5],
    ],
  )
})
