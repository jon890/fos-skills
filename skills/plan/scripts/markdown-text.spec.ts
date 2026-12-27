import assert from "node:assert/strict"
import { test } from "node:test"
import { documentLinkTargets, inlineLinks, linksOf, prose } from "./markdown-text.ts"

test("대괄호와 공백이 길게 이어져도 링크 한 개를 읽는다", () => {
  const label = "[".repeat(20_000) + "문서" + "]".repeat(20_000)
  const input = `[${label}](${" ".repeat(40_000)}guide.md (제목))`
  assert.deepEqual(linksOf(prose(input)), [{ line: 1, text: label, target: "guide.md" }])
})

test("여러 줄 링크와 실제로 사용한 참조를 문서 연결에 포함한다", () => {
  const input = "[이어지는\n문서](\nguide.md) [다른\n문서][안내   글]\n\n[안내 글]: other.md\n[미사용]: unused.md\n"
  assert.deepEqual([...documentLinkTargets(prose(input))], ["guide.md", "other.md"])
})

test("링크 제목에 든 예시 링크는 무시하고 다음 링크는 읽는다", () => {
  const input = "[문서](guide.md (예시 [이름][참조])) [다음](next.md)"
  assert.deepEqual(
    inlineLinks(input).map((link) => link.target),
    ["guide.md", "next.md"],
  )
})

test("인라인 코드의 주석 표기는 뒤에 오는 링크를 숨기지 않는다", () => {
  const input = "`<!--` [문서](guide.md) `-->`"
  assert.deepEqual(linksOf(prose(input)), [{ line: 1, text: "문서", target: "guide.md" }])
})

test("링크 제목의 주석 표기는 뒤에 오는 깨진 링크를 숨기지 않는다", () => {
  const input = '[안내](guide.md "<!--")\n[깨짐](missing.md)\n<!-- [예시](hidden.md) -->'
  assert.deepEqual(
    linksOf(prose(input)).map((link) => link.target),
    ["guide.md", "missing.md"],
  )
})

test("여러 줄에 걸친 코드 스팬 안의 주석 표기는 뒤 링크를 숨기지 않는다", () => {
  const input = "`코드\n<!-- 표기` [문서](guide.md)\n<!-- [예시](hidden.md) -->"
  assert.deepEqual(
    linksOf(prose(input)).map((link) => link.target),
    ["guide.md"],
  )
})

test("먼저 닫힌 주석의 백틱이 다음 주석 속 링크를 드러내지 않는다", () => {
  const input = "<!-- 백틱 ` 하나 -->\n<!-- [숨김](missing.md) -->\n백틱 ` 하나\n[보임](guide.md)"
  assert.deepEqual(
    linksOf(prose(input)).map((link) => link.target),
    ["guide.md"],
  )
})

test("문단 안에 들여쓴 주석 뒤의 링크는 코드 블록으로 읽지 않는다", () => {
  const input = "설명 문장\n    <!-- 메모 -->\n    [진짜](missing.md)\n"
  assert.deepEqual(linksOf(prose(input)), [{ line: 3, text: "진짜", target: "missing.md" }])
})

test("독립 HTML 주석 다음에 들여쓴 코드 예시는 링크로 읽지 않는다", () => {
  const input = "<!-- 예시 -->\n    [예시](missing.md)\n\n[본문](guide.md)"
  assert.deepEqual(
    linksOf(prose(input)).map((link) => link.target),
    ["guide.md"],
  )
})

test("목록을 끝내는 독립 주석 뒤의 들여쓴 예시는 코드 블록으로 읽는다", () => {
  const input = "- 항목\n\n<!-- 예시 -->\n    [예시](missing.md)\n\n[본문](guide.md)"
  assert.deepEqual(
    linksOf(prose(input)).map((link) => link.target),
    ["guide.md"],
  )
})

test("하위 목록 뒤의 주석이 상위 목록의 문단을 끊지 않는다", () => {
  const input = "- 상위 항목\n  - 하위 항목\n\n  <!-- 상위 항목 메모 -->\n    [본문](guide.md)"
  assert.deepEqual(
    linksOf(prose(input)).map((link) => link.target),
    ["guide.md"],
  )
})
