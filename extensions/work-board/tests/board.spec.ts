// 단계 줄 처리와 set 규칙, 기본 보드 위치를 확인한다.
// 보드 상태가 바뀌는 규칙은 저장소 interface(tx), 출력 글의 꼴은 board.ts 의 main(runIn) 으로 본다.
// 프로세스를 띄우지 않는다. 함께 쓰는 경쟁은 잠금을 기다리는 함수를 주입해 한 프로세스 안에서 순서를 만들고,
// 기본 보드 위치는 git 작업 트리 최상위를 withGitTop 으로 정해 넣는다(docs/features/board/board-store/design.md 「테스트 옮기기」).
//
// 실행: node --test extensions/work-board/tests/board.spec.ts

import assert from "node:assert/strict"
import { existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { afterEach, beforeEach, describe, test } from "node:test"
import { boardPathIn, boardRoot, defaultBoardPath, legacyBoardIn, withGitTop } from "../../../modules/work-board/path.ts"
import { main } from "../bin/board.ts"
import { linesRev } from "../../../modules/work-board/item.ts"
import { runIn } from "./board-main-run.ts"
import { kindOf, seed, tx, txWith, type BoardOp, type TxResult } from "./board-tx.ts"

type Json = Record<string, unknown>

let tmp: string
let file: string

const rows = (...values: [string, boolean][]) => values.map(([text, done]) => ({ text, done }))

function write(...items: Json[]): void {
  seed(file, ...items)
}

// 출력 글의 꼴을 본다(프로세스 안 main)
function cli(...args: string[]) {
  return runIn(file, args)
}

// 동작을 한 트랜잭션으로 적용하고 반영됐는지 본다
function ok(...ops: BoardOp[]): TxResult {
  const result = tx(file, ...ops)
  assert.equal(kindOf(result), "ok", JSON.stringify(result))
  return result
}

// 거절 종류만 본다
function refused(op: BoardOp): string {
  return kindOf(tx(file, op))
}

function items(): Json[] {
  return (JSON.parse(readFileSync(file, "utf8")) as { items: Json[] }).items
}

function item(id: string): Json {
  const found = items().find((row) => row.id === id)
  assert.ok(found, `항목이 없다: ${id}`)
  return found
}

beforeEach(() => {
  tmp = realpathSync(mkdtempSync(join(tmpdir(), "board-")))
  file = join(tmp, "board.json")
})

afterEach(() => rmSync(tmp, { recursive: true, force: true }))

// 같은 파일에 함께 쓰는 경쟁. 첫 요청이 잠금을 기다리는 사이에 둘째 요청이 먼저 만든다
test("같은 id 를 동시에 만들면 먼저 쓴 항목 하나만 남는다", () => {
  write()
  writeFileSync(`${file}.lock`, "other")
  const create = (title: string): BoardOp => ({ kind: "set", id: "req-repo-1", status: "wait", createOnly: true, fields: { title } })
  let second: TxResult | undefined
  const pause = () => {
    if (second) return
    rmSync(`${file}.lock`)
    second = tx(file, create("둘째 요청"))
  }
  const first = txWith(file, { waitMs: 3000, pause }, create("첫 요청"))
  assert.equal(kindOf(second as TxResult), "ok")
  assert.equal(first.ok, false)
  assert.match(first.ok ? "" : first.refusal.message, /이미 있는 항목이다: req-repo-1/)
  assert.deepEqual(
    items().map(({ id, title }) => [id, title]),
    [["req-repo-1", "둘째 요청"]],
  )
})

describe("step 과 steps", () => {
  test("사건 꼬리표는 steps 출력과 단계 완료 뒤에도 남는다", () => {
    const text = "3. 배포 (#665 deploy)"
    write({ id: "g", status: "doing", details: [text] })
    const r = cli("steps", "g")
    assert.equal(r.code, 0, r.stderr)
    assert.deepEqual(JSON.parse(r.stdout), [{ number: 3, done: false, text }])
    ok({ kind: "step", id: "g", number: 3 })
    assert.deepEqual(item("g").details, [{ text, done: true }])
  })

  test("번호 붙은 next 줄을 찾아 끝내고 --undo 로 되돌린다", () => {
    write({ id: "up", status: "doing", next: "1. 구현\n2. 리뷰 반영\n3. 머지" })
    ok({ kind: "step", id: "up", number: 1 })
    assert.deepEqual(item("up").next, rows(["1. 구현", true], ["2. 리뷰 반영", false], ["3. 머지", false]))
    ok({ kind: "step", id: "up", number: 1, undo: true })
    assert.deepEqual(item("up").next, rows(["1. 구현", false], ["2. 리뷰 반영", false], ["3. 머지", false]))
  })

  test("details 에 단계가 있으면 next 보다 앞선다", () => {
    write({ id: "g", status: "doing", next: "1. 할 일 목록", details: ["1 a", "2 b"] })
    ok({ kind: "step", id: "g", number: 1 })
    assert.deepEqual(item("g").details, rows(["1 a", true], ["2 b", false]))
    assert.deepEqual(item("g").next, rows(["1. 할 일 목록", false]))
  })

  test("체크 상자 줄의 done 값을 바꾼다", () => {
    write({ id: "c", status: "doing", details: ["[ ] 1. a", "[ ] 2) b"] })
    ok({ kind: "step", id: "c", number: 2 })
    assert.deepEqual(item("c").details, rows(["1. a", false], ["2) b", true]))
    ok({ kind: "step", id: "c", number: 2, undo: true })
    assert.deepEqual(item("c").details, rows(["1. a", false], ["2) b", false]))
  })

  test("진행 중 표시를 떼고 done 값으로 바꾼다", () => {
    write({ id: "m", status: "doing", details: ["▶ 1 a", "◇ 2 b"] })
    ok({ kind: "step", id: "m", number: 1 })
    assert.deepEqual(item("m").details, rows(["1 a", true], ["2 b", false]))
  })

  test("없는 번호는 단계 줄 쓰는 법을 알린다", () => {
    write({ id: "x", status: "doing", next: "1. a" })
    const before = readFileSync(file, "utf8")
    assert.equal(refused({ kind: "step", id: "x", number: 4 }), "invalid")
    assert.equal(readFileSync(file, "utf8"), before)
    const r = cli("step", "x", "4")
    assert.equal(r.code, 1, r.stderr)
    assert.ok(r.stderr.includes("4 번 단계 줄이 없다"), r.stderr)
    assert.ok(r.stderr.includes("「4. …」"), r.stderr)
  })

  test("steps 는 세는 줄만 JSON 으로 내고 파일을 고치지 않는다", () => {
    write({ id: "s", status: "doing", details: ["참고: x", "✓ 1 a", "[ ] 2. b #7"] })
    const before = readFileSync(file, "utf8")
    const r = cli("steps", "s")
    assert.equal(r.code, 0, r.stderr)
    assert.equal(r.stdout, '[{"number": 1, "done": true, "text": "1 a"}, {"number": 2, "done": false, "text": "2. b #7"}]\n')
    assert.equal(readFileSync(file, "utf8"), before)
    assert.equal(cli("steps", "none").code, 1)
  })

  test("steps 는 단계 밖의 줄을 stderr 에 mark 번호와 함께 내고 stdout JSON 은 그대로다", () => {
    write({ id: "s", status: "doing", details: ["참고: x", "✓ 1 a"], next: ["결정: y"] })
    const r = cli("steps", "s")
    assert.equal(r.code, 0, r.stderr)
    assert.equal(r.stdout, '[{"number": 1, "done": true, "text": "1 a"}]\n')
    assert.equal(r.stderr, "단계 밖의 줄(mark 번호):\n    1   참고: x\n    3   결정: y\n")
  })

  test("steps 는 단계 밖의 줄이 없으면 stderr 를 비운다", () => {
    write({ id: "s", status: "doing", next: "1. a\n2. b" })
    const r = cli("steps", "s")
    assert.equal(r.code, 0, r.stderr)
    assert.equal(r.stderr, "")
  })
})

describe("mark", () => {
  test("번호 없는 줄을 끝내고 --undo 로 되돌린다. 번호는 details 다음 next 순서다", () => {
    write({ id: "n", status: "wait", details: ["참고 a", "1 b"], next: ["결정 c"] })
    ok({ kind: "mark", id: "n", number: 3 })
    assert.deepEqual(item("n").details, rows(["참고 a", false], ["1 b", false]))
    assert.deepEqual(item("n").next, rows(["결정 c", true]))
    ok({ kind: "mark", id: "n", number: 1 })
    assert.deepEqual(item("n").details, rows(["참고 a", true], ["1 b", false]))
    ok({ kind: "mark", id: "n", number: 3, undo: true })
    assert.deepEqual(item("n").next, rows(["결정 c", false]))
    assert.equal(item("n").status, "wait")
  })

  test("decide 항목의 마지막 줄을 끝내면 done 이 되고 --undo 는 status 를 바꾸지 않는다", () => {
    write({ id: "d", status: "decide", details: ["A 를 고를지", "B 를 고를지"] })
    ok({ kind: "mark", id: "d", number: 1 })
    assert.equal(item("d").status, "decide")
    ok({ kind: "mark", id: "d", number: 2 })
    assert.equal(item("d").status, "done")
    ok({ kind: "mark", id: "d", number: 2, undo: true })
    assert.deepEqual(item("d").details, rows(["A 를 고를지", true], ["B 를 고를지", false]))
    assert.equal(item("d").status, "done")
  })

  test("빈 줄은 mark 번호에서 건너뛰고, 남은 줄을 모두 끝내면 빈 줄이 있어도 done 이 된다", () => {
    write({ id: "d", status: "decide", details: ["A 를 고를지", "", "   "], next: ["B 를 고를지"] })
    ok({ kind: "mark", id: "d", number: 1 })
    assert.equal(item("d").status, "decide")
    ok({ kind: "mark", id: "d", number: 2 })
    assert.deepEqual(item("d").next, rows(["B 를 고를지", true]))
    assert.equal(item("d").status, "done")
    assert.equal(refused({ kind: "mark", id: "d", number: 3 }), "invalid")
    const missing = cli("mark", "d", "3")
    assert.equal(missing.code, 1)
    assert.ok(missing.stderr.includes("줄은 2 개다"), missing.stderr)
  })

  test("step 으로 decide 항목의 줄을 모두 끝내도 done 이 된다", () => {
    write({ id: "d", status: "decide", next: "1. 정하기" })
    ok({ kind: "step", id: "d", number: 1 })
    assert.equal(item("d").status, "done")
  })

  test("decide 가 아닌 항목은 줄이 모두 끝나도 status 를 바꾸지 않는다", () => {
    write({ id: "w", status: "wait", next: "확인" })
    ok({ kind: "mark", id: "w", number: 1 })
    assert.equal(item("w").status, "wait")
  })

  test("없는 줄 번호는 거절하고 보드를 고치지 않는다", () => {
    write({ id: "x", status: "decide", next: "결정" })
    const before = readFileSync(file)
    for (const n of [0, 2]) {
      assert.equal(refused({ kind: "mark", id: "x", number: n }), "invalid", String(n))
      const r = cli("mark", "x", String(n))
      assert.equal(r.code, 1, `${n}: ${r.stderr}`)
      assert.ok(r.stderr.includes(`${n} 번 줄이 없다`), r.stderr)
    }
    // 번호를 빠뜨린 명령은 CLI 가 받은 그대로 동작에 넘겨 거절된다
    assert.equal(cli("mark", "x").code, 1)
    assert.equal(refused({ kind: "mark", id: "none", number: 1 }), "no-item")
    assert.deepEqual(readFileSync(file), before)
  })
})

describe("set", () => {
  test("진행률 없는 doing 은 거절하고 보드를 고치지 않는다", () => {
    write({ id: "old", status: "wait", title: "옛 항목" })
    assert.equal(refused({ kind: "set", id: "old", status: "doing" }), "needs-progress")
    assert.equal(item("old").status, "wait")
    assert.equal(refused({ kind: "set", id: "new", status: "doing", fields: { title: "새 항목" } }), "needs-progress")
    assert.deepEqual(
      items().map((row) => row.id),
      ["old"],
    )
    const r = cli("set", "old", "doing")
    assert.equal(r.code, 1, r.stderr)
    assert.ok(r.stderr.includes("진행률이 필요하다"), r.stderr)
    assert.ok(r.stderr.includes("--next '1. 구현'"), r.stderr)
    assert.ok(r.stderr.includes("--progress"), r.stderr)
  })

  test("단계 줄이나 --progress 가 있으면 doing 을 받는다", () => {
    write()
    ok({ kind: "set", id: "a", status: "doing", next: ["1. 구현", "2. 머지"] })
    assert.deepEqual(item("a").next, rows(["1. 구현", false], ["2. 머지", false]))
    ok({ kind: "set", id: "b", status: "doing", fields: { progress: "2/5" } })
    ok({ kind: "set", id: "c", status: "doing", detail: ["✓ 1 a", "2 b"] })
  })

  test("표시를 done 값으로 바꾸고 빈 값은 칸을 지운다", () => {
    ok({ kind: "set", id: "a", status: "doing", next: ["[X] 1. 구현\n[ ] 2. 머지"], detail: ["✓ 참고", "▶ 3 검증", "◇ 4 배포"] })
    assert.deepEqual(item("a").next, rows(["1. 구현", true], ["2. 머지", false]))
    assert.deepEqual(item("a").details, rows(["참고", true], ["3 검증", false], ["4 배포", false]))
    ok({ kind: "set", id: "a", status: "wait", next: [""], detail: [""] })
    assert.equal("next" in item("a"), false)
    assert.equal("details" in item("a"), false)
  })

  test("섞인 형식은 쓸 때 옮기고 객체의 done 값은 지킨다", () => {
    write({ id: "a", status: "doing", details: ["[x] 1 a", { text: "2 b", done: false }, { text: "3 c", done: true }, "참고"] }, { id: "b", status: "wait", next: "✓ 1 d" })
    let before = readFileSync(file)
    assert.ok(cli("list").stdout.split("\n")[0].endsWith("2/3 (67%)"))
    assert.deepEqual(readFileSync(file), before)
    ok({ kind: "step", id: "a", number: 2 })
    assert.deepEqual(item("a").details, rows(["1 a", true], ["2 b", true], ["3 c", true], ["참고", false]))
    assert.deepEqual(item("b").next, rows(["1 d", true]))
    before = readFileSync(file)
    assert.equal(refused({ kind: "step", id: "a", number: 9 }), "invalid")
    assert.deepEqual(readFileSync(file), before)
  })

  // --progress 와 --stages 의 꼴은 CLI adapter(board.ts main)가 동작을 만들기 전에 본다
  test("--progress 는 분수여야 한다", () => {
    write()
    const r = cli("set", "a", "doing", "--progress", "거의 완료")
    assert.equal(r.code, 1, r.stderr)
    assert.ok(r.stderr.includes("끝낸단계/전체단계"), r.stderr)
  })

  test("옛 doing 항목은 set 할 때까지 그대로 둔다", () => {
    write({ id: "old", status: "doing", progress: "거의 완료" }, { id: "w", status: "wait" })
    ok({ kind: "set", id: "w", fields: { title: "대기" } })
    assert.equal(item("old").status, "doing")
    assert.equal(refused({ kind: "set", id: "old", fields: { pr: "#1" } }), "needs-progress")
    ok({ kind: "set", id: "old", status: "done" })
  })

  test("쓴 파일은 한 칸 들여쓰기에 한글을 그대로 둔다", () => {
    write({ id: "old", status: "wait", title: "옛 항목", note: { tags: [], n: 2 } })
    ok({ kind: "set", id: "a", status: "doing", next: ["1. 구현"], fields: { pr: "#1" } })
    const text = readFileSync(file, "utf8")
    // 칸마다 시각을 따로 적으므로 초가 넘어가면 값이 서로 다르다. 형식이 맞는 시각만 <at> 으로 바꿔 비교한다
    const stamped = text.replace(/"(createdAt|stepAt|updatedAt)": "\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}[+-]\d{2}:\d{2}"/g, '"$1": "<at>"')
    // 한 칸 들여쓰기, 빈 목록은 [], 한글은 그대로, 끝 줄바꿈 없음
    const expected = [
      "{",
      ' "items": [',
      "  {",
      '   "id": "old",',
      '   "status": "wait",',
      '   "title": "옛 항목",',
      '   "note": {',
      '    "tags": [],',
      '    "n": 2',
      "   }",
      "  },",
      "  {",
      '   "id": "a",',
      '   "title": "a",',
      '   "createdAt": "<at>",',
      '   "status": "doing",',
      '   "pr": 1,',
      '   "next": [',
      "    {",
      '     "text": "1. 구현",',
      '     "done": false',
      "    }",
      "   ],",
      '   "stepAt": "<at>"',
      "  }",
      " ],",
      ' "updatedAt": "<at>"',
      "}",
    ].join("\n")
    assert.equal(stamped, expected)
  })

  test("--pr 과 --merged-pr 은 # 유무와 상관없이 PR 번호 하나는 숫자로, 여럿은 문자열로 저장한다", () => {
    write({ id: "a", status: "wait" })
    const cases: [string, unknown][] = [
      ["#555", 555],
      ["555", 555],
      [" #492, #495 ", "492, 495"],
      ["492/495", "492, 495"],
      ["곧 연다", "곧 연다"],
    ]
    for (const [given, want] of cases) {
      ok({ kind: "set", id: "a", fields: { pr: given, "merged-pr": given } })
      const saved = item("a")
      assert.deepEqual([saved.pr, saved["merged-pr"]], [want, want], given)
    }
  })

  test("--stages 는 사건과 단계 번호의 짝만 받고 빈 값은 칸을 지운다", () => {
    write({ id: "a", status: "wait" })
    ok({ kind: "set", id: "a", fields: { stages: "pr=1,merge=2,deploy=3,release=4" } })
    assert.equal(item("a").stages, "pr=1,merge=2,deploy=3,release=4")
    for (const bad of ["qa=1", "pr=x", "pr=1;merge=2"]) {
      const r = cli("set", "a", "--stages", bad)
      assert.equal(r.code, 1, bad)
      assert.ok(r.stderr.includes("--stages"), r.stderr)
    }
    assert.equal(item("a").stages, "pr=1,merge=2,deploy=3,release=4")
    ok({ kind: "set", id: "a", fields: { stages: "" } })
    assert.equal("stages" in item("a"), false)
  })

  test("--task 는 http 나 https 주소만 받고 빈 값은 칸을 지운다", () => {
    write({ id: "a", status: "wait" })
    const url = "https://example.dooray.com/project/tasks/1234567890123456789"
    ok({ kind: "set", id: "a", fields: { task: url } })
    assert.equal(item("a").task, url)
    assert.equal(refused({ kind: "set", id: "a", fields: { task: "example.dooray.com/project/tasks/1" } }), "invalid")
    const r = cli("set", "a", "--task", "example.dooray.com/project/tasks/1")
    assert.equal(r.code, 1)
    assert.ok(r.stderr.includes("--task"), r.stderr)
    assert.equal(item("a").task, url)
    ok({ kind: "set", id: "a", fields: { task: "" } })
    assert.equal("task" in item("a"), false)
  })

  test("id 는 타입까지 같을 때만 맞는다", () => {
    write({ id: 1, status: "wait", title: "숫자 id" })
    const r = cli("steps", "1")
    assert.equal(r.code, 1, r.stderr)
    assert.ok(r.stderr.includes("항목이 없다: 1"), r.stderr)
    ok({ kind: "del", id: "1" })
    assert.deepEqual(
      items().map((row) => row.id),
      [1],
    )
  })

  test("옵션은 고유 접두로 줄여 쓸 수 있다", () => {
    write()
    const r = cli("set", "a", "wait", "--tit", "줄임")
    assert.equal(r.code, 0, r.stderr)
    assert.equal(item("a").title, "줄임")
  })
})

// 실제 프로세스의 --help 종료 코드 0 과 사용법 오류 2 는 board-cli.spec.ts 가 본다
describe("사용법", () => {
  for (const flag of ["--help", "-h", "--he"]) {
    test(`${flag} 는 사용법을 stdout 에 내고 0 이다`, () => {
      const r = cli("set", flag)
      assert.equal(r.code, 0, r.stderr)
      assert.ok(r.stdout.startsWith("사용법: board.ts {set,detail-edit,detail-add,"), r.stdout)
      assert.ok(r.stdout.includes("board.ts detail-edit <id> <n>"), r.stdout)
      assert.ok(r.stdout.includes("board.ts detail-add <id>"), r.stdout)
      assert.ok(r.stdout.includes("board.ts steps <id>"), r.stdout)
      assert.ok(r.stdout.includes("board.ts mark <id> <n>"), r.stdout)
      assert.equal(existsSync(file), false, "도움말인데 보드를 만들었다")
    })
  }

  test("모르는 명령과 옵션은 사용법 오류 2 이고 보드를 만들지 않는다", () => {
    for (const args of [["show"], ["list", "--bogus"], ["set", "a", "wait", "--p", "x"]]) {
      const r = cli(...args)
      assert.equal(r.code, 2, `${args.join(" ")}: ${r.stderr}`)
      assert.ok(r.stderr.startsWith("사용법: board.ts"), r.stderr)
    }
    assert.equal(existsSync(file), false)
  })
})

describe("list", () => {
  test("항목마다 진행률을 붙인다", () => {
    write({ id: "a", status: "doing", next: "✓ 1. a\n[x] 2. b\n3. c" }, { id: "b", status: "doing", progress: "1/4" }, { id: "c", status: "wait" })
    // 줄 표시는 들여쓰기로 시작하므로 항목 줄만 고른다
    const lines = cli("list")
      .stdout.split("\n")
      .filter((line) => line && !line.startsWith(" "))
    assert.ok(lines[0].endsWith("2/3 (67%)"), lines[0])
    assert.ok(lines[1].endsWith("1/4 (25%)"), lines[1])
    assert.ok(lines[2].endsWith("진행률 없음"), lines[2])
  })

  test("항목 줄 아래에 details 와 next 의 모든 줄을 mark 번호와 끝냄 표시로 낸다", () => {
    write({ id: "a", status: "decide", details: ["✓ 1. a", "참고 b"], next: ["결정 c"] }, { id: "b", status: "wait" })
    const lines = cli("list").stdout.split("\n")
    assert.ok(lines[0].startsWith("decide  a"), lines[0])
    assert.deepEqual(lines.slice(1, 4), ["    1 ✓ 1. a", "    2   참고 b", "    3   결정 c"])
    assert.ok(lines[4].startsWith("wait    b"), lines[4])
    assert.equal(lines[5], "")
  })

  test("딱 반인 백분율은 옛 명령처럼 짝수 쪽으로 반올림한다", () => {
    write({ id: "a", status: "doing", progress: "1/8" })
    assert.ok(cli("list").stdout.split("\n")[0].endsWith("1/8 (12%)"))
  })
})

// 기본 보드 위치는 --file 없이 cwd, HOME, git 작업 트리 최상위에서 정해진다.
// 작업 트리 최상위를 찾는 것은 git 이 맡는 동작이라 withGitTop 으로 정해 넣고, 그 뒤의 고르기와 쓰기를 본다.
// 「import 해도 명령이 돌지 않는다」 는 board-cli.spec.ts 의 같은 계약 사례로 합쳤다
describe("기본 보드 위치", () => {
  // --file 없이 main 을 부른다. HOME 은 io.env 로 넘긴다
  function runDefault(cwd: string, top: string, env: Record<string, string>, ...args: string[]) {
    let stderr = ""
    const io = {
      stdout: () => {},
      stderr: (text: string) => {
        stderr += text
      },
      env,
      cwd,
    }
    const code = withGitTop(
      () => top,
      () => main(args, io),
    )
    return { code, stderr }
  }

  test("git 작업 트리의 기본 보드는 옛 .omc 보드가 있어도 .orch/board.json 이다", () => {
    const repo = join(tmp, "repo")
    mkdirSync(join(repo, "sub"), { recursive: true })
    assert.equal(
      withGitTop(
        () => repo,
        () => defaultBoardPath(join(repo, "sub")),
      ),
      join(repo, ".orch/board.json"),
    )
    mkdirSync(join(repo, ".omc/handoffs"), { recursive: true })
    writeFileSync(join(repo, ".omc/board.json"), "{}")
    assert.equal(boardPathIn(repo), join(repo, ".orch/board.json"))
    assert.equal(legacyBoardIn(repo), join(repo, ".omc/board.json"))
    writeFileSync(join(repo, ".omc/handoffs/board.json"), "{}")
    assert.equal(legacyBoardIn(repo), join(repo, ".omc/handoffs/board.json"))
    mkdirSync(join(repo, ".orch"))
    writeFileSync(join(repo, ".orch/board.json"), "{}")
    assert.equal(legacyBoardIn(repo), null)
  })

  test("git 밖에서 기본 위치는 홈이고 옛 홈 보드는 읽지 않고 옮길 자리를 알린다", () => {
    const plain = join(tmp, "plain")
    const home = join(tmp, "home")
    mkdirSync(plain)
    assert.equal(
      withGitTop(
        () => "",
        () => boardRoot(plain, home),
      ),
      home,
    )
    const set = (id: string) => runDefault(plain, "", { HOME: home }, "set", id, "wait")
    assert.equal(set("new").code, 0)
    assert.ok(existsSync(join(home, ".orch/board.json")))
    rmSync(join(home, ".orch/board.json"))
    mkdirSync(join(home, ".omc"))
    writeFileSync(join(home, ".omc/board.json"), '{"items":[]}')
    const legacy = set("legacy")
    assert.equal(legacy.code, 0)
    assert.match(legacy.stderr, /옛 위치의 보드 .*\.omc\/board\.json 는 읽지 않는다/)
    assert.ok(legacy.stderr.includes(join(home, ".orch/board.json")), legacy.stderr)
    assert.deepEqual(JSON.parse(readFileSync(join(home, ".omc/board.json"), "utf8")).items, [])
    assert.equal(JSON.parse(readFileSync(join(home, ".orch/board.json"), "utf8")).items[0].id, "legacy")
    assert.equal(existsSync(join(plain, ".orch")), false)
  })

  test("--file 이 없으면 기본 위치에 쓴다", () => {
    const repo = join(tmp, "repo")
    mkdirSync(repo)
    const done = runDefault(repo, repo, {}, "set", "a", "wait")
    assert.equal(done.code, 0, done.stderr)
    const saved = JSON.parse(readFileSync(join(repo, ".orch/board.json"), "utf8")) as { items: Json[]; updatedAt: string }
    assert.deepEqual(saved.items, [{ id: "a", title: "a", createdAt: saved.updatedAt, status: "wait", stepAt: saved.updatedAt }])
    assert.match(saved.updatedAt, /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}[+-]\d{2}:\d{2}$/)
  })
})

