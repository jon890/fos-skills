import assert from "node:assert/strict"
import { existsSync, rmSync } from "node:fs"
import { beforeEach, describe, it } from "node:test"
import { captureOutput } from "../capture.ts"
import { cleanupAll, tempDir } from "../temp.ts"

describe("tempDir", () => {
  let made = ""
  beforeEach(() => {
    made = tempDir("testkit-spec-")
  })

  it("beforeEach 에서 만든 폴더가 테스트 본문에서 있다", () => {
    assert.ok(existsSync(made))
  })

  it("t 를 주면 그 테스트의 after 뒤 없다", async (t) => {
    let dir = ""
    await t.test("안쪽 테스트에서 임시 폴더를 만든다", (inner) => {
      dir = tempDir("testkit-spec-t-", inner)
      assert.ok(existsSync(dir))
    })
    assert.ok(dir && !existsSync(dir))
  })
})

describe("파일 끝과 프로세스 종료 때 실행하는 임시 폴더 정리", () => {
  it("종료에 등록한 정리는 테스트의 after 가 아직 돌지 않은 폴더도 지운다", () => {
    const dir = tempDir("testkit-exit-", { after() {} })
    assert.ok(process.listeners("exit").includes(cleanupAll))
    cleanupAll()
    assert.equal(existsSync(dir), false)
  })

  it("파일 끝에 호출하는 정리는 테스트에 연결하지 않은 폴더를 지운다", () => {
    const dir = tempDir("testkit-file-")
    cleanupAll()
    assert.equal(existsSync(dir), false)
  })

  it("TESTKIT_KEEP=1 이면 남고 stderr 에 경로가 있다", (t) => {
    const dir = tempDir("testkit-keep-")
    t.after(() => rmSync(dir, { recursive: true, force: true }))
    const previous = process.env.TESTKIT_KEEP
    process.env.TESTKIT_KEEP = "1"
    try {
      const { stderr } = captureOutput(cleanupAll)
      assert.ok(existsSync(dir))
      assert.ok(stderr.includes(`testkit: 남긴 폴더 ${dir}\n`), stderr)
    } finally {
      if (previous === undefined) delete process.env.TESTKIT_KEEP
      else process.env.TESTKIT_KEEP = previous
    }
  })
})
