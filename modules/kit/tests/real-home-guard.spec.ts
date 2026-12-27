// 테스트가 실제 홈의 보드에 쓰지 못하게 막는 보호를 본다. 실제 홈 대신 임시 폴더를 withRealHome 으로 넣어, 막히지 않아도 사용자의 보드는 바뀌지 않는다.
// 프로세스를 띄우지 않는다. 실행 방식마다 Node 가 남기는 argv, execArgv, 환경 변수를 넣어 확인한다.
import assert from "node:assert/strict"
import { existsSync, mkdirSync, readFileSync, symlinkSync, writeFileSync } from "node:fs"
import { join } from "node:path"
import { describe, test, type TestContext } from "node:test"
import { tempDir } from "../../testkit/temp.ts"
import { defaultBoardPath, withGitTop } from "../../work-board/path.ts"
import { transact } from "../../work-board/store.ts"
import { writeFileAtomic } from "../atomic-write.ts"
import { isTestProcess, TEST_MARK, withRealHome, type ProcessShape } from "../real-home-guard.ts"

const shape = (over: Partial<ProcessShape>): ProcessShape => ({ argv: ["node", "/repo/bin/board.ts"], execArgv: [], env: {}, ...over })
const NORMAL = shape({})
const DIRECT = shape({ argv: ["node", "/tmp/b.spec.ts"] })
const TESTS: [string, ProcessShape][] = [
  ["node <파일>.spec.ts 직접 실행", DIRECT],
  ["node <파일>.test.ts 직접 실행", shape({ argv: ["node", "/tmp/b.test.ts"] })],
  ["node --test", shape({ argv: ["node", "/tmp/anything.ts"], env: { NODE_TEST_CONTEXT: "child-v8" } })],
  ["node --test --test-isolation=none", shape({ execArgv: ["--test", "--test-isolation=none"] })],
  ["node --test 가 띄운 자식 프로세스", shape({ env: { NODE_TEST_CONTEXT: "child-v8" } })],
  ["직접 실행한 테스트가 띄운 자식 프로세스", shape({ env: { [TEST_MARK]: "1" } })],
]

function homes(t: TestContext) {
  const home = tempDir("real-home-", t)
  const plain = tempDir("not-a-repo-", t)
  // git 밖 폴더의 기본 보드 경로다. 홈의 보드로 정해진다
  const board = withGitTop(
    () => "",
    () => defaultBoardPath(plain, home),
  )
  assert.equal(board, join(home, ".orch/board.json"))
  return { home, plain, board }
}
const add = (board: string) => transact(board, () => [{ kind: "set", id: "a", status: "wait", fields: { title: "가" } }])

describe("실제 홈 보호", () => {
  for (const [name, process] of TESTS) {
    test(`${name}: 실제 홈 보드에 쓰면 이유와 고치는 법을 담은 오류로 끝나고 파일이 생기지 않는다`, (t) => {
      const { home, board } = homes(t)
      assert.throws(
        () => withRealHome(home, process, () => add(board)),
        (error: Error) => /테스트가 실제 홈의 .*막았다/.test(error.message) && error.message.includes(board) && /고치는 법: .*HOME 을 임시 폴더로/.test(error.message),
      )
      assert.equal(existsSync(join(home, ".orch")), false)
    })
  }

  test("평소 실행은 홈 보드에 그대로 쓴다", (t) => {
    const { home, board } = homes(t)
    assert.equal(withRealHome(home, NORMAL, () => add(board)).ok, true)
    assert.equal(JSON.parse(readFileSync(board, "utf8")).items[0].id, "a")
  })

  test("HOME 을 임시 폴더로 바꾼 테스트는 그 임시 홈의 보드에 쓴다", (t) => {
    const { board } = homes(t)
    assert.equal(withRealHome(tempDir("other-home-", t), DIRECT, () => add(board)).ok, true)
    assert.equal(JSON.parse(readFileSync(board, "utf8")).items[0].id, "a")
  })

  test("홈의 .orch 아래 다른 파일도 막고, 이름이 비슷한 폴더와 홈의 다른 폴더는 막지 않는다", (t) => {
    const { home } = homes(t)
    for (const dir of [".orch/state", ".orch-old", "work/.orch"]) mkdirSync(join(home, dir), { recursive: true })
    withRealHome(home, DIRECT, () => {
      assert.throws(() => writeFileAtomic(join(home, ".orch/state/approvals.json"), "{}"), /막았다/)
      assert.equal(writeFileAtomic(join(home, ".orch-old/board.json"), "{}"), true)
      assert.equal(writeFileAtomic(join(home, "work/.orch/board.json"), "{}"), true)
    })
    assert.equal(existsSync(join(home, ".orch/state/approvals.json")), false)
  })

  test("이름을 바꾼 홈 폴더 .foreman 에도 쓰지 못한다", (t) => {
    const { home, plain } = homes(t)
    mkdirSync(join(home, ".foreman/store-gate"), { recursive: true })
    writeFileSync(join(home, ".foreman/store-gate/root.json"), "{}")
    writeFileSync(join(home, ".orch"), "")
    const board = withGitTop(
      () => "",
      () => defaultBoardPath(plain, home),
    )
    assert.equal(board, join(home, ".foreman/board.json"))
    assert.throws(() => withRealHome(home, DIRECT, () => add(board)), /막았다/)
    assert.equal(existsSync(board), false)
    assert.equal(withRealHome(home, NORMAL, () => add(board)).ok, true)
  })

  test("링크를 거친 경로로 실제 홈을 가리켜도 막는다", (t) => {
    const { home } = homes(t)
    const link = join(tempDir("home-link-", t), "home")
    symlinkSync(home, link)
    assert.throws(() => withRealHome(home, DIRECT, () => add(join(link, ".orch/board.json"))), /막았다/)
    assert.throws(() => withRealHome(link, DIRECT, () => add(join(home, ".orch/board.json"))), /막았다/)
    assert.equal(existsSync(join(home, ".orch")), false)
  })

  test("지금 도는 테스트를 테스트로 판별하고 자식이 물려받을 표시를 환경 변수에 남긴다", () => {
    assert.equal(isTestProcess(process), true)
    assert.equal(process.env[TEST_MARK], "1")
  })

  test("이름에 spec 이 들어가도 테스트 파일 꼴이 아니면 평소 실행으로 본다", () => {
    for (const file of ["/repo/spec.ts", "/repo/spec-lint.ts", "/repo/run-tests.ts", "/repo/latest.ts"]) {
      assert.equal(isTestProcess(shape({ argv: ["node", file] })), false, file)
    }
    assert.equal(isTestProcess(shape({ argv: ["node"] })), false)
  })
})
