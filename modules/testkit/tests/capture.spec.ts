import assert from "node:assert/strict"
import { test } from "node:test"
import { captureOutput } from "../capture.ts"

test("함수가 stdout 과 stderr 에 쓴 글과 돌려준 값을 모으고 쓰기 함수를 되돌린다", () => {
  const before = process.stdout.write
  const done = captureOutput(() => {
    process.stdout.write("밖으로\n")
    process.stderr.write(Buffer.from("오류\n"))
    return 3
  })
  assert.deepEqual(done, { result: 3, stdout: "밖으로\n", stderr: "오류\n" })
  assert.equal(process.stdout.write, before)
})

test("함수가 던져도 쓰기 함수를 되돌리고 오류를 그대로 던진다", () => {
  const before = process.stderr.write
  assert.throws(
    () =>
      captureOutput(() => {
        throw new Error("터짐")
      }),
    /터짐/,
  )
  assert.equal(process.stderr.write, before)
})

test("비동기 함수는 출력이 섞이므로 받지 않는다", () => {
  assert.throws(() => captureOutput(() => Promise.resolve(1)), /동기 함수만/)
})
