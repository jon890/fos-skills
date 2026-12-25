// --agent-glob 의 glob 판정이 Python fnmatch.fnmatchcase 와 같은지 본다. 기대값은 Python 의 답이다.

import assert from "node:assert/strict"
import { test } from "node:test"
import { globMatch } from "./terminals.ts"

test("--agent-glob 은 대괄호 첫 글자 ], 거꾸로 된 범위, 서로게이트 쌍을 Python fnmatch 처럼 읽는다", () => {
  for (const [glob, yes, no] of [
    ["agent-*", "agent-a1", "sub-a1"],
    ["[]a]gent-*", "]gent-1", "bgent-1"],
    ["[!]a]gent-*", "bgent-1", "xa]gent-1"],
    ["[z-ab]-*", "b-1", "z-1"],
    ["[!z-a]-*", "z-1", "zz-1"],
    ["[a-]-*", "--1", "b-1"],
    ["[\\^[]-*", "[-1", "a-1"],
    ["?-1", "😀-1", "😀😀-1"],
  ]) {
    assert.equal(globMatch(yes, glob), true, `${glob} ${yes}`)
    assert.equal(globMatch(no, glob), false, `${glob} ${no}`)
  }
})
