// 보드 동작(ops.ts)이 worker 줄과 업무 칸, PR 줄 안내를 저장하는 규칙과 항목, 단계, PR 줄의 상태를 바꾸거나 거절하는 조건을 임시 보드 파일로 본다
import assert from "node:assert/strict"
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { afterEach, beforeEach, test } from "node:test"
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
