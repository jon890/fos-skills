// find_test_requirements 가 테스트 폴더 밖의 *.spec.* 파일을 읽지 않던 결함의 회귀 테스트.

import assert from "node:assert/strict"
import { test } from "node:test"
import { Repo } from "../tests/helpers.ts"

test("테스트 폴더 밖의 .spec. 파일이 요구하는 문자열도 근거로 낸다", () => {
  const r = new Repo("hc-ftr-")
  r.file("src/doc.spec.ts", 'assert.ok(text.includes("## 확인"))\n')
  const done = r.run("find_test_requirements", [r.root, "## 확인"])
  assert.ok(done.stdout.includes("테스트가 요구: src/doc.spec.ts:1"), done.stdout)
})
