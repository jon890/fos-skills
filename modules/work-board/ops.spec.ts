// 보드 동작(ops.ts)이 worker 줄과 업무 칸, PR 줄 안내를 저장하는 규칙과 항목, 단계, PR 줄의 상태를 바꾸거나 거절하는 조건을 임시 보드 파일로 본다
import assert from "node:assert/strict"
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { afterEach, beforeEach, test } from "node:test"
import { featureMergePlan } from "../../skills/orch/scripts/core/feature-stages.ts"
import { prRowsRev } from "./item.ts"
import { itemFingerprint, leftWork, type BoardOp } from "./ops.ts"
import { readBoard, transact } from "./store.ts"

type Json = Record<string, unknown>
let dir: string
let file: string
beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), "board-ops-"))
  file = join(dir, "board.json")
})
afterEach(() => rmSync(dir, { recursive: true, force: true }))

const seed = (item: Json): void => writeFileSync(file, JSON.stringify({ items: [{ id: "a", status: "doing", details: ["1. 구현"], ...item }] }))

const run = (op: BoardOp) => {
  const got = transact(file, () => [op])
  assert.equal(got.ok, true, JSON.stringify(got))
  return got
}

const saved = (): Json => JSON.parse(readFileSync(file, "utf8")).items[0]

const worker = (worktree: string, dispatch: string, at: string, rest: Json = {}): Json => ({
  role: "impl",
  dispatch,
  worktree,
  branch: `feat/${worktree}`,
  pr: null,
  status: "working",
  at,
  endedAt: null,
  ...rest,
})

test("끊긴 줄을 같은 dispatch 로 되살려도 대표 칸은 더 늦게 맡긴 작업 중 줄에 남는다", () => {
  const old = worker("old", "d1", "2026-12-01T09:00:00+09:00", { status: "lost", endedAt: "2026-12-01T10:00:00+09:00" })
  const revive: BoardOp = { kind: "worker-add", id: "a", role: "impl", fields: { worktree: "old" }, dispatch: "d1" }
  seed({ worktree: "new", branch: "feat/new", workers: [old, worker("new", "d2", "2026-12-02T09:00:00+09:00")] })
  run(revive)
  assert.equal(saved().worktree, "new")
  assert.equal(saved().branch, "feat/new")
  assert.equal((saved().workers as Json[])[0].status, "working")
  // 더 늦은 줄이 끝났거나 리뷰 줄이면 되살린 줄이 대표다
  for (const rest of [{ status: "done" }, { role: "review" }]) {
    seed({ worktree: "new", branch: "feat/new", workers: [old, worker("new", "d2", "2026-12-02T09:00:00+09:00", rest)] })
    run(revive)
    assert.equal(saved().worktree, "old")
    assert.equal(saved().branch, "feat/old")
  }
})

test("옛 대표를 worker 줄로 옮길 때 항목의 PR 이 하나일 때만 그 번호를 줄에 적는다", () => {
  for (const [pr, expected] of [
    ["7, 8", null],
    [7, 7],
    ["#7", 7],
    [undefined, null],
  ] as const) {
    seed({ worktree: "old", branch: "feat/old", pr })
    run({ kind: "worker-add", id: "a", role: "follow", fields: { worktree: "new" }, keepCurrent: "impl" })
    assert.equal((saved().workers as Json[])[0].pr, expected, String(pr))
    if (pr !== undefined) assert.equal(saved().pr, pr)
  }
})

test("기능 지시서로 띄워도 업무 번호와 주소는 둘 다 비었을 때만 함께 채운다", () => {
  const launch: BoardOp = {
    kind: "worker-add",
    id: "a",
    role: "impl",
    fields: { worktree: "w", task: "https://x/new", "task-ref": "NEW/2" },
    featureStages: ["기능 spec"],
  }
  for (const [before, task, ref] of [
    [{ task: "https://x/old" }, "https://x/old", undefined],
    [{ "task-ref": "OLD/1" }, undefined, "OLD/1"],
    [{}, "https://x/new", "NEW/2"],
  ] as const) {
    seed({ details: [], ...before })
    run(launch)
    assert.equal(saved().task, task)
    assert.equal(saved()["task-ref"], ref)
  }
})

test("이미 머지된 PR 줄의 진행을 일반 줄에 적으면 거절될 진행 문구 명령을 권하지 않는다", () => {
  const row = (merged: boolean): Json => ({
    id: "r1",
    number: 1,
    name: "저장",
    requirements: [],
    after: [],
    status: merged ? "머지됨" : "리뷰 대기",
    prs: [{ repo: "", number: 5, ...(merged ? { merged: true } : {}) }],
  })
  const warned = (merged: boolean): string[] => {
    seed({ "pr-rows": [row(merged)] })
    const got = run({ kind: "step-add", id: "a", text: "PR1 리뷰 반영" })
    return got.ok ? got.warnings.filter((one) => one.kind === "hand-line").map((one) => one.message) : []
  }
  assert.match(warned(false).join(), /orch board pr-row a 1 --progress/)
  assert.equal(warned(true).length, 1)
  assert.doesNotMatch(warned(true).join(), /--progress/)
})

test("항목에 남은 일은 작업 중인 구현과 후속 worker 만 세고 리뷰와 검증은 세지 않는다", () => {
  const left = (role: string) =>
    leftWork({ id: "a", title: "항목", status: "doing", details: [{ text: "1. 구현", done: true }], workers: [{ role, worktree: "w", dispatch: "d1", status: "working" }] } as never)
  assert.deepEqual(["impl", "follow", "review", "verify"].map(left), ["worker 가 작업 중이다", "worker 가 작업 중이다", null, null])
})

// 거절된 동작은 거절 종류를 돌려주고, 보드 파일을 한 글자도 바꾸지 않았는지 함께 본다
const refused = (op: BoardOp, now?: Date): string => {
  const before = readFileSync(file, "utf8")
  const got = transact(file, () => [op], now ? { now: () => now } : {})
  assert.equal(got.ok, false, JSON.stringify(op))
  assert.equal(readFileSync(file, "utf8"), before)
  return got.ok ? "" : got.refusal.kind
}

const line = (text: string, done = false): Json => ({ text, done })

const prRow = (number: number, prs: Json[] = [], rest: Json = {}): Json => ({
  id: `r${number}`,
  number,
  name: `줄 ${number}`,
  requirements: [],
  after: [],
  status: "계획 전",
  prs: prs.map((pr) => ({ repo: "", ...pr })),
  ...rest,
})

const rows = (): Json[] => saved()["pr-rows"] as Json[]
// 줄마다 걸린 PR. 머지는 m 을 붙인다
const rowPrs = (): string[] => rows().map((row) => (row.prs as Json[]).map((pr) => `${pr.number}${pr.merged ? "m" : ""}`).join(" "))

// === 게시 거절 마무리(docs/features/board/board-approval-decline/design.md 「코디네이터의 마무리」) ===
const closedAt = "2026-12-16T00:00:00.000Z"
const declineNow = new Date("2026-12-16T01:00:00Z")

// 지금 보드의 항목을 확인한 코디네이터가 보내는 마무리
const decline = (rest: Partial<Extract<BoardOp, { kind: "approval-decline" }>> = {}): BoardOp => ({
  kind: "approval-decline",
  id: "a",
  approvalId: "post",
  version: 3,
  closedAt,
  itemFingerprint: itemFingerprint(readBoard(file).items[0]),
  step: null,
  stepText: null,
  closeItem: false,
  retainMs: 7 * 86_400_000,
  ...rest,
})

const declineOk = (op: BoardOp): void => assert.equal(transact(file, () => [op], { now: () => declineNow }).ok, true, JSON.stringify(op))

test("게시를 거절해 요청을 닫을 때 단계, PR, 워크트리, 작업 중 worker 가 하나라도 남았으면 닫지 않는다", () => {
  const closing = () => decline({ closeItem: true })
  const empty = { status: "wait", details: [] }
  const ended = { worktree: "w", role: "impl", status: "done" }
  for (const [name, left] of [
    ["끝나지 않은 단계", { progress: "1/1", details: ["1. 내용 공유"] }],
    ["덜 찬 진행률", { progress: "1/3" }],
    ["머지하지 않은 PR", { pr: 5 }],
    ["머지하지 않은 PR 줄", { progress: "1/1", "pr-rows": [prRow(1, [{ number: 5 }])] }],
    ["worker 줄에 없는 워크트리", { worktree: "w2", workers: [ended] }],
    ["작업 중 worker", { workers: [{ ...ended, status: "working" }] }],
  ] as const) {
    seed({ ...empty, ...left })
    assert.equal(refused(closing(), declineNow), "condition", name)
  }
  seed({ status: "wait", details: [line("1. 정리", true)], worktree: "w", workers: [ended], "pr-rows": [prRow(1, [{ number: 5, merged: true }])] })
  declineOk(closing())
  assert.equal(saved().status, "done")
})

test("게시 단계를 거절로 끝내도 결정 필요 항목의 마지막 할 일일 때만 항목을 함께 닫는다", () => {
  const post = "2. 댓글 등록"
  for (const [item, status] of [
    [{ status: "decide", details: [line("1. 초안", true), post] }, "done"],
    [{ status: "decide", details: [post, "비용을 정한다"] }, "decide"],
    [{ status: "decide", details: [post], next: ["답변 기다리기"] }, "decide"],
    [{ status: "wait", details: [line("1. 초안", true), post] }, "wait"],
  ] as const) {
    seed(item)
    declineOk(decline({ step: 2, stepText: post }))
    assert.equal(saved().status, status, JSON.stringify(item))
    assert.equal((saved().details as Json[]).find((one) => one.text === post)?.done, true)
  }
})

