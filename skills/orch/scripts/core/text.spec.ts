import assert from "node:assert/strict"
import { test } from "node:test"
import { taskFirstLine } from "./text.ts"

test("할 일의 첫 줄은 코드 블록 안의 예시를 건너뛰고, 한 줄에서 끝나는 백틱 코드 뒤는 그대로 읽는다", () => {
  const task = ["## 할 일", "- 고친다"]
  assert.deepEqual(taskFirstLine(["````md", "```ts", "## 할 일", "- 예시", "```", "````", ...task].join("\n")), { text: "고친다", line: 8 })
  assert.deepEqual(taskFirstLine(["```sh", "```ts", "## 할 일", "- 예시", "```", ...task].join("\n")), { text: "고친다", line: 7 })
  assert.deepEqual(taskFirstLine(["```코드```", ...task].join("\n")), { text: "고친다", line: 3 })
})
