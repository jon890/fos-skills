// 실행기의 reporter 가 파일 사건만 한 줄씩 내는지 본다. 사건은 Node 24.24 의 node --test 가 낸 꼴이다.

import assert from "node:assert/strict"
import { test } from "node:test"
import reporter from "./run-tests-reporter.ts"

type Event = { type: string; data: Record<string, unknown> }

async function report(files: string[], events: Event[]) {
  const before = process.env.RUN_TESTS_FILES
  process.env.RUN_TESTS_FILES = JSON.stringify(files)
  try {
    const lines: { file: string; passed: boolean; timedOut: boolean }[] = []
    async function* source() {
      yield* events
    }
    for await (const line of reporter(source())) lines.push(JSON.parse(line))
    return lines.map(({ file, passed, timedOut }) => ({ file, passed, timedOut }))
  } finally {
    if (before === undefined) delete process.env.RUN_TESTS_FILES
    else process.env.RUN_TESTS_FILES = before
  }
}

const complete = (name: string, file: string, line: number, failureType?: string): Event => ({
  type: "test:complete",
  data: { name, nesting: 0, file, line, column: 1, details: { passed: !failureType, duration_ms: 1, ...(failureType ? { error: { failureType } } : {}) } },
})

test("최상위 테스트의 이름이 고른 파일의 경로와 같아도 그 파일의 결과로 보고하지 않는다", async () => {
  const lines = await report(
    ["t/a.spec.ts", "t/b.spec.ts"],
    [
      complete("t/b.spec.ts", "/repo/t/a.spec.ts", 3),
      complete("t/a.spec.ts", "/repo/t/a.spec.ts", 4),
      complete("t/a.spec.ts", "/repo/t/a.spec.ts", 1, "subtestsFailed"),
      complete("t/b.spec.ts", "/repo/t/b.spec.ts", 1, "subtestsFailed"),
    ],
  )
  assert.deepEqual(lines, [
    { file: "t/a.spec.ts", passed: false, timedOut: false },
    { file: "t/b.spec.ts", passed: false, timedOut: false },
  ])
})

test("하위 테스트의 시간 초과는 그 파일의 결과에 timedOut 으로 싣는다", async () => {
  const lines = await report(["t/a.spec.ts"], [complete("느린 테스트", "/repo/t/a.spec.ts", 3, "testTimeoutFailure"), complete("t/a.spec.ts", "/repo/t/a.spec.ts", 1, "subtestsFailed")])
  assert.deepEqual(lines, [{ file: "t/a.spec.ts", passed: false, timedOut: true }])
})
