import assert from "node:assert/strict"
import type { spawnSync } from "node:child_process"
import { mkdirSync, writeFileSync } from "node:fs"
import { dirname, join } from "node:path"
import { describe, test } from "node:test"
import { captureOutput } from "../modules/testkit/capture.ts"
import { inProcessSpawn, runInProcess } from "../modules/testkit/inproc.ts"
import { tempDir } from "../modules/testkit/temp.ts"
import { main } from "./commit-msg.ts"

function checkMessage(t: Parameters<typeof tempDir>[1], message: string, checkerExists = true, crash = false) {
  const root = tempDir("commit-msg-", t)
  const file = join(root, "MSG")
  const checker = join(root, "export-only-skills/korean-check/scripts/korean-style-check.ts")
  writeFileSync(file, message)
  if (checkerExists) {
    mkdirSync(dirname(checker), { recursive: true })
    writeFileSync(checker, "")
  }
  const run = inProcessSpawn((command) => {
    if (command === "git") {
      return (args) => {
        assert.deepEqual(args, ["rev-parse", "--show-toplevel"])
        return { status: 0, stdout: root + "\n" }
      }
    }
    assert.equal(command, checker)
    return (args) => {
      if (crash) return { status: 1, stdout: "", stderr: "SyntaxError: Unexpected token\n" }
      const script = join(import.meta.dirname, "../export-only-skills/korean-check/scripts/korean-style-check.ts")
      const { code, stdout, stderr } = runInProcess([process.execPath, script, ...args])
      return { status: code, stdout, stderr }
    }
  }) as typeof spawnSync
  return captureOutput(() => main([file], run))
}

describe("commit-msg 훅", () => {
  test("금지어가 있으면 커밋을 막고 이유를 낸다", (t) => {
    const done = checkMessage(t, "feat: 매트릭스를 고친다\n")
    assert.equal(done.result, 1)
    assert.match(done.stderr, /매트릭스/)
    assert.match(done.stderr, /커밋 메시지에 금지어가 있어 커밋하지 않았다/)
  })

  test("보고 줄의 임시 파일 경로는 「커밋 메시지」 로 바꿔 낸다", (t) => {
    const done = checkMessage(t, "feat: 매트릭스를 고친다\n")
    assert.doesNotMatch(done.stderr, /COMMIT_EDITMSG\.md/)
    assert.match(done.stderr, /커밋 메시지:\d+/)
  })

  test("깨끗한 메시지는 커밋한다", (t) => {
    const done = checkMessage(t, "feat: 영향 표를 고친다\n\n본문도 평범하다.\n")
    assert.equal(done.result, 0, done.stderr)
  })

  test("잘라내기 줄 아래 diff 는 보지 않는다", (t) => {
    const done = checkMessage(t, "feat: 영향 표를 고친다\n\n# ------------------------ >8 ------------------------\n+매트릭스 는 diff 다\n")
    assert.equal(done.result, 0, done.stderr)
  })

  test("파일로 준 메시지의 주석 줄은 커밋에 남으므로 검사한다", (t) => {
    assert.equal(checkMessage(t, "feat: 영향 표를 고친다\n\n# 매트릭스\n").result, 1)
  })

  test("검사기가 오류로 죽으면 알리고 막지 않는다", (t) => {
    const done = checkMessage(t, "feat: 영향 표를 고친다\n", true, true)
    assert.equal(done.result, 0, done.stderr)
    assert.match(done.stderr, /검사기가 돌지 못해 점검을 건너뛴다/)
    assert.match(done.stderr, /SyntaxError/)
    assert.doesNotMatch(done.stderr, /금지어/)
  })

  test("검사기가 없으면 막지 않는다", (t) => {
    const done = checkMessage(t, "feat: 매트릭스를 고친다\n", false)
    assert.equal(done.result, 0, done.stderr)
  })
})
