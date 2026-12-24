import assert from "node:assert/strict"
import { describe, test } from "node:test"
import { blankCode, lineKinds, withoutCode } from "../code-fence.ts"

const kinds = (...lines: string[]) => lineKinds(lines).join(" ")

describe("마크다운 코드 블록 가르기", () => {
  test("여는 줄, 안의 줄, 닫는 줄, 밖의 줄을 가른다", () => {
    assert.equal(kinds("앞", "```ts", "## 제목 아님", "```", "뒤"), "text open code close text")
  })

  test("다른 글자나 더 짧은 표시는 블록을 닫지 않는다", () => {
    assert.equal(kinds("~~~", "```", "~~~", "뒤"), "open code close text")
    assert.equal(kinds("````md", "```", "```", "````", "뒤"), "open code code close text")
  })

  test("블록 안에서 뒤에 글이 붙은 표시는 닫는 줄이 아니다", () => {
    assert.equal(kinds("```", "```sh", "```  ", "뒤"), "open code close text")
  })

  test("목록 안에 들여 쓴 블록도 읽고, 줄 끝의 \\r 은 무시한다", () => {
    assert.equal(kinds("1. 할 일", "      ```sh\r", "      ls\r", "      ```\r", "뒤"), "text open code close text")
  })

  test("목록 표시와 같은 줄에서 여는 블록을 읽어, 닫는 줄을 여는 줄로 보지 않는다", () => {
    assert.equal(kinds("1. ```sh", "   ls", "   ```", "## 뒤"), "open code close text")
    assert.equal(kinds("- ~~~", "  a", "  ~~~", "뒤"), "open code close text")
    assert.equal(kinds("- 2) ```", "     a", "     ```", "뒤"), "open code close text")
  })

  test("블록 안의 목록 표시 뒤 표시는 닫는 줄이 아니고, 목록 표시 뒤 다섯 칸은 여는 줄이 아니다", () => {
    assert.equal(kinds("```", "- ```", "```", "뒤"), "open code close text")
    assert.equal(kinds("-     ```", "뒤"), "text text")
    assert.equal(kinds("- ```코드```", "뒤"), "text text")
  })

  test("한 줄에서 끝나는 백틱 코드는 블록을 열지 않는다", () => {
    assert.equal(kinds("```코드```", "뒤"), "text text")
  })

  test("물결 블록의 여는 줄에는 백틱이 있어도 된다", () => {
    assert.equal(kinds("~~~ `a`", "코드", "~~~"), "open code close")
  })

  test("닫지 않은 블록은 끝까지 코드다", () => {
    assert.equal(kinds("```", "a", ""), "open code code")
  })

  test("코드를 빈 줄로 바꾸면 줄 수가 같고, 빼면 밖의 줄만 남는다", () => {
    const lines = ["앞", "```", "코드", "```", "뒤"]
    assert.deepEqual(blankCode(lines), ["앞", "", "", "", "뒤"])
    assert.deepEqual(withoutCode(lines), ["앞", "뒤"])
  })
})
