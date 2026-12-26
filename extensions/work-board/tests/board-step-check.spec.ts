// 배포 뒤 확인(step-check, checks 칸)을 임시 보드로 본다.
// 상태 규칙은 저장소 interface(tx)로, 읽기 출력과 거절 글과 사용법 오류는 board.ts 의 main(runIn)으로 본다
import assert from "node:assert/strict"
import { test } from "node:test"
import { tempBoard } from "./board-run.ts"
import { runIn } from "./board-main-run.ts"
import { itemOf, kindOf, seed, tx, txWith, valueOf, type BoardOp, type TxResult } from "./board-tx.ts"
import { stepRows } from "../hooks/register.js"

const step = (text: string, done = false) => ({ text, done })
const base = () => ({ id: "a", status: "doing", details: [step("1. 구현", true), step("2. [wait] 배포 뒤 확인"), step("3. 정리")] })

const ok = (file: string, ...ops: BoardOp[]): TxResult => {
  const r = tx(file, ...ops)
  assert.equal(kindOf(r), "ok", JSON.stringify(r))
  return r
}

const check = (number: number, extra: Partial<Extract<BoardOp, { kind: "step-check" }>> = {}, id = "a"): BoardOp => ({
  kind: "step-check",
  id,
  number,
  run: "gh release view v1.2.0",
  expect: "v1.2.0",
  pr: "#1283",
  ...extra,
})

const attach = (file: string, number = 2) => ok(file, check(number))
const checksOf = (file: string) => itemOf(file, "a")?.checks as Record<string, unknown>[] | undefined

