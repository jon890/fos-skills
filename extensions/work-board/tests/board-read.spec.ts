// 읽기 명령의 출력 꼴은 runIn 으로, 쓰기의 상태 규칙(우선순위, 옛 형식 안내)은 저장소 interface(transact)와 파일 바이트로 본다
import assert from "node:assert/strict"
import { readFileSync, writeFileSync } from "node:fs"
import { test } from "node:test"
import { GET_FIELDS } from "../../../modules/work-board/item.ts"
import { readBoard } from "../../../modules/work-board/store.ts"
import { tempBoard } from "./board-run.ts"
import { runIn } from "./board-main-run.ts"
import { kindOf, seed, tx, type BoardOp } from "./board-tx.ts"

// 파일에 저장된 그대로의 항목(읽기 정규화 전)
const raw = (file: string, id: string) => JSON.parse(readFileSync(file, "utf8")).items.find((row: { id: string }) => row.id === id)

const ok = (file: string, ...ops: BoardOp[]) => {
  const r = tx(file, ...ops)
  assert.equal(kindOf(r), "ok", JSON.stringify(r))
  return r
}

test("set 은 우선순위를 숫자로 저장하고 잘못된 값을 거절한다", (t) => {
  const board = tempBoard()
  t.after(board.cleanup)
  seed(board.file, { id: "a", title: "기존 항목", status: "wait", stepAt: "2026-11-27T09:00:00+09:00" })
  const cmd = (...args: string[]) => runIn(board.file, args)
  ok(board.file, { kind: "set", id: "a", priority: "2" })
  assert.deepEqual(raw(board.file, "a"), {
    id: "a",
    title: "기존 항목",
    status: "wait",
    stepAt: "2026-11-27T09:00:00+09:00",
    priority: 2,
  })
  assert.match(cmd("list").stdout, /우선순위 2/)
  assert.equal(JSON.parse(cmd("view", "a").stdout).priority, 2)
  assert.equal(JSON.parse(cmd("get", "a", "priority").stdout).value, "2")
  const before = readFileSync(board.file, "utf8")
  for (const value of ["", "0", "-1", "2.1", "1e2", "0x10", " 2", "text", "9007199254740992"]) {
    assert.equal(kindOf(tx(board.file, { kind: "set", id: "a", priority: value })), "invalid", value)
    assert.equal(readFileSync(board.file, "utf8"), before)
    // 거절 글은 --priority 가 정수여야 한다고 알린다
    const refused = cmd("set", "a", "--priority", value)
    assert.equal(refused.code, 1, refused.stderr)
    assert.match(refused.stderr, /--priority.*정수/)
    assert.equal(readFileSync(board.file, "utf8"), before)
  }
  assert.equal(cmd("list", "--priority", "1").code, 2)
  ok(board.file, { kind: "set", id: "a", priority: "none" })
  assert.ok(!("priority" in raw(board.file, "a")))
  assert.doesNotMatch(cmd("list").stdout, /우선순위/)
})

test("옛 형식 보드(items 객체, goal 상태)는 읽지도 쓰지도 않고 고칠 방법을 안내하며 파일을 보존하고, goal 쓰기는 거절한다", () => {
  const t = tempBoard()
  try {
    const cases: Array<[string, RegExp]> = [
      [JSON.stringify({ items: { old: { id: "old", status: "doing" } } }), /옛 보드 형식이다: items 가 id 로 묶은 객체다\. items 를 항목 객체의 목록/],
      [
        JSON.stringify({
          items: [
            { id: "old", status: "goal" },
            { id: "b", status: "goal" },
          ],
        }),
        /옛 보드 형식이다: status "goal" 항목이 있다\(old, b\)\. 그 항목의 status 를 "doing" 으로 바꾼다/,
      ],
    ]
    for (const [source, guide] of cases) {
      writeFileSync(t.file, source)
      assert.throws(() => readBoard(t.file), guide)
      for (const args of [["list"], ["item", "old"], ["set", "old", "--title", "새 제목"]]) {
        const result = runIn(t.file, args)
        assert.equal(result.code, 1, args.join(" "))
        assert.match(result.stderr, guide, args.join(" "))
        assert.ok(result.stderr.includes(t.file), result.stderr)
      }
      assert.equal(readFileSync(t.file, "utf8"), source)
    }
    // 새 형식 보드에서도 goal 은 쓸 수 있는 상태가 아니다. 거절 글은 쓸 수 있는 상태를 알린다
    seed(t.file, { id: "old", status: "doing", progress: "0/1" })
    const before = readFileSync(t.file, "utf8")
    assert.equal(kindOf(tx(t.file, { kind: "set", id: "old", status: "goal" })), "invalid")
    for (const args of [
      ["set", "old", "goal"],
      ["items", "goal"],
    ]) {
      const result = runIn(t.file, args)
      assert.equal(result.code, 1, result.stderr)
      assert.match(result.stderr, /decide\|doing\|wait\|done/)
    }
    assert.equal(readFileSync(t.file, "utf8"), before)
  } finally {
    t.cleanup()
  }
})