test("머지, 배포, 확인처럼 저절로 끝나는 단계는 게시 거절로 끝내지 않는다", () => {
  const check = (step: number): Json => ({ step, run: "curl x", expect: "ok", pr: "5" })
  for (const [text, rest] of [
    ["1. 댓글 등록 (#5 merge)", {}],
    ["1. [deploy] 댓글 등록", {}],
    ["1. [wait: 기획 답변] 댓글 등록", {}],
    ["1. 댓글 등록", { stages: "merge=1" }],
    ["1. 댓글 등록", { checks: [check(1)] }],
    ["1. 기능 verify", { "pr-rows": [prRow(1, [{ number: 5 }])] }],
  ] as const) {
    seed({ status: "wait", details: [text], ...rest })
    assert.equal(refused(decline({ step: 1, stepText: text }), declineNow), "condition", text)
  }
  // 다른 단계에 붙은 확인은 막지 않는다
  seed({ status: "wait", details: ["1. 댓글 등록", "2. 배포 확인"], checks: [check(2)] })
  declineOk(decline({ step: 1, stepText: "1. 댓글 등록" }))
})

test("기능 단계는 PR 줄이 있든 없든 게시 거절로 끝내지 않는다", () => {
  const merged = { "pr-rows": [prRow(1, [{ number: 5, merged: true }])] }
  const open = { "pr-rows": [prRow(1, [{ number: 5 }])] }
  for (const stage of ["1. 기능 spec", "1. 기능 implementation 1/2: 저장", "1. [ask] 기능 verify"]) {
    for (const rest of [{}, open, merged]) {
      seed({ status: "wait", details: [stage, "2. 공유"], ...rest })
      assert.equal(refused(decline({ step: 1, stepText: stage }), declineNow), "condition", JSON.stringify([stage, rest]))
    }
  }
  // 남은 줄이 기능 단계 하나뿐인 결정 필요 항목도 함께 닫지 않는다
  seed({ status: "decide", details: ["1. 기능 spec"] })
  assert.equal(refused(decline({ step: 1, stepText: "1. 기능 spec" }), declineNow), "condition")
})

test("거절을 확인한 뒤 항목이나 단계가 바뀌었거나 이미 끝났으면 마무리하지 않는다", () => {
  const post = "1. 댓글 등록"
  seed({ status: "wait", details: [post] })
  const old = decline({ step: 1, stepText: post })
  seed({ status: "wait", details: [post], owner: "다른 담당" })
  assert.equal(refused(old, declineNow), "stale")
  assert.equal(refused(decline({ step: 1, stepText: "1. 메일 보내기" }), declineNow), "stale")
  assert.equal(refused(decline({ step: 1, stepText: post, closedAt: "모름" }), declineNow), "condition")
  seed({ status: "wait", details: [line(post, true), "2. 공유"] })
  assert.equal(refused(decline({ step: 1, stepText: post }), declineNow), "stale")
  seed({ status: "done", details: [] })
  assert.equal(refused(decline({ closeItem: true }), declineNow), "condition")
})

test("다른 카드나 같은 카드의 옛 버전을 거절한 표지는 새 거절의 마무리를 막지 않는다", () => {
  const marks = [
    { id: "post", version: 2, closedAt },
    { id: "other", version: 3, closedAt },
  ]
  seed({ status: "wait", details: ["1. 댓글 등록"], "approval-decline-handled": marks })
  declineOk(decline({ step: 1, stepText: "1. 댓글 등록" }))
  assert.equal((saved().details as Json[])[0].done, true)
  assert.equal((saved()["approval-decline-handled"] as Json[]).length, 3)
})

// === 항목과 단계 ===
test("없는 항목을 고치는 동작은 새 항목을 만들지 않고 no-item 으로 거절한다", () => {
  seed({})
  const ops: BoardOp[] = [
    { ...decline(), id: "b" } as BoardOp,
    { kind: "undo", id: "b" },
    { kind: "step-check", id: "b", number: 1, clear: true },
    { kind: "feature-advance", id: "b", status: "doing", done: "1", guard: {} },
    { kind: "pr-rows-apply", id: "b", prRows: [], design: "c1" },
    { kind: "pr-row-merge", id: "b", pr: "5" },
    { kind: "pr-row-sync", id: "b", facts: {} },
    { kind: "pr-row", id: "b", number: 1 },
    { kind: "worker-set", id: "b", worktree: "w", pr: "5" },
    { kind: "worker-link", id: "b", worktree: "w", pr: "5" },
    // 제목이나 기능 단계 가운데 하나만 준 띄우기도 항목을 만들지 않는다
    { kind: "worker-add", id: "b", role: "impl", fields: { worktree: "w", title: "새 항목" } },
    { kind: "worker-add", id: "b", role: "impl", fields: { worktree: "w" }, featureStages: ["기능 spec"] },
    { kind: "del", id: "b", ifHandoff: "h1" },
  ]
  for (const op of ops) assert.equal(refused(op, declineNow), "no-item", op.kind)
})

test("항목 하나를 지우면 그 항목만 지워지고 나머지는 남는다", () => {
  for (const op of [
    { kind: "del", id: "a" },
    { kind: "del", id: "a", exact: true },
    { kind: "del", id: "a", ifHandoff: "h1" },
    { kind: "del-done", id: "a" },
  ] as BoardOp[]) {
    writeFileSync(
      file,
      JSON.stringify({
        items: [
          { id: "a", status: "done", handoff: "h1" },
          { id: "b", status: "done" },
          { id: "c", status: "wait" },
        ],
      }),
    )
    run(op)
    assert.deepEqual(
      readBoard(file).items.map((item) => item.id),
      ["b", "c"],
      JSON.stringify(op),
    )
  }
})

test("합친 항목은 단계가 모두 끝났어도 번호 없는 다음 할 일이 있으면 남은 일이 있다", () => {
  const left = (next: Json[]) => leftWork({ id: "a", status: "doing", next } as never)
  assert.equal(left([line("1. 구현", true), line("비용 확인")]), "번호 단계 밖의 다음 할 일이 있다")
  assert.equal(left([line("1. 구현", true), line("비용 확인", true)]), null)
})

test("항목에 남은 PR 은 아직 반영하지 않은 것만 남은 일로 센다", () => {
  const left = (item: Json) => leftWork({ id: "a", status: "doing", details: [line("1. 구현", true)], ...item } as never)
  assert.equal(left({ pr: 5, "merged-pr": 5 }), null)
  assert.equal(left({ pr: "5, 6", "merged-pr": 5 }), "반영하지 않은 PR 이 있다")
})

test("한 단계에 확인을 붙이거나 떼도 다른 단계의 확인은 남는다", () => {
  const check = (step: number): Json => ({ step, run: `curl ${step}`, expect: "ok", pr: "5" })
  const steps = () => (saved().checks as Json[]).map((one) => one.step)
  seed({ details: ["1. 배포 확인", "2. 화면 확인", "3. 알림 확인"], checks: [check(1), check(3)] })
  run({ kind: "step-check", id: "a", number: 2, run: "curl 2", expect: "ok", pr: "5" })
  assert.deepEqual(steps(), [1, 2, 3])
  run({ kind: "step-check", id: "a", number: 1, clear: true })
  assert.deepEqual(steps(), [2, 3])
})

test("끝난 단계를 지우면 worker 의 할 일 짝에서 그 단계를 빼고 남은 단계의 새 번호로 바꾼다", () => {
  seed({ details: [line("1. 조사", true), "2. 구현"], workers: [worker("w1", "d1", closedAt, { "todo-steps": "1=1,2=2" }), worker("w2", "d2", closedAt, { "todo-steps": "1=1" })] })
  run({ kind: "clear-done", id: "a" })
  assert.deepEqual(
    (saved().workers as Json[]).map((one) => one["todo-steps"]),
    ["2=1", undefined],
  )
})

test("묶음으로 끝난 단계를 지울 때 뺀 항목은 그대로 두고, 지울 단계가 있던 항목만 건너뛰었다고 알린다", () => {
  const steps = (first: boolean, second: boolean) => ({ status: "doing", details: [line("1. 구현", first), line("2. 배포", second)] })
  const items = [
    { id: "a", ...steps(true, false) },
    { id: "지울 단계 있음", ...steps(true, false) },
    { id: "지울 단계 없음", ...steps(false, false) },
    { id: "모두 끝남", ...steps(true, true) },
    { id: "완료", ...steps(true, false), status: "done" },
  ]
  writeFileSync(file, JSON.stringify({ items }))
  const got = run({ kind: "clear-done", all: true, except: [...items.slice(1).map((item) => item.id), "없는 항목"] })
  const { skipped } = got.outcomes[0].value as { skipped: Json[] }
  assert.deepEqual(
    skipped.map((one) => one.id),
    ["지울 단계 있음"],
  )
  assert.deepEqual(
    readBoard(file).items.map((item) => (item.details as Json[]).length),
    [1, 2, 2, 2, 2],
  )
})

// === 자동 반영 기록과 되돌리기 ===
test("반영이 바꾼 값을 같은 반영이 다시 돌려놓으면 되돌릴 기록이 남지 않는다", () => {
  const auto = { kind: "link", pr: "10", extend: false }
  seed({ pr: 5 })
  run({ kind: "set", id: "a", fields: { pr: "5, 10" }, auto })
  run({ kind: "set", id: "a", fields: { pr: "5" }, auto })
  assert.equal("auto-undo" in saved(), false)
})

test("PR 연결을 되돌리면 그 PR 을 기억해 같은 PR 을 다시 저절로 잇지 않는다", () => {
  const link: BoardOp = { kind: "set", id: "a", fields: { pr: "5, 10" }, auto: { kind: "link", pr: "10", extend: false } }
  seed({ pr: 5 })
  run(link)
  run({ kind: "undo", id: "a" })
  assert.deepEqual([saved().pr, saved()["auto-undone"]], [5, ["10"]])
  assert.equal(refused(link), "invalid")
})