describe("stepAt", () => {
  const OLD = "2000-01-01T00:00:00+09:00"
  const board_ = () => JSON.parse(readFileSync(file, "utf8")) as { updatedAt: string; items: Json[] }

  test("새 항목은 stepAt 을 updatedAt 과 같은 시각으로 남긴다 (docs/features/board/board-decision-box R6)", () => {
    writeFileSync(file, JSON.stringify({ items: [] }), "utf8")
    ok({ kind: "set", id: "n", status: "doing", next: ["1. a"] })
    const saved = board_()
    assert.ok(saved.items[0].stepAt)
    assert.equal(saved.items[0].stepAt, saved.updatedAt)
  })

  test("step 과 mark 와 status 바꾸기는 stepAt 을 새로 남긴다 (R6)", () => {
    const ops: BoardOp[] = [
      { kind: "step", id: "n", number: 1 },
      { kind: "mark", id: "n", number: 1 },
      { kind: "set", id: "n", status: "wait" },
    ]
    for (const op of ops) {
      write({ id: "n", status: "doing", next: rows(["1. a", false], ["2. b", false]), stepAt: OLD })
      ok(op)
      assert.notEqual(item("n").stepAt, OLD, op.kind)
    }
  })

  test("제목만 바꾸거나 같은 줄을 다시 쓰면 stepAt 이 그대로다 (R6)", () => {
    write({ id: "n", status: "doing", next: rows(["1. a", false]), stepAt: OLD }, { id: "m", status: "wait", title: "m", stepAt: OLD })
    ok({ kind: "set", id: "n", fields: { title: "새 제목" } })
    assert.equal(item("n").stepAt, OLD)
    ok({ kind: "set", id: "n", status: "doing", next: ["1. a"] })
    assert.equal(item("n").stepAt, OLD)
    // 다른 항목을 고쳐도 그대로다
    assert.equal(item("m").stepAt, OLD)
  })

  test("옛 문자열 줄을 객체로 바꾸는 것은 변화로 세지 않는다 (R6)", () => {
    write({ id: "n", status: "doing", next: "1. a" })
    ok({ kind: "set", id: "n", fields: { title: "새 제목" } })
    assert.equal("stepAt" in item("n"), false)
  })
})

