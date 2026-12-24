// 설계 머지부터 마지막 PR 머지까지를 임시 보드 파일 하나에서 이어서 본다(docs/features/board/board-feature-pr-rows 의 REQ10).
// 보드 명령, 차례 알림 판정(lib/advance/step-ready.ts, core/step-ready.ts), 화면에 그릴 줄(extensions/work-board/hooks/register.js)을 실제 코드로 부른다
import assert from "node:assert/strict"
import { mkdirSync } from "node:fs"
import { join } from "node:path"
import { test } from "../../../tests/helpers/repo-path-test.ts"
import type { TestContext } from "node:test"
import { tempDir } from "../../../../../modules/testkit/temp.ts"
import { item, run, write } from "../../../../../extensions/work-board/tests/board-run.ts"
import { itemProgress, prRowLines } from "../../../../../extensions/work-board/hooks/register.js"
import { readyNotices, type ReadyNotice } from "../../core/step-ready.ts"
import { boardReadySteps } from "./step-ready.ts"
import { featureAdvance } from "../board/feature-advance.ts"
import { applyOp, stepsOf } from "../../../../../modules/work-board/ops.ts"

const TABLE = JSON.stringify([
  { number: 1, name: "저장", requirements: ["REQ1"], predecessors: [] },
  { number: 2, name: "화면", requirements: ["REQ2"], predecessors: [1] },
  { number: 3, name: "알림", requirements: ["REQ3"], predecessors: [1, 2] },
])

function setup(t: TestContext) {
  const saved = { ...process.env },
    repo = tempDir("pr-rows-flow-", t)
  t.after(() => {
    for (const key of Object.keys(process.env)) if (!(key in saved)) delete process.env[key]
    Object.assign(process.env, saved)
  })
  mkdirSync(join(repo, ".orch"), { recursive: true })
  mkdirSync(join(repo, ".orch"), { recursive: true })
  process.env.ORCH_DIR = join(repo, ".orch")
  process.env.HOME = repo
  process.env.GIT_CEILING_DIRECTORIES = repo
  const file = join(repo, ".orch/board.json")
  write(file, {
    id: "a",
    status: "doing",
    feature: "docs/features/a",
    "feature-repo": "/repo",
    pr: 77,
    workers: [{ worktree: "d", role: "impl", pr: 77, "feature-steps": "2", status: "done" }],
    details: [
      { text: "1. 기능 spec", done: true },
      { text: "2. 기능 technical-design", done: false },
    ],
  })
  const ok = (args: string[]) => {
    const done = run(file, args)
    assert.equal(done.code, 0, done.stderr)
    return done.stdout
  }
  // 루프의 차례 알림 한 틱. 전송에 성공한 알림만 기록에 남긴다
  let records: Record<string, ReadyNotice> = {}
  const tick = (sendOk = true) => {
    const result = readyNotices(records, boardReadySteps(repo, { paths: new Set<string>(), dispatches: new Set<string>() }, new Map(), []), Date.now(), null)
    records = { ...result.records, ...(sendOk ? Object.fromEntries(result.fire.map((one) => [one.key, one.notice])) : {}) }
    return result.fire.map((one) => `${one.kind} ${one.id} ${one.notice.step}`)
  }
  const lines = () => prRowLines(item(file, "a")).map((line: { text: string }) => line.text)
  const launch = (worktree: string, row: string, pr: string) => {
    ok(["worker-add", "a", "impl", "--worktree", worktree, "--branch", `b-${worktree}`, "--dispatch", `d-${worktree}`, "--feature-stage", `기능 implementation ${row}/3`, "--pr-row", row])
    ok(["worker-link", "a", "--worktree", worktree, "--pr", pr, "--repo", "/repo"])
  }
  return { file, ok, tick, lines, launch }
}

