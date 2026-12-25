// --agent-glob 의 판정을 본다. 대괄호의 자세한 규칙은 core/fnmatch.spec.ts 가 본다.

import assert from "node:assert/strict"
import { test } from "node:test"
import { globMatch } from "./terminals.ts"

test("--agent-glob 은 폴더 이름 전체에 맞추고 대괄호를 Python fnmatch 의 규칙으로 읽는다", () => {
  assert.equal(globMatch("agent-a1", "agent-*"), true)
  assert.equal(globMatch("sub-a1", "agent-*"), false)
  assert.equal(globMatch("bgent-1", "[!]a]gent-*"), true)
  assert.equal(globMatch("xa]gent-1", "[!]a]gent-*"), false)
})