describe("set --detail 의 끝냄 표시 보존과 detail-edit, detail-add", () => {
  test("글이 같은 줄은 끝냄 표시를 이어받고 새 줄과 앞 표시가 있는 줄은 따로 정한다", () => {
    write({ id: "k", status: "doing", details: rows(["1. a", true], ["2. b", true], ["3. c", false]) })
    ok({ kind: "set", id: "k", detail: ["1. a", "2. b 고침", "[ ] 3. c", "4. d", "✓ 5. e"] })
    assert.deepEqual(item("k").details, rows(["1. a", true], ["2. b 고침", false], ["3. c", false], ["4. d", false], ["5. e", true]))
  })

  test("같은 글이 여럿이면 앞에서부터 하나씩 이어받는다", () => {
    write({ id: "k", status: "doing", details: rows(["1. x", true], ["2. x", false]) })
    ok({ kind: "set", id: "k", detail: ["1. x", "2. x", "1. x"] })
    assert.deepEqual(item("k").details, rows(["1. x", true], ["2. x", false], ["1. x", false]))
  })

  test("덮어쓰기 전 파일을 .bak 에 한 세대 남긴다", () => {
    write({ id: "k", status: "doing", details: rows(["1. a", true]) })
    const before = readFileSync(file, "utf8")
    ok({ kind: "set", id: "k", detail: ["1. z", "2. y"] })
    assert.equal(readFileSync(`${file}.bak`, "utf8"), before)
  })

  test("줄을 바꾸지 않는 set 은 .bak 을 만들지 않는다", () => {
    write({ id: "k", status: "doing", details: rows(["1. a", true]) })
    ok({ kind: "set", id: "k", fields: { title: "T" } })
    assert.equal(existsSync(`${file}.bak`), false)
  })

  test("detail-edit 은 한 줄의 글만 바꾸고 끝냄 표시를 둔다", () => {
    write({ id: "k", status: "doing", details: rows(["참고", false], ["1. a", true], ["2. b", false]) })
    ok({ kind: "detail-edit", id: "k", number: 2, text: "1. a 고침" })
    assert.deepEqual(item("k").details, rows(["참고", false], ["1. a 고침", true], ["2. b", false]))
    ok({ kind: "detail-edit", id: "k", number: 3, text: "✓ 2. b" })
    assert.deepEqual(item("k").details, rows(["참고", false], ["1. a 고침", true], ["2. b", true]))
  })

  test("detail-edit 은 없는 줄 번호와 빈 글을 거절하고 파일을 고치지 않는다", () => {
    write({ id: "k", status: "doing", details: rows(["1. a", false]) })
    const before = readFileSync(file, "utf8")
    assert.equal(refused({ kind: "detail-edit", id: "k", number: 2, text: "x" }), "invalid")
    assert.equal(refused({ kind: "detail-edit", id: "k", number: 1, text: " " }), "invalid")
    assert.equal(refused({ kind: "detail-edit", id: "none", number: 1, text: "x" }), "no-item")
    assert.equal(readFileSync(file, "utf8"), before)
  })

  test("detail-edit 은 list 가 보여 준 번호의 줄을 고친다. 빈 줄이 앞에 있어도 다른 줄을 건드리지 않는다", () => {
    write({ id: "k", status: "doing", progress: "0/2", details: rows(["", false], ["1. a", false], ["2. b", false]) })
    const shown = cli("list")
    assert.ok(shown.stdout.includes("    1   1. a\n"), shown.stdout)
    ok({ kind: "detail-edit", id: "k", number: 1, text: "1. a 고침" })
    assert.deepEqual(item("k").details, rows(["", false], ["1. a 고침", false], ["2. b", false]))
    ok({ kind: "detail-edit", id: "k", number: 2, text: "2. b 고침" })
    assert.deepEqual(item("k").details, rows(["", false], ["1. a 고침", false], ["2. b 고침", false]))
  })

  test("앞 표시가 있는 줄은 옛 줄을 쓴 것으로 치워, 뒤의 같은 글 줄이 옛 끝냄 상태를 잇지 않는다", () => {
    write({ id: "k", status: "doing", progress: "0/2", details: rows(["x", true], ["x", false]) })
    ok({ kind: "set", id: "k", detail: ["✓ x", "x"] })
    assert.deepEqual(item("k").details, rows(["x", true], ["x", false]))
    write({ id: "k", status: "doing", progress: "0/2", details: rows(["x", true], ["x", false]) })
    ok({ kind: "set", id: "k", detail: ["[ ] x", "x"] })
    assert.deepEqual(item("k").details, rows(["x", false], ["x", false]))
  })

  test("detail-add 는 details 끝에 줄을 더한다", () => {
    write({ id: "k", status: "doing", details: rows(["1. a", true]) })
    ok({ kind: "detail-add", id: "k", text: "2. b" })
    assert.deepEqual(item("k").details, rows(["1. a", true], ["2. b", false]))
    write({ id: "e", status: "doing" })
    ok({ kind: "detail-add", id: "e", text: "1. c" })
    assert.deepEqual(item("e").details, rows(["1. c", false]))
  })
})

