// 묶음 옵션(steps/options.ts 의 batchProblem)을 읽고 함께 쓸 수 없는 것을 거절하는 갈래. 다른 옵션은 큐를 돌리는 스펙들이 본다.
import assert from "node:assert/strict"
import { test } from "node:test"
import { Usage } from "./model.ts"
import { parseArgs } from "./options.ts"

test("--batch 는 PR 번호만 받고, --batch-resume 은 묶음 id 하나만 받는다", () => {
  const batch = parseArgs(["--batch", "1", "2"])
  assert.deepEqual([batch.batch, batch.batchResume, batch.items], [true, undefined, ["1", "2"]])
  const resume = parseArgs(["--batch-resume", "20261226-060344-0e8d"])
  assert.deepEqual([resume.batch, resume.batchResume, resume.items], [undefined, "20261226-060344-0e8d", []])
  assert.equal(parseArgs(["1"]).batch, undefined)
})

const refused: [args: string[], why: RegExp][] = [
  [["--batch", "1:echo x", "2"], /머지 전 명령/],
  [["--batch", "--chain", "1,2", "1", "2"], /--chain/],
  [["--batch", "--stop-on-hold", "1", "2"], /--stop-on-hold/],
  [["--batch", "1", "2", "1"], /같은 PR 을 두 번/],
  [["--batch-resume", "b1", "--batch"], /함께 쓰지 않는다/],
  [["--batch-resume", "b1", "1"], /PR 번호를 함께 받지 않는다/],
  [["--batch-resume", "../x"], /묶음 id 를 받는다/],
]
for (const [args, why] of refused) {
  test(`${args.join(" ")} 는 사용법 오류다`, () => {
    assert.throws(
      () => parseArgs(args),
      (error) => error instanceof Usage && why.test(error.message),
    )
  })
}

test("머지 전 검사(queue gate)는 --batch 를 모른다", () => {
  assert.throws(() => parseArgs(["--batch", "1"], "gate"), Usage)
})
