import assert from "node:assert/strict"
import { existsSync, mkdirSync, readFileSync, statSync, writeFileSync } from "node:fs"
import { join } from "node:path"
import { test, type TestContext } from "node:test"
import { boardSnapshot, homeBoardNote, nodeTestEnv } from "../../../scripts/run-tests.ts"
import { defaultBoardPath, withGitTop } from "../../work-board/path.ts"
import { tempDir } from "../temp.ts"

function fixture(t: TestContext) {
  const home = tempDir("runner-home-", t)
  const board = join(home, ".orch/board.json")
  mkdirSync(join(home, ".orch"), { recursive: true })
  writeFileSync(board, "{}")
  return { home, board }
}

test("실행기가 넘기는 임시 홈에서 git 밖 폴더의 기본 보드는 비어 있다", (t) => {
  const { home, board } = fixture(t)
  const before = statSync(board, { bigint: true }).mtimeNs
  const testHome = tempDir("runner-test-home-", t)
  const env = nodeTestEnv({ HOME: home, USERPROFILE: home, ORCH_DIR: home }, testHome, ["example.spec.ts"])
  assert.equal(env.HOME, testHome)
  assert.equal(env.USERPROFILE, testHome)
  assert.equal(env.ORCH_DIR, undefined)
  assert.equal(env.RUN_TESTS_FILES, '["example.spec.ts"]')
  const fallback = withGitTop(
    () => "",
    () => defaultBoardPath(tempDir("runner-cwd-", t), env.HOME),
  )
  assert.equal(fallback, join(testHome, ".orch/board.json"))
  assert.equal(existsSync(fallback), false)
  assert.equal(readFileSync(board, "utf8"), "{}")
  assert.equal(statSync(board, { bigint: true }).mtimeNs, before)
})

test("실행 중에 원래 홈의 보드 파일이 바뀌면 실행기는 알림 줄을 낸다", (t) => {
  const { board } = fixture(t)
  const before = boardSnapshot(board)
  writeFileSync(board, '{"changed":true}')
  const note = homeBoardNote(board, before, boardSnapshot(board))
  assert.match(note ?? "", /^홈 보드 검사: 실행 중에 .* 바뀌었다\. 다른 세션이 고쳤을 수 있어 실패로 세지 않는다/)
  assert.doesNotMatch(note ?? "", /실패 홈 보드 검사/)
  assert.equal(readFileSync(board, "utf8"), '{"changed":true}')
})
