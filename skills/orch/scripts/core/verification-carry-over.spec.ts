// 앞 독립 검증의 통과를 이어 쓰는 설정(queue.verification_carry_over)의 꼴을 본다(독립 검증 스펙 DECISION23).
// 판정은 lib/verification/commit.spec.ts 와 core/merge-readiness.spec.ts 가 본다.

import assert from "node:assert/strict"
import { test } from "node:test"
import { ConfigError } from "./config.ts"
import type { Config } from "./config.ts"
import { verificationCarryOverOf } from "./queue-settings.ts"

const read = (value?: unknown) => verificationCarryOverOf((value === undefined ? { queue: {} } : { queue: { verification_carry_over: value } }) as unknown as Config)
const matches = (paths: unknown, file: string) => read({ enabled: true, reverify_paths: paths })!.paths.some((path) => path.test(file))

test("설정을 적지 않거나 끄면 앞 통과를 이어 쓰지 않는다", () => {
  assert.equal(verificationCarryOverOf({} as Config), null)
  assert.equal(read(), null)
  assert.equal(read({ enabled: false }), null)
  assert.equal(read({ enabled: false, reverify_paths: "src/auth/**" }), null)
})

test("켜면서 다시 검증할 경로를 적지 않은 설정은 거절하고 경로를 적으라고 알린다", () => {
  for (const value of [{ enabled: true }, { enabled: true, reverify_labels: ["security"] }]) {
    assert.throws(
      () => read(value),
      (error: Error) => error instanceof ConfigError && /reverify_paths/.test(error.message) && /로그인, 결제, 권한 경로/.test(error.message),
    )
  }
})

for (const [name, value, at] of [
  ["객체가 아닌 값", true, "verification_carry_over"],
  ["enabled 가 없는 값", { reverify_paths: "a/**" }, "enabled"],
  ["참거짓이 아닌 enabled", { enabled: "true", reverify_paths: "a/**" }, "enabled"],
  ["빈 경로 목록", { enabled: true, reverify_paths: [] }, "reverify_paths"],
  ["빈 경로", { enabled: true, reverify_paths: [""] }, "reverify_paths"],
  ["/ 로 시작하는 경로", { enabled: true, reverify_paths: ["/src/auth/**"] }, "reverify_paths"],
  ["./ 로 시작하는 경로", { enabled: true, reverify_paths: "./src/auth/**" }, "reverify_paths"],
  ["공백만 있는 경로", { enabled: true, reverify_paths: "   " }, "reverify_paths"],
  ["앞에 공백이 든 경로", { enabled: true, reverify_paths: ["a/**", " src/auth"] }, "reverify_paths"],
  ["중괄호로 묶은 경로", { enabled: true, reverify_paths: "src/{auth,pay}/**" }, "reverify_paths"],
  ["! 로 시작하는 경로", { enabled: true, reverify_paths: "!src/auth" }, "reverify_paths"],
  ["저장소 자체를 뜻하는 . 경로", { enabled: true, reverify_paths: "." }, "reverify_paths"],
  ["상위 폴더인 .. 경로", { enabled: true, reverify_paths: ["a/**", ".."] }, "reverify_paths"],
  ["가운데에 . 폴더가 든 경로", { enabled: true, reverify_paths: "src/./auth/**" }, "reverify_paths"],
  ["가운데에 .. 폴더가 든 경로", { enabled: true, reverify_paths: "src/../auth/**" }, "reverify_paths"],
  [". 폴더로 끝나는 경로", { enabled: true, reverify_paths: "src/auth/." }, "reverify_paths"],
  ["백슬래시로 폴더를 나눈 경로", { enabled: true, reverify_paths: "src\\auth\\**" }, "reverify_paths"],
  ["// 가 든 경로", { enabled: true, reverify_paths: "src//auth" }, "reverify_paths"],
  ["빈 라벨 목록", { enabled: true, reverify_paths: "a/**", reverify_labels: [] }, "reverify_labels"],
  ["봇이 없는 봇 예외", { enabled: true, reverify_paths: "a/**", bot_overlap: { paths: "c.json" } }, "bot_overlap.bots"],
  ["경로가 없는 봇 예외", { enabled: true, reverify_paths: "a/**", bot_overlap: { bots: "x" } }, "bot_overlap.paths"],
  ["/ 로 시작하는 봇 예외 경로", { enabled: true, reverify_paths: "a/**", bot_overlap: { paths: "/c.json", bots: "x" } }, "bot_overlap.paths"],
  ["계정 이름이 아닌 봇", { enabled: true, reverify_paths: "a/**", bot_overlap: { paths: "c.json", bots: ["a b"] } }, "bot_overlap.bots"],
  ["봇 예외의 모르는 키", { enabled: true, reverify_paths: "a/**", bot_overlap: { paths: "c.json", bots: "x", labels: "y" } }, "bot_overlap.labels"],
  ["꺼 둔 설정의 틀린 봇 예외", { enabled: false, bot_overlap: true }, "bot_overlap"],
  ["모르는 하위 키", { enabled: true, reverify_paths: "a/**", paths: "b/**" }, "verification_carry_over.paths"],
] as const) {
  test(`${name}은 설정 오류로 거절하고 틀린 자리를 알린다`, () => {
    assert.throws(
      () => read(value),
      (error: Error) => error instanceof ConfigError && error.message.includes(at),
    )
  })
}

test("경로는 문자열 하나나 목록으로 적고 라벨은 대소문자를 가리지 않는다", () => {
  assert.equal(matches("src/auth/**", "src/auth/login.ts"), true)
  assert.equal(matches(["src/pay/**", "**/permission*.ts"], "app/core/permissions.ts"), true)
  assert.equal(matches(["src/pay/**"], "src/payment.ts"), false)
  assert.equal(matches("src/auth/**", "src/auth/줄\n바꿈.ts"), true)
  assert.equal(matches([".github/**", "src/..config/**"], ".github/workflows/ci.yml"), true)
  assert.deepEqual(read({ enabled: true, reverify_paths: "a/**", reverify_labels: "Security" })!.labels, ["security"])
})

test("봇 예외의 봇은 app/이름, 이름[bot], 이름을 모두 같은 봇 계정으로 읽고, 적지 않으면 예외가 없다", () => {
  const read1 = read({ enabled: true, reverify_paths: "a/**", bot_overlap: { paths: ["c.json"], bots: ["app/Release-Bot", "release-bot[bot]", "release-bot"] } })
  assert.deepEqual(read1!.botOverlap!.bots, Array(3).fill("app/release-bot"))
  assert.equal(read1!.botOverlap!.paths[0].test("c.json"), true)
  assert.equal("botOverlap" in read({ enabled: true, reverify_paths: "a/**" })!, false)
})

test("폴더 이름만 적어도 그 아래 파일을 다시 검증할 경로로 본다", () => {
  for (const folder of ["src/auth", "src/auth/"]) {
    assert.equal(matches(folder, "src/auth/deep/login.ts"), true)
    assert.equal(matches(folder, "src/author.ts"), false)
  }
})
