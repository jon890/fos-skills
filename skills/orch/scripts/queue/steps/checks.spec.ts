// 머지 큐가 CI 체크를 읽고 기다리는 조건을 본다. 체크 판정의 규칙은 core/checks.spec.ts, 큐 전체의 대기 순서는 ../merge-queue.spec.ts 가 본다.
import assert from "node:assert/strict"
import { join } from "node:path"
import { describe, test } from "node:test"
import type { TestContext } from "node:test"
import { portRunner } from "../../../tests/fixtures/merge-queue-run.ts"
import { both, CI, ok, pr, stepsWorld } from "../../../tests/helpers/queue-steps.ts"
import { main as gate } from "../gate.ts"
import { joinFile, writeJoin } from "./join.ts"

test("기준 브랜치를 합쳐 HEAD 가 바뀌면 규칙이 더하는 필수 체크도 새 HEAD 에서 다시 구해 기다린다", async (t) => {
  const w = stepsWorld(t, { queue: { required_rules: [{ when: { label: "full" }, require: "e2e" }] } })
  const later = CI.map((check) => ({ ...check, name: "e2e" }))
  let updated = false
  w.before = (method) => {
    if (updated || w.count("pulls.updateBranch") === 0 || method !== "pulls.view") return
    updated = true
    // 합친 HEAD 에 CI 가 먼저 붙고 e2e 는 한참 뒤에 붙는다
    w.change(1, { labels: [{ name: "full" }], statusCheckRollup: CI, appear: { left: 8, checks: later } })
  }
  const r = await w.run({ 1: pr(1, { labels: [] }), _behind: 1 }, "--required", "CI", "--require-up-to-date", "--missing-timeout", "30", "1")
  assert.deepEqual(w.merged(), ["1 new"], both(r))
})

for (const [what, checks, required, args] of [
  ["체크 대기 한도", [{ name: "CI", status: "IN_PROGRESS" }], "CI", ["--check-timeout", "5"]],
  ["나타나지 않은 필수 체크의 한도", CI, "CI,e2e", ["--missing-timeout", "5"]],
] as const) {
  test(`${what}에 닿으면 공유 캐시의 옛 체크로 멈추지 않고 새로 읽어 정한다`, async (t) => {
    const w = stepsWorld(t)
    const r = await w.run({ 1: pr(1, { statusCheckRollup: checks }) }, "--required", required, ...args, "1")
    assert.match(r.stdout, /^STOP 1 (체크 대기 5분 초과|진행 중인 체크가 없는데 필수 체크가 5분째)/m, both(r))
    // 멈춘 뒤 다른 이유를 모으는 조회는 체크를 읽지 않는다
    const reads = w.calls().filter((line) => line.startsWith("checks.rollup "))
    assert.match(reads.at(-1) ?? "", /"refresh":true/)
  })
}

test("앞지르기에서 체크가 실패한 PR 은 큐에서 빼지 않고 제 차례에 다시 봐, 그 사이 통과했으면 머지한다", async (t) => {
  const w = stepsWorld(t)
  w.before = (method, args) => {
    if (method === "checks.rollup" && args[0] === "1" && w.calls().filter((line) => line.startsWith("checks.rollup 1 ")).length === 4) w.change(1, { statusCheckRollup: CI })
    if (method === "pulls.merge") w.change(2, { statusCheckRollup: CI })
  }
  const waiting = pr(1, { statusCheckRollup: [{ name: "CI", status: "IN_PROGRESS" }] })
  const failing = pr(2, { statusCheckRollup: [{ ...CI[0], conclusion: "FAILURE" }] })
  const r = await w.run({ 1: waiting, 2: failing }, "--required", "CI", "--require-up-to-date", "--up-to-date-when", "overlap", "1", "2")
  assert.match(r.stdout, /2 앞지르지 않는다: 체크가 끝나지 않았거나 실패했다/, both(r))
  assert.deepEqual(w.merged(), ["1 abc", "2 abc"], both(r))
})

test("기다리던 체크를 읽지 못하면 그 뒤 다시 읽히더라도 새 체크가 붙는지 다시 보지 않은 채로 머지하지 않는다", async (t) => {
  const w = stepsWorld(t)
  // 대기가 끝난 뒤 머지 전 조건이 체크를 읽을 때는 다시 읽힌다
  let gate = false
  w.fails = (method, args) => {
    gate ||= method === "pulls.view" && String(args[1]).includes("mergeable")
    return method === "checks.rollup" && !gate
  }
  const r = await w.run({ 1: pr(1) }, "--required", "CI", "1")
  assert.match(r.stdout, /^STOP 1 체크 조회 실패/m, both(r))
  assert.deepEqual(w.merged(), [])
})