test("다음 틱의 상태 맞추기는 다른 PR 의 기록과 사람이 다시 고친 기록에 더하지 않는다", () => {
  const merge = (pr: string, extend: boolean) => ({ kind: "merge", pr, extend })
  const sync = (pr: string): BoardOp => ({ kind: "set", id: "a", status: "done", auto: merge(pr, true) })
  const record = () => {
    const { pr, after } = saved()["auto-undo"] as { pr: string; after: { fields: Json } }
    return [pr, after.fields.status]
  }
  const reflect = () => {
    seed({ pr: 10 })
    run({ kind: "set", id: "a", fields: { pr: "", "merged-pr": "10" }, auto: merge("10", false) })
  }
  reflect()
  run(sync("20"))
  assert.deepEqual(record(), ["10", undefined])
  reflect()
  run({ kind: "set", id: "a", fields: { pr: "30" } })
  run(sync("10"))
  assert.deepEqual(record(), ["10", undefined])
  reflect()
  run(sync("10"))
  assert.deepEqual(record(), ["10", "done"])
})

test("번호 없는 줄만 바꾼 반영도 되돌리면 그 줄이 돌아오고 다른 칸의 번호 줄은 두 번 적히지 않는다", () => {
  const auto = { kind: "merge", pr: "10", extend: false }
  const next = [line("남은 일: PR #10"), line("2. 다음 묶음")]
  seed({ next })
  run({ kind: "set", id: "a", next: ["2. 다음 묶음"], auto })
  run({ kind: "undo", id: "a" })
  assert.deepEqual(saved().next, next)
})

test("설계 표를 다시 적용한 반영을 되돌리면 줄의 순서, 이름, 옛 번호가 반영 전으로 돌아간다", () => {
  const before = [prRow(1), prRow(2, [{ number: 6 }]), prRow(3, [{ number: 7 }], { number: null, was: 3 })]
  const table = [prRow(2), prRow(3), prRow(1)].map((row, at) => ({ number: at + 1, name: row.name, requirements: ["REQ1"], predecessors: [] }))
  const core = (list: Json[]) => list.map(({ id, number, name, requirements, was, prs }) => ({ id, number, name, requirements, was, prs }))
  seed({ "pr-rows": before })
  run({ kind: "pr-rows-apply", id: "a", prRows: table, design: "c2", auto: { kind: "merge", pr: "10", extend: false } })
  assert.deepEqual(
    rows().map((row) => [row.id, row.number, row.was]),
    [
      ["r2", 1, undefined],
      ["r3", 2, undefined],
      ["r1", 3, undefined],
    ],
  )
  run({ kind: "undo", id: "a" })
  assert.deepEqual(core(rows()), core(JSON.parse(JSON.stringify(before))))
  assert.equal(
    rows().some((row) => row.was === null),
    false,
  )
})

// === 기능 단계와 PR 줄 ===
test("완료 보고는 그 보고를 보낸 worker 가 끝났을 때만 그 worker 의 단계에 반영한다", () => {
  const reporter = (n: number, rest: Json = {}) => worker(`w${n}`, `d${n}`, closedAt, { status: "done", "feature-report": "pending", ...rest })
  const advance = (report: string, final = false): BoardOp => ({ kind: "feature-advance", id: "a", status: "doing", done: "1", report, final, guard: {} })
  const seedReports = () => seed({ details: ["1. 기능 spec", "2. 기능 plan"], workers: [reporter(1), reporter(2), reporter(3, { status: "working" }), reporter(4, { "feature-report": undefined })] })
  const reports = () => (saved().workers as Json[]).map((one) => one["feature-report"])
  seedReports()
  for (const report of ["d3", "d4", "d9"]) assert.equal(refused(advance(report)), "invalid", report)
  run(advance("d2"))
  assert.deepEqual(reports(), ["pending", "done", "pending", undefined])
  assert.equal(saved()["feature-final-report"], undefined)
  // 이미 반영한 보고는 다시 와도 아무것도 바꾸지 않는다
  assert.equal(run(advance("d2", true)).saved, false)
  seedReports()
  run(advance("d2", true))
  assert.equal(saved()["feature-final-report"], "d2")
})

test("PR 줄을 읽은 뒤 바뀌지 않았으면 단계 완료를 반영하고, 바뀌었으면 거절한다", () => {
  const advance = (prRev: string): BoardOp => ({ kind: "feature-advance", id: "a", status: "doing", done: "1", guard: { prRev } })
  seed({ details: ["1. 기능 technical-design"], "pr-rows": [prRow(1)] })
  const rev = prRowsRev(readBoard(file).items[0])
  run({ kind: "pr-row", id: "a", number: 1, progress: "검토 중" })
  assert.equal(refused(advance(rev)), "stale")
  run(advance(prRowsRev(readBoard(file).items[0])))
  assert.deepEqual(saved().details, [line("1. 기능 technical-design", true)])
})

test("PR 줄이 있는 항목에는 구현 이후 단계 줄만 더하지 않고 그 앞 단계의 다음 할 일은 더한다", () => {
  for (const [add, added] of [
    ["[auto] 기능 implementation 1/1 (앞 사건: #5 merge)", []],
    ["[auto] 기능 plan (앞 사건: #5 merge)", ["2. [auto] 기능 plan (앞 사건: #5 merge)"]],
  ] as const) {
    seed({ details: ["1. 기능 technical-design"], "pr-rows": [prRow(1)] })
    run({ kind: "feature-advance", id: "a", status: "doing", done: "1", add, guard: {} })
    assert.deepEqual(
      (saved().details as Json[]).slice(1).map((one) => one.text),
      added,
    )
  }
})

test("결정 필요 항목에 설계 표를 적용해도 고를 안을 적은 진행 글은 남는다", () => {
  const table = [{ number: 1, name: "줄 1", requirements: [], predecessors: [] }]
  const progress = (status: string) => {
    seed({ status, progress: "1/3" })
    run({ kind: "pr-rows-apply", id: "a", prRows: table, design: "c1" })
    return saved().progress
  }
  assert.deepEqual([progress("decide"), progress("doing")], ["1/3", undefined])
})

test("기능 이름과 저장소를 함께 주고 아직 이은 기능이 없을 때만 항목에 기능을 잇는다", () => {
  const add = (fields: Json): BoardOp => ({ kind: "worker-add", id: "a", role: "impl", fields: { worktree: "w", ...fields }, featureStages: ["기능 spec"] })
  const advance = (rest: Json): BoardOp => ({ kind: "feature-advance", id: "a", status: "doing", done: "1", guard: {}, ...rest })
  const linked = (op: BoardOp) => {
    seed({ details: ["1. 기능 spec"] })
    run(op)
    return [saved().feature, saved()["feature-repo"]]
  }
  for (const op of [add({ feature: "f" }), add({ "feature-repo": "r" }), advance({ feature: "f" }), advance({ featureRepo: "r" })])
    assert.deepEqual(linked(op), [undefined, undefined], JSON.stringify(op))
  for (const op of [add({ feature: "f", "feature-repo": "r" }), advance({ feature: "f", featureRepo: "r" })]) assert.deepEqual(linked(op), ["f", "r"], JSON.stringify(op))
  // 이미 이은 기능은 단계 완료를 반영하며 바꾸지 않는다
  seed({ details: ["1. 기능 spec"], feature: "old", "feature-repo": "r" })
  run(advance({ feature: "f", featureRepo: "r2" }))
  assert.deepEqual([saved().feature, saved()["feature-repo"]], ["old", "r"])
})

test("줄에 PR 을 이으며 머지를 적을 때 같은 줄의 다른 열린 PR 은 머지로 적지 않는다", () => {
  const apply = (links: unknown): BoardOp => ({ kind: "pr-rows-apply", id: "a", prRows: [], design: "c1", links })
  const item = { "pr-rows-design": "c1", "pr-rows": [prRow(1, [{ number: 4 }]), prRow(2)] }
  seed(item)
  run(apply([{ number: 1, pr: 5, merged: true }]))
  assert.deepEqual(rowPrs(), ["4 5m", ""])
  // 틀린 목록은 앞의 맞는 항목까지 하나도 적지 않는다
  seed(item)
  const good = { number: 1, pr: 5, merged: false }
  for (const bad of [null, "5", { ...good, number: 0 }, { ...good, number: 1.5 }, { ...good, pr: 0 }, { ...good, pr: 5.5 }, { ...good, merged: "false" }]) {
    assert.equal(refused(apply([good, bad])), "invalid", JSON.stringify(bad))
  }
  assert.equal(refused(apply(good)), "invalid")
  // 마지막으로 남은 줄의 PR 을 머지로 이으면 항목이 끝난다
  seed({ ...item, details: [], "pr-rows": [prRow(1, [{ number: 4, merged: true }]), prRow(2)] })
  run(apply([{ number: 2, pr: 5, merged: true }]))
  assert.equal(saved().status, "done")
})

test("머지를 적을 줄 번호를 함께 받아도 이미 걸린 PR 은 걸린 줄에 적고, 걸리지 않은 PR 은 있는 빈 줄에만 건다", () => {
  const merge = (pr: string, row: number): BoardOp => ({ kind: "pr-row-merge", id: "a", pr, row })
  seed({ "pr-rows": [prRow(1, [{ number: 5 }]), prRow(2)] })
  assert.equal(refused(merge("6", 9)), "invalid")
  assert.equal(refused(merge("6", 1)), "invalid")
  run(merge("5", 1))
  run(merge("6", 2))
  assert.deepEqual(rowPrs(), ["5m", "6m"])
})

