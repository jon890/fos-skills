// check_facts 가 기간(`3개월`)을 개수(`3개`)로 내던 결함의 회귀 테스트.

import assert from "node:assert/strict"
import { test } from "node:test"
import { Repo } from "../tests/helpers.ts"

test("개월은 개수 표기가 아니다", () => {
  const r = new Repo()
  r.file("CLAUDE.md", "로그는 3개월 동안 두고 파일은 4개 둔다.\n")
  const done = r.run("check_facts", [r.root])
  assert.ok(!done.stdout.includes('"3개"'), done.stdout)
  assert.ok(done.stdout.includes('"4개"'), done.stdout)
})
