// 묶기 설정(queue.batch)의 꼴을 본다(묶음 머지 스펙 REQ3, REQ8).

import assert from "node:assert/strict"
import { test } from "node:test"
import { ConfigError } from "./config.ts"
import type { Config } from "./config.ts"
import { batchOf } from "./queue-settings.ts"

const read = (value?: unknown) => batchOf((value === undefined ? { queue: {} } : { queue: { batch: value } }) as unknown as Config)
const risky = (paths: unknown, file: string) => read({ enabled: true, risky_paths: paths })!.riskyPaths.some((path) => path.test(file))

test("설정을 적지 않거나 끄면 묶지 않는다", () => {
  assert.equal(batchOf({} as Config), null)
  assert.equal(read(), null)
  assert.equal(read({ enabled: false }), null)
  assert.equal(read({ enabled: false, risky_paths: "src/auth/**" }), null)
})

test("켜면서 위험 경로를 적지 않은 설정은 거절하고 경로를 적으라고 알린다", () => {
  assert.throws(
    () => read({ enabled: true }),
    (error: Error) => error instanceof ConfigError && /queue\.batch\.risky_paths/.test(error.message) && /로그인, 결제, 권한 경로/.test(error.message),
  )
})

for (const [name, value, at] of [
  ["객체가 아닌 값", true, "queue.batch"],
  ["enabled 가 없는 값", { risky_paths: "a/**" }, "batch.enabled"],
  ["참거짓이 아닌 enabled", { enabled: "true", risky_paths: "a/**" }, "batch.enabled"],
  ["빈 경로 목록", { enabled: true, risky_paths: [] }, "risky_paths"],
  ["/ 로 시작하는 경로", { enabled: true, risky_paths: ["/src/auth/**"] }, "risky_paths"],
  ["상위 폴더인 .. 경로", { enabled: true, risky_paths: ["a/**", ".."] }, "risky_paths"],
  ["중괄호로 묶은 경로", { enabled: true, risky_paths: "src/{auth,pay}/**" }, "risky_paths"],
  ["끈 설정의 틀린 경로", { enabled: false, risky_paths: "/a/**" }, "risky_paths"],
  ["모르는 하위 키", { enabled: true, risky_paths: "a/**", max: 4 }, "batch.max"],
] as const) {
  test(`${name}은 설정 오류로 거절하고 틀린 자리를 알린다`, () => {
    assert.throws(
      () => read(value),
      (error: Error) => error instanceof ConfigError && error.message.includes(at),
    )
  })
}

test("위험 경로는 문자열 하나나 목록으로 적고 폴더 이름만 적어도 그 아래 파일이 맞는다", () => {
  assert.equal(risky("src/auth", "src/auth/deep/login.ts"), true)
  assert.equal(risky("src/auth", "src/author.ts"), false)
  assert.equal(risky(["src/pay/**", "**/permission*.ts"], "app/core/permissions.ts"), true)
  assert.equal(risky(["src/pay/**"], "src/payment.ts"), false)
})