test("표에서 빠진 줄은 머지된 PR 이 없을 때만 치우고 그 줄의 worker 배정만 푼다", () => {
  const dropped = (prs: Json[]) => prRow(3, prs, { number: null, was: 3 })
  const drop: BoardOp = { kind: "pr-row", id: "a", rowId: "r3", drop: true }
  seed({ "pr-rows": [prRow(1), dropped([{ number: 5, merged: true }, { number: 6 }])] })
  assert.equal(refused(drop), "invalid")
  seed({ "pr-rows": [prRow(1), dropped([{ number: 6 }])], workers: [worker("w1", "d1", closedAt, { "pr-row": "r1" }), worker("w3", "d3", closedAt, { "pr-row": "r3" })] })
  run(drop)
  assert.deepEqual(
    rows().map((row) => row.id),
    ["r1"],
  )
  assert.deepEqual(
    (saved().workers as Json[]).map((one) => [one["pr-row"], one["pr-row-lost"]]),
    [
      ["r1", undefined],
      [undefined, true],
    ],
  )
})

test("PR 을 다른 줄로 옮기면 그 PR 로 그 줄에 배정된 worker 만 따라 옮긴다", () => {
  const assigned = (name: string, rowId: string | undefined, pr: number) => worker(name, name, closedAt, { pr, ...(rowId ? { "pr-row": rowId } : {}) })
  seed({
    "pr-rows": [prRow(1, [{ number: 5 }]), prRow(2, [{ number: 6 }]), prRow(3)],
    workers: [assigned("맡은 worker", "r1", 5), assigned("같은 줄의 다른 PR", "r1", 7), assigned("다른 줄에서 같은 PR", "r2", 5), assigned("배정 없는 리뷰", undefined, 5)],
  })
  run({ kind: "pr-row", id: "a", number: 3, move: "5" })
  assert.deepEqual(rowPrs(), ["", "6", "5"])
  assert.deepEqual(
    (saved().workers as Json[]).map((one) => one["pr-row"]),
    ["r3", "r1", "r2", undefined],
  )
})

test("조회 결과에 없는 칸은 앞 상태를 지키고, 모르는 상태나 이유 없는 빈 상태는 거절한다", () => {
  const sync = (facts: unknown): BoardOp => ({ kind: "pr-row-sync", id: "a", facts })
  seed({ "pr-rows": [prRow(1, [{ number: 5 }])], workers: [worker("w1", "d1", closedAt, { "pr-row": "r1" })] })
  run(sync({ r1: { open: { status: "리뷰 대기" }, decision: true } }))
  assert.equal(rows()[0].status, "사용자 결정 대기")
  run(sync({ r1: { open: { status: "", wait: "닫힌 PR 확인" } } }))
  assert.deepEqual([rows()[0].status, rows()[0].decision, rows()[0].open], ["사용자 결정 대기", true, { status: "", wait: "닫힌 PR 확인" }])
  for (const open of [{ status: "" }, { status: "", wait: " " }, { status: "머지됨", wait: "이유" }]) assert.equal(refused(sync({ r1: { open } })), "invalid", JSON.stringify(open))
  for (const facts of [null, "null", 3]) assert.equal(refused(sync(facts)), "invalid")
})

// === worker 줄 ===
test("worker 줄에 이미 적힌 PR 도 항목이나 배정된 PR 줄에 빠져 있으면 다시 이을 때 채운다", () => {
  const link: BoardOp = { kind: "worker-link", id: "a", worktree: "w", pr: "5" }
  for (const [pr, prs] of [
    [undefined, [{ number: 5 }]],
    [5, []],
  ] as const) {
    seed({ pr, workers: [worker("w", "d1", closedAt, { pr: 5, "pr-row": "r1" })], "pr-rows": [prRow(1, [...prs])] })
    run(link)
    assert.deepEqual([saved().pr, rowPrs()], [5, ["5"]])
  }
  assert.equal(rows()[0].status, "작업 중")
  assert.equal(run(link).saved, false)
})

test("대표 worker 가 끝나면 남은 작업 중 worker 의 워크트리와 브랜치가 대표가 된다", () => {
  const end: BoardOp = { kind: "worker-end", id: "a", result: "done", dispatch: "d2" }
  for (const [rest, branch] of [
    [{}, "feat/w1"],
    [{ branch: null }, undefined],
  ] as const) {
    const review = worker("r", "d3", "2026-12-03T09:00:00+09:00", { role: "review" })
    seed({ worktree: "w2", branch: "feat/w2", workers: [worker("w1", "d1", "2026-12-01T09:00:00+09:00", rest), worker("w2", "d2", "2026-12-02T09:00:00+09:00"), review] })
    run(end)
    assert.deepEqual([saved().worktree, saved().branch], ["w1", branch])
  }
})

test("이미 끝난 worker 줄에 다시 온 끝남 보고는 결과와 끝난 시각을 바꾸지 않는다", () => {
  const lost = worker("w", "d1", closedAt, { status: "lost", endedAt: closedAt })
  seed({ workers: [lost] })
  assert.equal(run({ kind: "worker-end", id: "a", result: "done", dispatch: "d1" }).saved, false)
  assert.deepEqual(saved().workers, [lost])
})

test("끊긴 줄을 되살릴 때 더 일찍 맡긴 작업 중 줄이 있으면 되살린 줄이 대표가 된다", () => {
  const lost = worker("late", "d2", "2026-12-02T09:00:00+09:00", { status: "lost" })
  seed({ worktree: "early", branch: "feat/early", workers: [worker("early", "d1", "2026-12-01T09:00:00+09:00"), lost] })
  run({ kind: "worker-add", id: "a", role: "impl", fields: { worktree: "late" }, dispatch: "d2" })
  assert.deepEqual([saved().worktree, saved().branch], ["late", "feat/late"])
})

test("같은 워크트리의 worker 에게 새 브랜치나 보고를 마친 뒤의 다음 단계를 맡기면 앞 작업의 PR 을 지우고 맡긴 단계의 번호를 적는다", () => {
  const launch = (branch: string, stage: string): BoardOp => ({
    kind: "worker-add",
    id: "a",
    role: "impl",
    fields: { worktree: "w", branch },
    dispatch: "d2",
    featureStages: [stage],
    featureReport: true,
  })
  const steps = () => (saved().workers as Json[]).map((one) => [one.pr, one["feature-steps"], one["feature-report"]])
  seed({ details: ["1. 기능 implementation 1/1"], workers: [worker("w", "d1", closedAt, { pr: 7, "feature-steps": "1", status: "done" })] })
  run(launch("feat/new", "기능 implementation 1/1"))
  assert.deepEqual(steps(), [[null, "1", "pending"]])
  seed({ details: [line("1. 기능 spec", true)], workers: [worker("w", "d1", closedAt, { "feature-steps": "1", "feature-report": "done", status: "done" })] })
  run(launch("feat/w", "기능 technical-design"))
  assert.deepEqual(steps(), [[null, "2", "pending"]])
  assert.deepEqual(saved().details, [line("1. 기능 spec", true), line("2. 기능 technical-design")])
})

test("이미 끝난 [ask] 단계 줄은 새 worker 가 이어받지 않고 새 단계 줄을 만든다", () => {
  seed({ details: [line("1. [ask] 기능 plan", true)] })
  run({ kind: "worker-add", id: "a", role: "impl", fields: { worktree: "w" }, featureStages: ["기능 plan"] })
  assert.deepEqual(saved().details, [line("1. [ask] 기능 plan", true), line("2. 기능 plan")])
  assert.equal((saved().workers as Json[])[0]["feature-steps"], "2")
})