test("--missing-timeout 0 이면 before-merge 의 요청으로 합친 HEAD 에 첫 체크가 늦게 붙어도 멈추지 않고 기다린다", async (t) => {
  const w = stepsWorld(t)
  let asked = 0
  w.hook("before-merge", () => ({ code: ++asked === 1 ? 11 : 0 }))
  const r = await w.run({ 1: pr(1, { after_update_left: 5 }), _behind: 1 }, "--missing-timeout", "0", "1")
  assert.deepEqual(w.merged(), ["1 new"], both(r))
})

test("앞질러 볼 뒤 PR 의 목록을 읽지 못하면 앞지르지 않고 차례 PR 의 체크를 기다려 머지한다", async (t) => {
  const w = stepsWorld(t)
  w.fails = (method) => method === "pulls.list"
  w.before = (method) => {
    if (method === "checks.rollup" && w.count("checks.rollup") === 3) w.change(1, { statusCheckRollup: CI })
  }
  const waiting = pr(1, { statusCheckRollup: [{ name: "CI", status: "IN_PROGRESS" }] })
  const r = await w.run({ 1: waiting, 2: pr(2) }, "--required", "CI", "--require-up-to-date", "--up-to-date-when", "overlap", "1", "2")
  assert.deepEqual(w.merged(), ["1 abc", "2 abc"], both(r))
})

test("체크를 기다리는 앞 PR 이 바꾼 파일을 읽지 못하면 겹치는지 알 수 없는 뒤 PR 을 먼저 머지하지 않는다", async (t) => {
  const w = stepsWorld(t)
  w.before = (method) => {
    if (method === "checks.rollup" && w.count("checks.rollup") === 6) w.change(1, { statusCheckRollup: CI })
  }
  w.git = (args) => (args[0] === "diff" && args.includes("front") ? { ...ok, code: 128 } : undefined)
  const waiting = pr(1, { headRefOid: "front", statusCheckRollup: [{ name: "CI", status: "IN_PROGRESS" }] })
  const r = await w.run({ 1: waiting, 2: pr(2) }, "--required", "CI", "--require-up-to-date", "--up-to-date-when", "overlap", "1", "2")
  assert.deepEqual(w.merged(), ["1 front", "2 abc"], both(r))
})

test("체크를 기다리는 차례 PR 이 바꾼 파일을 읽지 못하면, 넘겨받은 PR 도 겹치는지 알 수 없어 먼저 머지하지 않는다", async (t) => {
  const w = stepsWorld(t)
  w.env.ORCH_QUEUE_JOIN_DIR = join(w.dir, "joins")
  writeJoin(joinFile(w.env.ORCH_QUEUE_JOIN_DIR, 2), { pr: 2, item: "2", head: "abc", run: "run_x", last: false, pid: process.pid, at: new Date().toISOString(), status: "pending" })
  w.before = (method) => {
    if (method === "checks.rollup" && w.count("checks.rollup") === 3) w.change(1, { statusCheckRollup: CI })
  }
  w.git = (args) => (args[0] === "diff" && args.includes("front") ? { ...ok, code: 128 } : undefined)
  const waiting = pr(1, { headRefOid: "front", statusCheckRollup: [{ name: "CI", status: "IN_PROGRESS" }] })
  const r = await w.run({ 1: waiting, 2: pr(2) }, "--sweep-arg", "--run", "--sweep-arg", "run_x", "1")
  assert.deepEqual(w.merged(), ["1 front"], both(r))
})

for (const [what, checks] of [
  ["새 체크가 붙어 돌면", [...CI, { name: "e2e", status: "IN_PROGRESS" }]],
  ["필수 체크가 사라졌으면", [{ ...CI[0], name: "lint" }]],
] as const) {
  test(`막 끝난 체크를 잠시 뒤 다시 볼 때 ${what} 머지하지 않고 멈춘다`, async (t) => {
    const w = stepsWorld(t)
    w.before = (method) => {
      if (method === "checks.rollup" && w.count("checks.rollup") <= 1) w.change(1, { statusCheckRollup: checks })
    }
    const now = CI.map((check) => ({ ...check, completedAt: new Date().toISOString() }))
    const r = await w.run({ 1: pr(1, { statusCheckRollup: now }) }, "--required", "CI", "1")
    assert.match(r.stdout, /^STOP 1 새로 붙은 체크가 아직 돈다/m, both(r))
    assert.deepEqual(w.merged(), [])
  })
}

