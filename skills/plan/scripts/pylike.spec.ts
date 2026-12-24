// pylike 의 fnmatchcase 가 정규식에서 뜻이 있는 글자를 문자 클래스 안에서도 글자로 읽는지 본다.

import assert from "node:assert/strict"
import { test } from "node:test"
import { fnmatchcase } from "./pylike.ts"

test("문자 클래스 안의 &, ~, | 도 글자다", () => {
  for (const char of ["&", "~", "|"]) {
    assert.equal(fnmatchcase(`${char}.ts`, `[a${char}b].ts`), true, char)
    assert.equal(fnmatchcase("c.ts", `[a${char}b].ts`), false, char)
  }
})
