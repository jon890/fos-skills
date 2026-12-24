// 한 줄짜리 ```코드``` 를 닫지 않은 코드 블록으로 읽어 그 뒤의 @ 가져오기를 감사 대상에서 빠뜨리던 결함의 회귀 테스트.

import assert from "node:assert/strict"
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
