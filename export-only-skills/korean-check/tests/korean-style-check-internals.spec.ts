// 명령 경계로 볼 수 없는 내부 함수 사례. WORD_START_PREFIXES 에 글자가 둘 이상일 때 각각의 글자로 시작하는 금지어에 경계가 걸린다.
// korean-style-check.ts 머리말의 「매핑 표를 고칠 때」 가 말하는 「막아야 하는 구절과 통과해야 하는 합성어를 함께 넣는다」 의 예시다.
// 실제 규칙 파일의 금지어를 쓰지 않으려고 접두사와 금지어를 바꿔 넣는다.

import assert from "node:assert/strict"
import { join } from "node:path"
import { describe, test } from "node:test"
import { buildMatchers, loadAdvice, loadTerms } from "../scripts/korean-style-check.ts"
import { tempDir, write } from "./helpers.ts"

describe("buildMatchers", () => {
  const matchers = Object.fromEntries(buildMatchers(["가나", "다라", "마바"], ["가", "다"]))

  test("등록한 접두사마다 낱말 시작 경계가 걸린다", () => {
    for (const term of ["가나", "다라"]) {
      assert.ok(matchers[term](`새 ${term} 를 쓴다`), term)
      assert.equal(matchers[term](`초${term} 를 쓴다`), null, term)
    }
  })
  test("등록한 접두사로 시작하지 않는 금지어는 부분 문자열로 찾는다", () => assert.ok(matchers["마바"]("초마바 를 쓴다")))
  test("정규식 특수 문자가 든 금지어는 글자 그대로 찾는다", () => {
    const [[, search]] = buildMatchers(["a.b(c"])
    assert.ok(search("x a.b(c y"))
    assert.equal(search("x aXb(c y"), null)
  })
  test("영문 금지어는 낱말 안에서 건너뛰고 뒤쪽 경계에서 찾는다", () => {
    const [[, search]] = buildMatchers(["plan"])
    assert.equal(search("preplan post"), null)
    const match = search("preplan plan")
    assert.equal(match?.[0], "plan")
    assert.ok(match && match.index > "preplan".length)
  })
})

describe("loadAdvice", () => {
  const rules = write(
    join(tempDir(), "rules.md"),
    [
      "# 규칙",
      "",
      "## 어색한 말 매핑 표",
      "",
      "| 금지 | 원어 | 권장 |",
      "| --- | --- | --- |",
      "| 가나 / 다라 | x | 첫째, 둘째 |",
      "| 마바 (용례) | | 셋째 |",
      "| 사아 | y | |",
      "",
      "## 다음 절",
      "",
      "| 자차 | z | 넷째 |",
      "",
    ].join("\n"),
  )

  test("슬래시로 나눈 낱말마다 같은 권장 글을 잇고 괄호 안은 낱말에서 뺀다", () => {
    const advice = loadAdvice(rules)
    assert.equal(advice.get("가나"), "첫째, 둘째")
    assert.equal(advice.get("다라"), "첫째, 둘째")
    assert.equal(advice.get("마바"), "셋째")
  })
  test("권장 열이 빈 행과 표 밖의 행은 넣지 않는다", () => {
    const advice = loadAdvice(rules)
    assert.equal(advice.has("사아"), false)
    assert.equal(advice.has("자차"), false)
  })
  test("loadTerms 는 권장 열과 상관없이 표의 금지어를 모두 낸다", () => assert.deepEqual(loadTerms(rules), ["가나", "다라", "마바", "사아"]))
})
