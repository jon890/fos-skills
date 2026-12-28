// 모델이 쓴 글이 댓글의 나머지를 삼키거나 사람을 부르거나 HTML 을 열지 못하는지 본다.
import assert from "node:assert/strict"
import { test } from "node:test"
import { inline, plain } from "./review-markdown.ts"

const TICKS = "&#96;".repeat(3)

test("한 줄로 쓰는 글은 표시 문법과 HTML 을 글자로 바꾸고 백틱 코드만 살린다", () => {
  const safe = inline('1. "a" | [b](c)\n```\n</details><details> <!-- x --> @someone `x|y` \\|')
  assert.doesNotMatch(safe, /[\n|[\]`\\]|<(?!\/?code>)|@someone/)
  assert.match(safe, /<code>x&#124;y<\/code>/)
})

test("사람을 부르는 표시는 코드 밖에서만 푼다", () => {
  assert.equal(plain("@someone `@Test`"), "@\u200bsomeone `@Test`")
})

test("글에 든 HTML 과 닫지 않은 코드 블록은 뒤의 글을 삼키지 못한다", () => {
  assert.equal(plain("<details> `List<T>` 1 < 2"), "&lt;details> `List<T>` 1 < 2")
  assert.doesNotMatch(plain("\\`</details>`"), /<\/details/)
  assert.equal(plain("보기\n```ts\na"), "보기\n```ts\na\n```")
})

test("한 줄 안의 백틱 세 개와 짝이 맞지 않는 백틱은 글자로 바꾼다", () => {
  assert.equal(plain("```x``` 를 고친다"), `${TICKS}x${TICKS} 를 고친다`)
  for (const text of ["`` <b> ` <i> ``", "` <b>", "\\`<b>`", "```<b>` <i>"]) assert.doesNotMatch(plain(text), /[<`]/, text)
  assert.equal(plain("`<b>` 와 ``<i>``").includes("<b>"), false)
  assert.equal(plain("`<b>` 와 `<i>`"), "`<b>` 와 `<i>`")
})

test("코드 안의 물결은 그대로 두고 코드 밖의 물결만 글자로 바꾼다", () => {
  assert.equal(plain("`~~~` 와 ~~~"), `\`~~~\` 와 ${"&#126;".repeat(3)}`)
})

test("코드 블록은 내용보다 긴 백틱으로 다시 쓰고, 닫지 않았으면 닫는다", () => {
  assert.equal(plain("~~~\n```"), "````\n```\n````")
  assert.equal(plain("~~~\n<div>\n~~~\n뒤"), "```\n<div>\n```\n뒤")
  assert.equal(plain("````md\n```\n````"), "````md\n```\n````")
})

test("목록 안의 코드 블록은 줄 머리로 옮기고, 인용 안의 표시는 글자로 바꾼다", () => {
  assert.equal(plain("- ```ts\n  a\n  ```\n\n뒤의 문단"), "```ts\na\n```\n\n뒤의 문단")
  assert.equal(plain("> ```ts\n> a\n> ```\n뒤"), `> ${TICKS}ts\n> a\n> ${TICKS}\n뒤`)
})

test("어떤 모양을 섞어도 우리가 연 블록만 열리고, 연 만큼 닫히고, 낱말이 남는다", () => {
  const before = ["", "  ", "    ", "\t", "- ", "1. ", "> ", "- - ", "> - "]
  const marks = ["```", "````", "~~~", "```ts", "```x```", "~~~ a`b", "`"]
  const shapes = before.flatMap((space) => marks.map((mark) => space + mark))
  for (const first of shapes) {
    for (const second of shapes) {
      const text = `앞말\n${first}\n가운데 <b>\n${second}\n뒷말`
      const result = plain(text)
      let open = ""
      for (const line of result.split("\n")) {
        const run = /^[ \t]*(`{3,})[ \t]*$/.exec(line)?.[1] ?? ""
        if (open) {
          if (run.length >= open.length) {
            assert.equal(line, open, text)
            open = ""
          }
        } else if (line.startsWith("```")) open = /^`+/.exec(line)![0]
        else assert.doesNotMatch(line, /`{3}|~{3}/, text)
      }
      assert.equal(open, "", text)
      for (const word of ["앞말", "가운데", "뒷말"]) assert.ok(result.includes(word), text)
    }
  }
})
