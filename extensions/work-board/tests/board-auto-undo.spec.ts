// 자동 반영 기록(--auto, --auto-extend)과 undo 를 저장소 interface(transact)로 본다. 사용법 오류와 item 출력만 runIn 으로 본다
import assert from "node:assert/strict"
import { readFileSync, writeFileSync } from "node:fs"
import { test } from "node:test"
import { linesRev } from "../../../modules/work-board/item.ts"
import { tempBoard } from "./board-run.ts"
import { runIn } from "./board-main-run.ts"
import { itemOf, kindOf, seed, tx, txWith, valueOf, type BoardOp } from "./board-tx.ts"

const step = (text: string, done = false) => ({ text, done })

const featureItem = () => ({
  id: "a",
  status: "doing",
  feature: "docs/features/a",
  pr: 77,
  workers: [{ worktree: "w", role: "impl", pr: 77, "feature-steps": "1", status: "done" }],
  details: [step("1. 기능 technical-design")],
})

const merge = (pr: string) => ({ kind: "merge", pr, extend: false })
const extend = (pr: string) => ({ kind: "merge", pr, extend: true })
const rev = (file: string, id: string) => linesRev(itemOf(file, id))
const row = (file: string, id: string) => itemOf(file, id) as Record<string, any>

const ok = (file: string, ...ops: BoardOp[]) => {
  const r = tx(file, ...ops)
  assert.equal(kindOf(r), "ok", JSON.stringify(r))
  return r
}

// 기록과 되돌린 PR, 시각 칸을 뺀 항목. 되돌리기 뒤 반영 전과 비교한다
const plain = (one: Record<string, unknown>) => {
  const { stepAt: _s, updatedAt: _a, "auto-undo": _u, "auto-undone": _d, ...rest } = one
  return rest
}

test("기능 머지 반영 직후 되돌리면 줄, 상태, pr, merged-pr 이 반영 전과 같고 되돌린 PR 이 남는다", () => {
  const b = tempBoard()
  try {
    seed(b.file, featureItem())
    const before = plain(row(b.file, "a"))
    ok(b.file, { kind: "feature-advance", id: "a", pr: "77", done: "1", add: "[ask] 기능 implementation 1/1", status: "doing", guard: { rev: rev(b.file, "a") }, auto: merge("77") })
    const record = row(b.file, "a")["auto-undo"]
    assert.equal(record.kind, "merge")
    assert.equal(record.pr, "77")
    assert.deepEqual(record.before.lines, { "1": { ...step("1. 기능 technical-design"), in: "details" }, "2": null })
    assert.deepEqual(record.after.fields, { pr: null, "merged-pr": 77 })
    const undo = ok(b.file, { kind: "undo", id: "a" })
    assert.deepEqual(valueOf(undo), { undone: { id: "a", kind: "merge", pr: "77" } })
    const after = row(b.file, "a")
    // pr 칸의 77 은 되돌린 PR 이라 빠진다
    const { pr: _pr, ...expected } = before
    assert.deepEqual(plain(after), expected)
    assert.deepEqual(after["auto-undone"], ["77"])
    assert.equal(after["auto-undo"], undefined)
    // 되돌린 PR 은 다시 반영하지 않는다
    ok(b.file, { kind: "feature-advance", id: "a", pr: "77", done: "1", status: "doing", guard: { rev: rev(b.file, "a") } })
    assert.deepEqual(row(b.file, "a").details, [step("1. 기능 technical-design")])
    const saved = readFileSync(b.file, "utf8")
    assert.equal(kindOf(tx(b.file, { kind: "step", id: "a", number: 1, auto: merge("77") })), "invalid")
    assert.equal(readFileSync(b.file, "utf8"), saved)
  } finally {
    b.cleanup()
  }
})

test("되돌린 PR 로 다시 반영하려는 거절 글은 되돌린 PR 이라고 알린다", () => {
  const b = tempBoard()
  try {
    seed(b.file, { id: "a", status: "doing", "auto-undone": ["77"], details: [step("1. 구현")] })
    const refused = runIn(b.file, ["step", "a", "1", "--auto", "merge:77"])
    assert.equal(refused.code, 1)
    assert.match(refused.stderr, /되돌린 PR/)
  } finally {
    b.cleanup()
  }
})

