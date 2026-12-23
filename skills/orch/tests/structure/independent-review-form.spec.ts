// 독립 리뷰 절의 양식이 PR 본문의 표 규칙, pr-review 가 바꿀 자리를 찾는 표시와 맞는지 본다.
import assert from "node:assert/strict"
import { readFileSync } from "node:fs"
import { test } from "node:test"

const doc = readFileSync(new URL("../../templates/independent-review.md", import.meta.url), "utf8")

const form = /```markdown\n([\s\S]*?)\n```/.exec(doc)?.[1] ?? ""

test("독립 리뷰 양식은 pr-review 가 찾는 표시 두 줄로 절을 감싼다", () => {
  const script = readFileSync(new URL("../../../pr-review/scripts/review_section.ts", import.meta.url), "utf8")
  const mark = (name: string) => new RegExp(`^const ${name} = "(.+)"$`, "m").exec(script)?.[1]
  const lines = form.split("\n")
  assert.ok(mark("START") && mark("END"), "스크립트에서 표시를 읽는다")
  assert.equal(lines[0], mark("START"))
  assert.equal(lines[1], "## 독립 리뷰")
  assert.equal(lines.at(-1), mark("END"))
})

test("독립 리뷰 양식의 표는 상위 불릿 아래에 2칸 들여 쓴다", () => {
  const lines = form.split("\n").filter((line) => line.trim())
  const first = lines.findIndex((line) => line.trimStart().startsWith("|"))
  assert.ok(first > 0, "양식에 표가 있다")
  assert.match(lines[first - 1], /^- /, "표 바로 앞 줄은 상위 불릿이다")
  for (const line of lines.filter((line) => line.trimStart().startsWith("|"))) assert.match(line, /^ {2}\|/, line)
})
