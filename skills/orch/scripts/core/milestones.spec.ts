// core/milestones.ts 의 지시서 단계 읽기와 머지 줄 고치기를 글만으로 본다.
import assert from "node:assert/strict"
import { test } from "node:test"
import { prMergeEditLines, specSteps } from "./milestones.ts"

const texts = (spec: string) => specSteps(spec)?.map((step) => step.text) ?? null

test("코드 블록 안의 보드 단계 예시는 단계로 읽지 않는다", () => {
  const sample = ["```md", "## 보드 단계", "1. 예시 단계", "```", ""]
  assert.equal(texts(["# 제목", ...sample, "## 할 일", "- 고친다"].join("\n")), null)
  assert.deepEqual(texts(["# 제목", ...sample, "## 보드 단계", "1. 진짜 단계", "", "## 할 일"].join("\n")), ["진짜 단계"])
})

test("줄 끝이 CRLF 인 지시서도 LF 와 같은 단계를 낸다", () => {
  const spec = ["# 제목", "## 보드 단계", "1. [pr] 구현과 PR", "2. [merge] 머지", "", "## 할 일", "- 고친다"].join("\n")
  assert.notEqual(specSteps(spec), null)
  assert.deepEqual(specSteps(spec.replaceAll("\n", "\r\n")), specSteps(spec))
})

test("머지 줄에 16진 값이 있어도 PR 번호를 적는다", () => {
  const item = (text: string) => ({ id: "a", pr: "49", stages: "merge=1", details: [{ text, done: false }] })
  assert.deepEqual(prMergeEditLines(item("1. #49dfc2 색 적용 PR 머지"), ["49"]), [{ number: 1, text: "1. #49dfc2 색 적용 PR #49 머지" }])
  assert.deepEqual(prMergeEditLines(item("1. PR #49 머지"), ["49"]), [])
  assert.deepEqual(prMergeEditLines(item("1. PR #50를 머지"), ["49"]), [])
})