test("여러 명령의 같은 반영은 처음 값만 before 에 남기고 한 번에 되돌린다", () => {
  const b = tempBoard()
  try {
    seed(b.file, { id: "a", status: "doing", pr: 5, details: [step("1. 구현 #5"), step("2. 확인")] })
    const before = plain(row(b.file, "a"))
    ok(b.file, { kind: "set", id: "a", detail: ["1. 구현 #5", "2. 확인", "남은 일: PR #6"], auto: merge("5") })
    ok(b.file, { kind: "step", id: "a", number: 1, auto: merge("5") })
    ok(b.file, { kind: "set", id: "a", status: "doing", fields: { pr: "", "merged-pr": "5" }, auto: merge("5") })
    const record = row(b.file, "a")["auto-undo"]
    assert.deepEqual(record.before.lines["1"], { ...step("1. 구현 #5"), in: "details" })
    assert.deepEqual(record.before.fields, { pr: 5, "merged-pr": null })
    ok(b.file, { kind: "undo", id: "a" })
    const { pr: _pr, ...expected } = before
    assert.deepEqual(plain(row(b.file, "a")), expected)
  } finally {
    b.cleanup()
  }
})

test("같은 반영 여러 동작을 한 트랜잭션으로 넘겨도 동작마다 따로 넘긴 것과 같은 기록을 남긴다", () => {
  const at = new Date("2026-12-13T10:00:00+09:00")
  const ops: BoardOp[] = [
    { kind: "set", id: "a", detail: ["1. 구현 #5", "2. 확인", "남은 일: PR #6"], auto: merge("5") },
    { kind: "step", id: "a", number: 1, auto: merge("5") },
    { kind: "set", id: "a", status: "doing", fields: { pr: "", "merged-pr": "5" }, auto: merge("5") },
  ]
  const seeded = () => ({ id: "a", status: "doing", pr: 5, details: [step("1. 구현 #5"), step("2. 확인")] })
  const apart = tempBoard(),
    together = tempBoard()
  try {
    seed(apart.file, seeded())
    seed(together.file, seeded())
    for (const op of ops) assert.equal(kindOf(txWith(apart.file, { now: () => at }, op)), "ok")
    const result = txWith(together.file, { now: () => at }, ...ops)
    assert.equal(kindOf(result), "ok", JSON.stringify(result))
    assert.equal(result.ok && result.outcomes.length, 3)
    assert.deepEqual(row(together.file, "a")["auto-undo"], row(apart.file, "a")["auto-undo"])
    assert.deepEqual(plain(row(together.file, "a")), plain(row(apart.file, "a")))
    // 한 번에 넘긴 반영도 undo 한 번으로 반영 전으로 돌아간다
    ok(together.file, { kind: "undo", id: "a" })
    const { pr: _pr, ...expected } = plain(seeded())
    assert.deepEqual(plain(row(together.file, "a")), expected)
  } finally {
    apart.cleanup()
    together.cleanup()
  }
})

test("단계 칸을 통째로 지운 반영을 되돌리면 줄이 원래 칸으로 돌아가고 다른 칸의 참고 줄은 그대로다", () => {
  const b = tempBoard()
  try {
    seed(b.file, { id: "a", status: "doing", pr: 5, details: [step("참고: 배포는 별도")], next: [step("1. 구현"), step("메모")] })
    const before = plain(row(b.file, "a"))
    ok(b.file, { kind: "set", id: "a", status: "done", fields: { worktree: "", pr: "" }, next: [""], auto: merge("5") })
    assert.equal(row(b.file, "a").next, undefined)
    ok(b.file, { kind: "undo", id: "a" })
    const { pr: _pr, ...expected } = before
    assert.deepEqual(plain(row(b.file, "a")), expected)
  } finally {
    b.cleanup()
  }
})

test("다른 PR 의 표시는 앞 기록을 버리고 새로 쓴다", () => {
  const b = tempBoard()
  try {
    seed(b.file, { id: "a", status: "doing", details: [step("1. 하나"), step("2. 둘")] })
    ok(b.file, { kind: "step", id: "a", number: 1, auto: merge("5") })
    ok(b.file, { kind: "step", id: "a", number: 2, auto: merge("6") })
    const record = row(b.file, "a")["auto-undo"]
    assert.equal(record.pr, "6")
    assert.deepEqual(Object.keys(record.after.lines), ["2"])
  } finally {
    b.cleanup()
  }
})

