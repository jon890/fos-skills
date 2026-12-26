// 엄격 쓰기(--exact)와 지문(--if-rev, 동작의 guard.rev)을 저장소 interface(transact)로 본다.
// 거절 글, 빈 stdout, view 출력, 사용법 오류와 줄임 옵션은 runIn 으로 본다. ADR-029 의 확인 방법이 이 파일을 가리킨다
import assert from "node:assert/strict"
import { existsSync, readFileSync, writeFileSync } from "node:fs"
import { test } from "node:test"
import { linesRev } from "../../../modules/work-board/item.ts"
import { tempBoard } from "./board-run.ts"
import { runIn } from "./board-main-run.ts"
import { itemOf, kindOf, seed, tx, valueOf, type BoardOp } from "./board-tx.ts"

const row = (file: string, id: string) => itemOf(file, id) as Record<string, any>

const ok = (file: string, ...ops: BoardOp[]) => {
  const r = tx(file, ...ops)
  assert.equal(kindOf(r), "ok", JSON.stringify(r))
  return r
}

test("엄격 set 은 명시한 빈 상태를 거절하고 상태 생략과 기존 호출은 유지한다", () => {
  const t = tempBoard()
  try {
    seed(t.file, { id: "a", status: "wait", title: "기존 제목" })
    const before = readFileSync(t.file, "utf8")
    assert.equal(kindOf(tx(t.file, { kind: "set", id: "a", status: "", exact: true })), "invalid")
    assert.equal(readFileSync(t.file, "utf8"), before)
    const refused = runIn(t.file, ["set", "a", "", "--exact"])
    assert.equal(refused.code, 1)
    assert.match(refused.stderr, /status 는 decide\|doing\|wait\|done 중 하나다/)
    assert.equal(refused.stdout, "")
    assert.equal(readFileSync(t.file, "utf8"), before)
    ok(t.file, { kind: "set", id: "a", fields: { title: "바꾼 제목" }, exact: true })
    assert.equal(row(t.file, "a").status, "wait")
    assert.equal(row(t.file, "a").title, "바꾼 제목")
    ok(t.file, { kind: "set", id: "a", status: "" })
    assert.equal(row(t.file, "a").status, "wait")
    // 엄격하지 않은 set 은 결과 JSON 을 내지 않는다
    const normal = runIn(t.file, ["set", "a", ""])
    assert.equal(normal.code, 0)
    assert.equal(normal.stdout, "")
  } finally {
    t.cleanup()
  }
})

