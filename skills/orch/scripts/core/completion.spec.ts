// core/completion.ts 의 끝낸 단계 읽기를 글만으로 본다. 다른 판정은 lib/spec/completion.spec.ts 가 본다.
import assert from "node:assert/strict"
import { test } from "node:test"
import { doneSteps } from "./completion.ts"

test("steps 목록 뒤에 쉼표로 이은 설명이 와도 적은 번호만 끝낸 단계다", () => {
  assert.deepEqual(doneSteps({ subject: "완료", body: "steps=1,2, 남은 단계는 배포 뒤에 한다" }), [1, 2])
  assert.deepEqual(doneSteps({ subject: "완료", body: "steps=1, 나머지는 못 했다" }), [1])
  assert.deepEqual(doneSteps({ subject: "완료", body: "steps=1,2,\n다음 줄" }), [1, 2])
  assert.deepEqual(doneSteps({ subject: "완료", body: "steps=1,2,나머지는 못 했다" }), [1, 2])
  // 끊어 읽을 곳을 정할 수 없는 꼴은 지금처럼 모르는 값이다
  for (const body of ["steps=1,,2", "steps=1, 2,,3", "steps=1, 2, ,3"]) assert.equal(doneSteps({ subject: "완료", body }), null, body)
})
