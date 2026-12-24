// check_duplication 이 인자 오류를 중복 있음(1)으로 끝내던 결함의 회귀 테스트.

import assert from "node:assert/strict"
import { test } from "node:test"
import { Repo } from "../tests/helpers.ts"

test("최소 줄 수가 숫자가 아니면 중복 있음(1)이 아니라 인자 오류(2)다", () => {
  const r = new Repo("hc-dup-")
  r.file("AGENTS.md", "x\n")
  const done = r.run("check_duplication", [r.root, "abc"])
  assert.equal(done.code, 2)
  assert.ok(done.stderr.includes("abc") && !done.stderr.includes("    at "), done.stderr)
})
