// board.ts CLI adapter 의 출력 꼴과 종료 코드를 프로세스 안 main 으로 본다.
// 프로세스 경계(import.meta.main 블록이 main 의 반환값을 process.exitCode 로 두는 것)는 그렇게 동작한다고 보고 소스의 꼴만 본다.
// 보드 상태 규칙은 board-store.spec.ts 와 board-ops.spec.ts 가 본다(docs/features/board/board-store/design.md 「테스트 옮기기」)
import assert from "node:assert/strict"
import { readFileSync, writeFileSync } from "node:fs"
import { test } from "node:test"
import { runIn } from "./board-main-run.ts"
import { BOARD, tempBoard, write } from "./board-run.ts"

const withBoard = (body: (file: string) => void, ...items: Record<string, unknown>[]) => {
  const t = tempBoard()
  try {
    write(t.file, ...items)
    body(t.file)
  } finally {
    t.cleanup()
  }
}

test("list 는 상태와 id 칸을 맞추고 줄마다 mark 번호와 끝냄 표시 ✓ 를 붙인다", () =>
  withBoard(
    (file) => {
      const result = runIn(file, ["list"])
      assert.equal(result.code, 0, result.stderr)
      assert.equal(result.stdout, ["doing   a                구현   1/2 (50%)", "    1   참고", "    2 ✓ 1. 구현", "    3   2. 머지", ""].join("\n"))
    },
    { id: "a", status: "doing", title: "구현", details: ["참고", { text: "1. 구현", done: true }, "2. 머지"] },
  ))

test("set --exact 는 결과 JSON 한 줄을 stdout 에 낸다", () =>
  withBoard(
    (file) => {
      const result = runIn(file, ["set", "a", "wait", "--exact"])
      assert.equal(result.code, 0, result.stderr)
      assert.equal(result.stdout.split("\n").length, 2)
      assert.deepEqual(Object.keys(JSON.parse(result.stdout)), ["id", "status", "was", "progress", "rev", "lines"])
    },
    { id: "a", status: "doing", next: ["1. 구현"] },
  ))

test("사건 단계 글이 바뀐 경고가 먼저, 진행률 없음 거절이 뒤에 나오고 종료 코드 1 과 파일이 그대로다", () =>
  withBoard(
    (file) => {
      const before = readFileSync(file, "utf8")
      const result = runIn(file, ["set", "a", "doing", "--detail", "참고 줄"])
      assert.equal(result.code, 1)
      const warned = result.stderr.indexOf("stages 가 가리키는 사건 단계인데 글이 바뀌었다")
      const refused = result.stderr.indexOf("doing 항목에는 진행률이 필요하다")
      assert.ok(warned >= 0 && refused > warned, result.stderr)
      assert.equal(result.stdout, "")
      assert.equal(readFileSync(file, "utf8"), before)
    },
    { id: "a", status: "wait", stages: "merge=2", details: ["1. 구현", "2. 머지"] },
  ))

test('잠금을 잡지 못한 거절 글은 "보드 잠금을" 으로 시작한다', () =>
  withBoard(
    (file) => {
      writeFileSync(`${file}.lock`, "other")
      const result = runIn(file, ["set", "a", "wait"], { BOARD_LOCK_WAIT_MS: "50" })
      assert.equal(result.code, 1)
      assert.match(result.stderr, /^보드 잠금을 0\.05초 안에 잡지 못했다/)
    },
    { id: "a", status: "doing", next: ["1. 구현"] },
  ))

test("steps 는 pyJson 꼴의 단계 목록을 stdout 에, 단계 밖 줄은 mark 번호와 함께 stderr 에 낸다", () =>
  withBoard(
    (file) => {
      const result = runIn(file, ["steps", "a"])
      assert.equal(result.code, 0)
      assert.equal(result.stdout, '[{"number": 1, "done": true, "text": "1. 구현"}]\n')
      assert.equal(result.stderr, "단계 밖의 줄(mark 번호):\n    2   다음 할 일\n")
    },
    { id: "a", status: "doing", details: [{ text: "1. 구현", done: true }], next: ["다음 할 일"] },
  ))

test("--help 는 0, 모르는 명령은 사용법과 2, 없는 항목 step 은 1, 빈 보드 get 은 4 다", () =>
  withBoard(
    (file) => {
      const help = runIn(file, ["--help"])
      assert.equal(help.code, 0)
      assert.match(help.stdout, /^사용법: board\.ts/)
      const unknown = runIn(file, ["nope"])
      assert.equal(unknown.code, 2)
      assert.match(unknown.stderr, /^사용법: board\.ts[\s\S]*board\.ts: error: cmd 는/)
      assert.equal(runIn(file, ["step", "missing", "1"]).code, 1)
      const empty = runIn(file, ["get", "a", "owner"])
      assert.equal(empty.code, 4)
      assert.deepEqual(JSON.parse(empty.stdout), { id: "a", field: "owner", value: null })
    },
    { id: "a", status: "wait" },
  ))

test("board.ts 를 import 해도 명령이 돌지 않고, 명령은 import.meta.main 블록에서만 main 의 반환값을 종료 코드로 둔다", async () => {
  const before = process.exitCode
  await import(BOARD)
  assert.equal(process.exitCode, before)
  const source = readFileSync(BOARD, "utf8")
  const block = source.slice(source.indexOf("if (import.meta.main) {"))
  assert.match(block, /^if \(import\.meta\.main\) \{\n {2}try \{\n {4}process\.exitCode = main\(process\.argv\.slice\(2\)\)/)
  assert.equal(source.match(/main\(process\.argv/g)?.length, 1)
})