// 단계 없이 취소된 필수 체크는 실행이 시작되기 전에 취소된 것이라 한 번 다시 돌린다
describe("단계 없이 취소된 필수 체크", () => {
  const url = (job: number) => `https://git.example.com/owner/repo/actions/runs/20/job/${job}`
  const cancelled = { ...CI[0], conclusion: "CANCELLED", detailsUrl: url(201) }
  const world = (t: TestContext, checks: object[], over: object = {}) => {
    const w = stepsWorld(t)
    const given = {
      1: pr(1, { statusCheckRollup: checks, after_rerun: CI }),
      _runs: { 20: { status: "completed", run_attempt: 1 } },
      _jobs: { 201: { steps: [] }, 202: { steps: [] } },
      ...over,
    }
    return { w, run: (...args: string[]) => w.run(given, ...args, "1") }
  }

  test("허용한 실패가 섞여 있어도 다시 돌려 통과하면 머지한다", async (t) => {
    const { w, run } = world(t, [cancelled, { ...CI[0], name: "lint", conclusion: "FAILURE" }])
    const r = await run("--required", "CI", "--allow-fail", "lint")
    assert.deepEqual([w.count("checks.rerunFailed"), w.merged()], [1, ["1 abc"]], both(r))
  })

  test("이미 다시 도는 중이면 또 돌리지 않고 결과를 기다린다", async (t) => {
    const { w, run } = world(t, [cancelled], { _runs: { 20: { status: "in_progress", run_attempt: 2 } } })
    w.before = (method) => {
      if (method === "checks.rollup" && w.count("checks.rollup") === 4) w.change(1, { statusCheckRollup: CI })
    }
    const r = await run("--required", "CI")
    assert.deepEqual([w.count("checks.rerunFailed"), w.merged()], [0, ["1 abc"]], both(r))
  })

  const failed = { ...cancelled, name: "test", conclusion: "FAILURE", detailsUrl: url(202) }
  for (const [what, checks, over] of [
    ["코드 실패가 섞여 있으면", [cancelled, failed], {}],
    ["필수가 아닌 체크도 취소됐으면", [cancelled, { ...cancelled, name: "extra", detailsUrl: url(202) }], {}],
    ["Actions 실행이 아니면", [{ ...cancelled, detailsUrl: "https://ci.example.com/1" }], {}],
    ["실행을 읽지 못하면", [cancelled], { _runs: {} }],
    ["job 을 읽지 못하면", [cancelled], { _jobs: {} }],
    ["단계를 돌다 취소됐으면", [cancelled], { _jobs: { 201: { steps: [{ name: "build" }] } } }],
  ] as const) {
    test(`${what} 다시 돌리지 않고 실패로 멈춘다`, async (t) => {
      const { w, run } = world(t, [...checks], over)
      const r = await run("--required", "CI,test")
      assert.match(r.stdout, /^STOP 1 실패한 체크/m, both(r))
      assert.deepEqual([w.count("checks.rerunFailed"), w.merged()], [0, []])
    })
  }

  test("다시 돌리는 요청이 거절되면 결과를 기다리지 않고 실패로 멈춘다", async (t) => {
    const { w, run } = world(t, [cancelled])
    w.fails = (method) => method === "checks.rerunFailed"
    const r = await run("--required", "CI")
    assert.match(r.stdout, /^STOP 1 실패한 체크/m, both(r))
    assert.equal(w.count("checks.rerunFailed"), 1)
  })

  test("머지 전 검사 --wait 에서도 통과한 체크를 다시 보는 사이 나타나면 한 번 다시 돌린다", async (t) => {
    const w = stepsWorld(t)
    w.before = (method) => {
      if (method === "checks.rollup" && w.count("checks.rollup") <= 1) w.change(1, { statusCheckRollup: [cancelled] })
    }
    const now = CI.map((check) => ({ ...check, completedAt: new Date().toISOString() }))
    const given = { 1: pr(1, { statusCheckRollup: now }), _runs: { 20: { status: "completed", run_attempt: 1 } }, _jobs: { 201: { steps: [] } } }
    const r = await w.within(given, () => gate(["--repo", w.dir, "--threads-cmd", "echo 0", "--required", "CI", "--wait", "1"], portRunner(false)))
    assert.equal(w.count("checks.rerunFailed"), 1, both(r))
    assert.match(r.stdout, /^GATE-PENDING/m, both(r))
  })
})
