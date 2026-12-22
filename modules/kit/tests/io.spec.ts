// io.ts 의 실제 fd 쓰기와 읽기, 바꿔 끼우기, 종료 코드. fd 호출은 node:fs 의 함수를 바꿔 확인하고 프로세스를 띄우지 않는다.

import assert from "node:assert/strict"
import fs from "node:fs"
import { syncBuiltinESMExports } from "node:module"
import { constants } from "node:os"
import { describe, test, type TestContext } from "node:test"
import { readStdinBytes, returncode, spawnSync, useIo, write, writeFd } from "../io.ts"

function failure(code: string): Error {
  return Object.assign(new Error(code), { code })
}

// 실행기의 출력까지 막지 않게 fn 을 도는 동안만 바꾼다
function withFs<R>(t: TestContext, name: "writeSync" | "readSync", fake: (fd: number, buf: Buffer) => number, fn: () => R): R {
  const mock = t.mock.method(fs, name, fake as never)
  syncBuiltinESMExports()
  try {
    return fn()
  } finally {
    mock.mock.restore()
    syncBuiltinESMExports()
  }
}

describe("출력", () => {
  test("한 번에 일부만 써지거나 파이프가 가득 차도 한글까지 빠짐없이 쓴다", (t) => {
    const got: Buffer[] = []
    const fds = new Set<number>()
    let calls = 0
    const partly = (fd: number, buf: Buffer) => {
      fds.add(fd)
      calls += 1
      if (calls % 2 === 0) throw failure("EAGAIN")
      const part = Buffer.from(buf.subarray(0, 4))
      got.push(part)
      return part.length
    }
    withFs(t, "writeSync", partly, () => writeFd(2, "가나다 abc\n"))
    assert.equal(Buffer.concat(got).toString("utf8"), "가나다 abc\n")
    assert.deepEqual([...fds], [2])
  })

  test("받는 쪽이 닫힌 파이프(EPIPE)처럼 다른 오류는 그대로 던진다", (t) => {
    const closed = () => {
      throw failure("EPIPE")
    }
    assert.throws(() => withFs(t, "writeSync", closed, () => write(1, "x")), { code: "EPIPE" })
  })
})

describe("표준 입력", () => {
  test("파이프가 아직 비었으면 다시 읽고, 나뉘어 온 글자를 원래 바이트로 붙인다", (t) => {
    const bytes = Buffer.from("한글 입력\r\n")
    const steps: (Buffer | "EAGAIN")[] = [bytes.subarray(0, 2), "EAGAIN", bytes.subarray(2)]
    const read = (_fd: number, buf: Buffer) => {
      const step = steps.shift()
      if (step === undefined) return 0
      if (step === "EAGAIN") throw failure(step)
      return (step as Buffer).copy(buf)
    }
    assert.deepEqual(withFs(t, "readSync", read, readStdinBytes), bytes)
  })

  test("입력 끝을 EOF 오류로 알리는 환경에서도 읽은 데까지 돌려준다", (t) => {
    const steps = ["a"]
    const read = (_fd: number, buf: Buffer) => {
      const step = steps.shift()
      if (step === undefined) throw failure("EOF")
      return buf.write(step)
    }
    assert.equal(withFs(t, "readSync", read, readStdinBytes).toString(), "a")
  })
})

test("useIo 로 끼운 출력, 입력, 자식 실행을 쓰고, 돌려받은 것으로 되돌리면 앞의 것이 다시 쓰인다", () => {
  const outer: string[] = []
  const inner: string[] = []
  const original = useIo({ write: (fd, text) => void outer.push(`${fd}:${text}`) })
  try {
    const previous = useIo({
      write: (fd, text) => void inner.push(`${fd}:${text}`),
      stdin: () => Buffer.from("입력"),
      spawnSync: ((command: string, args: string[]) => ({ status: 0, stdout: [command, ...args].join(" ") })) as never,
    })
    write(1, "안")
    assert.equal(readStdinBytes().toString(), "입력")
    assert.equal(spawnSync("git", ["status"]).stdout as unknown, "git status")
    useIo(previous)
    write(2, "밖")
  } finally {
    useIo(original)
  }
  assert.deepEqual([inner, outer], [["1:안"], ["2:밖"]])
})

test("자식의 종료 코드는 그대로, 신호로 끝났으면 신호 번호의 음수, 둘 다 없으면 1 이다", () => {
  assert.equal(returncode({ status: 0, signal: null }), 0)
  assert.equal(returncode({ status: 3, signal: null }), 3)
  assert.equal(returncode({ status: null, signal: "SIGKILL" }), -constants.signals.SIGKILL)
  assert.equal(returncode({ status: null, signal: null }), 1)
})