test("엄격 set 은 없는 항목을 만들지 않고 기존 진행률 검사를 지킨다", () => {
  const t = tempBoard()
  try {
    assert.equal(kindOf(tx(t.file, { kind: "set", id: "nope", status: "doing", exact: true })), "no-item")
    assert.ok(!existsSync(t.file))
    seed(t.file, { id: "a", status: "wait" })
    const normalKind = kindOf(tx(t.file, { kind: "set", id: "a", status: "doing" }))
    assert.equal(normalKind, "needs-progress")
    assert.equal(kindOf(tx(t.file, { kind: "set", id: "a", status: "doing", exact: true })), normalKind)
    // 엄격 여부와 관계없이 같은 거절 글을 낸다
    const normal = runIn(t.file, ["set", "a", "doing"]),
      exact = runIn(t.file, ["set", "a", "doing", "--exact"])
    assert.equal(normal.code, 1)
    assert.equal(exact.code, 1)
    assert.equal(exact.stderr, normal.stderr)
    const result = ok(t.file, { kind: "set", id: "a", status: "wait", exact: true })
    assert.deepEqual(valueOf(result), { id: "a", status: "wait", was: "wait", progress: null, rev: linesRev(undefined), lines: [] })
    const shown = runIn(t.file, ["set", "a", "wait", "--exact"])
    assert.equal(shown.code, 0)
    assert.deepEqual(JSON.parse(shown.stdout), { id: "a", status: "wait", was: "wait", progress: null, rev: linesRev(undefined), lines: [] })
    assert.equal(shown.stdout.trim().split("\n").length, 1)
    assert.equal(runIn(t.file, ["set", "nope", "wait"]).stdout, "")
    assert.ok(row(t.file, "nope"))
  } finally {
    t.cleanup()
  }
})
test("엄격 step 은 없는 번호와 중복 번호를 거절하며 되돌림과 decide 전환을 지킨다", () => {
  const t = tempBoard()
  try {
    seed(t.file, { id: "a", status: "decide", details: ["1. 구현", "2. 리뷰", "3. 머지", "9.머지"] })
    const before = readFileSync(t.file, "utf8")
    assert.equal(kindOf(tx(t.file, { kind: "step", id: "a", number: 9, exact: true })), "invalid")
    assert.equal(readFileSync(t.file, "utf8"), before)
    const missing = runIn(t.file, ["step", "a", "9", "--exact"])
    assert.equal(missing.code, 1)
    assert.match(missing.stderr, /9 번 단계가 없다. 있는 번호: 1 2 3/)
    assert.equal(readFileSync(t.file, "utf8"), before)
    let value = valueOf(ok(t.file, { kind: "step", id: "a", number: 2, exact: true })) as Record<string, any>
    assert.equal(value.number, 2)
    assert.equal(value.lines[1].done, true)
    value = valueOf(ok(t.file, { kind: "step", id: "a", number: 2, undo: true, exact: true })) as Record<string, any>
    assert.equal(value.lines[1].done, false)
    assert.equal(value.status, "decide")
    seed(t.file, { id: "a", details: ["2. 리뷰", "2. 둘째"] })
    const duplicate = readFileSync(t.file, "utf8")
    assert.equal(kindOf(tx(t.file, { kind: "step", id: "a", number: 2, exact: true })), "invalid")
    assert.equal(readFileSync(t.file, "utf8"), duplicate)
    ok(t.file, { kind: "step", id: "a", number: 2 })
    seed(t.file, { id: "a", status: "decide", details: ["1. 결정"] })
    value = valueOf(ok(t.file, { kind: "step", id: "a", number: 1, exact: true })) as Record<string, any>
    assert.equal(value.status, "done")
    assert.equal(value.was, "decide")
    value = valueOf(ok(t.file, { kind: "step", id: "a", number: 1, undo: true, exact: true })) as Record<string, any>
    assert.equal(value.status, "done")
  } finally {
    t.cleanup()
  }
})
test("view 는 읽기만 하고 세는 쪽의 번호, 진행률과 지문을 낸다", () => {
  const t = tempBoard()
  try {
    const one = { id: "a", status: "doing", details: ["✓ 1. 구현", "2. 리뷰", "3. 머지", "참고", "  "], next: ["4. 다른 쪽"] }
    seed(t.file, one)
    writeFileSync(`${t.file}.lock`, "other")
    const before = readFileSync(t.file, "utf8"),
      result = runIn(t.file, ["view", "a"])
    assert.equal(result.code, 0)
    const view = JSON.parse(result.stdout)
    assert.deepEqual(view.progress, [1, 3])
    assert.deepEqual(
      view.lines.map((line: { number: number | null }) => line.number),
      [1, 2, 3, null, null],
    )
    assert.equal(view.lines[4].in, "next")
    assert.equal(readFileSync(t.file, "utf8"), before)
    assert.equal(view.rev, "7794f9b210e1")
    assert.equal(view.rev, linesRev(one))
    assert.equal(runIn(t.file, ["view", "nope"]).code, 1)
    for (const [extra, progress] of [
      [{ progress: "7/10" }, [7, 10]],
      [{}, null],
      [{ next: ["1. 다음"] }, [0, 1]],
    ] as const) {
      seed(t.file, { id: "a", ...extra })
      const got = JSON.parse(runIn(t.file, ["view", "a"]).stdout)
      assert.deepEqual(got.progress, progress)
      if ("next" in extra) {
        assert.equal(got.lines[0].in, "next")
        assert.equal(got.lines[0].number, 1)
      }
    }
    assert.equal(linesRev({ details: ["✓ 1. 구현"] }), linesRev({ details: [{ text: "1. 구현", done: true }] }))
    assert.notEqual(linesRev({ details: ["1. 구현"] }), linesRev({ details: ["✓ 1. 구현"] }))
    assert.notEqual(linesRev({ details: ["1. 구현"] }), linesRev({ details: ["1. 고침"] }))
  } finally {
    t.cleanup()
  }
})
test("읽은 뒤 바뀐 글이나 끝냄 값을 통째 저장으로 덮지 않는다", () => {
  const t = tempBoard()
  try {
    seed(t.file, { id: "a", details: ["1. 구현", "2. 리뷰"] })
    const rev = linesRev(itemOf(t.file, "a"))
    const whole = (guard: string): BoardOp => ({ kind: "set", id: "a", detail: ["1. 구현", "2. 리뷰"], guard: { rev: guard } })
    ok(t.file, whole(rev))
    ok(t.file, { kind: "detail-edit", id: "a", number: 1, text: "1. 바꾼 글" })
    const changed = readFileSync(t.file, "utf8")
    assert.equal(kindOf(tx(t.file, whole(rev))), "stale")
    assert.equal(readFileSync(t.file, "utf8"), changed)
    // 거절 글은 줄이 바뀌었다고 알린다
    const refused = runIn(t.file, ["set", "a", "--detail", "1. 구현", "--detail", "2. 리뷰", "--if-rev", rev])
    assert.equal(refused.code, 1)
    assert.match(refused.stderr, /줄이 바뀌어/)
    assert.equal(readFileSync(t.file, "utf8"), changed)
    const current = JSON.parse(runIn(t.file, ["view", "a"]).stdout).rev
    assert.equal(current, linesRev(itemOf(t.file, "a")))
    ok(t.file, whole(current))
    ok(t.file, { kind: "step", id: "a", number: 1 })
    const marked = readFileSync(t.file, "utf8")
    assert.equal(kindOf(tx(t.file, whole(rev))), "stale")
    assert.equal(readFileSync(t.file, "utf8"), marked)
    assert.equal(kindOf(tx(t.file, { kind: "set", id: "nope", status: "wait", guard: { rev } })), "no-item")
    assert.equal(itemOf(t.file, "nope"), undefined)
  } finally {
    t.cleanup()
  }
})
test("새 옵션의 조합 오류와 기존 줄임 옵션을 구분한다", () => {
  const t = tempBoard()
  try {
    seed(t.file, { id: "a", details: ["1. 구현"] })
    const before = readFileSync(t.file, "utf8")
    for (const args of [
      ["mark", "a", "1", "--exact"],
      ["step", "a", "1", "--if-rev", "x"],
    ]) {
      const result = runIn(t.file, args)
      assert.equal(result.code, 2)
      assert.match(result.stderr, /^사용법: board.ts/)
      assert.equal(readFileSync(t.file, "utf8"), before)
    }
    assert.equal(runIn(t.file, ["set", "a", "wait", "--s", "pr=1,merge=2", "--o", "me"]).code, 0)
    assert.equal(row(t.file, "a").stages, "pr=1,merge=2")
    assert.equal(row(t.file, "a").owner, "me")
  } finally {
    t.cleanup()
  }
})
