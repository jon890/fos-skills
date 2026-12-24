// 한 줄짜리 ```코드``` 를 닫지 않은 코드 블록으로 읽어 그 뒤의 @ 가져오기를 감사 대상에서 빠뜨리던 결함의 회귀 테스트.

import assert from "node:assert/strict"
import { writeFileSync } from "node:fs"
import { test } from "node:test"
import { Repo } from "../tests/helpers.ts"

test("한 줄짜리 ```코드``` 뒤에서 가져온 문서도 감사 대상이다", () => {
  const r = new Repo("hc-target-")
  r.file("CLAUDE.md", "# 지침\n\n```npm test``` 로 확인한다.\n\n@docs/rules.md\n")
  r.file("docs/rules.md", "# 규칙\n")
  assert.ok(r.run("collect_targets", [r.root]).stdout.includes("docs/rules.md"))
  r.file("CLAUDE.md", "# 지침\n\n    ```\n    예시\n\n@docs/rules.md\n")
  assert.ok(r.run("collect_targets", [r.root]).stdout.includes("docs/rules.md"))
})

test("UTF-8 이 아닌 지침은 감사 대상에 두고 경고로 알린다", () => {
  const r = new Repo("hc-target-", true)
  r.file("AGENTS.md", "# 지침\n")
  // CP949 로 적은 `# 가`
  writeFileSync(r.file("CLAUDE.md"), Buffer.from([0x23, 0x20, 0xb0, 0xa1, 0x0a]))
  const done = r.run("collect_targets", [r.root])
  assert.equal(done.code, 0)
  assert.equal(done.stderr, "경고: UTF-8 이 아니어서 제대로 읽지 못한다. 발견 0건을 통과로 보지 않는다: CLAUDE.md\n")
})
