// check_enforcement 가 도구의 일부 쓰임만 금지한 항목을 도구 전체를 막은 것으로 읽던 결함의 회귀 테스트.

import assert from "node:assert/strict"
import { test } from "node:test"
import { Repo } from "../tests/helpers.ts"

test("일부 명령만 금지한 도구는 남아 있다", () => {
  const r = new Repo("hc-enf-")
  const verdict = (bash: string) => {
    r.file("a.md", `---\nname: a\ndisallowedTools: Write, Edit, MultiEdit, NotebookEdit, Agent, Task, ${bash}\n---\n본문\n`)
    return r.run("check_enforcement", [r.root, "tools", "a.md"])
  }
  const partial = verdict("Bash(rm:*)")
  assert.equal(partial.code, 1, partial.stdout)
  assert.ok(partial.stdout.includes("  우회 가능: Bash\n"), partial.stdout)
  for (const whole of ["Bash", "Bash(*)"]) assert.equal(verdict(whole).code, 0, whole)
})
