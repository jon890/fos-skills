// 래퍼가 큐에 넘기는 마무리 인자(lib/queue/batch-entry.ts 의 readFinishArgs)를 읽는 갈래. 묶음을 거절하는 갈래는 queue/steps/batch.spec.ts 와 queue/merge-with-finish.spec.ts 가 본다.
import assert from "node:assert/strict"
import { test } from "node:test"
import { readFinishArgs } from "./batch-entry.ts"

test("PR 번호마다 마무리 인자를 읽고, 없으면 빈 값이다", () => {
  assert.deepEqual(
    [...readFinishArgs('{"7":["7","--repo","r"],"8":[]}')],
    [
      [7, ["7", "--repo", "r"]],
      [8, []],
    ],
  )
  for (const none of [undefined, "", "{}"]) assert.equal(readFinishArgs(none).size, 0)
})

test("꼴이 틀리면 조용히 버리지 않고 던진다", () => {
  for (const raw of ["[]", '{"x":["1"]}', '{"0":["1"]}', '{"7":"--repo"}', '{"7":[1]}', "{"]) assert.throws(() => readFinishArgs(raw), raw)
})
