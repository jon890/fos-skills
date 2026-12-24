// model_fit_signals 의 설명 글자 수가 뒤따르는 다른 키까지 세던 결함의 회귀 테스트.

import assert from "node:assert/strict"
import { test } from "node:test"
import { Repo } from "../tests/helpers.ts"

test("설명 글자 수는 하이픈이 든 다음 키 앞에서 멈춘다", () => {
  const r = new Repo()
  r.file("skills/a/SKILL.md", "---\nname: a\ndescription: 짧다\nallowed-tools: Read, Grep\nmetadata:\n  v: 1\n---\n본문\n")
  const done = r.run("model_fit_signals", ["skills"])
  assert.equal(done.stdout.split("\n")[1].split("\t")[2], "2", done.stdout)
})
