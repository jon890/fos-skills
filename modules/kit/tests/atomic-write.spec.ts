import assert from "node:assert/strict"
import { chmodSync, linkSync, lstatSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, statSync, symlinkSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { afterEach, beforeEach, describe, test } from "node:test"
import { writeFileAtomic } from "../atomic-write.ts"
import { withRealHome } from "../real-home-guard.ts"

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

  test("대상이 심볼릭 링크면 링크를 남기고 가리키는 파일을 바꾼다", () => {
    mkdirSync(join(dir, "dotfiles"))
    const original = join(dir, "dotfiles", "config.json")
    writeFileSync(original, "원본")
    symlinkSync(join("dotfiles", "config.json"), join(dir, "middle.json"))
    symlinkSync("middle.json", target)
    assert.equal(writeFileAtomic(target, "새 내용"), true)
    assert.equal(lstatSync(target).isSymbolicLink(), true)
    assert.equal(lstatSync(join(dir, "middle.json")).isSymbolicLink(), true)
    assert.equal(readFileSync(original, "utf8"), "새 내용")
    assert.deepEqual(readdirSync(join(dir, "dotfiles")), ["config.json"])
    assert.deepEqual(readdirSync(dir).sort(), ["dotfiles", "middle.json", "state.json"])
  })

  test("가리키는 파일이 없는 링크 자리에는 새 파일을 만든다", () => {
    symlinkSync("none.json", target)
    assert.equal(writeFileAtomic(target, "새 내용"), true)
    assert.equal(readFileSync(target, "utf8"), "새 내용")
    assert.deepEqual(readdirSync(dir), ["state.json"])
  })

  test("테스트가 링크를 거쳐 실제 홈의 .orch 에 쓰는 것도 막는다", () => {
    const home = join(dir, "home")
    mkdirSync(join(home, ".orch"), { recursive: true })
    const board = join(home, ".orch", "board.json")
    writeFileSync(board, "원본")
    symlinkSync(board, target)
    const shape = { argv: ["node", "x.spec.ts"], execArgv: [], env: {} }
    assert.throws(() => withRealHome(home, shape, () => writeFileAtomic(target, "새 내용")), /실제 홈/)
    assert.equal(readFileSync(board, "utf8"), "원본")
  })

  test("같은 프로세스 번호로 남은 임시 파일의 권한과 연결을 물려받지 않는다", () => {
    const temporary = `${target}.${process.pid}.tmp`
    const other = join(dir, "other")
    writeFileSync(other, "다른 파일")
    chmodSync(other, 0o644)
    linkSync(other, temporary)
    writeFileAtomic(target, "비밀", { mode: 0o600 })
    assert.equal(statSync(target).mode & 0o7777, 0o600)
    assert.equal(readFileSync(target, "utf8"), "비밀")
    assert.equal(readFileSync(other, "utf8"), "다른 파일")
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
