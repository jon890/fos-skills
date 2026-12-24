// core/board.ts 의 단계 줄과 PR 번호 맞추기를 글만으로 본다.
import assert from "node:assert/strict"
import { test } from "node:test"
import { prSteps } from "./board.ts"

const step = (number: number, text: string) => ({ number, done: false, text })

test("16진 값과 색 값의 앞자리는 PR 번호로 읽지 않고, 조사가 붙은 번호는 읽는다", () => {
  const steps = [step(1, "질문 #49dfc2f9 의 답을 기다린다"), step(2, "버튼 색을 #49a0ff 로 바꾼다"), step(3, "#49를 머지한다"), step(4, "PR#49 배포"), step(5, "#490 머지")]
  assert.deepEqual(prSteps(steps, "49"), [3, 4])
})