test("1시간 안의 --auto-extend 상태 맞추기는 기록에 들어가고 지난 기록은 늘리지 않는다", () => {
  const b = tempBoard()
  try {
    seed(b.file, { id: "a", status: "doing", details: [step("1. 구현"), step("2. [ask] 확인")] })
    ok(b.file, { kind: "step", id: "a", number: 1, auto: merge("5") })
    ok(b.file, { kind: "set", id: "a", status: "wait", auto: extend("5") })
    assert.deepEqual(row(b.file, "a")["auto-undo"].before.fields, { status: "doing" })
    ok(b.file, { kind: "undo", id: "a" })
    assert.equal(row(b.file, "a").status, "doing")
    assert.deepEqual(row(b.file, "a").details, [step("1. 구현"), step("2. [ask] 확인")])

    // 기록 시각을 2시간 전으로 돌리면 쓰기만 하고 기록은 늘리지 않는다. 그 칸이 기록에 없으므로 되돌리기는 된다
    ok(b.file, { kind: "step", id: "a", number: 1, auto: merge("6") })
    const board = JSON.parse(readFileSync(b.file, "utf8"))
    board.items[0]["auto-undo"].at = new Date(Date.now() - 2 * 3600_000).toISOString()
    writeFileSync(b.file, JSON.stringify(board))
    ok(b.file, { kind: "set", id: "a", status: "wait", auto: extend("6") })
    assert.equal(row(b.file, "a").status, "wait")
    assert.deepEqual(row(b.file, "a")["auto-undo"].before.fields, {})
    // 다른 PR 의 확장도 기록하지 않는다
    ok(b.file, { kind: "set", id: "a", status: "doing", auto: extend("7") })
    assert.equal(row(b.file, "a")["auto-undo"].pr, "6")
  } finally {
    b.cleanup()
  }
})

test("기록에 없는 줄을 고친 뒤에는 되돌리고, 기록한 단계 줄을 고친 뒤에는 거절한다", () => {
  const b = tempBoard()
  try {
    seed(b.file, { id: "a", status: "doing", details: [step("1. 구현"), step("2. 확인")] })
    ok(b.file, { kind: "step", id: "a", number: 1, auto: merge("5") })
    ok(b.file, { kind: "step", id: "a", number: 2 })
    ok(b.file, { kind: "undo", id: "a" })
    assert.deepEqual(row(b.file, "a").details, [step("1. 구현"), step("2. 확인", true)])

    ok(b.file, { kind: "step", id: "a", number: 1, auto: merge("6") })
    ok(b.file, { kind: "step-edit", id: "a", number: 1, text: "1. 구현 다시" })
    const saved = readFileSync(b.file, "utf8")
    assert.equal(kindOf(tx(b.file, { kind: "undo", id: "a" })), "invalid")
    assert.equal(readFileSync(b.file, "utf8"), saved)
    // 거절 글은 바뀐 줄 번호를 알린다
    const refused = runIn(b.file, ["undo", "a"])
    assert.equal(refused.code, 1)
    assert.match(refused.stderr, /1 번 줄/)
  } finally {
    b.cleanup()
  }
})

test("기록이 없으면 되돌리지 않는다", () => {
  const b = tempBoard()
  try {
    seed(b.file, { id: "a", status: "doing", details: [step("1. 구현")] })
    const saved = readFileSync(b.file, "utf8")
    assert.equal(kindOf(tx(b.file, { kind: "undo", id: "a" })), "invalid")
    assert.equal(readFileSync(b.file, "utf8"), saved)
    const refused = runIn(b.file, ["undo", "a"])
    assert.equal(refused.code, 1)
    assert.match(refused.stderr, /되돌릴 자동 반영이 없다/)
  } finally {
    b.cleanup()
  }
})

test("표시 값과 쓸 수 없는 명령은 사용법 오류다", () => {
  const b = tempBoard()
  try {
    seed(b.file, { id: "a", status: "doing", details: [step("1. 구현")] })
    assert.equal(runIn(b.file, ["step", "a", "1", "--auto", "deploy:5"]).code, 2)
    assert.equal(runIn(b.file, ["step", "a", "1", "--auto", "merge:5", "--auto-extend", "merge:5"]).code, 2)
    assert.equal(runIn(b.file, ["undo", "a", "--auto", "merge:5"]).code, 2)
    assert.equal(runIn(b.file, ["list", "--auto", "merge:5"]).code, 2)
  } finally {
    b.cleanup()
  }
})

test("항목을 만드는 set 과 worker-add 는 createdAt 을 남기고 item 이 그 칸을 낸다", () => {
  const b = tempBoard()
  try {
    seed(b.file)
    ok(b.file, { kind: "set", id: "a", status: "wait", fields: { title: "A" } })
    ok(b.file, { kind: "worker-add", id: "b", role: "impl", fields: { worktree: "w", title: "B" }, featureStages: ["기능 spec"] })
    for (const id of ["a", "b"]) assert.match(String(row(b.file, id).createdAt), /^\d{4}-\d\d-\d\dT/)
    const shown = runIn(b.file, ["item", "a"])
    assert.equal(shown.code, 0, shown.stderr)
    assert.equal(JSON.parse(shown.stdout).createdAt, row(b.file, "a").createdAt)
  } finally {
    b.cleanup()
  }
})
