// 여러 줄 문자열은 줄마다 견주는 검사에서 언제나 「없음」 이 되어, 테스트가 요구하는 문장을 지워도 된다고 읽히던 결함의 회귀 테스트.

import assert from "node:assert/strict"
import { test } from "node:test"
import { Repo } from "../tests/helpers.ts"

test("여러 줄 문자열은 없음으로 끝내지 않고 인자 오류로 알린다", () => {
  const r = new Repo("hc-req-", true)
  r.file("tests/a.test.ts", "const t = `첫 줄\n둘째 줄`\n")
  const done = r.run("find_test_requirements", [r.root, "첫 줄\n둘째 줄"])
  assert.equal(done.code, 2, done.stdout)
  assert.equal(done.stdout, "")
  assert.ok(r.run("find_test_requirements", [r.root, "첫 줄", "둘째 줄"]).stdout.includes("테스트가 요구: tests/a.test.ts:2"))
})
