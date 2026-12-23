// 결정 블록 나누기, 형식 검사, 답 줄 대조(core/decision-blocks.ts)를 값만으로 본다. worker ask 의 --decision 과 orch relay 가 함께 쓴다.
// 설계: docs/features/orch/instance-distribution/design.md 의 "책임과 경계" 에서 core/decision-blocks.ts 행.
import assert from "node:assert/strict"
import { describe, test } from "node:test"
import { decisionBlocks, decisionLines, decisionProblems, hasPreviewLine, MAX_DECISION_BLOCKS, missingAnswers } from "./decision-blocks.ts"

const block = (title: string) => `결정: ${title}\n배경: 지금 정해야 한다\n선택지:\n- 가: 결과\n- 나: 결과\n권장: 가. 이유`
const noFile = { isFile: () => false }

describe("결정 블록", () => {
  test("결정 줄마다 블록을 나누고 앞의 빈 줄은 어느 블록에도 넣지 않는다", () => {
    const lines = decisionLines(`\n${block("A")}\n${block("B")}\n`)
    assert.equal(decisionBlocks(lines).length, 2)
    assert.equal(decisionBlocks(lines)[1][0], "결정: B")
  })

  test("형식을 지킨 블록 네 개까지는 문제가 없고 다섯 개는 나눠 보내라고 알린다", () => {
    const four = Array.from({ length: MAX_DECISION_BLOCKS }, (_, i) => block(`${i}`)).join("\n")
    assert.deepEqual(decisionProblems(four, noFile), [])
    const five = `${four}\n${block("5")}`
    assert.match(decisionProblems(five, noFile).join("\n"), /결정 블록이 5개다/)
  })

  test("선택지와 권장 줄이 모자란 블록은 번호를 붙여 알린다", () => {
    const problems = decisionProblems(`${block("A")}\n결정: B\n- 하나`, noFile)
    assert.ok(
      problems.some((p) => p.startsWith("결정 블록 2: `- ` 로 시작하는 선택지 줄이 둘 이상")),
      problems.join("\n"),
    )
    assert.ok(
      problems.some((p) => p.startsWith("결정 블록 2: `권장:` 줄이 정확히 하나")),
      problems.join("\n"),
    )
  })

  test("화면 결정의 시안 파일은 넘긴 판정으로만 확인한다", () => {
    const screen = `${block("화면")}\n종류: 화면\n시안: /abs/a.html`
    assert.match(decisionProblems(screen, noFile).join("\n"), /시안 파일을 찾을 수 없다/)
    assert.deepEqual(decisionProblems(screen, { isFile: () => true }), [])
    assert.equal(hasPreviewLine(screen), true)
    assert.equal(hasPreviewLine(block("A")), false)
  })

  test("블록이 둘 이상이면 빠진 D 번호를 내고 하나면 자유로운 답을 받는다", () => {
    const two = `${block("A")}\n${block("B")}`
    assert.deepEqual(missingAnswers(two, "D1=가"), ["D2"])
    assert.deepEqual(missingAnswers(two, "D1=가\nD2=나"), [])
    assert.deepEqual(missingAnswers(block("A"), "가로 간다"), [])
  })
})