test("step-check 는 단계에 확인을 붙이고 item, view, list 에 보인다", () => {
  const b = tempBoard()
  try {
    seed(b.file, base())
    const out = valueOf(attach(b.file)) as { check: Record<string, unknown> }
    assert.equal(out.check.id, "a")
    assert.equal(out.check.step, 2)
    assert.equal(out.check.pr, "1283")
    assert.ok(!Number.isNaN(Date.parse(out.check.attachedAt as string)))
    assert.deepEqual(
      checksOf(b.file)!.map(({ attachedAt: _a, ...rest }) => rest),
      [{ step: 2, run: "gh release view v1.2.0", expect: "v1.2.0", pr: "1283", body: "[wait] 배포 뒤 확인" }],
    )
    // 읽기 명령의 출력 꼴
    const read = (args: string[]) => {
      const r = runIn(b.file, args)
      assert.equal(r.code, 0, r.stderr)
      return r.stdout
    }
    const view = JSON.parse(read(["view", "a"]))
    assert.equal(view.lines[1].check.run, "gh release view v1.2.0")
    assert.equal(view.lines[0].check, undefined)
    const object = JSON.parse(read(["item", "a"]))
    assert.equal(object.checks.length, 1)
    const list = read(["list"])
    assert.match(list, /2 {3}2\. \[wait\] 배포 뒤 확인 {2}\[확인: gh release view v1\.2\.0 → v1\.2\.0\]\n/)
    assert.doesNotMatch(list, /3\. 정리 {2}\[확인/)
  } finally {
    b.cleanup()
  }
})

test("같은 단계에 다시 붙이면 앞 정의를 바꾸고 붙인 시각을 새로 쓴다. --clear 는 뗀다", () => {
  const b = tempBoard()
  try {
    seed(b.file, base())
    // 붙인 시각은 트랜잭션의 now 로 정해 기다리지 않는다
    ok(b.file, check(2))
    const first = checksOf(b.file)![0].attachedAt
    const later = new Date(Date.parse(first as string) + 1000)
    const again = txWith(b.file, { now: () => later }, check(2, { run: "gh pr view 1283", expect: "MERGED", pr: "1283" }))
    assert.equal(kindOf(again), "ok")
    const checks = checksOf(b.file)!
    assert.equal(checks.length, 1)
    assert.equal(checks[0].run, "gh pr view 1283")
    assert.notEqual(checks[0].attachedAt, first)
    const cleared = ok(b.file, { kind: "step-check", id: "a", number: 2, clear: true })
    assert.deepEqual(valueOf(cleared), { check: { id: "a", step: 2, cleared: true } })
    assert.equal(checksOf(b.file), undefined)
    assert.equal(kindOf(tx(b.file, { kind: "step-check", id: "a", number: 2, clear: true })), "invalid")
    const refused = runIn(b.file, ["step-check", "a", "2", "--clear"])
    assert.equal(refused.code, 1)
    assert.match(refused.stderr, /붙은 확인이 없다/)
  } finally {
    b.cleanup()
  }
})

test("끝난 단계, 없는 단계, 모자란 인자는 거절하고 보드를 고치지 않는다", () => {
  const b = tempBoard()
  try {
    seed(b.file, base())
    const other = { run: "gh pr view 1", expect: "x", pr: "1" }
    assert.equal(kindOf(tx(b.file, check(1, other))), "invalid")
    const done = runIn(b.file, ["step-check", "a", "1", "--run", "gh pr view 1", "--expect", "x", "--pr", "1"])
    assert.equal(done.code, 1)
    assert.match(done.stderr, /이미 끝났다/)
    for (const event of [{ details: [step("1. 배포 확인 (#5 deploy)")] }, { details: [step("1. [deploy] 배포")] }, { details: [step("1. 배포")], stages: "deploy=1" }]) {
      seed(b.file, { id: "e", status: "wait", ...event })
      assert.equal(kindOf(tx(b.file, check(1, { run: "gh pr view 5", expect: "x", pr: "5" }, "e"))), "invalid", JSON.stringify(event))
      const refused = runIn(b.file, ["step-check", "e", "1", "--run", "gh pr view 5", "--expect", "x", "--pr", "5"])
      assert.equal(refused.code, 1, JSON.stringify(event))
      assert.match(refused.stderr, /사건 단계/)
    }
    seed(b.file, base())
    assert.equal(kindOf(tx(b.file, check(9, other))), "invalid")
    // 모자란 인자와 빈 값은 CLI 가 사용법 오류로 막는다. 동작 적용은 이 검사를 하지 않는다
    for (const args of [
      ["step-check", "a", "2", "--run", "gh pr view 1", "--expect", "x"],
      ["step-check", "a", "2", "--run", " ", "--expect", "x", "--pr", "1"],
      ["step-check", "a", "2", "--run", "gh pr view 1", "--expect", "", "--pr", "1"],
      ["step-check", "a", "2", "--run", "gh pr view 1", "--expect", "x", "--pr", "1, 2"],
      ["step-check", "a", "2", "--clear", "--pr", "1"],
      ["step-check", "a", "--run", "gh pr view 1", "--expect", "x", "--pr", "1"],
      ["set", "a", "--run", "x"],
    ])
      assert.equal(runIn(b.file, args).code, 2, args.join(" "))
    assert.equal(checksOf(b.file), undefined)
  } finally {
    b.cleanup()
  }
})

test("clear-done 은 확인의 단계 번호를 새 번호로 바꾸고 지운 단계의 확인은 뺀다", () => {
  const b = tempBoard()
  try {
    seed(b.file, { ...base(), checks: [{ step: 1, run: "gh pr view 1", expect: "x", pr: "1", attachedAt: "2026-12-06T00:00:00.000Z" }] })
    attach(b.file)
    ok(b.file, { kind: "clear-done", id: "a" })
    assert.deepEqual(
      checksOf(b.file)!.map((one) => [one.step, one.run]),
      [[1, "gh release view v1.2.0"]],
    )
  } finally {
    b.cleanup()
  }
})

test("확인 통과 반영(--auto check)을 되돌리면 단계가 다시 열리고 그 단계의 확인이 지워진다", () => {
  const b = tempBoard()
  try {
    seed(b.file, base())
    attach(b.file)
    attach(b.file, 3)
    ok(b.file, { kind: "step", id: "a", number: 2, auto: { kind: "check", pr: "1283", extend: false } })
    const record = itemOf(b.file, "a")?.["auto-undo"] as Record<string, any>
    assert.equal(record.kind, "check")
    assert.equal(record.after.lines["2"].done, true)
    const undo = ok(b.file, { kind: "undo", id: "a" })
    assert.deepEqual(valueOf(undo), { undone: { id: "a", kind: "check", pr: "1283" } })
    const after = itemOf(b.file, "a")!
    assert.deepEqual(after.details, base().details)
    // 다시 연 2 번 단계의 확인만 지운다. 확인 통과는 PR 을 되돌린 PR 로 남기지 않는다
    assert.deepEqual(
      (after.checks as Record<string, unknown>[]).map((one) => one.step),
      [3],
    )
    assert.equal(after["auto-undone"], undefined)
  } finally {
    b.cleanup()
  }
})

test("보드 창의 단계 줄은 확인이 붙은 열린 단계에만 확인 표시를 단다", () => {
  const rows = stepRows({
    ...base(),
    checks: [
      { step: 2, run: "x", expect: "y", pr: "1" },
      { step: 1, run: "x", expect: "y", pr: "1" },
    ],
  })
  assert.deepEqual(
    rows.map((row: { check?: boolean }) => row.check ?? false),
    [false, true, false],
  )
})
