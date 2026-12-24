// core/completion.ts 의 끝낸 단계와 허락 줄의 굵은 글씨 읽기를 글만으로 본다. 다른 판정은 lib/spec/completion.spec.ts 가 본다.
import assert from "node:assert/strict"
import { test } from "node:test"
import { doneSteps, prDecisionOf } from "./completion.ts"

test("steps 목록 뒤에 쉼표로 이은 설명이 와도 적은 번호만 끝낸 단계다", () => {
  assert.deepEqual(doneSteps({ subject: "완료", body: "steps=1,2, 남은 단계는 배포 뒤에 한다" }), [1, 2])
  assert.deepEqual(doneSteps({ subject: "완료", body: "steps=1, 나머지는 못 했다" }), [1])
  assert.deepEqual(doneSteps({ subject: "완료", body: "steps=1,2,\n다음 줄" }), [1, 2])
  assert.deepEqual(doneSteps({ subject: "완료", body: "steps=1,2,나머지는 못 했다" }), [1, 2])
  // 끊어 읽을 곳을 정할 수 없는 꼴은 지금처럼 모르는 값이다
  for (const body of ["steps=1,,2", "steps=1, 2,,3", "steps=1, 2, ,3"]) assert.equal(doneSteps({ subject: "완료", body }), null, body)
})

test("허락 줄은 콜론이 굵은 글씨 안에 있어도 밖에 있어도 읽는다", () => {
  for (const head of ["허락:", "**허락:**", "**허락**:", "- **허락**:", "* **허락** :"]) {
    assert.deepEqual(prDecisionOf(`# 일\n${head} push 만 한다. PR 은 열지 않는다.`), { decision: "no-pr", line: 2 }, head)
    assert.deepEqual(prDecisionOf(`# 일\n${head} push 와 PR 생성을 허락했다.`), { decision: "pr", line: 2 }, head)
  }
  assert.deepEqual(prDecisionOf("**허락** 받은 일: PR 생성"), { decision: "unknown", line: null })
})
