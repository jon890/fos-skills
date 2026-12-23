// 독립 리뷰 절의 양식이 PR 본문의 표 규칙과 맞는지 본다.
import assert from "node:assert/strict"
import { readFileSync } from "node:fs"
import { test } from "node:test"

const doc = readFileSync(new URL("../../references/independent-review.md", import.meta.url), "utf8")

test("독립 리뷰 양식의 표는 상위 불릿 아래에 2칸 들여 쓴다", () => {
  const form = /```markdown\n(## 독립 리뷰\n[\s\S]*?)\n```/.exec(doc)?.[1]
  assert.ok(form, "독립 리뷰 양식이 있다")
  const lines = form.split("\n").filter((line) => line.trim())
  const first = lines.findIndex((line) => line.trimStart().startsWith("|"))
  assert.ok(first > 0, "양식에 표가 있다")
  assert.match(lines[first - 1], /^- /, "표 바로 앞 줄은 상위 불릿이다")
  for (const line of lines.filter((line) => line.trimStart().startsWith("|"))) assert.match(line, /^ {2}\|/, line)
})
