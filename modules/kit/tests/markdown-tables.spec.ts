import assert from "node:assert/strict"
import { describe, test } from "node:test"
import { sections } from "../markdown-tables.ts"

const TABLE = "| 파일 |\n| --- |\n| `a.ts` |"
const doc = (...lines: string[]) => sections(["## 할 일", ...lines, "## 변경 파일", TABLE].join("\n"))

describe("코드 블록 밖의 절 나누기", () => {
  test("목록 표시와 같은 줄에서 연 코드 블록 뒤의 표를 읽는다", () => {
    for (const [open, close] of [
      ["1. ```sh", "   ```"],
      ["- ~~~", "  ~~~"],
      ["- 2) ```", "     ```"],
    ]) {
      const found = doc(open, "## 예시 제목", close)
      assert.equal(found.get("변경 파일"), TABLE, open)
      assert.equal(found.has("예시 제목"), false, open)
    }
  })

  test("한 줄에서 끝나는 목록의 백틱 코드는 블록을 열지 않는다", () => {
    const found = doc("- ```코드```", "- 다음 항목")
    assert.equal(found.get("변경 파일"), TABLE)
    assert.equal(found.get("할 일"), "- ```코드```\n- 다음 항목")
  })

  test("코드 블록 안의 목록 표시 뒤 표시는 블록을 닫지 않는다", () => {
    const found = doc("```", "- ```", "## 예시 제목", "```")
    assert.equal(found.get("변경 파일"), TABLE)
    assert.equal(found.has("예시 제목"), false)
  })
})