test("feature-advance 는 지문이 맞을 때만 PR 과 단계 줄을 함께 바꾼다", () => {
  const original = { id: "a", status: "doing", pr: "77, 78", details: rows(["1. 기능 technical-design", false]) }
  write(original)
  const advance = (rev: string): BoardOp => ({ kind: "feature-advance", id: "a", pr: "77", done: "1", add: "[ask] 기능 implementation 1/1", status: "doing", guard: { rev } })
  const before = readFileSync(file, "utf8")
  assert.equal(refused(advance("old")), "stale")
  assert.equal(readFileSync(file, "utf8"), before)
  ok(advance(linesRev(original)))
  assert.equal(item("a").pr, 78)
  assert.equal(item("a")["merged-pr"], 77)
  assert.equal(item("a").status, "doing")
  assert.deepEqual(item("a").details, rows(["1. 기능 technical-design", true], ["2. [ask] 기능 implementation 1/1", false]))
  const after = readFileSync(file, "utf8")
  // 이미 머지한 PR 이면 지문을 보기 전에 그대로 끝난다
  ok(advance("old"))
  assert.equal(readFileSync(file, "utf8"), after)
})

test("feature-advance 는 더할 단계를 맡은 열린 줄이 있으면 줄을 더하지 않는다", () => {
  const original = { id: "a", status: "doing", pr: "77", details: rows(["1. 기능 technical-design", false], ["2. 기능 implementation 1/4", false]) }
  write(original)
  ok({ kind: "feature-advance", id: "a", pr: "77", done: "1", add: "[ask] 기능 implementation 1/1", status: "doing", guard: { rev: linesRev(original) } })
  assert.equal(item("a")["merged-pr"], 77)
  assert.deepEqual(item("a").details, rows(["1. 기능 technical-design", true], ["2. 기능 implementation 1/4", false]))
})

test("clear-done 은 worker 의 남은 기능 단계 번호를 맞춘다", () => {
  write({ id: "a", status: "doing", details: rows(["1. 기능 spec", true], ["2. 기능 technical-design", false]), workers: [{ worktree: "wt", "feature-steps": "1,2" }] })
  ok({ kind: "clear-done", id: "a" })
  assert.deepEqual(item("a").workers, [{ worktree: "wt", "feature-steps": "1" }])
  assert.deepEqual(item("a").details, rows(["1. 기능 technical-design", false]))
})
