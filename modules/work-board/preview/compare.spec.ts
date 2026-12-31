import assert from "node:assert/strict"
import { test } from "node:test"
import { comparePreview, embeddedBody } from "./compare.ts"

test("명시한 전후를 우선하고 한쪽이 없거나 순서가 다르면 승인을 막는다", () => {
  assert.deepEqual(
    comparePreview("## 변경 전\r\n처음\r\n## 변경 후\r\n나중", () => assert.fail()),
    { canApprove: true, kind: "explicit", before: "처음", after: "나중" },
  )
  for (const text of ["", "## 수정 전\n하나", "## 변경 후\n둘", "## 변경 전\n\n## 변경 후\n둘", "## 변경 후\n둘\n## 변경 전\n하나"]) assert.equal(comparePreview(text, () => "앞").canApprove, false)
})

test("예시와 외부 주소를 글자로 남기고 직전 원문이 빠진 수정본을 새 글로 보이지 않는다", () => {
  const after = "~~~md\n## 변경 전\n~~~\n<img src='https://example.com'>"
  assert.deepEqual(
    comparePreview(after, () => undefined),
    { canApprove: true, kind: "new", after },
  )
  assert.equal(comparePreview(after, () => null).canApprove, false)
})

test("생성기의 본문만 읽고 비어 있거나 여러 개인 본문으로 승인하지 않는다", () => {
  const head = '<head><meta name="generator" content="content-preview"></head>'
  const slot = '<script type="text/plain" id="md">\n  글  \n</script>'
  assert.equal(embeddedBody(head + slot), "  글  ")
  for (const html of [head, slot, head + slot + slot, head + slot.slice(0, -1)]) assert.equal(embeddedBody(html), null)
})

test("닫는 기호와 밑줄 제목도 전후를 구분하고 한쪽이 비면 승인을 보류한다", () => {
  for (const [left, right] of [
    ["## 변경 전 ##", "## 변경 후 ##"],
    ["변경 전\n===", "변경 후\n---"],
  ]) {
    assert.equal(comparePreview(left + "\n\n" + right + "\n새 글", () => undefined).canApprove, false)
    assert.deepEqual(
      comparePreview(left + "\n앞\n" + right + "\n뒤", () => undefined),
      { canApprove: true, kind: "explicit", before: "앞", after: "뒤" },
    )
  }
})
