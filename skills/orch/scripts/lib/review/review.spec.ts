// 줄 형식 지시서의 `리뷰 PR:` 과 `검증 대상:` 읽기(lib/review/review.ts)를 글만으로 본다.

import assert from "node:assert/strict"
import { test } from "node:test"
import { reviewPrOf, reviewPrOfSpec, verifySpecOf, verifyTargetOfSpec } from "./review.ts"

const text = (...lines: string[]) => lines.join("\n")

test("코드 블록 안의 `리뷰 PR:` 은 예시라 읽지 않고 블록 밖의 줄을 읽는다", () => {
  for (const [open, close] of [
    ["```md", "```"],
    ["~~~", "~~~"],
    ["- ```md", "  ```"],
  ]) {
    assert.equal(reviewPrOfSpec(text("# 구현", open, "리뷰 PR: #5", close, "## 할 일")), null, open)
    assert.equal(reviewPrOfSpec(text("# 리뷰", open, "리뷰 PR: #5", close, "- **리뷰 PR**: #7")), 7, open)
  }
  assert.equal(reviewPrOf("spec-review-pr-9.md", text("```", "리뷰 PR: #5", "```")), 9)
})

test("코드 블록 안에만 `리뷰 PR:` 이 있는 검증 지시서는 PR 전 검증이다", () => {
  const verify = text("# 검증", "worker 역할: 검증", "```", "리뷰 PR: #5", "```", "검증 대상: `feat/x`")
  assert.equal(verifySpecOf(verify), true)
  assert.deepEqual(verifyTargetOfSpec(verify), { branch: "feat/x", head: null })
})

test("코드 블록 안의 `검증 대상:` 은 읽지 않고, 블록 안의 제목에서 머리를 끊지 않는다", () => {
  const head = ["# 검증", "worker 역할: 검증", "```md", "## 예시", "검증 대상: `feat/example`", "```"]
  assert.deepEqual(verifyTargetOfSpec(text(...head, "검증 대상: `feat/x` abc1234")), { branch: "feat/x", head: "abc1234" })
  assert.equal(verifyTargetOfSpec(text(...head)), null)
  assert.equal(verifyTargetOfSpec(text("worker 역할: 검증", "```", "검증 대상: <브랜치> 를 적는다", "```")), null)
  assert.equal(verifyTargetOfSpec(text("worker 역할: 검증", "## 할 일", "검증 대상: `feat/x`")), null)
})
