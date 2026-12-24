// core/ci-log.ts 의 실패 줄 고르기를 글만으로 본다. 명령 전체는 ci/fb-ci-log.spec.ts 가 본다.
import assert from "node:assert/strict"
import { test } from "node:test"
import { pickLines } from "./ci-log.ts"

test("괄호 없이 끝나는 JUnit 4, Kotlin 백틱 이름의 실패 줄도 고르고 Gradle 작업 줄은 고르지 않는다", () => {
  const failed = ["RefundTest > refundsOrder FAILED", "RefundTest > 환불하면 재고가 돌아온다 FAILED", "RefundTest > saves action() FAILED"]
  const log = ["> Task :compileKotlin", "> Task :test FAILED", ...failed, "3 tests completed, 3 failed"].join("\n")
  assert.deepEqual(pickLines(log), { tail: false, lines: [...failed, "3 tests completed, 3 failed"] })
})