test("세 PR 로 나눈 기능은 설계 머지에서 줄 셋이 생기고, 머지마다 다음 줄의 차례를 알리며, 둘이 머지되면 한 줄로 묶이고 마지막 머지에서 끝난다", (t) => {
  const c = setup(t)
  const rev = JSON.parse(c.ok(["view", "a"])).rev
  const design = ["feature-advance", "a", "--pr", "77", "--done", "2", "--status", "doing", "--pr-rows", TABLE, "--design", "c1"]
  c.ok([...design, "--if-rev", rev])
  assert.deepEqual(c.lines(), ["PR1 저장 · 계획 전", "PR2 화면 · 차례 전 · 기다림: PR1 머지", "PR3 알림 · 차례 전 · 기다림: PR1, PR2 머지"])
  // 같은 설계 머지를 다른 경로가 다시 반영해도 한 번만 저장된다
  assert.equal(c.ok([...design, "--if-rev", rev]), "")
  assert.equal(c.ok(["pr-rows-apply", "a", "--pr-rows", TABLE, "--design", "c1"]), "")
  assert.equal((item(c.file, "a")["pr-rows"] as unknown[]).length, 3)

  // 설계 머지 직후 PR1 의 차례를 알린다. 전송에 실패한 알림은 다음 틱에 다시 나가고, 성공한 뒤에는 나가지 않는다
  assert.deepEqual(c.tick(false), ["STEP-READY a PR1 저장"])
  assert.deepEqual(c.tick(), ["STEP-READY a PR1 저장"])
  assert.deepEqual(c.tick(), [])

  c.launch("w1", "1", "101")
  assert.deepEqual(c.lines()[0], "PR1 저장 #101 · 작업 중")
  c.ok(["pr-row", "a", "1", "--progress", "토큰 저장 구현 끝"])
  c.ok(["pr-row-sync", "a", "--facts", JSON.stringify({ r1: { open: { status: "리뷰 대기" } } })])
  assert.deepEqual(c.lines()[0], "PR1 저장 #101 · 토큰 저장 구현 끝 (리뷰 대기)")
  assert.deepEqual(c.tick(), [])

  // PR1 머지: PR1 이 머지됨이 되고 PR2 의 차례를 알린다. 앞 PR 이 둘인 PR3 은 아직이다
  c.ok(["pr-row-merge", "a", "--pr", "101", "--repo", "/repo"])
  assert.deepEqual(c.lines(), ["PR1 저장 #101 · 머지됨", "PR2 화면 · 계획 전", "PR3 알림 · 차례 전 · 기다림: PR2 머지"])
  assert.deepEqual(c.tick(), ["STEP-READY a PR2 화면"])
  assert.equal(itemProgress(item(c.file, "a")), "3/5")

  // PR2 머지: 머지된 두 줄이 한 줄로 묶이고 PR3 의 차례를 알린다
  c.launch("w2", "2", "102")
  c.ok(["pr-row-merge", "a", "--pr", "102", "--repo", "/repo"])
  assert.deepEqual(c.lines(), ["머지됨: PR1 #101, PR2 #102", "PR3 알림 · 계획 전"])
  assert.deepEqual(c.tick(), ["STEP-READY a PR3 알림"])
  assert.equal(item(c.file, "a").status, "doing")
  assert.equal(itemProgress(item(c.file, "a")), "4/5")

  // 마지막 PR 머지: 항목이 끝나고 더 알릴 차례가 없다
  c.launch("w3", "3", "103")
  c.ok(["pr-row-merge", "a", "--pr", "103", "--repo", "/repo"])
  assert.equal(item(c.file, "a").status, "done")
  assert.deepEqual(c.lines(), ["머지됨: PR1 #101, PR2 #102, PR3 #103"])
  assert.deepEqual(c.tick(), [])
})