test("구현 PR 수만 다른 다음 단계를 새 worker 가 맡아도 같은 단계의 열린 줄은 하나만 남는다", () => {
  const verify = "2. [auto] 기능 verify (앞 사건: #6 merge)"
  seed({ details: ["1. [auto] 기능 implementation 2/2 (앞 사건: #5 merge)", verify] })
  run({ kind: "worker-add", id: "a", role: "impl", fields: { worktree: "w" }, featureStages: ["기능 implementation 2/3"] })
  // 줄의 자리와 번호는 보지 않는다
  const [stage, ...others] = (saved().details as Json[]).filter((one) => one.text !== verify)
  assert.match(String(stage.text), /^\d+\. 기능 implementation 2\//)
  assert.deepEqual([others.length, stage.done, (saved().details as Json[]).length], [0, false, 2])
  assert.equal((saved().workers as Json[])[0]["feature-steps"], String(parseInt(String(stage.text), 10)))
})

test("구현 PR 수만 다른 다음 단계 줄은 번호와 자리를 지킨 채 이어받고 글만 맡은 단계로 바뀐다", () => {
  const verify = "2. [auto] 기능 verify (앞 사건: #6 merge)"
  for (const [waiting, stage, taken] of [
    ["1. [auto] 기능 implementation 2/2 (앞 사건: #5 merge)", "기능 implementation 2/3", "1. 기능 implementation 2/3 (앞 사건: #5 merge)"],
    ["1. [ask] 기능 implementation 1/2", "기능 implementation 1/3", "1. 기능 implementation 1/3"],
  ]) {
    seed({ details: [waiting, verify] })
    run({ kind: "worker-add", id: "a", role: "impl", fields: { worktree: "w" }, featureStages: [stage] })
    assert.deepEqual(saved().details, [line(taken), line(verify)])
    assert.equal((saved().workers as Json[])[0]["feature-steps"], "1")
  }
})

test("구현 순번이 다른 다음 단계 줄은 이어받지 않고 그대로 둔다", () => {
  const waiting = "1. [auto] 기능 implementation 1/3 (앞 사건: #5 merge)"
  seed({ details: [waiting] })
  run({ kind: "worker-add", id: "a", role: "impl", fields: { worktree: "w" }, featureStages: ["기능 implementation 2/3"] })
  assert.deepEqual(saved().details, [line(waiting), line("2. 기능 implementation 2/3")])
  assert.equal((saved().workers as Json[])[0]["feature-steps"], "2")
})

test("PR 줄을 고를 근거가 없는 worker 는 새 브랜치거나 지금 배정된 줄이 있을 때만 앞 작업의 PR 을 지운다", () => {
  const launch = (branch: string): BoardOp => ({ kind: "worker-add", id: "a", role: "impl", fields: { worktree: "w", branch }, featureStages: ["기능 implementation"] })
  for (const [name, branch, rest, expected] of [
    ["새 브랜치", "feat/new", { pr: 8 }, [null, undefined, undefined]],
    ["머지된 줄에 배정돼 있던 worker", "feat/w", { pr: 5, "pr-row": "r1" }, [null, undefined, undefined]],
    ["배정이 풀렸다고 표시된 worker", "feat/w", { pr: 8, "pr-row-lost": true }, [8, undefined, true]],
  ] as const) {
    seed({ "merged-pr": 5, "pr-rows": [prRow(1, [{ number: 5, merged: true }]), prRow(2)], workers: [worker("w", "d1", closedAt, rest)] })
    run(launch(branch))
    const [one] = saved().workers as Json[]
    assert.deepEqual([one.pr, one["pr-row"], one["pr-row-lost"]], expected, name)
    assert.deepEqual(rowPrs(), ["5m", ""], name)
  }
})

// === 통째로 바꾸기, 사본, 진행률 ===
test("다음 할 일을 통째로 바꾸는 저장도 앞 보드의 사본을 남긴다", () => {
  seed({ next: ["비용 확인"] })
  const before = readFileSync(file, "utf8")
  run({ kind: "set", id: "a", fields: { owner: "담당" } })
  assert.equal(existsSync(`${file}.bak`), false)
  writeFileSync(file, before)
  run({ kind: "set", id: "a", next: ["일정 확인"] })
  assert.deepEqual(JSON.parse(readFileSync(`${file}.bak`, "utf8")), JSON.parse(before))
})

test("아침 정리를 되돌릴 때 그 사이 새 워크트리가 적힌 항목은 덮지 않고, 비워진 워크트리만 같은 항목으로 본다", () => {
  const copy = { id: "a", status: "doing", worktree: "w", details: [line("1. 구현")] }
  const back: BoardOp = { kind: "swap", from: [copy], to: [{ item: { ...copy, status: "wait" } }], loose: true }
  seed({ worktree: "w2" })
  assert.equal(refused(back), "stale")
  seed({ worktree: undefined })
  run(back)
  assert.deepEqual([saved().status, saved().worktree], ["wait", "w"])
  // 사본의 항목이 보드에서 사라졌으면 예외가 아니라 거절이다
  assert.equal(refused({ kind: "swap", from: [{ id: "b" }], to: [] }), "no-item")
})

test("지운 항목 여럿을 한 번에 되돌리면 받은 순서와 상관없이 원래 자리로 돌아간다", () => {
  const item = (id: string) => ({ id, status: "wait" })
  writeFileSync(file, JSON.stringify({ items: [item("b"), item("d")] }))
  run({
    kind: "swap",
    from: [],
    to: [
      { item: item("c"), at: 2 },
      { item: item("a"), at: 0 },
    ],
  })
  assert.deepEqual(
    readBoard(file).items.map((one) => one.id),
    ["a", "b", "c", "d"],
  )
})

test("줄을 바꾸지 않은 저장은 단계 수보다 작은 진행률도 지우지 않는다", () => {
  seed({ details: ["1. 조사", "2. 구현", "3. 배포"], progress: "1/2" })
  run({ kind: "set", id: "a", fields: { owner: "담당" } })
  assert.equal(saved().progress, "1/2")
})

// === 게시 거절로 닫기 ===
test("게시 거절로 요청을 닫을 때 대표 워크트리의 worker 줄이 있고 모두 끝났으면 닫고, 줄이 없는 워크트리는 막는다", () => {
  const closing = () => decline({ closeItem: true })
  const ended = (worktree: string) => ({ worktree, role: "impl", status: "done" })
  seed({ status: "wait", details: [line("1. 정리", true)], worktree: "w2", workers: [ended("w1"), ended("w2")] })
  declineOk(closing())
  assert.equal(saved().status, "done")
  // worker 줄이 하나도 없는 옛 항목의 워크트리도 끝났는지 모른다
  seed({ status: "wait", details: [line("1. 정리", true)], worktree: "w", workers: [] })
  assert.equal(refused(closing(), declineNow), "condition")
  // 손으로 적은 진행률이 다 찼어도 열린 단계가 하나라도 있으면 닫지 않는다
  seed({ status: "wait", details: [line("1. 정리", true), "2. 공유"], progress: "2/2" })
  assert.equal(refused(closing(), declineNow), "condition")
})

// === 되돌리기의 범위 ===
const mergeAuto = { kind: "merge", pr: "10", extend: false }

test("머지 반영 뒤 같은 PR 의 배포 확인이 통과한 것을 되돌리면 확인이 끝낸 단계만 다시 열리고 머지는 남는다", () => {
  seed({ pr: 10, details: ["1. 머지", "2. 배포 확인"] })
  run({ kind: "set", id: "a", fields: { pr: "", "merged-pr": "10" }, auto: mergeAuto })
  run({ kind: "step", id: "a", number: 1, auto: mergeAuto })
  run({ kind: "step", id: "a", number: 2, auto: { kind: "check", pr: "10", extend: false } })
  run({ kind: "undo", id: "a" })
  assert.deepEqual([saved().pr, saved()["merged-pr"], saved().details], [undefined, 10, [line("1. 머지", true), line("2. 배포 확인")]])
})

test("상태 맞추기는 처음 반영한 때부터 한 시간까지만 기록에 더하고, 그 사이 더해도 시간을 늘리지 않는다", () => {
  const at = (minutes: number) => ({ now: () => new Date(Date.UTC(2026, 11, 1, 0, minutes)) })
  const sync = (fields: Json): BoardOp => ({ kind: "set", id: "a", fields, auto: { ...mergeAuto, extend: true } })
  const recorded = () => Object.keys((saved()["auto-undo"] as { after: { fields: Json } }).after.fields).sort()
  seed({ pr: 10, worktree: "w", feature: "f" })
  assert.equal(transact(file, () => [{ kind: "set", id: "a", fields: { pr: "", "merged-pr": "10" }, auto: mergeAuto }], at(0)).ok, true)
  assert.equal(transact(file, () => [sync({ worktree: "" })], at(40)).ok, true)
  assert.deepEqual(recorded(), ["merged-pr", "pr", "worktree"])
  assert.equal(transact(file, () => [sync({ feature: "" })], at(80)).ok, true)
  assert.deepEqual(recorded(), ["merged-pr", "pr", "worktree"])
})

test("같은 반영이 바꿨다가 돌려놓은 상태를 사람이 뒤에 바꿨으면 되돌려도 사람이 바꾼 상태가 남는다", () => {
  const extend = { ...mergeAuto, extend: true }
  seed({ pr: 10 })
  run({ kind: "set", id: "a", status: "done", fields: { pr: "", "merged-pr": "10" }, auto: mergeAuto })
  run({ kind: "set", id: "a", status: "doing", auto: extend })
  run({ kind: "set", id: "a", status: "wait" })
  run({ kind: "undo", id: "a" })
  assert.deepEqual([saved().status, saved()["merged-pr"]], ["wait", undefined])
})

test("사람이 닫은 항목은 열린 PR 줄이 있어도 뒤에 이은 PR 을 되돌린다고 다시 열리지 않는다", () => {
  seed({ status: "done", pr: 5, "pr-rows": [prRow(1, [{ number: 5 }])] })
  run({ kind: "set", id: "a", fields: { pr: "5, 10" }, auto: { kind: "link", pr: "10", extend: false } })
  run({ kind: "undo", id: "a" })
  assert.deepEqual([saved().status, saved().pr], ["done", 5])
})

test("반영이 두 번에 나눠 적혔어도 그 반영이 비운 워크트리를 사람이 다시 적었으면 되돌리기를 거절한다", () => {
  seed({ pr: 10, worktree: "w" })
  run({ kind: "set", id: "a", fields: { pr: "", "merged-pr": "10" }, auto: mergeAuto })
  run({ kind: "set", id: "a", fields: { worktree: "" }, auto: mergeAuto })
  run({ kind: "step", id: "a", number: 1, auto: mergeAuto })
  run({ kind: "set", id: "a", fields: { worktree: "w2" } })
  assert.equal(refused({ kind: "undo", id: "a" }), "invalid")
})

test("반영이 비어 있던 칸에 처음 더한 줄은 되돌리면 사라지고, 번호 줄 앞의 참고 줄은 제자리로 돌아온다", () => {
  seed({ pr: 10 })
  run({ kind: "set", id: "a", fields: { pr: "", "merged-pr": "10" }, next: ["남은 일: PR #11"], auto: mergeAuto })
  run({ kind: "undo", id: "a" })
  assert.equal(saved().next, undefined)
  const details = [line("참고: 요청 배경"), line("1. 구현"), line("2. 배포")]
  seed({ details })
  run({ kind: "set", id: "a", detail: ["1. 구현", "2. 배포"], auto: mergeAuto })
  run({ kind: "undo", id: "a" })
  assert.deepEqual(saved().details, details)
})

test("표에서 빠져 남은 줄은 표가 또 바뀌어도 옛 번호를 지키고, 줄을 뺀 반영을 되돌리면 옛 번호가 지워진다", () => {
  const table = [{ number: 1, name: "줄 1", requirements: [], predecessors: [] }]
  const apply = (design: string, auto?: typeof mergeAuto): BoardOp => ({ kind: "pr-rows-apply", id: "a", prRows: table, design, auto })
  const numbers = () => rows().map((row) => [row.id, row.number, row.was])
  seed({ "pr-rows": [prRow(1), prRow(2, [{ number: 6 }])] })
  run(apply("c1", mergeAuto))
  run({ kind: "undo", id: "a" })
  assert.deepEqual(numbers(), [
    ["r1", 1, undefined],
    ["r2", 2, undefined],
  ])
  run(apply("c1"))
  run(apply("c2"))
  assert.deepEqual(numbers(), [
    ["r1", 1, undefined],
    ["r2", null, 2],
  ])
})

test("머지한 PR 을 뗀 줄이 새 표에서 없어졌어도 그 머지를 되돌릴 수 있다", () => {
  seed({ pr: 10, "pr-rows": [prRow(1, [{ number: 10 }], { progress: { text: "구현 중", status: "작업 중" } }), prRow(2)] })
  run({ kind: "pr-row-merge", id: "a", pr: "10", auto: mergeAuto })
  run({ kind: "pr-row", id: "a", number: 1, detach: "10" })
  run({ kind: "pr-rows-apply", id: "a", prRows: [{ number: 1, name: "줄 2", requirements: [], predecessors: [] }], design: "c2" })
  run({ kind: "undo", id: "a" })
  assert.deepEqual(
    rows().map((row) => row.id),
    ["r2"],
  )
  assert.equal(saved()["merged-pr"], undefined)
})

// === 단계 완료와 설계 표 ===
test("없는 단계를 끝냈다는 반영은 거절해 PR 만 머지로 적히지 않게 한다", () => {
  seed({ pr: 5, details: ["1. 기능 spec"] })
  assert.equal(refused({ kind: "feature-advance", id: "a", status: "doing", done: "1,9", pr: "5", guard: {} }), "invalid")
})

test("기능 단계를 끝내면 손으로 적은 낡은 진행률을 지우고, 남은 단계가 있으면 작업 중인 워크트리는 지킨다", () => {
  seed({ details: ["1. 기능 spec", "2. 기능 plan"], progress: "0/2", worktree: "w" })
  run({ kind: "feature-advance", id: "a", status: "doing", done: "1", guard: {} })
  assert.deepEqual([saved().progress, saved().worktree], [undefined, "w"])
})

test("합친 결정 필요 항목은 기능 단계를 끝내도 정할 것과 고를 안을 적은 글이 남는다", () => {
  for (const [absorbed, expected] of [
    [["b"], ["decide", "A안과 B안"]],
    [undefined, ["doing", undefined]],
  ] as const) {
    seed({ status: "decide", details: ["1. 기능 spec", "2. 기능 plan"], progress: "A안과 B안", absorbed })
    run({ kind: "feature-advance", id: "a", status: "doing", done: "1", guard: {} })
    assert.deepEqual([saved().status, saved().progress], expected)
  }
})

test("마지막 단계를 끝냈다는 반영이 와도 머지되지 않은 PR 줄이 있으면 항목을 닫지 않고 마지막 보고로도 적지 않는다", () => {
  seed({ details: ["1. 기능 technical-design"], "pr-rows": [prRow(1)], workers: [worker("w", "d1", closedAt, { status: "done", "feature-report": "pending" })] })
  run({ kind: "feature-advance", id: "a", status: "done", done: "1", report: "d1", final: true, guard: {} })
  assert.deepEqual([saved().status, saved()["feature-final-report"]], ["doing", undefined])
})

test("끝난 항목에 새 줄이 든 설계 표를 적용하면 다시 진행 중이 된다", () => {
  const table = [1, 2].map((number) => ({ number, name: `줄 ${number}`, requirements: [], predecessors: [] }))
  seed({ status: "done", details: [], "pr-rows": [prRow(1, [{ number: 5, merged: true }])] })
  run({ kind: "pr-rows-apply", id: "a", prRows: table, design: "c2" })
  assert.equal(saved().status, "doing")
})

test("되돌린 설계 PR 의 표는 다시 적용하지 않는다", () => {
  const table = [{ number: 1, name: "줄 1", requirements: [], predecessors: [] }]
  const apply = (pr: string): BoardOp => ({ kind: "pr-rows-apply", id: "a", prRows: table, design: "c1", pr })
  seed({ "auto-undone": ["5"] })
  assert.equal(run(apply("5")).saved, false)
  assert.equal(saved()["pr-rows"], undefined)
  // 이미 머지로 적은 설계 PR 은 표만 적용하고 번호를 두 번 적지 않는다
  seed({ "merged-pr": 6 })
  run(apply("6"))
  assert.deepEqual([rows().length, saved()["merged-pr"]], [1, 6])
})

test("줄에 열린 PR 만 이어도 저장하고, 이미 머지로 이은 PR 을 다시 이으면 바꾸지 않는다", () => {
  const link = (merged: boolean): BoardOp => ({ kind: "pr-rows-apply", id: "a", prRows: [], design: "c1", links: [{ number: 1, pr: 5, merged }] })
  seed({ "pr-rows-design": "c1", "pr-rows": [prRow(1), prRow(2)] })
  run(link(false))
  assert.deepEqual(rowPrs(), ["5", ""])
  run(link(true))
  assert.deepEqual(rowPrs(), ["5m", ""])
  assert.equal(run(link(true)).saved, false)
})

test("설계 커밋이나 워커 배정이 읽은 뒤 바뀌면 PR 머지를 적지 않고 다시 읽게 한다", () => {
  const assigned = worker("w1", "d1", closedAt, { "pr-row": "r1" })
  const item = { "pr-rows-design": "c1", "pr-rows": [prRow(1, [{ number: 5 }])], workers: [assigned] }
  seed(item)
  const prRev = prRowsRev(readBoard(file).items[0])
  const merge: BoardOp = { kind: "pr-row-merge", id: "a", pr: "5", guard: { prRev } }
  for (const [name, changed] of [
    ["설계 커밋", { "pr-rows-design": "c2" }],
    ["배정 해제", { workers: [{ ...assigned, "pr-row": undefined }] }],
    ["다른 워크트리", { workers: [{ ...assigned, worktree: "w2" }] }],
    ["다시 띄운 worker", { workers: [{ ...assigned, dispatch: "d2" }] }],
  ] as const) {
    seed({ ...item, ...changed })
    assert.equal(refused(merge), "stale", name)
  }
  // 줄에 배정되지 않은 worker 가 늘어난 것은 PR 줄의 변화가 아니다
  seed({ ...item, workers: [assigned, worker("review", "d3", closedAt, { role: "review" })] })
  run(merge)
  assert.deepEqual(rowPrs(), ["5m"])
})

test("머지 반영을 놓쳐 줄에 열린 채 남은 PR 을 같은 줄에 머지로 옮기면 줄과 항목이 끝난다", () => {
  seed({ pr: 5, details: [], "pr-rows": [prRow(1, [{ number: 5 }])] })
  run({ kind: "pr-row", id: "a", number: 1, move: "5", merged: true })
  assert.deepEqual([rowPrs(), saved().status, saved().pr, saved()["merged-pr"]], [["5m"], "done", undefined, 5])
})

test("저장소를 모르고 건 PR 에 저장소가 알려지면 그 저장소를 적어 다른 저장소의 같은 번호 PR 과 섞지 않는다", () => {
  const prs = () => rows()[0].prs
  const item = { "pr-rows": [prRow(1, [{ number: 5 }])], workers: [worker("w", "d1", closedAt, { "pr-row": "r1" })] }
  for (const known of [
    { kind: "worker-link", id: "a", worktree: "w", pr: "5", repo: "/one" },
    { kind: "pr-row-merge", id: "a", pr: "5", repo: "/one" },
  ] as BoardOp[]) {
    seed(item)
    run(known)
    assert.equal((prs() as Json[])[0].repo, "/one", known.kind)
    assert.equal((prs() as Json[]).length, 1)
  }
  seed(item)
  run({ kind: "worker-link", id: "a", worktree: "w", pr: "5", repo: "/one" })
  assert.equal(refused({ kind: "pr-row-merge", id: "a", pr: "5", repo: "/two" }), "invalid")
  // 다른 저장소의 같은 번호 PR 을 리뷰하는 worker 는 이 줄에 붙이지 않는다
  run({ kind: "worker-add", id: "a", role: "review", fields: { worktree: "r", pr: "5" }, repo: "/two" })
  assert.equal((saved().workers as Json[])[1]["pr-row"], undefined)
})

test("한 줄에 머지된 PR 과 함께 걸린 열린 PR 을 다른 줄로 옮겨도 머지로 적지 않고 아는 저장소를 지킨다", () => {
  seed({
    "pr-rows": [
      prRow(1, [
        { number: 5, merged: true },
        { number: 6, repo: "/one" },
      ]),
      prRow(2),
    ],
  })
  run({ kind: "pr-row", id: "a", number: 2, move: "6" })
  assert.deepEqual(rowPrs(), ["5m", "6"])
  assert.equal((rows()[1].prs as Json[])[0].repo, "/one")
})

test("열린 PR 이 없어진 줄은 앞서 조회한 PR 상태를 보이지 않고, 머지 없이 닫힌 PR 만 남은 줄은 해결할 이유를 보인다", () => {
  const sync = (open: unknown): BoardOp => ({ kind: "pr-row-sync", id: "a", facts: { r1: { open } } })
  const shown = () => [rows()[0].status, rows()[0].wait]
  const review = { open: { status: "리뷰 대기" }, status: "리뷰 대기" }
  seed({ "pr-rows": [prRow(1, [{ number: 5 }], review)] })
  run(sync(null))
  assert.deepEqual(shown(), ["계획 전", undefined])
  seed({ "pr-rows": [prRow(1, [{ number: 5 }], review)] })
  run({ kind: "pr-row", id: "a", number: 1, detach: "5" })
  assert.deepEqual(shown(), ["계획 전", undefined])
  // 한 줄의 PR 가운데 하나만 머지됐으면 남은 PR 의 상태를 지킨다
  seed({ "pr-rows": [prRow(1, [{ number: 5 }, { number: 6 }], review)] })
  run({ kind: "pr-row-merge", id: "a", pr: "5" })
  assert.deepEqual(shown(), ["리뷰 대기", undefined])
  for (const [status, expected] of [
    ["done", "계획 전"],
    ["working", "작업 중"],
  ]) {
    seed({ "pr-rows": [prRow(1, [{ number: 5 }])], workers: [worker("w", "d1", closedAt, { "pr-row": "r1", status })] })
    run(sync({ status: "", wait: "#5 가 머지 없이 닫힘" }))
    assert.deepEqual(shown(), [expected, "#5 가 머지 없이 닫힘"])
  }
})

test("PR 줄의 진행 문구와 기다림에 여러 줄을 적으면 거절한다", () => {
  seed({ "pr-rows": [prRow(1)] })
  for (const text of [{ progress: "구현 끝\n검증 중" }, { wait: "기획 답\n디자인 답" }]) assert.equal(refused({ kind: "pr-row", id: "a", number: 1, ...text }), "invalid")
})

// === worker 를 맡기고 끝내기 ===
test("항목에는 적혔지만 worker 줄에 빠진 PR 은 다시 이을 때 worker 줄에 적는다", () => {
  seed({ pr: 5, workers: [worker("w", "d1", closedAt)] })
  run({ kind: "worker-link", id: "a", worktree: "w", pr: "5" })
  assert.equal((saved().workers as Json[])[0].pr, 5)
})

test("옛 대표는 worker 줄이 없던 항목에서만 한 번 옮기고, 살아 있으면 브랜치와 dispatch 를 지닌 작업 중 줄이 된다", () => {
  const add = (rest: Json): BoardOp => ({ kind: "worker-add", id: "a", role: "follow", fields: { worktree: "new" }, ...rest })
  const moved = () => (saved().workers as Json[]).map((one) => [one.worktree, one.role, one.status, one.dispatch, one.branch, one.endedAt === null])
  const added = ["new", "follow", "working", null, null, true]
  seed({ worktree: "old", branch: "feat/old" })
  run(add({ keepCurrent: "impl", keepDispatch: "d1" }))
  assert.deepEqual(moved(), [["old", "impl", "working", "d1", "feat/old", true], added])
  seed({ worktree: "old" })
  run(add({ keepCurrent: "impl" }))
  assert.deepEqual(moved(), [["old", "impl", "done", null, null, false], added])
  // 옮길 워크트리가 없으면 새 줄만 만든다
  seed({})
  run(add({ keepCurrent: "impl" }))
  assert.deepEqual(moved(), [added])
  // 이미 worker 줄이 있는 항목의 대표는 그 줄에 있으므로 하나 더 만들지 않는다
  seed({ worktree: "old", workers: [worker("old", "d1", closedAt)] })
  run(add({ keepCurrent: "impl", keepDispatch: "d1" }))
  assert.deepEqual(
    moved().map(([name]) => name),
    ["old", "new"],
  )
})

test("끊긴 worker 를 되살리면 맡긴 시각을 지키고, 새 dispatch 로 다시 맡기거나 끝난 worker 를 다시 띄우면 새 시각을 적는다", () => {
  const old = "2026-12-01T09:00:00+09:00"
  for (const [status, dispatch, kept] of [
    ["lost", "d1", true],
    ["lost", "d2", false],
    ["done", "d1", false],
  ] as const) {
    seed({ workers: [worker("w", "d1", old, { status, endedAt: old })] })
    run({ kind: "worker-add", id: "a", role: "impl", fields: { worktree: "w" }, dispatch })
    const [one] = saved().workers as Json[]
    assert.deepEqual([one.at === old, one.endedAt], [kept, null], `${status} ${dispatch}`)
  }
})

test("리뷰 worker 가 끝나도 구현 대표를 지키고, 대표가 끝나면 비우라고 했을 때만 워크트리를 비운다", () => {
  const impl = worker("impl", "d1", "2026-12-01T09:00:00+09:00", { status: "done" })
  const review = worker("review", "d2", "2026-12-02T09:00:00+09:00", { role: "review" })
  const end = (dispatch: string, clear: boolean): BoardOp => ({ kind: "worker-end", id: "a", result: "done", dispatch, clear })
  seed({ worktree: "impl", workers: [impl, review] })
  run(end("d2", true))
  assert.equal(saved().worktree, "impl")
  // 대표가 아닌 구현 worker 가 끝나도 대표는 그대로다
  seed({ worktree: "impl", workers: [impl, { ...review, role: "impl" }] })
  run(end("d2", true))
  assert.equal(saved().worktree, "impl")
  for (const clear of [true, false]) {
    seed({ worktree: "impl", workers: [{ ...impl, status: "working" }] })
    run(end("d1", clear))
    assert.equal(saved().worktree, clear ? undefined : "impl")
  }
})

test("대표가 끝났을 때 작업 중 worker 가 여럿이면 줄 순서와 상관없이 가장 늦게 맡긴 worker 가 대표가 된다", () => {
  const at = (day: number) => `2026-12-0${day}T09:00:00+09:00`
  for (const days of [
    [1, 3, 2],
    [3, 1, 2],
    [1, 2, 3],
  ]) {
    seed({ worktree: "main", workers: [worker("main", "d0", at(4)), ...days.map((day) => worker(`w${day}`, `d${day}`, at(day)))] })
    run({ kind: "worker-end", id: "a", result: "done", dispatch: "d0" })
    assert.equal(saved().worktree, "w3", days.join())
  }
})

const stageWorker = (stages: string[], rest: Json = {}, fields: Json = {}): BoardOp => ({
  kind: "worker-add",
  id: "a",
  role: "impl",
  fields: { worktree: "w", ...fields },
  featureStages: stages,
  ...rest,
})

test("참고 줄만 있던 항목에 기능 단계를 맡겨도 참고 줄이 남는다", () => {
  seed({ details: ["요청 배경", line("담당 확인", true)] })
  run(stageWorker(["기능 spec"]))
  assert.deepEqual(saved().details, [line("요청 배경"), line("담당 확인", true), line("1. 기능 spec")])
})

test("끝난 기능 항목에 새 단계를 맡기면 다시 진행 중이 되고 마지막 PR, 진행률, 사건 짝처럼 앞 단계의 값이 지워진다", () => {
  const ended = { status: "done", progress: "1/1", stages: "merge=1", "feature-final-pr": 5, "feature-final-report": "d0" }
  const left = () => [saved().status, saved()["feature-final-pr"], saved()["feature-final-report"]]
  seed({ ...ended, details: [line("1. 기능 docs-consolidate", true)] })
  run(stageWorker(["기능 spec"]))
  assert.deepEqual([...left(), saved().progress, saved().stages], ["doing", undefined, undefined, undefined, undefined])
  // PR 줄에 배정하는 구현 단계도 같다
  seed({ status: "done", "feature-final-pr": 5, "feature-final-report": "d0", details: [], "pr-rows": [prRow(1, [{ number: 5, merged: true }]), prRow(2)] })
  run(stageWorker(["기능 implementation 2/2"], { prRow: "2" }))
  assert.deepEqual(left(), ["doing", undefined, undefined])
})

test("보고로 끝내던 worker 에게 PR 을 여는 단계를 맡기면 보고 표시를 지워 그 PR 의 머지가 단계를 끝내게 한다", () => {
  seed({ details: [line("1. 기능 plan", true)], workers: [worker("w", "d1", closedAt, { status: "done", "feature-steps": "1", "feature-report": "done" })] })
  run(stageWorker(["기능 implementation 1/1"], { featureReport: false }))
  const [one] = saved().workers as Json[]
  assert.deepEqual([one["feature-steps"], one["feature-report"]], ["2", undefined])
})

test("연 PR 이 아직 머지되지 않은 worker 를 같은 브랜치에서 다른 단계로 다시 띄워도 그 PR 과 맡은 단계를 지킨다", () => {
  const item = { details: ["1. 기능 spec"], workers: [worker("w", "d1", closedAt, { pr: 7, "feature-steps": "1" })] }
  seed(item)
  run(stageWorker(["기능 technical-design"], {}, { branch: "feat/w" }))
  const [one] = saved().workers as Json[]
  assert.deepEqual([one.pr, one["feature-steps"], saved().details], [7, "1", [line("1. 기능 spec")]])
})

test("미리 적은 구현 단계 줄은 전체 수가 달라도 그 줄을 맡아 같은 단계 줄이 둘이 되지 않는다", () => {
  seed({ details: ["1. 기능 implementation 1/6", "2. 기능 verify"] })
  run(stageWorker(["기능 implementation 1/1"]))
  assert.deepEqual(saved().details, [line("1. 기능 implementation 1/6"), line("2. 기능 verify")])
  assert.equal((saved().workers as Json[])[0]["feature-steps"], "1")
})

test("두 단계를 함께 맡으면 단계마다 기다리던 줄을 번호와 자리를 지킨 채 이어받고, 맡지 않은 단계의 줄은 남긴다", () => {
  const waiting = "3. [ask] 기능 spec"
  const plain = "4. 공지"
  seed({ details: ["1. [ask] 기능 verify", "2. [ask] 기능 docs-consolidate", waiting, plain] })
  run(stageWorker(["기능 verify", "기능 docs-consolidate"]))
  assert.deepEqual(saved().details, [line("1. 기능 verify"), line("2. 기능 docs-consolidate"), line(waiting), line(plain)])
  assert.equal((saved().workers as Json[])[0]["feature-steps"], "1,2")
})

test("함께 맡은 뒤 단계도 줄의 순서, 같은 이름의 줄, 이미 끝난 줄과 상관없이 같은 단계의 열린 줄을 제자리에서 이어받는다", () => {
  const implementation = "1. [auto] 기능 implementation 2/2 (앞 사건: #5 merge)"
  const taken = line("1. 기능 implementation 2/2 (앞 사건: #5 merge)")
  const both = ["기능 implementation 2/2", "기능 verify"]
  for (const [name, stages, details, expected, steps] of [
    ["앞 사건 글이 남는다", both, [implementation, "2. [auto] 기능 verify (앞 사건: #6 merge)", "3. 공지"], [taken, line("2. 기능 verify (앞 사건: #6 merge)"), line("3. 공지")], "1,2"],
    ["뒤 단계 줄이 앞에 있다", both, ["1. [ask] 기능 verify", "2. 공지", "3. [ask] 기능 implementation 2/2"], [line("1. 기능 verify"), line("2. 공지"), line("3. 기능 implementation 2/2")], "3,1"],
    [
      "기다리는 줄이 둘이면 앞줄만 남긴다",
      both,
      [implementation, "2. [auto] 기능 verify (앞 사건: #6 merge)", "3. [ask] 기능 verify", "4. 공지"],
      [taken, line("2. 기능 verify (앞 사건: #6 merge)"), line("4. 공지")],
      "1,2",
    ],
    ["표시 없는 줄이 있으면 그 줄을 맡는다", both, [implementation, "2. [ask] 기능 verify", "3. 기능 verify: 화면"], [taken, line("3. 기능 verify: 화면")], "1,3"],
    [
      "끝난 줄은 그대로 두고 열린 줄을 맡는다",
      both,
      [implementation, line("2. [ask] 기능 verify", true), "3. [ask] 기능 verify"],
      [taken, line("2. [ask] 기능 verify", true), line("3. 기능 verify")],
      "1,3",
    ],
    ["끝난 줄뿐이면 새 줄을 더한다", both, [implementation, line("2. [ask] 기능 verify", true)], [taken, line("2. [ask] 기능 verify", true), line("3. 기능 verify")], "1,3"],
    [
      "앞 단계의 줄이 없어도 뒤 단계는 있던 줄을 맡고, 구현 전체 수는 맡은 값으로 바뀐다",
      ["기능 plan", "기능 implementation 1/3"],
      ["1. [ask] 기능 implementation 1/1", "2. 공지"],
      [line("1. 기능 implementation 1/3"), line("2. 공지"), line("3. 기능 plan")],
      "3,1",
    ],
  ] as [string, string[], unknown[], Json[], string][]) {
    seed({ details })
    run(stageWorker(stages))
    assert.deepEqual(saved().details, expected, name)
    assert.equal((saved().workers as Json[])[0]["feature-steps"], steps, name)
  }
})

test("번호가 겹친 줄을 두 단계가 함께 이어받지 않아 worker 줄에 단계마다 다른 번호를 적는다", () => {
  seed({ details: ["1. [ask] 기능 verify", "1. [ask] 기능 docs-consolidate"] })
  run(stageWorker(["기능 verify", "기능 docs-consolidate"]))
  assert.equal((saved().workers as Json[])[0]["feature-steps"], "1,2")
})

test("함께 이어받은 두 단계는 그 PR 이 머지되면 제 번호로 끝나고, 되돌리면 같은 줄이 다시 열린다", () => {
  const taken = ["2. 기능 verify (앞 사건: #6 merge)", "3. 공지", "4. 기능 implementation 2/2 (앞 사건: #5 merge)"]
  seed({ details: [line("1. 기능 implementation 1/2", true), "2. [auto] 기능 verify (앞 사건: #6 merge)", "3. 공지", "4. [auto] 기능 implementation 2/2 (앞 사건: #5 merge)"] })
  run(stageWorker(["기능 implementation 2/2", "기능 verify"], { dispatch: "d1" }))
  run({ kind: "worker-link", id: "a", worktree: "w", pr: "10" })
  const launched = saved()
  assert.deepEqual(launched.details, [line("1. 기능 implementation 1/2", true), ...taken.map((text) => line(text))])
  const item = readBoard(file).items[0]
  const steps = (item.details as { text: string; done: boolean }[]).map((one) => ({ ...one, number: parseInt(one.text, 10) }))
  const plan = featureMergePlan(item, steps, "10", [])!
  // 다음 단계는 줄의 순서가 아니라 맡은 순서의 마지막 단계(verify) 다음이다
  const next = "[auto] 기능 docs-consolidate (앞 사건: #10 merge)"
  assert.deepEqual([plan.done, plan.add, plan.status], [[4, 2], next, "doing"])
  run({ kind: "feature-advance", id: "a", status: plan.status, done: plan.done.join(","), add: next, pr: "10", guard: {}, auto: mergeAuto })
  assert.deepEqual(saved().details, [line("1. 기능 implementation 1/2", true), line(taken[0], true), line(taken[1]), line(taken[2], true), line(`5. ${next}`)])
  assert.deepEqual([saved().pr, saved()["merged-pr"]], [undefined, 10])
  run({ kind: "undo", id: "a" })
  // 되돌린 PR 은 항목의 pr 칸에서 빠지고 worker 줄에는 남는다
  assert.deepEqual([saved().details, saved().workers, saved()["merged-pr"], saved()["auto-undone"]], [launched.details, launched.workers, undefined, ["10"]])
})

test("PR 줄이 다 머지되기 전의 기능 검증은 단계 줄을 만들지 않고, 설계와 구현을 한 worker 에게 함께 맡기면 거절한다", () => {
  const item = { details: [line("1. 기능 technical-design", true)], "pr-rows": [prRow(1, [{ number: 5, merged: true }]), prRow(2)] }
  seed(item)
  run(stageWorker(["기능 verify"]))
  assert.deepEqual(saved().details, item.details)
  assert.equal(refused(stageWorker(["기능 plan", "기능 implementation 2/2"])), "invalid")
  // 모두 머지된 뒤에도 구현이 섞이면 이미 머지된 줄의 일이라 거절한다
  seed({ ...item, "pr-rows": [prRow(1, [{ number: 5, merged: true }])] })
  assert.equal(refused(stageWorker(["기능 implementation 1/1", "기능 verify"])), "invalid")
})

test("구현 worker 를 다시 띄우면 준 PR, 맡던 줄, 저장된 브랜치 이름 순으로 줄을 찾고 다른 줄에 붙이지 않는다", () => {
  const two = [prRow(1, [{ number: 5 }]), prRow(2)]
  const stage = ["기능 implementation"]
  const assigned = () => (saved().workers as Json[])[0]["pr-row"]
  for (const [name, op, own, expected] of [
    ["대상 PR", stageWorker(stage, { rowPr: "5" }), {}, "r1"],
    ["worker 의 PR", stageWorker(stage, {}, { pr: "#5" }), {}, "r1"],
    ["맡던 줄", stageWorker(stage, {}, { branch: "feat/w" }), { "pr-row": "r2" }, "r2"],
    ["새 브랜치면 맡던 줄을 잇지 않는다", stageWorker(stage, {}, { branch: "feat/w-pr1" }), { "pr-row": "r2" }, "r1"],
    ["저장된 브랜치", stageWorker(stage), { branch: "feat/w-pr2" }, "r2"],
  ] as const) {
    seed({ "pr-rows": two, workers: [worker("w", "d1", closedAt, own)] })
    run(op)
    assert.equal(assigned(), expected, name)
  }
})

test("줄을 고르지 못한 worker 는 앞에 맡던 단계 번호와 보고 표시도 지운다", () => {
  seed({ details: [line("1. 기능 plan", true)], "pr-rows": [prRow(1), prRow(2)], workers: [worker("w", "d1", closedAt, { status: "done", "feature-steps": "1", "feature-report": "done" })] })
  run(stageWorker(["기능 implementation"]))
  const [one] = saved().workers as Json[]
  assert.deepEqual([one["pr-row"], one["feature-steps"], one["feature-report"]], [undefined, undefined, undefined])
})

test("브랜치를 몰랐거나 이번에 주지 않은 worker 는 같은 줄로 다시 띄워도 연 PR 을 잃지 않는다", () => {
  for (const [saidBranch, branch] of [
    [null, "feat/new"],
    ["feat/w", undefined],
  ] as const) {
    seed({ "pr-rows": [prRow(1, [{ number: 5 }])], workers: [worker("w", "d1", closedAt, { branch: saidBranch, pr: 5, "pr-row": "r1" })] })
    run(stageWorker(["기능 implementation 1/1"], { prRow: "1" }, branch ? { branch } : {}))
    assert.equal((saved().workers as Json[])[0].pr, 5)
  }
})

test("리뷰 worker 에게 준 줄 번호가 대상 PR 의 줄과 같으면 붙이고, 다르거나 없는 줄이면 거절한다", () => {
  const review = (prRowNumber: string): BoardOp => ({ kind: "worker-add", id: "a", role: "review", fields: { worktree: "r", pr: "5" }, prRow: prRowNumber })
  seed({ "pr-rows": [prRow(1, [{ number: 5 }]), prRow(2)] })
  for (const wrong of ["2", "9"]) assert.equal(refused(review(wrong)), "invalid", wrong)
  run(review("1"))
  assert.equal((saved().workers as Json[])[0]["pr-row"], "r1")
})

test("업무 번호를 확인하고 주소만 채울 때 번호는 바꾸지 않고, 이미 있는 주소는 덮지 않는다", () => {
  const fill: BoardOp = { kind: "set", id: "a", fields: { task: "https://x/new", "task-ref": "NEW/2" }, fill: true, ifTaskRef: "OLD/1" }
  seed({ "task-ref": "OLD/1" })
  run(fill)
  assert.deepEqual([saved().task, saved()["task-ref"]], ["https://x/new", "OLD/1"])
  seed({ "task-ref": "OLD/1", task: "https://x/old" })
  run(fill)
  assert.deepEqual([saved().task, saved()["task-ref"]], ["https://x/old", "OLD/1"])
  // 채우기가 아니라 고치기면 확인한 번호를 새 번호로 바꾼다
  run({ ...fill, fill: false } as BoardOp)
  assert.deepEqual([saved().task, saved()["task-ref"]], ["https://x/new", "NEW/2"])
})
