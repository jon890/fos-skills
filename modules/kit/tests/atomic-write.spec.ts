import assert from "node:assert/strict"
import { chmodSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, statSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { afterEach, beforeEach, describe, test } from "node:test"
import { writeFileAtomic } from "../atomic-write.ts"

describe("원자적 파일 쓰기", () => {
  let dir = ""
  let target = ""
  beforeEach(() => {
    dir = mkdtempSync(join(tmpdir(), "atomic-write-"))
    target = join(dir, "state.json")
  })
  afterEach(() => rmSync(dir, { recursive: true, force: true }))

  test("새 파일과 있던 파일에 내용을 쓰고 임시 파일을 남기지 않는다", () => {
    assert.equal(writeFileAtomic(target, "처음\n"), true)
    assert.equal(writeFileAtomic(target, "다음\n"), true)
    assert.equal(readFileSync(target, "utf8"), "다음\n")
    assert.deepEqual(readdirSync(dir), ["state.json"])
  })

  test("임시 파일은 대상과 같은 폴더에 프로세스 번호를 붙인 이름으로 만든다", () => {
    let seen = ""
    writeFileAtomic(target, "내용", {
      beforeRename: (temporary) => {
        seen = temporary
        assert.equal(readFileSync(temporary, "utf8"), "내용")
      },
    })
    assert.equal(seen, `${target}.${process.pid}.tmp`)
  })

  test("이름 바꾸기가 실패하면 임시 파일을 지우고 원래 오류를 던진다", () => {
    writeFileSync(target, "원본")
    const failure = new Error("이름을 바꾸지 못했다")
    assert.throws(
      () =>
        writeFileAtomic(target, "새 내용", {
          rename: () => {
            throw failure
          },
        }),
      (error) => error === failure,
    )
    assert.equal(readFileSync(target, "utf8"), "원본")
    assert.deepEqual(readdirSync(dir), ["state.json"])
  })

  test("임시 파일 쓰기가 실패하면 그 오류를 던지고 원본을 그대로 둔다", () => {
    writeFileSync(target, "원본")
    // 임시 파일 자리에 폴더가 있으면 쓰기도 지우기도 실패한다. 지우기 오류가 쓰기 오류를 가리면 안 된다
    mkdirSync(`${target}.${process.pid}.tmp`)
    assert.throws(
      () => writeFileAtomic(target, "새 내용"),
      (error: NodeJS.ErrnoException) => error.code === "EISDIR" && error.syscall === "open",
    )
    assert.equal(readFileSync(target, "utf8"), "원본")
  })

  test("없는 폴더에는 쓰지 못하고 폴더를 만들지 않는다", () => {
    assert.throws(
      () => writeFileAtomic(join(dir, "none", "a"), "x"),
      (error: NodeJS.ErrnoException) => error.code === "ENOENT",
    )
    assert.deepEqual(readdirSync(dir), [])
  })

  test("직전 확인이 던지면 원본이 그대로이고 임시 파일이 남지 않는다", () => {
    writeFileSync(target, "원본")
    assert.throws(
      () =>
        writeFileAtomic(target, "새 내용", {
          beforeRename: () => {
            throw new Error("잠금을 잃었다")
          },
        }),
      /잠금을 잃었다/,
    )
    assert.equal(readFileSync(target, "utf8"), "원본")
    assert.deepEqual(readdirSync(dir), ["state.json"])
  })

  test("직전 확인이 false 면 바꾸지 않고 false 를 돌려준다", () => {
    writeFileSync(target, "원본")
    assert.equal(writeFileAtomic(target, "새 내용", { beforeRename: () => false }), false)
    assert.equal(readFileSync(target, "utf8"), "원본")
    assert.deepEqual(readdirSync(dir), ["state.json"])
  })

  test("준 권한으로 만들고, 직전 확인에서 바꾼 권한은 대상에 남는다", () => {
    const old = process.umask(0o022)
    try {
      writeFileAtomic(target, "비밀", { mode: 0o600 })
      assert.equal(statSync(target).mode & 0o7777, 0o600)
      writeFileAtomic(target, "공유", { beforeRename: (temporary) => chmodSync(temporary, 0o664) })
      assert.equal(statSync(target).mode & 0o7777, 0o664)
      writeFileAtomic(target, "기본")
      assert.equal(statSync(target).mode & 0o7777, 0o644)
    } finally {
      process.umask(old)
    }
  })
})