test("PR 나눔이 바뀌면 열린 PR 이 걸린 빠진 줄을 남겨 알리고, 배정이 풀린 worker 를 다시 배정하라고 알린다", (t) => {
  const c = setup(t)
  c.ok(["feature-advance", "a", "--pr", "77", "--done", "2", "--status", "doing", "--pr-rows", TABLE, "--design", "c1", "--if-rev", JSON.parse(c.ok(["view", "a"])).rev])
  c.launch("w1", "1", "101")
  // PR 을 아직 열지 않은 worker 가 화면 줄에 배정돼 있다
  c.ok(["worker-add", "a", "impl", "--worktree", "w2", "--branch", "b-w2", "--dispatch", "d-w2", "--feature-stage", "기능 implementation 2/3", "--pr-row", "2"])
  c.tick()
  // 새 설계가 저장과 화면 줄을 빼고 보관과 목록 줄을 넣는다. 알림은 이름으로 맞춰 남는다
  const next = JSON.stringify([
    { number: 1, name: "보관", requirements: ["REQ1"], predecessors: [] },
    { number: 2, name: "목록", requirements: ["REQ2"], predecessors: [1] },
    { number: 3, name: "알림", requirements: ["REQ3"], predecessors: [2] },
  ])
  c.ok(["pr-rows-apply", "a", "--pr-rows", next, "--design", "c2"])
  assert.deepEqual(c.lines(), ["PR1 보관 · 계획 전", "PR2 목록 · 차례 전 · 기다림: PR1 머지", "PR3 알림 · 차례 전 · 기다림: PR2 머지", "저장 #101 · 작업 중"])
  const fired = c.tick()
  assert.equal(fired[0], "STEP-READY a PR1 보관")
  assert.match(fired[1], /^BOARD-PR-ROW-KEPT a 저장 #101: /)
  // 열린 PR 이 걸린 줄의 worker 는 그 줄에 남고, PR 없이 사라진 줄의 worker 만 배정이 풀린다
  assert.match(fired[2], /^BOARD-PR-ROW-UNASSIGNED a w2: /)
  assert.equal(fired.length, 3)
  // 코디네이터가 다시 배정하면 배정 알림 대상에서 빠진다
  c.ok(["pr-row", "a", "2", "--assign", "w2", "--repo", "/repo"])
  assert.deepEqual(c.tick(), [])
})

test("마지막 PR 줄 머지의 반영 계획은 끝나지 않은 기능 verify, docs-consolidate 가 남으면 끝으로 보지 않아, PR 마무리가 요청 완료와 지시서 정리를 하지 않는다", (t) => {
  const repo = tempDir("pr-rows-final-", t)
  const row = { id: "r1", number: 1, name: "저장", requirements: [], after: [], status: "작업 중", prs: [{ repo: "", number: 101 }] }
  const steps = [
    { number: 1, done: true, text: "1. 기능 spec" },
    { number: 2, done: true, text: "2. 기능 technical-design" },
    { number: 3, done: false, text: "3. 기능 verify" },
  ]
  const item = { id: "a", status: "doing", feature: "docs/features/a", "feature-repo": repo, details: steps.map((one) => ({ text: one.text, done: one.done })), "pr-rows": [row] }
  const pending = featureAdvance(repo, item, steps, "101")
  assert.ok(pending && !("problem" in pending))
  assert.deepEqual([pending.rows, pending.status, pending.lastStage], ["merge", "doing", false])
  // 남은 단계가 끝났으면 마지막 PR 머지가 항목을 끝낸다
  const finished = featureAdvance(
    repo,
    { ...item, details: steps.map((one) => ({ text: one.text, done: true })) },
    steps.map((one) => ({ ...one, done: true })),
    "101",
  )
  assert.ok(finished && !("problem" in finished))
  assert.deepEqual([finished.status, finished.lastStage], ["done", true])
})

test("PR 나눔 표보다 먼저 연 첫 PR 이 머지되면 구현 단계 번호의 빈 줄에 PR 을 걸고 머지로 적어, 뒤 줄의 기다림이 풀린다", (t) => {
  // 재현: arch-config-zone 의 PR1 #1109. 계획 단계 worker 가 표 적용 전에 띄워져 worker 줄이 PR 줄 대신 구현 단계 줄(4)을 맡았다.
  // 표가 적용되면 그 줄은 PR 줄에 가려 단계 목록에 없어 단계 반영이 stage-count 로 건너뛰고, 줄에도 PR 이 없어 줄 머지도 못 했다
  const repo = tempDir("pr-rows-first-", t)
  const row = (id: string, number: number, after: string[]) => ({ id, number, name: `줄${number}`, requirements: [], after, status: "계획 전", prs: [] })
  const item = {
    id: "a",
    status: "doing",
    feature: "docs/features/a",
    "feature-repo": repo,
    pr: "1109",
    "merged-pr": "1100, 1106",
    workers: [{ role: "follow", worktree: "pr1", branch: "feat/a-pr1", pr: 1109, status: "done", "feature-steps": "4" }],
    details: [
      { text: "1. 기능 spec", done: true },
      { text: "2. 기능 technical-design", done: true },
      { text: "3. 기능 plan: PR 나눔 계획(PR1 worker 안에서)", done: true },
      { text: "4. 기능 implementation 1/2: PR1 틀", done: false },
    ],
    "pr-rows": [row("r1", 1, []), row("r2", 2, ["r1"])],
  }
  const board = { items: [item] }
  const steps = stepsOf(item as never).steps
  assert.deepEqual(
    steps.map((step) => step.number),
    [1, 2, 3],
    "구현 단계 줄 4 는 PR 줄에 가려 단계 목록에 없다",
  )
  const plan = featureAdvance(repo, item, steps, "1109")
  assert.ok(plan && !("problem" in plan), '고치기 전에는 null 이라 마무리가 "기능 단계를 확인하지 못했다" 로 실패했다')
  assert.deepEqual([plan.rows, plan.status, plan.op], ["merge", "doing", { kind: "pr-row-merge", id: "a", pr: "1109", repo, row: 1 }])
  const applied = applyOp(plan.op, board as never)
  assert.ok(applied.ok && applied.changed, JSON.stringify(applied))
  const [r1, r2] = item["pr-rows"] as { status: string; prs: unknown[] }[]
  assert.deepEqual([r1.status, r1.prs], ["머지됨", [{ repo, number: 1109, merged: true }]])
  assert.equal(r2.status, "계획 전", "앞 줄이 머지돼 PR2 의 차례가 된다")
  assert.equal(item["merged-pr"], "1100, 1106, 1109")
  assert.equal((item as Record<string, unknown>).pr, undefined)
})

test("표보다 먼저 띄운 구현 worker 의 PR 은 차수와 브랜치에 근거가 없으면 1번 줄에 걸지 않고 알린다", (t) => {
  const repo = tempDir("pr-rows-unpicked-", t)
  const row = (number: number) => ({ id: `r${number}`, number, name: `줄${number}`, requirements: [], after: [], status: "계획 전", prs: [] })
  const make = (stage: string, branch: string, rows: number[]) => ({
    id: "a",
    status: "doing",
    feature: "docs/features/a",
    "feature-repo": repo,
    pr: "1109",
    workers: [{ role: "follow", worktree: "w", branch, pr: 1109, status: "done", "feature-steps": "2" }],
    details: [
      { text: "1. 기능 technical-design", done: true },
      { text: `2. 기능 ${stage}`, done: false },
    ],
    "pr-rows": rows.map(row),
  })
  const plan = (item: ReturnType<typeof make>) => featureAdvance(repo, item, stepsOf(item as never).steps, "1109")
  const rowOf = (got: ReturnType<typeof plan>) => (got && !("problem" in got) ? (got.op as { row?: number }).row : got)
  // 차수를 생략한 지시서를 표보다 먼저 띄우면 단계 글이 `implementation 1/1` 로 적힌다. 줄이 둘 이상이면 그 1 도 채운 값이다
  for (const stage of ["implementation", "implementation 1/1"]) {
    const got = plan(make(stage, "feat/a", [1, 2]))
    assert.ok(got && "problem" in got, `${stage}: ${JSON.stringify(got)}`)
    assert.match(got.problem, /^pr-row-unpicked: .*PR #1109 .*orch board pr-row a <번호> --move 1109 --merged/)
    assert.equal(rowOf(plan(make(stage, "feat/a-pr2", [1, 2]))), 2, "브랜치의 -prN 은 근거다")
    assert.equal(rowOf(plan(make(stage, "feat/a", [1]))), 1, "줄이 하나뿐이면 그 줄이다")
  }
  assert.equal(rowOf(plan(make("implementation 2/2", "feat/a", [1, 2]))), 2)
})

test("구현 단계 PR 을 걸 줄에 이미 다른 PR 이 있으면 어느 PR 이 맞는지 모르므로 걸지 않는다", (t) => {
  const repo = tempDir("pr-rows-taken-", t)
  const item = {
    id: "a",
    status: "doing",
    feature: "docs/features/a",
    "feature-repo": repo,
    pr: "1109",
    workers: [{ role: "follow", worktree: "pr1", branch: "feat/a", pr: 1109, status: "done", "feature-steps": "2" }],
    details: [
      { text: "1. 기능 technical-design", done: true },
      { text: "2. 기능 implementation 1/2: PR1 틀", done: false },
    ],
    "pr-rows": [{ id: "r1", number: 1, name: "틀", requirements: [], after: [], status: "작업 중", prs: [{ repo, number: 1200 }] }],
  }
  assert.equal(featureAdvance(repo, item, stepsOf(item as never).steps, "1109"), null)
  // 단계 글에 차수가 없으면 파서의 기본값 1 대신 브랜치의 -prN 으로 줄을 고른다
  const bare = {
    ...item,
    workers: [{ ...item.workers[0], branch: "feat/a-pr2" }],
    details: [item.details[0], { text: "2. 기능 implementation", done: false }],
    "pr-rows": [...item["pr-rows"], { id: "r2", number: 2, name: "화면", requirements: [], after: [], status: "계획 전", prs: [] }],
  }
  const plan = featureAdvance(repo, bare, stepsOf(bare as never).steps, "1109")
  assert.ok(plan && !("problem" in plan))
  assert.equal((plan.op as { row?: number }).row, 2)
  // 보드 동작도 줄이 차 있으면 거절한다
  const refused = applyOp({ kind: "pr-row-merge", id: "a", pr: "1109", repo, row: 1 }, { items: [item] } as never)
  assert.ok(!refused.ok && /빈 PR 줄 1/.test(refused.refusal.message), JSON.stringify(refused))
})