test("get, item, items 는 잠금 없이 저장된 값과 단계 값을 읽는다", () => {
  const t = tempBoard()
  try {
    seed(t.file, { id: "a", status: "doing", pr: 555, details: ["✓ 1. 구현", "2. [ask] 머지 (#70 merge)"] }, { id: "b", status: "done", title: "" }, { id: 99, status: "done" })
    writeFileSync(`${t.file}.lock`, "other")
    const before = readFileSync(t.file, "utf8")
    for (const field of ["status", "title", "owner", "pr", "merged-pr", "branch", "worktree", "task", "stages", "progress", "step"])
      assert.ok(GET_FIELDS.includes(field as (typeof GET_FIELDS)[number]))
    const get = (id: string, field: string, ...rest: string[]) => runIn(t.file, ["get", id, field, ...rest])
    assert.equal(JSON.parse(get("a", "pr").stdout).value, "555")
    assert.equal(JSON.parse(get("a", "title").stdout).value, "a")
    assert.equal(JSON.parse(get("a", "progress").stdout).value, "1/2")
    assert.deepEqual(JSON.parse(get("a", "step", "2").stdout), { id: "a", field: "step", number: 2, value: "2. [ask] 머지 (#70 merge)" })
    assert.equal(get("b", "title").code, 4)
    assert.equal(JSON.parse(get("b", "title").stdout).value, null)
    const view = JSON.parse(runIn(t.file, ["view", "a"]).stdout),
      item = JSON.parse(runIn(t.file, ["item", "a"]).stdout)
    assert.deepEqual(item.lines, view.lines)
    assert.equal(item.pr, 555)
    assert.ok(!("rev" in item))
    assert.ok(!("title" in item))
    assert.deepEqual(
      JSON.parse(runIn(t.file, ["items", "done"]).stdout).map((row: { id: unknown }) => row.id),
      ["b", 99],
    )
    for (const args of [
      ["items", ""],
      ["items", "doing,"],
      ["item", "99"],
      ["get", "missing", "pr"],
    ])
      assert.equal(runIn(t.file, args).code, 1)
    for (const args of [
      ["get", "a"],
      ["get", "a", "foo"],
      ["get", "a", "step"],
      ["get", "a", "pr", "1"],
      ["item", "a", "b"],
    ])
      assert.equal(runIn(t.file, args).code, 2)
    assert.equal(readFileSync(t.file, "utf8"), before)
  } finally {
    t.cleanup()
  }
})

test("list 는 진행 중 항목을 먼저, 같은 상태 안에서는 우선순위순으로 보인다", (t) => {
  const board = tempBoard()
  t.after(board.cleanup)
  const at = "2026-11-27T09:00:00+09:00"
  seed(
    board.file,
    { id: "w-first", title: "대기 먼저", status: "wait", stepAt: at },
    { id: "d-late", title: "진행 낮음", status: "doing", priority: 5, stepAt: at },
    { id: "d-top", title: "진행 높음", status: "doing", priority: 1, stepAt: at },
  )
  const order = (stdout: string) => [...stdout.matchAll(/^(?:doing|wait)\s+(\S+)/gm)].map((m) => m[1])
  assert.deepEqual(order(runIn(board.file, ["list"]).stdout), ["d-top", "d-late", "w-first"])
  assert.deepEqual(
    JSON.parse(runIn(board.file, ["items"]).stdout).map((row: { id: string }) => row.id),
    ["d-top", "d-late", "w-first"],
  )
})
