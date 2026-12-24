// 오류 줄 억제(steps/errors.ts)의 지난 키 지우기를 본다.
import assert from "node:assert/strict"
import { test } from "node:test"
import { dropStaleErrors } from "./errors.ts"

for (const source of ["queue-turn", "queue-stuck", "task-links", "pr-rows", "step-checks"])
  test(`주 Run 이 바뀌면 ${source} 의 옛 키를 지워, 그 Run 이 다시 주 Run 이 됐을 때 같은 실패를 알린다`, () => {
    const errors: Record<string, string | null> = { [`${source}@run_old`]: "읽지 못했다", [`${source}@run_new`]: "읽지 못했다", "stalls@run_old": "읽지 못했다" }
    dropStaleErrors(errors, ["run_new", "run_old"], "run_new")
    assert.deepEqual(Object.keys(errors), [`${source}@run_new`, "stalls@run_old"])
  })
